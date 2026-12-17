import asyncio
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv
from driftwood_common.log_format import json_log_format
from driftwood_common.timezone import business_to_utc, now_business, now_utc
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from googleapiclient.discovery import build
from loguru import logger
from pydantic import BaseModel, ConfigDict, Field

from api import appointment_reminders, greeter_proxy
from cron.questionnaire_pdf_check import check_questionnaire_pdfs
from utils.appointments import (
    DAEvalType,
    _is_placeholder_title,
    build_placeholder_description,
    build_placeholder_title,
    merge_placeholder_description,
    merge_placeholder_title,
    placeholder_title_tail,
    real_title_for_placeholder_event,
)
from utils.constants import (
    MAX_POST_VISIT_ATTACHMENT_BYTES,
    POST_VISIT_ATTACHMENT,
    TABLE_ACCOUNT,
    TABLE_APPOINTMENT,
    TABLE_CLIENT,
    TABLE_CLIENT_INSURANCE_POLICY,
    TABLE_LOGIN,
    TABLE_OFFICE,
    TABLE_ROLE,
    TABLE_SESSION,
    TABLE_USER,
)
from utils.database import (
    PLACEHOLDER_ID_PREFIX,
    delete_appointment,
    get_appointment_calendar_title,
    get_client_asd_adhd,
    get_client_dob,
    get_client_drive_id,
    get_client_eligibility_debug,
    get_client_language_note,
    get_client_name,
    get_client_placeholder_appointments,
    get_db,
    get_evaluator_email,
    get_evaluator_emails,
    get_npi_to_name_map,
    get_placeholder_appointment,
    get_possible_private_pay_reasons,
    get_python_config,
    mark_placeholder_booked,
    put_appointment_in_db,
    reconcile_pool_report_queue_state,
    rematch_client,
    rematch_evaluator,
    set_appointment_calendar_title,
)
from utils.dds_fax import build_request_fax_pdf, find_psych_eval, get_dds_request
from utils.forms import fill_select_health_form
from utils.google import (
    clear_calendar_events_cache,
    clear_planned_office_events,
    create_all_day_event,
    create_placeholder_event,
    delete_calendar_event,
    get_gcal_event,
    get_gmail_message,
    google_authenticate,
    list_calendar_events_batch,
    list_gmail_messages,
    mark_gmail_message_read,
    send_gmail,
    update_gcal_event_details,
    update_gcal_event_title,
)
from utils.location import search_addresses
from utils.permissions import (
    effective_permissions,
    has_permission,
    login_permissions_allow_view,
)
from utils.waze import (
    KM_PER_MILE,
    WAZE_MAX_CONCURRENCY,
    WAZE_REQUEST_STAGGER_SECONDS,
    get_cached_drive_times,
    get_drive_time,
    haversine_miles,
    save_drive_time,
)

load_dotenv()

_api_excluded_modules = {"api.appointment_reminders", "utils.webhook"}
logger.add(
    "logs/api.log",
    format=json_log_format,
    rotation="500 MB",
    filter=lambda r: r["name"] not in _api_excluded_modules,
)


@asynccontextmanager
async def lifespan(app: FastAPI):  # noqa: ARG001
    task = asyncio.create_task(appointment_reminders.reminder_cron())
    yield
    task.cancel()


app = FastAPI(lifespan=lifespan)
app.include_router(greeter_proxy.router)
app.include_router(appointment_reminders.router)


@app.middleware("http")
async def log_requests(request: Request, call_next):
    start = time.perf_counter()
    response = await call_next(request)
    duration_ms = (time.perf_counter() - start) * 1000
    logger.info(
        f"{request.method} {request.url.path} {response.status_code} {duration_ms:.0f}ms"
    )
    return response


class ClaimRequest(BaseModel):
    source_parent_id: str  # Report queue
    destination_parent_id: str  # Report writers' folders


class ApprovalNotificationRequest(BaseModel):
    user_email: str
    report_name: str
    queue_count: int


class AdminReviewClaimRequest(BaseModel):
    user_email: str
    client_name: str
    claimer_name: str
    client_url: str | None = None


class InviteNotificationRequest(BaseModel):
    invitee_email: str
    inviter_name: str


class PossiblePrivatePayReasonsRequest(BaseModel):
    client_ids: list[int]


class CptCodeEntry(BaseModel):
    code: str
    units: int


class SelectHealthFormRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    cpt_codes: list[CptCodeEntry] = Field(default=[], alias="cptCodes")


class CreatePlaceholderAppointmentRequest(BaseModel):
    client_id: int
    evaluator_npi: int
    start_time: datetime
    end_time: datetime
    da_eval: DAEvalType
    location_key: str


class CreateShadowEventRequest(BaseModel):
    appointment_id: str
    source_evaluator_npi: int
    shadowing_evaluator_npi: int
    start_time: datetime
    end_time: datetime


class MovePlaceholderAppointmentRequest(BaseModel):
    evaluator_npi: int
    start_time: datetime
    end_time: datetime
    location_key: str
    # Keeps the placeholder's current type when omitted.
    da_eval: DAEvalType | None = None


class UpdatePlaceholderDetailsRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=255)
    description: str | None = None
    # The values the editor loaded. A mismatch with the live event means someone
    # changed it in Google Calendar meanwhile, so the save is refused.
    base_title: str | None = None
    base_description: str | None = None


class PlanOfficeRequest(BaseModel):
    evaluator_npi: int
    date: date
    title: str


class UnplanOfficeRequest(BaseModel):
    evaluator_npi: int
    date: date


def get_google_services():
    """Builds and yields Google API services."""
    creds = google_authenticate()
    drive_service = build("drive", "v3", credentials=creds)
    sheets_service = build("sheets", "v4", credentials=creds)
    return {"drive": drive_service, "sheets": sheets_service}


def _audit_actor(current_user: dict) -> tuple[str, str]:
    """The (user id, email) recorded as the actor on audit entries."""
    return current_user["user_id"], current_user["email"]


def clear_calendar_cache_after():
    """Route dependency for endpoints that change a calendar: once the route
    has finished, drop the cached availability so the next read is fresh."""
    yield
    clear_calendar_events_cache()


def get_current_user(request: Request):
    cookie_names = [
        "authjs.session-token",
        "__Secure-authjs.session-token",
        "next-auth.session-token",
        "__Secure-next-auth.session-token",
    ]
    session_token = next(
        (
            request.cookies.get(name)
            for name in cookie_names
            if request.cookies.get(name)
        ),
        None,
    )

    if not session_token:
        raise HTTPException(status_code=401, detail="Authentication required")

    impersonate_user_id = request.cookies.get("impersonate-user-id")

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            sql = f"""
                SELECT
                    u.id, u.email, u.name, u.permissions, u.archived, u.roleId,
                    r.permissions AS role_permissions,
                    s.expires,
                    a.access_token, a.refresh_token, a.expires_at, a.scope
                FROM {TABLE_SESSION} s
                JOIN {TABLE_USER} u ON s.userId = u.id
                LEFT JOIN {TABLE_ROLE} r ON u.roleId = r.id
                LEFT JOIN {TABLE_ACCOUNT} a ON u.id = a.userId AND a.provider = 'google'
                WHERE s.sessionToken = %s
            """
            cursor.execute(sql, (session_token,))
            row = cursor.fetchone()

            if not row:
                raise HTTPException(status_code=401, detail="Invalid session")
            if row["expires"].replace(tzinfo=UTC) < datetime.now(UTC):
                raise HTTPException(status_code=401, detail="Session expired")
            if row.get("archived"):
                raise HTTPException(status_code=403, detail="Account archived")

            permissions = effective_permissions(
                row["permissions"], row.get("role_permissions")
            )

            # Mirror the "view as another user" behavior in src/server/auth/config.ts:
            # when a permitted user has an impersonation cookie set, everything
            # downstream sees the impersonated user's identity and permissions.
            if (
                impersonate_user_id
                and impersonate_user_id != row["id"]
                and has_permission(permissions, "settings:impersonate")
            ):
                target = _lookup_user(cursor, impersonate_user_id)
                if target:
                    return target

            return {
                "user_id": row["id"],
                "email": row["email"],
                "name": row["name"],
                "permissions": permissions,
                "role_id": row.get("roleId"),
            }
    finally:
        conn.close()


def _lookup_user(cursor, user_id: str) -> dict | None:
    """Resolves a user's identity and effective permissions by id."""
    sql = f"""
        SELECT
            u.id, u.email, u.name, u.permissions, u.archived, u.roleId,
            r.permissions AS role_permissions
        FROM {TABLE_USER} u
        LEFT JOIN {TABLE_ROLE} r ON u.roleId = r.id
        WHERE u.id = %s
    """
    cursor.execute(sql, (user_id,))
    row = cursor.fetchone()
    if not row or row.get("archived"):
        return None

    permissions = effective_permissions(row["permissions"], row.get("role_permissions"))

    return {
        "user_id": row["id"],
        "email": row["email"],
        "name": row["name"],
        "permissions": permissions,
        "role_id": row.get("roleId"),
    }


def get_writer_id(user_name: str) -> str:
    """Fetches config and maps user name to initials."""
    full_config = get_python_config(config_id=1)
    if not full_config:
        raise HTTPException(
            status_code=500, detail="Configuration not found in database."
        )

    name_map = full_config.get("config", {}).get("piecework", {}).get("name_map", {})
    target_name = user_name.strip().lower()

    for initials, full_name in name_map.items():
        if full_name.strip().lower() == target_name:
            return initials
    return user_name


def find_drive_folder(drive_service, query: str, error_message: str):
    """Executes a Drive API search and returns the first result."""
    results = (
        drive_service.files()
        .list(
            q=query,
            orderBy="name",
            pageSize=1,
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
            fields="files(id, name, parents)",
        )
        .execute()
    )

    folders = results.get("files", [])
    if not folders:
        raise HTTPException(status_code=404, detail=error_message)
    return folders[0]


def col_num_to_letter(col_num: int) -> str:
    """Safely converts a 0-based column index to a Sheet column letter."""
    string = ""
    while col_num >= 0:
        string = chr(col_num % 26 + 65) + string
        col_num = col_num // 26 - 1
    return string


def get_user_folder(drive_service, user_name: str, parent_id: str):
    """Finds the Drive folder for a specific user within a parent directory."""
    if not user_name:
        raise HTTPException(
            status_code=400, detail="User name is required for folder lookup"
        )

    safe_name = user_name.replace("'", "\\'")
    dest_query = (
        f"name contains '{safe_name}' and '{parent_id}' in parents and "
        "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
    )

    return find_drive_folder(
        drive_service,
        dest_query,
        f"Destination folder for '{user_name}' not found.",
    )


@app.get("/folders/duplicates")
def find_duplicates(
    services: dict = Depends(get_google_services),
):
    drive_service = services["drive"]

    try:
        return _find_duplicates(drive_service)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


def _find_duplicates(drive_service):
    query = "mimeType = 'application/vnd.google-apps.folder' and name contains '[' and trashed = false"
    duplicates_map = {}
    page_token = None

    while True:
        response = (
            drive_service.files()
            .list(
                q=query,
                pageSize=1000,
                pageToken=page_token,
                fields="nextPageToken, files(id, name, webViewLink)",
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
        )

        files = response.get("files", [])
        id_regex = r"\[(\d+)\]"

        for file in files:
            name = file.get("name")
            file_id = file.get("id")
            if not name or not file_id:
                continue

            match = re.search(id_regex, name)
            if match:
                client_id = match.group(1)

                folder_data = {
                    "id": file_id,
                    "name": name,
                    "url": file.get("webViewLink"),
                }

                if client_id in duplicates_map:
                    duplicates_map[client_id].append(folder_data)
                else:
                    duplicates_map[client_id] = [folder_data]

        page_token = response.get("nextPageToken")
        if not page_token:
            break

    # Filter for only those with more than 1 folder
    duplicate_client_ids = [
        cid for cid, folders in duplicates_map.items() if len(folders) > 1
    ]

    if not duplicate_client_ids:
        return []

    # Convert strings to integers for DB query
    ids_to_query = [int(cid) for cid in duplicate_client_ids]

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            format_strings = ",".join(["%s"] * len(ids_to_query))
            sql = f"SELECT id, hash, fullName, driveId FROM {TABLE_CLIENT} WHERE id IN ({format_strings})"
            cursor.execute(sql, tuple(ids_to_query))
            db_clients = cursor.fetchall()

            db_client_map = {str(client["id"]): client for client in db_clients}
    finally:
        conn.close()

    results = []
    for client_id in duplicate_client_ids:
        drive_folders = duplicates_map[client_id]
        db_info = db_client_map.get(client_id)

        if db_info and db_info.get("hash") and db_info.get("fullName"):
            folders_with_db_match = []
            for folder in drive_folders:
                folder["isDbMatch"] = folder["id"] == db_info.get("driveId")
                folders_with_db_match.append(folder)

            results.append(
                {
                    "clientId": client_id,
                    "clientHash": db_info["hash"],
                    "clientFullName": db_info["fullName"],
                    "folders": folders_with_db_match,
                }
            )

    return results


@app.get("/folders/writer/{parent_id}")
def get_writer_folder(
    parent_id: str,
    current_user: dict = Depends(get_current_user),
    services: dict = Depends(get_google_services),
):
    try:
        user_folder = get_user_folder(
            services["drive"], current_user["name"], parent_id
        )
        return {"id": user_folder["id"], "name": user_folder["name"]}

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.get("/folders/{parent_id}")
def get_subfolders(
    parent_id: str,
    services: dict = Depends(get_google_services),
):
    try:
        query = f"'{parent_id}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
        results = (
            services["drive"]
            .files()
            .list(
                q=query,
                spaces="drive",
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
                orderBy="name",
                fields="nextPageToken, files(id, name)",
            )
            .execute()
        )

        items = results.get("files", [])
        return {"folders": [{"id": item["id"], "name": item["name"]} for item in items]}

    except Exception as e:
        raise HTTPException(
            status_code=500, detail=f"Failed to fetch folders: {e!s}"
        ) from e


@app.post("/folders/claim")
def claim_top_folder(
    request: ClaimRequest,
    current_user: dict = Depends(get_current_user),
    services: dict = Depends(get_google_services),
):
    drive_service = services["drive"]
    sheets_service = services["sheets"]

    try:
        user_name = current_user["name"]
        if not user_name:
            raise HTTPException(
                status_code=400, detail="User name not found in session"
            )

        writer_id = get_writer_id(user_name)
        final_entry = f"{writer_id} {now_business().strftime('%-m/%-d')}"

        source_query = (
            f"'{request.source_parent_id}' in parents and "
            "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
        )
        target_folder = find_drive_folder(
            drive_service, source_query, "No folders available to claim."
        )
        folder_name = target_folder["name"]

        match = re.search(r"\[([A-Za-z0-9-]+)\]", folder_name)
        if not match:
            raise HTTPException(
                status_code=400,
                detail=f"No Client ID found in brackets for: {folder_name}",
            )
        client_id = match.group(1)

        user_folder = get_user_folder(
            drive_service, user_name, request.destination_parent_id
        )

        previous_parents = ",".join(target_folder.get("parents", []))
        drive_service.files().update(
            fileId=target_folder["id"],
            addParents=user_folder["id"],
            removeParents=previous_parents,
            supportsAllDrives=True,
        ).execute()

        # Reparenting alone doesn't grant access if the folder (or a file inside
        # it) carries its own explicit/restricted sharing from a previous
        # claim: it moves into the writer's folder but the writer can't open
        # it. Granting the writer directly fixes the folder and cascades to
        # any nested files that don't have their own separate restriction.
        current_user_email = current_user.get("email")
        if current_user_email:
            drive_service.permissions().create(
                fileId=target_folder["id"],
                body={
                    "type": "user",
                    "role": "writer",
                    "emailAddress": current_user_email,
                },
                sendNotificationEmail=False,
                supportsAllDrives=True,
            ).execute()

        punchlist_range = os.getenv("PUNCHLIST_RANGE")
        sheet_data = (
            sheets_service.spreadsheets()
            .values()
            .get(
                spreadsheetId=os.getenv("PUNCHLIST_ID"),
                range=punchlist_range,
            )
            .execute()
        )

        rows = sheet_data.get("values", [])
        if not rows:
            raise HTTPException(
                status_code=500, detail="Client tracker sheet is empty."
            )

        header = rows[0]
        try:
            id_col_index = header.index("Client ID")
            assign_col_index = header.index(
                "Assigned to OR added to report writing folder"
            )
        except ValueError as e:
            raise HTTPException(
                status_code=500, detail="Required columns not found in Sheet header."
            ) from e

        row_number = next(
            (
                i
                for i, row in enumerate(rows[1:], start=2)
                if len(row) > id_col_index and row[id_col_index] == client_id
            ),
            None,
        )
        if not row_number:
            raise HTTPException(
                status_code=404,
                detail=f"Client ID {client_id} not found in tracking sheet.",
            )

        col_letter = col_num_to_letter(assign_col_index)
        sheet_name = (
            punchlist_range.split("!")[0]
            if punchlist_range and "!" in punchlist_range
            else "PUNCH"
        )

        sheets_service.spreadsheets().values().update(
            spreadsheetId=os.getenv("PUNCHLIST_ID"),
            range=f"{sheet_name}!{col_letter}{row_number}",
            valueInputOption="RAW",
            body={"values": [[final_entry]]},
        ).execute()

        return {
            "status": "success",
            "folder_claimed": folder_name,
            "folder_id": target_folder["id"],
            "moved_into": user_folder["name"],
            "client_id": client_id,
        }

    except HTTPException:
        # Re-raise our custom HTTP errors so FastAPI returns the correct status code
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@app.post("/reports/reconcile")
def reconcile_reports(current_user: dict = Depends(get_current_user)):  # noqa: ARG001
    """Sync pool report rows to the live Drive report-writing queue folder.

    Called by the EMR Reports page on load so a folder that was just moved in or
    out shows the right status immediately, without waiting for the cron.
    Idempotent: a dropped call is picked up by the next load or the cron.
    """
    promoted, demoted, created = reconcile_pool_report_queue_state()
    return {"promoted": promoted, "demoted": demoted, "created": created}


@app.post("/notifications/report-approved")
def notify_report_approved(
    request: ApprovalNotificationRequest,
    current_user: dict = Depends(get_current_user),
):
    """Sends a notification email to a user when their report is approved."""
    if not has_permission(current_user["permissions"], "reports:approve"):
        raise HTTPException(
            status_code=403, detail="Not authorized to send approval notifications"
        )

    subject = f"Report Approved: {request.report_name}"

    message_text = (
        f"Your report for '{request.report_name}' has been approved.\n\n"
        "You can now claim a new report in the app: "
        "https://emr.driftwoodeval.com/claim-reports "
        f"({request.queue_count} report{'s' if request.queue_count != 1 else ''} in queue)"
    )

    html_content = f"""
    <p>Your report for <strong>{request.report_name}</strong> has been approved.</p>
    <p>You can now claim a new report in the app: <a href="https://emr.driftwoodeval.com/claim-reports">Claim Reports</a> ({request.queue_count} report{"s" if request.queue_count != 1 else ""} in queue)</p>
    """

    send_gmail(
        message_text=message_text,
        subject=subject,
        to_addr=request.user_email,
        from_addr="tech@driftwoodeval.com",
        html=html_content,
    )

    return {"status": "success"}


@app.post("/notifications/admin-review-claimed")
def notify_admin_review_claimed(
    request: AdminReviewClaimRequest,
    current_user: dict = Depends(get_current_user),
):
    """Sends a notification email when a user is assigned as the admin reviewer for a client."""
    if not has_permission(current_user["permissions"], "clients:admin:review"):
        raise HTTPException(
            status_code=403,
            detail="Not authorized to send admin review notifications",
        )

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                f"""
                    SELECT u.permissions, r.permissions AS role_permissions
                    FROM {TABLE_USER} u
                    LEFT JOIN {TABLE_ROLE} r ON u.roleId = r.id
                    WHERE u.email = %s AND u.archived = 0
                """,
                (request.user_email,),
            )
            row = cursor.fetchone()
    finally:
        conn.close()

    if not row:
        return {"status": "skipped", "reason": "recipient not found"}

    recipient_permissions = effective_permissions(
        row["permissions"], row["role_permissions"]
    )
    if not has_permission(
        recipient_permissions, "clients:admin:review:email-notifications"
    ):
        return {
            "status": "skipped",
            "reason": "recipient has not opted in to email notifications",
        }

    subject = (
        f"{request.claimer_name} assigned you an admin review: {request.client_name}"
    )

    link_text = f"\n\nView client: {request.client_url}" if request.client_url else ""
    message_text = (
        f"{request.claimer_name} has assigned you as the reviewer for "
        f"{request.client_name}'s admin review.{link_text}"
    )

    link_html = (
        f'<p><a href="{request.client_url}">View {request.client_name}\'s admin review tab</a></p>'
        if request.client_url
        else ""
    )
    html_content = f"""
    <p><strong>{request.claimer_name}</strong> has assigned you as the reviewer for
    <strong>{request.client_name}</strong>'s admin review.</p>
    {link_html}
    """

    send_gmail(
        message_text=message_text,
        subject=subject,
        to_addr=request.user_email,
        from_addr="tech@driftwoodeval.com",
        html=html_content,
    )

    return {"status": "success"}


@app.post("/notifications/invite")
def notify_invite(
    request: InviteNotificationRequest,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
):
    """Sends an invitation email to a new user."""
    subject = "You've been invited to Driftwood EMR"

    message_text = (
        f"{request.inviter_name} has invited you to join Driftwood EMR.\n\n"
        "Sign in with your Google account at https://emr.driftwoodeval.com to get started."
    )

    html_content = f"""
    <p><strong>{request.inviter_name}</strong> has invited you to join Driftwood EMR.</p>
    <p><a href="https://emr.driftwoodeval.com">Sign in with your Google account</a> to get started.</p>
    """

    send_gmail(
        message_text=message_text,
        subject=subject,
        to_addr=request.invitee_email,
        from_addr="tech@driftwoodeval.com",
        html=html_content,
    )

    return {"status": "success"}


DOWNLOADABLE_FILES = {
    "billing": "clients-billing.csv",
    "appointments": "clients-appointments.csv",
    "demographic": "clients-demographic.csv",
    "insurance": "clients-insurance.csv",
    "chart": "clients-chart.csv",
    "referral": "client-referral-report.csv",
    "quo": "quo-merged.csv",
}


_QS_LOGS_PATH = os.getenv("QS_LOGS_PATH", "../questionnaires/logs")

SCRIPT_LOGS: dict[str, str] = {
    "appointment_reminders": "logs/appointment-reminders.log",
    "qsend": f"{_QS_LOGS_PATH}/remote_qsend.log",
    "records_request": f"{_QS_LOGS_PATH}/remote_records-request.log",
    "piecework": f"{_QS_LOGS_PATH}/remote_piecework.log",
    "qreceive": f"{_QS_LOGS_PATH}/qreceive.log",
}


@app.get("/download-info")
def download_file_info(current_user: dict = Depends(get_current_user)):
    if not has_permission(current_user["permissions"], "clients:download"):
        raise HTTPException(status_code=403, detail="Not authorized")

    result: dict[str, float | None] = {}
    for key, filename in DOWNLOADABLE_FILES.items():
        file_path = Path("temp/input", filename)
        result[key] = file_path.stat().st_mtime if file_path.exists() else None
    return result


@app.get("/script-run-info")
def script_run_info(current_user: dict = Depends(get_current_user)):
    if not has_permission(current_user["permissions"], "clients:download"):
        raise HTTPException(status_code=403, detail="Not authorized")

    result: dict[str, float | None] = {}
    for key, path in SCRIPT_LOGS.items():
        p = Path(path)
        result[key] = p.stat().st_mtime if p.exists() else None
    return result


@app.get("/download/{file_key}")
def download_csv(file_key: str, current_user: dict = Depends(get_current_user)):
    if not has_permission(current_user["permissions"], "clients:download"):
        raise HTTPException(status_code=403, detail="Not authorized")

    filename = DOWNLOADABLE_FILES.get(file_key)
    if not filename:
        raise HTTPException(status_code=404, detail="Unknown file")

    file_path = Path("temp/input", filename)
    if not Path.exists(file_path):
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(path=file_path, filename=filename, media_type="text/csv")


_POST_VISIT_ATTACHMENT_PERMISSION = "settings:post-visit-attachment:edit"


@app.get("/post-visit-attachment")
def get_post_visit_attachment(current_user: dict = Depends(get_current_user)):
    if not has_permission(
        current_user["permissions"], _POST_VISIT_ATTACHMENT_PERMISSION
    ):
        raise HTTPException(status_code=403, detail="Not authorized")

    if not POST_VISIT_ATTACHMENT.exists():
        return {"updatedAt": None}
    return {"updatedAt": POST_VISIT_ATTACHMENT.stat().st_mtime}


@app.put("/post-visit-attachment")
async def put_post_visit_attachment(
    request: Request, current_user: dict = Depends(get_current_user)
):
    if not has_permission(
        current_user["permissions"], _POST_VISIT_ATTACHMENT_PERMISSION
    ):
        raise HTTPException(status_code=403, detail="Not authorized")

    content = await request.body()
    if len(content) > MAX_POST_VISIT_ATTACHMENT_BYTES:
        raise HTTPException(status_code=413, detail="The attachment is too large")
    if not content.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="The attachment must be a PDF")

    POST_VISIT_ATTACHMENT.parent.mkdir(parents=True, exist_ok=True)
    POST_VISIT_ATTACHMENT.write_bytes(content)
    return {"updatedAt": POST_VISIT_ATTACHMENT.stat().st_mtime}


@app.get("/dds-requests/{request_id}/preview")
def preview_dds_request(
    request_id: int, current_user: dict = Depends(get_current_user)
):
    """The completed DDS fax as it would be sent, for approval."""
    if not has_permission(current_user["permissions"], "issues:dds-requests"):
        raise HTTPException(status_code=403, detail="Not authorized")

    dds_request = get_dds_request(request_id)
    if not dds_request or not (
        dds_request["selectedFileId"] or dds_request["coverNote"]
    ):
        raise HTTPException(
            status_code=404, detail="No PDF or cover note for this request"
        )

    try:
        pdf_bytes = build_request_fax_pdf(dds_request)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return Response(content=pdf_bytes, media_type="application/pdf")


@app.get("/dds-requests/evaluation")
def get_dds_evaluation(
    folder_id: str, current_user: dict = Depends(get_current_user)
) -> dict | None:
    """The newest psychological evaluation PDF in a client's Drive folder, or null."""
    if not has_permission(current_user["permissions"], "issues:dds-requests"):
        raise HTTPException(status_code=403, detail="Not authorized")
    return find_psych_eval(folder_id)


VERIFICATION_EMAIL_QUERIES = {
    "qglobal": 'to:ratingscales@driftwoodeval.com subject:"Pearson Verification Code Requested"',
    "mhs": 'from:customerservice@mhs.com subject:"is your code"',
}


def _can_view_builtin_login(current_user: dict, key: str) -> bool:
    """Whether the user may see a built-in login: a global login permission, or
    a permission on the login itself."""
    permissions = current_user["permissions"]
    if has_permission(permissions, "settings:qsuite:services") or has_permission(
        permissions, "settings:qsuite:services:view"
    ):
        return True

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                f"SELECT id FROM {TABLE_LOGIN} WHERE builtInKey = %s",
                (key,),
            )
            row = cursor.fetchone()
    finally:
        conn.close()
    if not row:
        return False

    return login_permissions_allow_view(permissions, row["id"])


@app.get("/gmail/verification-code/{key}")
def get_verification_code_email(
    key: str, current_user: dict = Depends(get_current_user)
):
    query = VERIFICATION_EMAIL_QUERIES.get(key)
    if query is None:
        raise HTTPException(status_code=404, detail="Unknown login")
    if not _can_view_builtin_login(current_user, key):
        raise HTTPException(status_code=403, detail="Not authorized")

    messages = list_gmail_messages(query=query, max_results=1)
    if not messages:
        raise HTTPException(status_code=404, detail="No matching email found")

    message = get_gmail_message(messages[0]["id"])
    mark_gmail_message_read(message["id"])
    return message


@app.post("/rematch/evaluator/{npi}")
def rematch_evaluator_endpoint(
    npi: int, current_user: dict = Depends(get_current_user)
):
    if not has_permission(current_user["permissions"], "settings:evaluators"):
        raise HTTPException(status_code=403, detail="Not authorized")
    rematch_evaluator(npi)
    return {"status": "ok"}


@app.post("/rematch/client/{client_id}")
def rematch_client_endpoint(
    client_id: str,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
):
    rematch_client(client_id)
    return {"status": "ok"}


@app.get("/clients/{client_id}/eligibility-debug")
def client_eligibility_debug(
    client_id: str, current_user: dict = Depends(get_current_user)
):
    if not has_permission(current_user["permissions"], "settings:evaluators"):
        raise HTTPException(status_code=403, detail="Not authorized")

    result = get_client_eligibility_debug(client_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Client not found")
    return result


@app.get("/evaluators/availability")
def evaluators_availability(
    npis: str,
    start: datetime,
    end: datetime,
    current_user: dict = Depends(get_current_user),
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    npi_list = [int(n) for n in npis.split(",") if n]
    email_by_npi = get_evaluator_emails(npi_list)

    events_by_email = list_calendar_events_batch(
        list(email_by_npi.values()), start, end
    )

    # A calendar that could not be loaded is null, so the app can say so instead
    # of showing that evaluator as having no openings.
    return {npi: events_by_email.get(email) for npi, email in email_by_npi.items()}


@app.post(
    "/appointments/placeholder", dependencies=[Depends(clear_calendar_cache_after)]
)
def create_placeholder_appointment(
    request: CreatePlaceholderAppointmentRequest,
    current_user: dict = Depends(get_current_user),
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    client_name = get_client_name(request.client_id)
    if client_name is None:
        raise HTTPException(status_code=404, detail="Client not found")
    client_dob = get_client_dob(request.client_id)
    client_drive_id = get_client_drive_id(request.client_id)

    evaluator_email = get_evaluator_email(request.evaluator_npi)
    if evaluator_email is None:
        raise HTTPException(status_code=404, detail="Evaluator not found")

    # request.start_time/end_time are naive business-local wall-clock values
    # (the client sends them with no UTC offset). Google Calendar wants that
    # naive value paired with an explicit timeZone (see create_placeholder_event),
    # while the DB stores true UTC instants, so localize before writing.
    start_time_business = request.start_time.replace(tzinfo=None)
    end_time_business = request.end_time.replace(tzinfo=None)
    start_time = business_to_utc(start_time_business)
    end_time = business_to_utc(end_time_business)

    title = build_placeholder_title(
        client_name,
        request.da_eval,
        request.location_key,
        get_client_asd_adhd(request.client_id),
        get_client_language_note(request.client_id),
    )
    description = build_placeholder_description(
        request.client_id, client_dob, client_drive_id, start_time_business.date()
    )
    appointment_id = f"{PLACEHOLDER_ID_PREFIX}{uuid4()}"
    calendar_event_id = create_placeholder_event(
        evaluator_email,
        title,
        start_time_business,
        end_time_business,
        description,
        client_id=request.client_id,
        reason="placeholder_created",
        appointment_id=appointment_id,
        actor=_audit_actor(current_user),
    )

    put_appointment_in_db(
        appointment_id=appointment_id,
        client_id=request.client_id,
        evaluator_npi=request.evaluator_npi,
        cpt="",
        start_time=start_time,
        end_time=end_time,
        da_eval=request.da_eval,
        location=request.location_key,
        gcal_event_id=calendar_event_id,
        gcal_event_title=title,
        placeholder=True,
    )
    clear_planned_office_events(
        evaluator_email,
        start_time_business.date(),
        actor=_audit_actor(current_user),
    )

    return {
        "id": appointment_id,
        "clientId": request.client_id,
        "evaluatorNpi": request.evaluator_npi,
        "startTime": start_time,
        "endTime": end_time,
        "daEval": request.da_eval,
        "locationKey": request.location_key,
        "calendarEventId": calendar_event_id,
        "calendarEventTitle": title,
    }


@app.post("/appointments/shadow", dependencies=[Depends(clear_calendar_cache_after)])
def create_shadow_event(
    request: CreateShadowEventRequest,
    current_user: dict = Depends(get_current_user),
):
    """Copy an appointment's calendar event onto another evaluator's calendar,
    titled "<original title> (Shadowing <evaluator>)".

    Calendar only: no appointment row, and no client ID in the description, and
    the appointment import ignores it by title (see is_shadow_title).
    """
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    calendar_id = get_evaluator_email(request.shadowing_evaluator_npi)
    source_name = get_npi_to_name_map().get(request.source_evaluator_npi)
    if calendar_id is None or source_name is None:
        raise HTTPException(status_code=404, detail="Evaluator not found")

    # Same title as the appointment's own event, plus the shadowing suffix.
    base_title = get_appointment_calendar_title(request.appointment_id) or "Appointment"

    # Naive business-local wall-clock values, as in create_placeholder_appointment.
    event_id = create_placeholder_event(
        calendar_id,
        f"{base_title} (Shadowing {source_name})",
        request.start_time.replace(tzinfo=None),
        request.end_time.replace(tzinfo=None),
        "Created from the scheduling helper.",
        reason="shadow_created",
        actor=_audit_actor(current_user),
    )
    return {"calendarEventId": event_id}


@app.delete(
    "/appointments/placeholder/{appointment_id}",
    dependencies=[Depends(clear_calendar_cache_after)],
)
def delete_placeholder_appointment(
    appointment_id: str, current_user: dict = Depends(get_current_user)
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    appointment = get_placeholder_appointment(appointment_id)
    if appointment is None:
        raise HTTPException(status_code=404, detail="Placeholder appointment not found")

    if appointment["calendarEventId"] and appointment["evaluatorEmail"]:
        delete_calendar_event(
            appointment["evaluatorEmail"],
            appointment["calendarEventId"],
            client_id=appointment["clientId"],
            reason="placeholder_deleted",
            appointment_id=appointment_id,
            actor=_audit_actor(current_user),
        )

    delete_appointment(appointment_id)
    return {"status": "ok"}


@app.post(
    "/appointments/placeholder/{appointment_id}/booked",
    dependencies=[Depends(clear_calendar_cache_after)],
)
def confirm_placeholder_booked(
    appointment_id: str, current_user: dict = Depends(get_current_user)
):
    """Staff confirmed this placeholder is solidly booked. It becomes a regular
    appointment (real calendar title, no placeholder flag) until the real one
    arrives from TA, and the client's other placeholders of the same type are
    deleted (hold events and rows)."""
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    booked = get_placeholder_appointment(appointment_id)
    if booked is None:
        raise HTTPException(status_code=404, detail="Placeholder appointment not found")

    # Book this hold first so a failure while cleaning up the others never
    # leaves it still showing as a placeholder. Take on the real title, as a
    # promoted hold does in the TA sync.
    old_title = get_appointment_calendar_title(appointment_id)
    client_name = get_client_name(booked["clientId"])
    new_title = (
        real_title_for_placeholder_event(old_title, client_name)
        if old_title and client_name
        else None
    )
    if new_title and booked["calendarEventId"] and booked["evaluatorEmail"]:
        update_gcal_event_title(
            booked["calendarEventId"],
            new_title,
            calendar_id=booked["evaluatorEmail"],
            client_id=booked["clientId"],
            reason="placeholder_booked",
            appointment_id=appointment_id,
            actor=_audit_actor(current_user),
        )
    mark_placeholder_booked(appointment_id, new_title or old_title or "")

    others = [
        p
        for p in get_client_placeholder_appointments(booked["clientId"])
        if p["id"] != appointment_id
        and p["placeholder"]
        and p["daEval"] == booked["daEval"]
    ]
    for other in others:
        if other["calendarEventId"] and other["evaluatorEmail"]:
            try:
                delete_calendar_event(
                    other["evaluatorEmail"],
                    other["calendarEventId"],
                    client_id=booked["clientId"],
                    reason="placeholder_booked",
                    appointment_id=other["id"],
                    actor=_audit_actor(current_user),
                )
            except Exception:
                logger.exception(
                    f"Could not delete calendar event {other['calendarEventId']}; "
                    f"removing placeholder {other['id']} anyway"
                )
        delete_appointment(other["id"])
    return {"status": "ok", "deleted": len(others)}


@app.patch(
    "/appointments/placeholder/{appointment_id}",
    dependencies=[Depends(clear_calendar_cache_after)],
)
def move_placeholder_appointment(
    appointment_id: str,
    request: MovePlaceholderAppointmentRequest,
    current_user: dict = Depends(get_current_user),
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    appointment = get_placeholder_appointment(appointment_id)
    if appointment is None:
        raise HTTPException(status_code=404, detail="Placeholder appointment not found")

    client_name = get_client_name(appointment["clientId"])
    if client_name is None:
        raise HTTPException(status_code=404, detail="Client not found")
    client_dob = get_client_dob(appointment["clientId"])
    client_drive_id = get_client_drive_id(appointment["clientId"])

    evaluator_email = get_evaluator_email(request.evaluator_npi)
    if evaluator_email is None:
        raise HTTPException(status_code=404, detail="Evaluator not found")

    # See create_placeholder_appointment above: request.start_time/end_time are
    # naive business-local wall-clock values that need localizing before storage.
    start_time_business = request.start_time.replace(tzinfo=None)
    end_time_business = request.end_time.replace(tzinfo=None)
    start_time = business_to_utc(start_time_business)
    end_time = business_to_utc(end_time_business)

    da_eval = request.da_eval or appointment["daEval"]
    fresh_title = build_placeholder_title(
        client_name,
        da_eval,
        request.location_key,
        get_client_asd_adhd(appointment["clientId"]),
        get_client_language_note(appointment["clientId"]),
    )
    fresh_description = build_placeholder_description(
        appointment["clientId"],
        client_dob,
        client_drive_id,
        start_time_business.date(),
    )
    # Staff may have edited the event in Google Calendar or the app. Carry
    # those edits over to the new event instead of rebuilding from scratch.
    live_event = (
        get_gcal_event(appointment["evaluatorEmail"], appointment["calendarEventId"])
        if appointment["calendarEventId"] and appointment["evaluatorEmail"]
        else None
    ) or {}
    title = merge_placeholder_title(
        live_event.get("summary"), appointment["calendarEventTitle"], fresh_title
    )
    description = merge_placeholder_description(
        live_event.get("description") if live_event else None, fresh_description
    )

    # Create the new event first and delete the old one last, so a failure or a
    # dropped connection part way through never leaves the placeholder without a
    # calendar event. Repeating the same request ends in the same state: it
    # replaces whatever event the database currently points at.
    actor = _audit_actor(current_user)
    calendar_event_id = create_placeholder_event(
        evaluator_email,
        title,
        start_time_business,
        end_time_business,
        description,
        client_id=appointment["clientId"],
        reason="placeholder_moved",
        appointment_id=appointment_id,
        actor=actor,
    )

    try:
        put_appointment_in_db(
            appointment_id=appointment_id,
            client_id=appointment["clientId"],
            evaluator_npi=request.evaluator_npi,
            cpt="",
            start_time=start_time,
            end_time=end_time,
            da_eval=da_eval,
            location=request.location_key,
            gcal_event_id=calendar_event_id,
            gcal_event_title=title,
            placeholder=True,
        )
    except Exception:
        # The move did not save, so the new event would be an orphan hold.
        delete_calendar_event(
            evaluator_email,
            calendar_event_id,
            client_id=appointment["clientId"],
            reason="placeholder_move_failed",
            appointment_id=appointment_id,
            actor=actor,
        )
        raise

    if appointment["calendarEventId"] and appointment["evaluatorEmail"]:
        try:
            delete_calendar_event(
                appointment["evaluatorEmail"],
                appointment["calendarEventId"],
                client_id=appointment["clientId"],
                reason="placeholder_moved",
                appointment_id=appointment_id,
                actor=actor,
            )
        except Exception:
            # The move is saved. Failing now would make a retry skip this old
            # event for good, so log it for manual cleanup instead.
            logger.exception(
                f"Moved placeholder {appointment_id} but could not delete old "
                f"event {appointment['calendarEventId']}"
            )
    clear_planned_office_events(
        evaluator_email,
        start_time_business.date(),
        actor=_audit_actor(current_user),
    )

    return {
        "id": appointment_id,
        "evaluatorNpi": request.evaluator_npi,
        "startTime": start_time,
        "endTime": end_time,
        "daEval": da_eval,
        "locationKey": request.location_key,
        "calendarEventId": calendar_event_id,
        "calendarEventTitle": title,
    }


@app.get("/appointments/placeholder/{appointment_id}/details")
def get_placeholder_details(
    appointment_id: str, current_user: dict = Depends(get_current_user)
):
    """Return the placeholder event's live title and description for the edit dialog."""
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    appointment = get_placeholder_appointment(appointment_id)
    if appointment is None:
        raise HTTPException(status_code=404, detail="Placeholder appointment not found")
    if not (appointment["calendarEventId"] and appointment["evaluatorEmail"]):
        raise HTTPException(status_code=409, detail="Placeholder has no calendar event")

    live_event = get_gcal_event(
        appointment["evaluatorEmail"], appointment["calendarEventId"]
    )
    if live_event is None:
        return {
            "title": appointment["calendarEventTitle"] or "",
            "description": "",
        }
    return {
        "title": live_event.get("summary") or appointment["calendarEventTitle"] or "",
        "description": live_event.get("description") or "",
    }


@app.patch(
    "/appointments/placeholder/{appointment_id}/details",
    dependencies=[Depends(clear_calendar_cache_after)],
)
def update_placeholder_details(
    appointment_id: str,
    request: UpdatePlaceholderDetailsRequest,
    current_user: dict = Depends(get_current_user),
):
    """Let the scheduler edit a placeholder event's title and/or description."""
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")
    # Without the marker the sync would treat the hold as a real appointment.
    if request.title is not None and not _is_placeholder_title(request.title):
        raise HTTPException(
            status_code=422, detail='The title must keep the "plchldr" marker'
        )

    appointment = get_placeholder_appointment(appointment_id)
    if appointment is None:
        raise HTTPException(status_code=404, detail="Placeholder appointment not found")
    if not (appointment["calendarEventId"] and appointment["evaluatorEmail"]):
        raise HTTPException(status_code=409, detail="Placeholder has no calendar event")

    # Check against the live event so a Google Calendar edit is never
    # overwritten and the generated tail of the title stays intact.
    live_event = get_gcal_event(
        appointment["evaluatorEmail"], appointment["calendarEventId"]
    )
    if live_event is None:
        raise HTTPException(status_code=502, detail="Could not read calendar event")
    live_title = live_event.get("summary") or ""
    live_description = live_event.get("description") or ""
    if (request.title is not None and request.base_title != live_title) or (
        request.description is not None and request.base_description != live_description
    ):
        raise HTTPException(
            status_code=409,
            detail="The event was changed in Google Calendar. Close and reopen to see the latest.",
        )
    if request.title is not None and placeholder_title_tail(
        request.title
    ) != placeholder_title_tail(live_title):
        raise HTTPException(
            status_code=422,
            detail="The DA/EVAL, type and office part of the title can't be edited",
        )

    updated = update_gcal_event_details(
        appointment["calendarEventId"],
        appointment["evaluatorEmail"],
        title=request.title,
        description=request.description,
        client_id=appointment["clientId"],
        appointment_id=appointment_id,
        actor=_audit_actor(current_user),
    )
    if not updated:
        raise HTTPException(status_code=502, detail="Could not update calendar event")
    if request.title is not None:
        set_appointment_calendar_title(appointment_id, request.title)
    return {"id": appointment_id, "calendarEventTitle": request.title}


@app.post(
    "/evaluators/planned-office", dependencies=[Depends(clear_calendar_cache_after)]
)
def plan_evaluator_office(
    request: PlanOfficeRequest, current_user: dict = Depends(get_current_user)
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    evaluator_email = get_evaluator_email(request.evaluator_npi)
    if evaluator_email is None:
        raise HTTPException(status_code=404, detail="Evaluator not found")

    calendar_event_id = create_all_day_event(
        evaluator_email,
        request.title,
        request.date,
        actor=_audit_actor(current_user),
    )
    return {"calendarEventId": calendar_event_id}


@app.delete(
    "/evaluators/planned-office", dependencies=[Depends(clear_calendar_cache_after)]
)
def unplan_evaluator_office(
    request: UnplanOfficeRequest, current_user: dict = Depends(get_current_user)
):
    if not has_permission(current_user["permissions"], "pages:scheduling-helper"):
        raise HTTPException(status_code=403, detail="Not authorized")

    evaluator_email = get_evaluator_email(request.evaluator_npi)
    if evaluator_email is None:
        raise HTTPException(status_code=404, detail="Evaluator not found")

    clear_planned_office_events(
        evaluator_email, request.date, actor=_audit_actor(current_user)
    )
    return {"status": "ok"}


@app.post("/clients/possible-private-pay-reasons")
def possible_private_pay_reasons(
    request: PossiblePrivatePayReasonsRequest,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
):
    client_ids = [str(client_id) for client_id in request.client_ids]
    return get_possible_private_pay_reasons(client_ids)


def _apply_confirmed_marker(title: str, confirmed: bool) -> str | None:
    """Returns `title` with the ` [CONFIRMED]` suffix added or removed to match
    `confirmed`, or None if it already matches and nothing needs to change."""
    has_marker = "[CONFIRMED]" in title
    if confirmed and not has_marker:
        return f"{title} [CONFIRMED]".strip()
    if not confirmed and has_marker:
        return title.replace(" [CONFIRMED]", "").replace("[CONFIRMED]", "").strip()
    return None


@app.post(
    "/appointments/{appointment_id}/confirm-calendar",
    dependencies=[Depends(clear_calendar_cache_after)],
)
def confirm_appointment_calendar(
    appointment_id: str,
    confirmed: bool = True,
    current_user: dict = Depends(get_current_user),
):
    """Adds or removes the `[CONFIRMED]` suffix on the linked calendar event to
    match the appointment's confirmed state (`confirmed=false` strips it)."""
    conn = get_db()
    try:
        with conn.cursor() as cursor:
            cursor.execute(
                f"SELECT calendarEventId, calendarEventTitle FROM {TABLE_APPOINTMENT} WHERE id = %s",
                (appointment_id,),
            )
            row = cursor.fetchone()
    finally:
        conn.close()

    if not row:
        raise HTTPException(status_code=404, detail="Appointment not found")

    event_id = row.get("calendarEventId")
    current_title = row.get("calendarEventTitle") or ""

    new_title = _apply_confirmed_marker(current_title, confirmed) if event_id else None
    if event_id and new_title is not None:
        try:
            update_gcal_event_title(
                event_id,
                new_title,
                reason="confirmed_marker_toggled",
                appointment_id=appointment_id,
                actor=_audit_actor(current_user),
            )
        except Exception as e:
            raise HTTPException(
                status_code=500, detail=f"Calendar update failed: {e}"
            ) from e

    return {"status": "ok"}


@app.post("/forms/select-health/{client_id}")
def download_select_health_form(
    client_id: int,
    body: SelectHealthFormRequest,
    current_user: dict = Depends(get_current_user),
):
    """Generates a filled Select Health behavioral health testing authorization PDF."""
    if not has_permission(current_user["permissions"], "clients:pa-forms"):
        raise HTTPException(status_code=403, detail="Not authorized")

    conn = get_db()
    try:
        with conn.cursor() as cursor:
            sql = f"""
                SELECT c.id, c.firstName, c.lastName, c.preferredName, c.fullName,
                       c.dob, c.referralSource,
                       p.insuranceNumber
                FROM {TABLE_CLIENT} c
                LEFT JOIN {TABLE_CLIENT_INSURANCE_POLICY} p
                    ON p.clientId = c.id
                WHERE c.id = %s
                ORDER BY p.policyType ASC, p.policyStartDate DESC
                LIMIT 1
            """
            cursor.execute(sql, (client_id,))
            row = cursor.fetchone()
    finally:
        conn.close()

    if not row:
        raise HTTPException(status_code=404, detail="Client not found")

    cpt_codes = [e.model_dump() for e in body.cpt_codes] if body.cpt_codes else None
    pdf_bytes = fill_select_health_form(row, cpt_codes=cpt_codes)

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="select-health-{client_id}.pdf"'
        },
    )


@app.get("/offices/address-lookup")
def office_address_lookup(
    q: str,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
) -> list[dict]:
    """Address candidates for the office editor to confirm."""
    if len(q.strip()) < 5:
        raise HTTPException(status_code=422, detail="Address is too short")
    try:
        return search_addresses(q.strip())
    except Exception as e:
        logger.error(f"Address lookup failed: {e}")
        raise HTTPException(status_code=502, detail="Address lookup failed") from e


class OfficeDriveTime(BaseModel):
    key: str
    pretty_name: str = Field(alias="prettyName")
    duration_minutes: float | None = Field(alias="durationMinutes")
    distance_miles: float | None = Field(alias="distanceMiles")
    # Straight-line (bird's-eye) distance, set only when Waze couldn't return
    # a drive route, so the UI has something to show besides "unavailable".
    straight_line_miles: float | None = Field(alias="straightLineMiles", default=None)

    model_config = ConfigDict(populate_by_name=True)


# A drive time fetched on demand (staff opening the Drive Times popup) is
# reused for this long before another open re-queries Waze, so repeatedly
# reopening the popup can't fan request bursts at Waze's unofficial,
# unrate-limited endpoint. The office_drive_times.py backfill keeps entries
# fresh well within this window anyway.
ON_DEMAND_FRESH = timedelta(hours=6)


@app.get("/clients/{client_id}/office-drive-times")
async def office_drive_times(
    client_id: int,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
) -> list[OfficeDriveTime]:
    """By-car drive time and distance from a client to every office.

    Serves a recent cached result when one is on hand (see ON_DEMAND_FRESH),
    otherwise queries Waze (throttled) and persists it to
    emr_office_drive_time, so opening this popup doubles as an on-demand
    refresh of the closest-office ranking without waiting on the backfill.
    """
    # pymysql blocks, so every database call below runs on a worker thread to
    # keep the event loop free for other requests while this one waits.
    conn = await asyncio.to_thread(get_db)
    try:

        def load_rows():
            with conn.cursor() as cursor:
                cursor.execute(
                    f"SELECT latitude, longitude FROM {TABLE_CLIENT} WHERE id = %s",
                    (client_id,),
                )
                client_row = cursor.fetchone()
                cursor.execute(
                    f"SELECT `key`, prettyName, latitude, longitude FROM {TABLE_OFFICE} "
                    "WHERE archived = 0"
                )
                office_rows = cursor.fetchall()
            return client_row, office_rows

        client_row, office_rows = await asyncio.to_thread(load_rows)

        if not client_row:
            raise HTTPException(status_code=404, detail="Client not found")
        if not client_row["latitude"] or not client_row["longitude"]:
            raise HTTPException(
                status_code=422, detail="Client has no coordinates on file"
            )

        start = f"{client_row['latitude']}, {client_row['longitude']}"
        cached = await asyncio.to_thread(get_cached_drive_times, conn, client_id)
        fresh_cutoff = now_utc().replace(tzinfo=None) - ON_DEMAND_FRESH
        semaphore = asyncio.Semaphore(WAZE_MAX_CONCURRENCY)

        async def resolve(office: dict) -> tuple[OfficeDriveTime, bool]:
            """The drive time for one office, and whether it was freshly fetched."""
            prior = cached.get(office["key"])
            if (
                prior
                and prior["durationMinutes"] is not None
                and prior["computedAt"] >= fresh_cutoff
            ):
                return (
                    OfficeDriveTime(
                        key=office["key"],
                        prettyName=office["prettyName"],
                        durationMinutes=float(prior["durationMinutes"]),
                        distanceMiles=float(prior["distanceMiles"]),
                    ),
                    False,
                )

            end = f"{office['latitude']}, {office['longitude']}"
            straight_line_miles = None
            async with semaphore:
                try:
                    route = await get_drive_time(start, end)
                    duration_minutes = round(route.duration, 1)
                    distance_miles = round(route.distance / KM_PER_MILE, 1)
                except Exception as e:
                    logger.warning(f"Waze route failed for office {office['key']}: {e}")
                    duration_minutes = None
                    distance_miles = None
                    straight_line_miles = round(
                        haversine_miles(
                            float(client_row["latitude"]),
                            float(client_row["longitude"]),
                            float(office["latitude"]),
                            float(office["longitude"]),
                        ),
                        1,
                    )
                await asyncio.sleep(WAZE_REQUEST_STAGGER_SECONDS)

            return (
                OfficeDriveTime(
                    key=office["key"],
                    prettyName=office["prettyName"],
                    durationMinutes=duration_minutes,
                    distanceMiles=distance_miles,
                    straightLineMiles=straight_line_miles,
                ),
                True,
            )

        resolved = await asyncio.gather(*[resolve(o) for o in office_rows])

        # Persist the freshly fetched results sequentially: pymysql connections
        # can't be shared across the concurrent resolve() coroutines above.
        for drive_time, was_fetched in resolved:
            if was_fetched:
                await asyncio.to_thread(
                    save_drive_time,
                    conn,
                    client_id,
                    drive_time.key,
                    drive_time.duration_minutes,
                    drive_time.distance_miles,
                )
    finally:
        await asyncio.to_thread(conn.close)

    return sorted(
        (drive_time for drive_time, _ in resolved),
        key=lambda r: (r.duration_minutes is None, r.duration_minutes or 0),
    )


@app.post("/questionnaires/check-pdfs")
def run_questionnaire_pdf_check(
    client_id: int | None = None,
    questionnaire_id: int | None = None,
    current_user: dict = Depends(get_current_user),  # noqa: ARG001
):
    """Look for completed questionnaires' PDFs in Drive now, instead of waiting
    for the daily cron, for one client or questionnaire when its id is given.
    Requests queue behind each other and run as one task, and wait if the daily
    cron is mid-run."""
    found, missing = check_questionnaire_pdfs(client_id, questionnaire_id)
    return {"found": found, "missing": missing}
