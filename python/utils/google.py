import os
import re
import threading
import time
from collections import deque
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from typing import NamedTuple

import pandas as pd
from dateutil import parser as dtparser
from driftwood_common import gmail
from driftwood_common.gmail import Attachment
from driftwood_common.google_auth import authenticate
from driftwood_common.google_service import build_google_service
from driftwood_common.timezone import business_to_utc, now_business
from google.oauth2.credentials import Credentials
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaInMemoryUpload
from loguru import logger

import utils.database
from utils.constants import TABLE_APPOINTMENT, TABLE_CLIENT, TABLE_EVALUATOR

# If modifying these scopes, delete the file token.json.
SCOPES = [
    "https://www.googleapis.com/auth/drive",
    "https://www.googleapis.com/auth/calendar",
    "https://www.googleapis.com/auth/gmail.modify",
]

_GOOGLE_DOC_MIME = "application/vnd.google-apps.document"
_GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder"

# Retries, with increasing waits, for timeouts, rate limits and server errors.
DRIVE_RETRIES = 3

# Client folders carry the client's ID in their name, like "Jane Doe [1234567]".
_FOLDER_CLIENT_ID_RE = re.compile(r"\[(\d+)\]")


@lru_cache(maxsize=1)
def _creds_holder() -> list[Credentials | None]:
    """One-item mutable box holding the cached credentials, if any.

    A plain module-level variable would need `global` to reassign from
    inside google_authenticate(); mutating a cached list avoids that.
    """
    return [None]


def google_authenticate():
    """Authenticate with Google using the credentials in ./auth_cache/credentials.json (obtained from Google Cloud Console) and ./auth_cache/token.json (user-specific).

    If the credentials are not valid, the user is prompted to log in (unless
    the host is headless, which raises instead). The credentials are then saved
    to ./auth_cache/token.json for the next run. Returns the authenticated
    credentials.

    Keeps the credentials object in memory across calls within a process,
    rather than re-reading token.json on every single call: refresh() updates
    the cached object (and its access token) in place, so a service object built
    from it earlier keeps working without needing to be rebuilt.
    """
    holder = _creds_holder()
    creds = authenticate(
        SCOPES,
        "./auth_cache/credentials.json",
        "auth_cache/token.json",
        creds=holder[0],
    )
    holder[0] = creds
    return creds


def get_items_in_folder(folder_id: str):
    """Get all items in the given folder."""
    files = None
    for _ in range(3):  # Try up to 3 times
        try:
            service = get_drive_service()
            files = []
            page_token = None
            while True:
                response = (
                    service.files()
                    .list(
                        q="'" + folder_id + "' in parents",
                        spaces="drive",
                        fields="nextPageToken, files(id, name, webViewLink)",
                        pageToken=page_token,
                    )
                    .execute()
                )
                files.extend(response.get("files", []))
                page_token = response.get("nextPageToken", None)
                if page_token is None:
                    break
            break
        except HttpError as err:
            logger.warning(f"An error occurred: {err}. Trying again...")
            time.sleep(1)
    if files is None:
        logger.error(
            f"Failed to retrieve items in folder {folder_id} after 3 attempts."
        )
    return files


def create_folder_in_folder(new_folder_name: str, parent_folder_id: str):
    """Create a new folder in the given parent folder."""
    try:
        service = get_drive_service()
        file_metadata = {
            "name": new_folder_name,
            "mimeType": _GOOGLE_FOLDER_MIME,
            "parents": [parent_folder_id],
        }
        service.files().create(body=file_metadata, fields="id").execute()
    except HttpError as err:
        logger.error(f"An error occurred: {err}")


def upload_file(name: str, content: bytes, mime_type: str, folder_id: str) -> str:
    """Uploads content as a new file in the given Drive folder and returns its file ID."""
    service = get_drive_service()
    media = MediaInMemoryUpload(content, mimetype=mime_type)
    created = (
        service.files()
        .create(
            body={"name": name, "parents": [folder_id]},
            media_body=media,
            fields="id",
        )
        .execute()
    )
    return created["id"]


_drive_local = threading.local()


def get_drive_service():
    """Get the Google Drive service, reusing one instance per thread. The
    underlying httplib2 connection is not thread-safe, and the API serves
    requests from a threadpool, so threads must not share a service."""
    if not hasattr(_drive_local, "service"):
        _drive_local.service = build_google_service(
            "drive", "v3", google_authenticate()
        )
    return _drive_local.service


_sheets_local = threading.local()


def get_sheets_service():
    """Get the Google Sheets service, reusing one instance per thread (see
    get_drive_service for why threads must not share one)."""
    if not hasattr(_sheets_local, "service"):
        _sheets_local.service = build_google_service(
            "sheets", "v4", google_authenticate()
        )
    return _sheets_local.service


_gmail_local = threading.local()


def get_gmail_service():
    """Get the Gmail service, reusing one instance per thread (see
    get_drive_service for why threads must not share one)."""
    if not hasattr(_gmail_local, "service"):
        _gmail_local.service = build_google_service(
            "gmail", "v1", google_authenticate()
        )
    return _gmail_local.service


_calendar_local = threading.local()


def get_calendar_service():
    """Get the Google Calendar service, reusing one instance per thread. The
    underlying httplib2 connection is not thread-safe, and the API serves
    requests from a threadpool, so threads must not share a service."""
    if not hasattr(_calendar_local, "service"):
        _calendar_local.service = build_google_service(
            "calendar", "v3", google_authenticate()
        )
    return _calendar_local.service


def get_punchlist_rows(column_names: list[str]) -> dict[str, dict[str, str]]:
    """Fetch the Punchlist sheet once and return {Client ID: {column: value}} for
    the requested columns. A column missing from the sheet is simply absent from
    each row's dict."""
    service = get_sheets_service()
    result = (
        service.spreadsheets()
        .values()
        .get(
            spreadsheetId=os.getenv("PUNCHLIST_ID"),
            range=os.getenv("PUNCHLIST_RANGE"),
        )
        .execute()
    )

    rows = result.get("values", [])
    if not rows:
        return {}

    header = rows[0]
    try:
        id_index = header.index("Client ID")
    except ValueError:
        logger.warning("Client ID column not found in Punchlist sheet")
        return {}

    col_indexes: dict[str, int] = {}
    for name in column_names:
        try:
            col_indexes[name] = header.index(name)
        except ValueError:
            logger.warning(f"{name} column not found in Punchlist sheet")

    result_map: dict[str, dict[str, str]] = {}
    for row in rows[1:]:
        if len(row) <= id_index:
            continue
        client_id = row[id_index]
        result_map[client_id] = {
            name: (row[index].strip() if len(row) > index else "")
            for name, index in col_indexes.items()
        }

    return result_map


def classify_review_color(background: dict[str, float] | None) -> str | None:
    """Classify a Sheets cell background as "red" (#ff0000), "green" (#00ff00),
    or None for any other color.

    The punch list marks a second review by cell color: red means the review is
    needed, green means it is done. The API omits a channel that is 0.
    """
    if not background:
        return None
    channels = tuple(
        round(background.get(name, 0.0) * 255) for name in ("red", "green", "blue")
    )
    if channels == (255, 0, 0):
        return "red"
    if channels == (0, 255, 0):
        return "green"
    return None


def get_punchlist_review_colors(column_name: str) -> dict[str, str | None]:
    """Fetch {Client ID: "red" | "green" | None} from a Punchlist column's cell
    background colors. Returns an empty dict when the Client ID or the requested
    column is missing from the sheet."""
    service = get_sheets_service()
    result = (
        service.spreadsheets()
        .get(
            spreadsheetId=os.getenv("PUNCHLIST_ID"),
            ranges=[os.getenv("PUNCHLIST_RANGE")],
            includeGridData=True,
            fields="sheets.data.rowData.values(formattedValue,effectiveFormat.backgroundColor)",
        )
        .execute()
    )

    try:
        grid_rows = result["sheets"][0]["data"][0].get("rowData", [])
    except (KeyError, IndexError):
        return {}
    if not grid_rows:
        return {}

    def cells(row: dict) -> list[dict]:
        return row.get("values", [])

    header = [cell.get("formattedValue", "") for cell in cells(grid_rows[0])]
    if "Client ID" not in header or column_name not in header:
        logger.warning(
            f"Client ID or {column_name} column not found in Punchlist sheet"
        )
        return {}
    id_index = header.index("Client ID")
    column_index = header.index(column_name)

    colors: dict[str, str | None] = {}
    for row in grid_rows[1:]:
        row_cells = cells(row)
        if len(row_cells) <= id_index:
            continue
        client_id = row_cells[id_index].get("formattedValue", "").strip()
        if not client_id:
            continue
        background = None
        if len(row_cells) > column_index:
            background = (
                row_cells[column_index]
                .get("effectiveFormat", {})
                .get("backgroundColor")
            )
        colors[client_id] = classify_review_color(background)
    return colors


def get_punchlist_column_map(column_name: str) -> dict[str, str]:
    """Fetch a mapping of Client ID to the given column's value from the Punchlist sheet."""
    return {
        client_id: cols[column_name]
        for client_id, cols in get_punchlist_rows([column_name]).items()
        if column_name in cols
    }


def get_punchlist_language_map() -> dict[str, str]:
    """Fetch a mapping of Client ID to Language from the Punchlist sheet."""
    return {
        client_id: value or "English"
        for client_id, value in get_punchlist_column_map("Language").items()
    }


def list_files_in_folder(
    folder_id: str, created_after: datetime | None = None
) -> list[dict]:
    """Return all non-trashed, non-folder items in a Drive folder.

    If created_after is given, only files created after that time are
    returned (compared server-side, in the Drive query)."""
    results = []
    page_token = None
    q = f"'{folder_id}' in parents and mimeType != '{_GOOGLE_FOLDER_MIME}' and trashed = false"
    if created_after is not None:
        q += f" and createdTime > '{created_after.strftime('%Y-%m-%dT%H:%M:%S')}'"
    service = get_drive_service()
    while True:
        resp = (
            service.files()
            .list(
                q=q,
                fields="nextPageToken, files(id, name, mimeType)",
                pageToken=page_token,
            )
            .execute()
        )
        results.extend(resp.get("files", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    return results


def list_files_recursive(folder_id: str) -> list[dict]:
    """Like list_files_in_folder, but also includes files in every subfolder.
    Each file gets a "path" of the subfolder names it sits in ("" at the top)."""
    service = get_drive_service()
    results: list[dict] = []
    pending = [(folder_id, "")]
    while pending:
        current, path = pending.pop()
        results.extend({**f, "path": path} for f in list_files_in_folder(current))
        subfolders = (
            service.files()
            .list(
                q=f"'{current}' in parents and mimeType = '{_GOOGLE_FOLDER_MIME}' and trashed = false",
                fields="files(id, name)",
            )
            .execute()
            .get("files", [])
        )
        pending.extend((sub["id"], f"{path}{sub['name']}/") for sub in subfolders)
    return results


def find_latest_pdf_containing(folder_id: str, phrases: list[str]) -> dict | None:
    """Return the most recently modified PDF directly inside a Drive folder
    whose text contains every phrase, or None. Matching uses
    Drive's own full-text index (which also covers scanned PDFs)."""
    text_clauses = " and ".join(f"fullText contains '\"{p}\"'" for p in phrases)
    resp = (
        get_drive_service()
        .files()
        .list(
            q=f"'{folder_id}' in parents and mimeType = 'application/pdf' and trashed = false and {text_clauses}",
            orderBy="modifiedTime desc",
            pageSize=1,
            fields="files(id, name)",
        )
        .execute()
    )
    files = resp.get("files", [])
    return files[0] if files else None


def list_subfolders(folder_id: str) -> list[dict]:
    """Return all non-trashed subfolders in a Drive folder."""
    results = []
    page_token = None
    q = f"'{folder_id}' in parents and mimeType = '{_GOOGLE_FOLDER_MIME}' and trashed = false"
    service = get_drive_service()
    while True:
        resp = (
            service.files()
            .list(
                q=q,
                fields="nextPageToken, files(id, name)",
                pageToken=page_token,
            )
            .execute()
        )
        results.extend(resp.get("files", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    return results


def check_for_subfolders(folder_id: str) -> str:
    """Return 'subfolders', 'only files', or 'empty'. Uses pageSize=1 to minimise API data."""
    service = get_drive_service()
    sf = (
        service.files()
        .list(
            q=f"'{folder_id}' in parents and mimeType = '{_GOOGLE_FOLDER_MIME}' and trashed = false",
            pageSize=1,
            fields="files(id)",
        )
        .execute()
    )
    if sf.get("files"):
        return "subfolders"

    f = (
        service.files()
        .list(
            q=f"'{folder_id}' in parents and mimeType != '{_GOOGLE_FOLDER_MIME}' and trashed = false",
            pageSize=1,
            fields="files(id)",
        )
        .execute()
    )
    return "only files" if f.get("files") else "empty"


def get_files_by_name(folder_id: str, name: str) -> list[dict]:
    resp = (
        get_drive_service()
        .files()
        .list(
            q=f"'{folder_id}' in parents and name = '{name}' and trashed = false",
            fields="files(id, name, mimeType)",
        )
        .execute()
    )
    return resp.get("files", [])


def copy_file(file_id: str, new_name: str, dest_folder_id: str) -> dict:
    return (
        get_drive_service()
        .files()
        .copy(
            fileId=file_id,
            body={"name": new_name, "parents": [dest_folder_id]},
            fields="id, name",
        )
        .execute()
    )


def move_file(file_id: str, dest_folder_id: str) -> None:
    service = get_drive_service()
    meta = service.files().get(fileId=file_id, fields="parents").execute()
    prev_parents = ",".join(meta.get("parents", []))
    service.files().update(
        fileId=file_id,
        addParents=dest_folder_id,
        removeParents=prev_parents,
        fields="id, parents",
    ).execute()


def batch_move_files(
    file_ids: list[str], dest_folder_id: str, src_folder_id: str
) -> None:
    """Move multiple files to dest_folder_id in a single HTTP batch request."""
    service = get_drive_service()
    batch = service.new_batch_http_request()
    for file_id in file_ids:
        batch.add(
            service.files().update(
                fileId=file_id,
                addParents=dest_folder_id,
                removeParents=src_folder_id,
                fields="id",
            )
        )
    batch.execute()


def get_file_by_id(file_id: str) -> dict:
    """Look up a Drive file's id/name/mimeType by id, for re-fetching a file
    already recorded elsewhere (e.g. by drive_file_id in our own database)."""
    service = get_drive_service()
    return service.files().get(fileId=file_id, fields="id, name, mimeType").execute()


def get_file_as_bytes(file: dict) -> bytes:
    """Export Google Docs as PDF; download all other file types as-is."""
    service = get_drive_service()
    if file["mimeType"] == _GOOGLE_DOC_MIME:
        return (
            service.files()
            .export(fileId=file["id"], mimeType="application/pdf")
            .execute()
        )
    return service.files().get_media(fileId=file["id"]).execute()


def download_start(file_id: str, max_bytes: int) -> bytes:
    """Download only the first max_bytes of a Drive file."""
    request = get_drive_service().files().get_media(fileId=file_id)
    request.headers["Range"] = f"bytes=0-{max_bytes - 1}"
    return request.execute()


def update_file_content(file_id: str, content: bytes, mime_type: str) -> None:
    """Replace a Drive file's content in place, keeping its file id/link."""
    service = get_drive_service()
    media = MediaInMemoryUpload(content, mimetype=mime_type)
    service.files().update(fileId=file_id, media_body=media).execute()


class FolderFiling(NamedTuple):
    """Why a client's Drive folder is where it is, saved on the folder itself.

    Stored in the folder's private `appProperties`, which only this app can see.
    """

    appointment_id: str
    # The parent folder it was in before being filed for the appointment.
    origin_id: str | None
    # The parent folder it was filed into.
    placed_id: str | None


class DriveFolder(NamedTuple):
    id: str
    name: str
    parent_id: str | None
    filing: FolderFiling | None


_FOLDER_FIELDS = "name, parents, appProperties"


def _parse_drive_folder(folder_id: str, meta: dict) -> DriveFolder:
    properties = meta.get("appProperties", {})
    appointment_id = properties.get("filedAppointmentId")
    filing = None
    if appointment_id:
        filing = FolderFiling(
            appointment_id,
            properties.get("filedOriginId"),
            properties.get("filedPlacedId"),
        )
    parents = meta.get("parents", [])
    return DriveFolder(folder_id, meta["name"], parents[0] if parents else None, filing)


def get_drive_folder(folder_id: str) -> DriveFolder:
    """Read a folder's current state from Drive."""
    service = get_drive_service()
    meta = service.files().get(fileId=folder_id, fields=_FOLDER_FIELDS).execute()
    return _parse_drive_folder(folder_id, meta)


def get_drive_folders(folder_ids: list[str]) -> dict[str, DriveFolder]:
    """Read the current state of several Drive folders, keyed by ID.

    IDs that can't be read are logged and left out of the result.
    """
    folders: dict[str, DriveFolder] = {}

    def callback(request_id, response, exception):
        if exception:
            logger.warning(f"Could not read Drive folder {request_id}: {exception}")
        else:
            folders[request_id] = _parse_drive_folder(request_id, response)

    service = get_drive_service()
    unique_ids = list(dict.fromkeys(folder_ids))
    # Drive accepts at most 100 calls per batch request.
    for start in range(0, len(unique_ids), 100):
        batch = service.new_batch_http_request(callback=callback)
        for folder_id in unique_ids[start : start + 100]:
            batch.add(
                service.files().get(fileId=folder_id, fields=_FOLDER_FIELDS),
                request_id=folder_id,
            )
        batch.execute()
    return folders


def file_drive_folder(
    folder: DriveFolder,
    name: str,
    parent_id: str | None,
    filing: FolderFiling | None,
) -> None:
    """Set a folder's name, parent folder and filing record in a single request, so
    the record always matches where the folder is. A filing of None erases it."""
    params: dict = {}
    if parent_id and parent_id != folder.parent_id:
        params["addParents"] = parent_id
        if folder.parent_id:
            params["removeParents"] = folder.parent_id
    # Drive deletes a property whose value is null.
    properties = {
        "filedAppointmentId": filing.appointment_id if filing else None,
        "filedOriginId": filing.origin_id if filing else None,
        "filedPlacedId": filing.placed_id if filing else None,
    }
    get_drive_service().files().update(
        fileId=folder.id,
        body={"name": name, "appProperties": properties},
        fields="id",
        **params,
    ).execute()


def rename_drive_folder(folder_id: str, new_name: str) -> None:
    """Rename a Drive folder (e.g. a client folder)."""
    service = get_drive_service()
    service.files().update(fileId=folder_id, body={"name": new_name}).execute()


def normalize_name_tokens(name: str):
    """Converts 'John Smith-Doe' to a set: {'john', 'smith', 'doe'}. Removes punctuation, double spaces, and lowercases."""
    if not name:
        return set()
    clean_name = re.sub(r"[^\w\s]", " ", name).lower()
    return set(clean_name.split())


def levenshtein(a: str, b: str) -> int:
    """Edit distance between two strings."""
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    previous_row = list(range(len(b) + 1))
    for i, char_a in enumerate(a, start=1):
        current_row = [i]
        for j, char_b in enumerate(b, start=1):
            insert_cost = current_row[j - 1] + 1
            delete_cost = previous_row[j] + 1
            replace_cost = previous_row[j - 1] + (char_a != char_b)
            current_row.append(min(insert_cost, delete_cost, replace_cost))
        previous_row = current_row
    return previous_row[-1]


def client_match_confidence(client_tokens: set[str], name_tokens: set[str]):
    """Returns a 0-1 confidence score if every token in client_tokens matches
    a token in name_tokens exactly or within a small typo tolerance
    (Levenshtein distance), else None. Short tokens get less tolerance so
    e.g. 'Al' won't loosely match 'Ed'."""
    if not client_tokens or not name_tokens:
        return None
    total_distance = 0
    for client_token in client_tokens:
        if client_token in name_tokens:
            continue
        best_distance = min(
            levenshtein(client_token, name_token) for name_token in name_tokens
        )
        max_allowed = 1 if len(client_token) <= 4 else 2
        if best_distance > max_allowed:
            return None
        total_distance += best_distance
    if total_distance == 0:
        return 1.0
    return max(0.6, 1.0 - 0.15 * total_distance)


def build_client_lookup(df_clients: pd.DataFrame):
    """Pre-processes clients into a list of dicts for faster matching. Structure: [{'id': 1, 'tokens': {'john', 'smith'}}, ...]."""
    client_lookup = []
    for _, row in df_clients.iterrows():
        tokens = normalize_name_tokens(f"{row['FIRSTNAME']} {row['LASTNAME']}")
        client_data = {
            "id": row["CLIENT_ID"],
            "tokens": tokens,
            "original_first": row["FIRSTNAME"],
            "original_last": row["LASTNAME"],
        }
        client_lookup.append(client_data)

        if row["PREFERRED_NAME"]:
            pref_tokens = normalize_name_tokens(
                f"{row['PREFERRED_NAME']} {row['LASTNAME']}"
            )
            if pref_tokens != tokens:
                client_lookup.append(
                    {
                        "id": row["CLIENT_ID"],
                        "tokens": pref_tokens,
                        "original_first": row["PREFERRED_NAME"],
                        "original_last": row["LASTNAME"],
                    }
                )
    return client_lookup


def find_folders_by_client_id(service) -> dict[str, list[dict]]:
    """Find every folder with a client ID in its name, grouped by that ID.

    Each folder is a dict with its `id`, `name` and `url`.
    """
    folders_by_client_id: dict[str, list[dict]] = {}
    page_token = None
    while True:
        response = (
            service.files()
            .list(
                q=(
                    f"mimeType = '{_GOOGLE_FOLDER_MIME}' and "
                    "name contains '[' and trashed = false"
                ),
                pageSize=1000,
                pageToken=page_token,
                fields="nextPageToken, files(id, name, webViewLink)",
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute(num_retries=DRIVE_RETRIES)
        )
        for file in response.get("files", []):
            match = _FOLDER_CLIENT_ID_RE.search(file.get("name") or "")
            if match and file.get("id"):
                folders_by_client_id.setdefault(match.group(1), []).append(
                    {
                        "id": file["id"],
                        "name": file["name"],
                        "url": file.get("webViewLink"),
                    }
                )
        page_token = response.get("nextPageToken")
        if not page_token:
            return folders_by_client_id


def _relink_tagged_folders(service, df_clients: pd.DataFrame, db_connection) -> set:
    """Link clients with no Drive ID to the folder already named with their client ID.

    The name scan skips folders that have an ID in their name, so this is what
    restores a link that is missing from the database. Clients with several such
    folders are left for staff, who see them under Duplicate Drive Folders.
    Returns the IDs of the clients it linked.
    """
    folders_by_client_id = find_folders_by_client_id(service)
    linked_drive_ids = set(df_clients["DRIVE_ID"].dropna())
    relinked = set()

    for client_id in df_clients.loc[df_clients["DRIVE_ID"].isna(), "CLIENT_ID"]:
        folders = folders_by_client_id.get(str(client_id), [])
        if not folders:
            continue
        if len(folders) > 1:
            logger.warning(
                f"Client {client_id} has {len(folders)} folders with their ID, not linking"
            )
            continue
        drive_id = folders[0]["id"]
        if drive_id in linked_drive_ids:
            logger.warning(
                f"Folder {drive_id} is named for client {client_id} but linked to another client"
            )
            continue
        with db_connection.cursor() as cursor:
            cursor.execute(
                f"UPDATE {TABLE_CLIENT} SET driveId = %s "
                "WHERE id = %s AND driveId IS NULL",
                (drive_id, client_id),
            )
        db_connection.commit()
        relinked.add(client_id)

    logger.info(f"Relinked {len(relinked)} client(s) to folders named with their ID")
    return relinked


def _process_folders_queued(service, start_folder_id, client_lookup, db_connection):
    """Iterative Breadth-First Search using a Queue."""
    folder_queue = deque([start_folder_id])

    while folder_queue:
        current_folder_id = folder_queue.popleft()

        query = (
            f"'{current_folder_id}' in parents and "
            f"mimeType = 'application/vnd.google-apps.folder' and "
            f"trashed = false"
        )

        page_token = None
        while True:
            try:
                response = (
                    service.files()
                    .list(
                        q=query,
                        spaces="drive",
                        fields="nextPageToken, files(id, name)",
                        pageToken=page_token,
                        pageSize=1000,
                    )
                    .execute(num_retries=DRIVE_RETRIES)
                )
            except (HttpError, OSError) as err:
                logger.error(f"Skipping folder {current_folder_id}: {err}")
                break

            files = response.get("files", [])

            for file in files:
                folder_name = file["name"]
                drive_id = file["id"]

                # Add subfolder to queue to process later (BFS)
                # Check for brackets to avoid re-renaming, but
                # add it to the queue regardless to find sub-sub-folders.
                folder_queue.append(drive_id)

                if "[" in folder_name and "]" in folder_name:
                    continue

                folder_tokens = normalize_name_tokens(folder_name)
                matches = [
                    client
                    for client in client_lookup
                    if client["tokens"].issubset(folder_tokens)
                ]

                # Deduplicate by ID
                unique_matches = {m["id"]: m for m in matches}.values()

                if len(unique_matches) == 1:
                    match = next(iter(unique_matches))
                    new_name = f"{folder_name} [{match['id']}]"

                    logger.debug(
                        f"MATCH: {folder_name} ({drive_id}) -> {match['original_first']} {match['original_last']}"
                    )

                    try:
                        # Update DB
                        with db_connection.cursor() as cursor:
                            sql = (
                                f"UPDATE {TABLE_CLIENT} SET driveId = %s WHERE id = %s"
                            )
                            cursor.execute(sql, (drive_id, match["id"]))
                        db_connection.commit()

                        # Rename Drive Folder
                        service.files().update(
                            fileId=drive_id, body={"name": new_name}
                        ).execute()
                    except Exception as e:
                        logger.error(f"Error updating {folder_name}: {e}")

                elif len(unique_matches) > 1:
                    ids = [m["id"] for m in unique_matches]
                    logger.warning(f"AMBIGUOUS: '{folder_name}' matches IDs: {ids}")

            page_token = response.get("nextPageToken", None)
            if page_token is None:
                break


def add_client_ids_to_drive():
    """Add client IDs to Drive folder names, and add Drive IDs to DB."""
    logger.debug("Starting Drive Sync...")

    service = get_drive_service()
    db_connection = utils.database.get_db()
    base_folder_id = os.getenv("BASE_FOLDER_ID")

    if base_folder_id is None:
        logger.error("BASE_FOLDER_ID is not set")
        return

    logger.debug("Building client lookup index...")
    df_clients = utils.database.get_all_clients()

    relinked = set()
    try:
        relinked = _relink_tagged_folders(service, df_clients, db_connection)
    except Exception as e:
        logger.error(f"Failed to relink folders named with a client ID: {e}")

    df_clients = df_clients[
        df_clients["DRIVE_ID"].isna() & ~df_clients["CLIENT_ID"].isin(relinked)
    ]

    client_lookup = build_client_lookup(df_clients)

    logger.debug("Scanning folders...")
    _process_folders_queued(service, base_folder_id, client_lookup, db_connection)

    logger.debug("Finished.")


def _compute_age(dob: datetime) -> int:
    """Compute age in years as of today from a date of birth."""
    today = now_business().date()
    dob_date = dob.date() if isinstance(dob, datetime) else dob
    return (
        today.year
        - dob_date.year
        - ((today.month, today.day) < (dob_date.month, dob_date.day))
    )


def _find_client_info_file(service, folder_id: str) -> dict | None:
    """Find an existing '0 - ... .txt' info file in the given folder, if any."""
    page_token = None
    while True:
        response = (
            service.files()
            .list(
                q=f"'{folder_id}' in parents and name contains '0 - ' and trashed = false",
                spaces="drive",
                fields="nextPageToken, files(id, name)",
                pageToken=page_token,
            )
            .execute()
        )
        for file in response.get("files", []):
            if file["name"].lower().endswith(".txt"):
                return file
        page_token = response.get("nextPageToken")
        if not page_token:
            return None


def _patch_info_lines(content: str, updates: dict[str, str]) -> str:
    """Overwrite lines matching known '<Prefix> ...' patterns, appending any that are missing.

    Preserves any other lines in the file (e.g. manually added staff notes) untouched.
    """
    lines = content.splitlines()
    remaining = dict(updates)

    for i, line in enumerate(lines):
        for prefix, value in list(remaining.items()):
            if line.startswith(f"{prefix} "):
                lines[i] = f"{prefix} {value}"
                del remaining[prefix]
                break

    for prefix, value in remaining.items():
        lines.append(f"{prefix} {value}")

    return "\n".join(lines)


def sync_client_info_files(
    start_date: date | None = None, end_date: date | None = None
):
    """For each client with an appointment in [start_date, end_date] (inclusive, business
    calendar days), create or update their '0 - {name} info.txt' file in their Drive folder
    with Name, DOB, Age, Date, Evaluator, and evaluation Type (ASD, ADHD, etc.) when set.

    Defaults to tomorrow only when no dates are given.

    If the file already exists, only the known field lines are overwritten in place; any
    other content in the file (e.g. manually added notes) is left untouched.
    """
    logger.debug("Syncing client info files...")

    service = get_drive_service()

    # Business calendar days, not UTC's, since a.startTime is a true UTC instant
    # that can land on a different UTC calendar date than the business day it represents.
    if start_date is None:
        start_date = (now_business() + timedelta(days=1)).date()
    if end_date is None:
        end_date = start_date

    range_start = business_to_utc(
        datetime.combine(start_date, datetime.min.time())
    ).replace(tzinfo=None)
    range_end = business_to_utc(
        datetime.combine(end_date + timedelta(days=1), datetime.min.time())
    ).replace(tzinfo=None)

    with utils.database.db_session() as connection, connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT c.driveId, c.fullName, c.dob, a.startTime, a.asdAdhd, e.providerName
            FROM {TABLE_APPOINTMENT} a
            JOIN {TABLE_CLIENT} c ON a.clientId = c.id
            JOIN {TABLE_EVALUATOR} e ON a.evaluatorNpi = e.npi
            WHERE a.startTime >= %s AND a.startTime < %s
                AND a.cancelled = 0
                AND a.rescheduled = 0
                AND a.placeholder = 0
                AND c.driveId IS NOT NULL
                AND c.driveId != 'N/A'
            ORDER BY a.startTime
            """,
            (range_start, range_end),
        )
        rows = cursor.fetchall()

    # Multiple appointments in range for the same client: use the earliest.
    seen_drive_ids = set()
    appointments = []
    for row in rows:
        if row["driveId"] in seen_drive_ids:
            continue
        seen_drive_ids.add(row["driveId"])
        appointments.append(row)

    logger.info(f"Found {len(appointments)} client(s) with an appointment in range.")

    for row in appointments:
        try:
            _sync_client_info_file(service, row)
        except HttpError as err:
            logger.error(f"Failed to sync info file for {row['fullName']}: {err}")

    logger.debug("Finished syncing client info files.")


def _sync_client_info_file(service, row: dict):
    folder_id = row["driveId"]
    name = row["fullName"]

    field_values = {
        "DOB": row["dob"].strftime("%m/%d/%Y"),
        "Age": str(_compute_age(row["dob"])),
        "Date": row["startTime"].strftime("%m/%d/%Y"),
        "Evaluator": row["providerName"],
    }

    if row.get("asdAdhd"):
        field_values["Type"] = row["asdAdhd"]

    if "Beth" in row["providerName"]:
        field_values["*"] = "Include Beth's notes on the ADOS and ADI"

    existing_file = _find_client_info_file(service, folder_id)

    if existing_file is None:
        content = (
            name
            + "\n"
            + "\n".join(f"{prefix} {value}" for prefix, value in field_values.items())
        )
        media = MediaInMemoryUpload(content.encode(), mimetype="text/plain")
        service.files().create(
            body={"name": f"0 - {name} info.txt", "parents": [folder_id]},
            media_body=media,
        ).execute()
        logger.info(f"Created info file for {name}")
        return

    current_content = service.files().get_media(fileId=existing_file["id"]).execute()
    if isinstance(current_content, bytes):
        current_content = current_content.decode("utf-8", errors="replace")

    # First line is always the client's name.
    lines = current_content.splitlines()
    if lines:
        lines[0] = name
    else:
        lines = [name]
    updated_content = _patch_info_lines("\n".join(lines), field_values)

    media = MediaInMemoryUpload(updated_content.encode(), mimetype="text/plain")
    service.files().update(fileId=existing_file["id"], media_body=media).execute()
    logger.info(f"Updated info file for {name}")


def send_gmail(
    message_text: str,
    subject: str,
    to_addr: str,
    from_addr: str,
    cc_addr: str | None = None,
    html: str | None = None,
    attachments: Sequence[Attachment] | None = None,
):
    """Send an email using the Gmail API.

    Returns Gmail's response, or None if the API rejected the request.
    """
    try:
        return gmail.send_email(
            get_gmail_service(),
            message_text,
            subject,
            to_addr,
            from_addr,
            cc_addr=cc_addr,
            html=html,
            attachments=attachments,
        )
    except HttpError as error:
        logger.exception(error)
        return None


def list_gmail_messages(
    query: str | None = None,
    label_ids: Sequence[str] | None = None,
    max_results: int = 50,
) -> list[dict]:
    """List Gmail message ids matching a search query (Gmail search syntax, e.g. "from:x@y.com is:unread").

    Paginates until max_results is reached. Returns the raw {"id", "threadId"} stubs;
    use get_gmail_message() to fetch the full content of a message. Returns an
    empty list if the API rejected the request.
    """
    try:
        return gmail.list_message_stubs(
            get_gmail_service(), query, label_ids, max_results
        )
    except HttpError as error:
        logger.exception(error)
        return []


def get_gmail_message(message_id: str) -> dict:
    """Fetch and parse a single Gmail message by id.

    Returns a dict with subject, from, to, date, snippet, body_text, and body_html.
    """
    return gmail.get_message(get_gmail_service(), message_id)


def mark_gmail_message_read(message_id: str) -> None:
    """Remove the UNREAD label from a Gmail message."""
    gmail.mark_read(get_gmail_service(), message_id)


def _patch_gcal_event(event_id: str, calendar_id: str | None, patch_fn) -> bool:
    """Find a calendar event by ID and apply a patch built by patch_fn(event) -> body dict.

    Scans all calendars unless calendar_id is provided. Returns True if patched.
    """
    service = get_calendar_service()

    if calendar_id:
        calendars = [{"id": calendar_id}]
    else:
        calendars = service.calendarList().list().execute().get("items", [])

    for calendar in calendars:
        cal_id = calendar["id"]
        try:
            event = service.events().get(calendarId=cal_id, eventId=event_id).execute()
        except HttpError as e:
            if e.resp.status not in (403, 404):
                logger.error(
                    f"Error fetching event {event_id} from calendar {cal_id}: {e}"
                )
            continue

        try:
            service.events().patch(
                calendarId=cal_id,
                eventId=event_id,
                body=patch_fn(event),
            ).execute()
        except HttpError as e:
            logger.warning(
                f"Could not patch event {event_id} on calendar {cal_id}: {e}"
            )
            return False

        return True

    return False


def _audit_gcal_change(
    action: str,
    client_id: int | None,
    detail: dict,
    actor: tuple[str, str] | None = None,
) -> None:
    """Write an audit entry for a calendar change. A failure here is logged and
    never undoes or blocks the calendar change it describes."""
    try:
        utils.database.record_gcal_event_change(action, client_id, detail, actor)
    except Exception:
        logger.exception(f"Failed to write audit log for action={action}")


def update_gcal_event_title(
    event_id: str,
    new_title: str,
    calendar_id: str | None = None,
    *,
    client_id: int | None = None,
    reason: str | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> bool:
    """Find a Google Calendar event by ID and update its title. Returns True if updated.

    client_id, reason, and appointment_id only add context to the audit entry.
    actor is the (user id, email) behind the change; omitted means a system job.
    """
    old_title: list[str | None] = []

    def patch_fn(event):
        old_title.append(event.get("summary"))
        return {"summary": new_title}

    patched = _patch_gcal_event(event_id, calendar_id, patch_fn)
    if patched:
        logger.info(f"Updated calendar event {event_id} title to: {new_title}")
        _audit_gcal_change(
            "python.gcal.event_title_updated",
            client_id,
            {
                "calendarEventId": event_id,
                "calendarId": calendar_id,
                "oldTitle": old_title[0],
                "newTitle": new_title,
                "reason": reason,
                "appointmentId": appointment_id,
            },
            actor,
        )
    else:
        logger.warning(f"Calendar event {event_id} not found in any calendar")
    return patched


def get_gcal_event(calendar_id: str, event_id: str) -> dict | None:
    """Fetch one calendar event, or None if it is gone or can't be read."""
    try:
        return (
            get_calendar_service()
            .events()
            .get(calendarId=calendar_id, eventId=event_id)
            .execute()
        )
    except HttpError as e:
        logger.warning(f"Could not read event {event_id} on {calendar_id}: {e}")
        return None


def update_gcal_event_details(
    event_id: str,
    calendar_id: str,
    *,
    title: str | None = None,
    description: str | None = None,
    client_id: int | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> bool:
    """Set a calendar event's title and/or description (None leaves a field
    alone). Returns True if updated."""
    body = {
        key: value
        for key, value in (("summary", title), ("description", description))
        if value is not None
    }
    patched = _patch_gcal_event(event_id, calendar_id, lambda _event: body)
    if patched:
        _audit_gcal_change(
            "python.gcal.event_details_updated",
            client_id,
            {
                "calendarEventId": event_id,
                "calendarId": calendar_id,
                "newTitle": title,
                "descriptionChanged": description is not None,
                "appointmentId": appointment_id,
            },
            actor,
        )
    return patched


def append_gcal_event_description(
    event_id: str,
    text: str,
    calendar_id: str | None = None,
    *,
    client_id: int | None = None,
    reason: str | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> bool:
    """Append text to a Google Calendar event's description. Returns True if updated.

    client_id, reason, appointment_id, and actor only add context to the audit entry.
    """

    def patch_fn(event):
        current = event.get("description") or ""
        return {"description": current + "\n\n" + text}

    patched = _patch_gcal_event(event_id, calendar_id, patch_fn)
    if patched:
        logger.info(f"Appended to calendar event {event_id} description.")
        _audit_gcal_change(
            "python.gcal.event_description_updated",
            client_id,
            {
                "calendarEventId": event_id,
                "calendarId": calendar_id,
                "change": "appended",
                "appendedText": text,
                "reason": reason,
                "appointmentId": appointment_id,
            },
            actor,
        )
    else:
        logger.warning(f"Calendar event {event_id} not found in any calendar")
    return patched


def drive_folder_link(drive_id: str) -> str:
    """Builds the Google Drive folder URL for a client's drive ID."""
    return f"https://drive.google.com/drive/folders/{drive_id}"


def _insert_drive_link_into_description(description: str, drive_id: str) -> str:
    """Insert a Drive link line right after the client info header and before
    any blank-line-separated block (e.g. appointment reminder reply notes
    appended by append_gcal_event_description)."""
    line = f"Drive: {drive_folder_link(drive_id)}"
    if "\n\n" in description:
        head, _, tail = description.partition("\n\n")
        return f"{head}\n{line}\n\n{tail}"
    if description:
        return f"{description}\n{line}"
    return line


def set_gcal_event_drive_link(
    event_id: str,
    drive_id: str,
    calendar_id: str | None = None,
    *,
    client_id: int | None = None,
    reason: str | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> bool:
    """Insert the client's Drive folder link into a Google Calendar event's
    description, after the client info header and before any reminder reply
    notes. Returns True if updated.

    client_id, reason, appointment_id, and actor only add context to the audit entry.
    """

    def patch_fn(event):
        current = event.get("description") or ""
        return {"description": _insert_drive_link_into_description(current, drive_id)}

    patched = _patch_gcal_event(event_id, calendar_id, patch_fn)
    if patched:
        logger.info(f"Inserted Drive link into calendar event {event_id} description.")
        _audit_gcal_change(
            "python.gcal.event_description_updated",
            client_id,
            {
                "calendarEventId": event_id,
                "calendarId": calendar_id,
                "change": "drive_link_inserted",
                "driveId": drive_id,
                "reason": reason,
                "appointmentId": appointment_id,
            },
            actor,
        )
    else:
        logger.warning(f"Calendar event {event_id} not found in any calendar")
    return patched


def find_gcal_event_by_client_and_time(
    client_id: int, start_time: datetime
) -> dict | None:
    """Search all calendars for an event matching client_id + start_time (±5 min).

    Returns {"event_id", "calendar_id", "title"} or None if not found.
    Used as a fallback when the stored event ID is stale (e.g. event moved calendars).
    start_time is a true UTC instant (emr_appointment.startTime), compared
    directly against Google's tz-aware event times, no fuzzy-zone matching
    needed.
    """
    start_time_utc = (
        start_time.replace(tzinfo=UTC)
        if start_time.tzinfo is None
        else start_time.astimezone(UTC)
    )

    logger.info(
        f"Searching all calendars for client {client_id} near "
        f"{start_time_utc.isoformat()} (±5 min match)"
    )

    service = get_calendar_service()

    window_start = (start_time_utc - timedelta(hours=1)).isoformat()
    window_end = (start_time_utc + timedelta(hours=1)).isoformat()

    for calendar in service.calendarList().list().execute().get("items", []):
        calendar_id = calendar["id"]
        all_events: list = []
        page_token = None

        try:
            while True:
                page = (
                    service.events()
                    .list(
                        calendarId=calendar_id,
                        timeMin=window_start,
                        timeMax=window_end,
                        singleEvents=True,
                        orderBy="startTime",
                        pageToken=page_token,
                    )
                    .execute()
                )
                all_events.extend(page.get("items", []))
                page_token = page.get("nextPageToken")
                if not page_token:
                    break
        except HttpError:
            continue

        logger.debug(f"  {calendar_id}: {len(all_events)} event(s) in window")

        for event in all_events:
            description = event.get("description", "")
            if str(client_id) not in description:
                continue

            event_start_raw = event["start"].get("dateTime", event["start"].get("date"))
            if not event_start_raw:
                continue

            event_dt = dtparser.parse(event_start_raw)
            if event_dt.tzinfo is None:
                # All-day event date, no time-of-day to compare against an
                # appointment instant.
                continue
            event_dt_utc = event_dt.astimezone(UTC)

            time_diff = abs((event_dt_utc - start_time_utc).total_seconds())
            logger.debug(
                f"    Client {client_id} in description of '{event.get('summary', '')}' "
                f"on {calendar_id} — event {event_dt_utc.isoformat()}, "
                f"diff {int(time_diff)}s"
            )

            if time_diff > 300:
                logger.warning(
                    f"    Skipping: time diff {int(time_diff)}s exceeds 5 min tolerance"
                )
                continue

            found = {
                "event_id": event["id"],
                "calendar_id": calendar_id,
                "title": event.get("summary", ""),
            }
            logger.info(
                f"Found event for client {client_id}: {found['event_id']!r} "
                f"on {calendar_id} ({found['title']!r})"
            )
            return found

    logger.warning(
        f"No calendar event found for client {client_id} near "
        f"{start_time_utc.isoformat()}"
    )
    return None


# Calendar events per (calendar, time range), kept briefly so the scheduling
# helper's repeated availability requests don't each hit Google. Cleared
# whenever this API changes a calendar, so its own edits show up immediately.
CALENDAR_EVENTS_CACHE_SECONDS = 30
CALENDAR_FETCH_WORKERS = 8
# The whole batch returns by this deadline, so one slow calendar can't stall
# the scheduling helper. Stays under the app's 20 second availability timeout
# (getAvailability in src/server/api/routers/scheduling/schedulingHelper.ts).
CALENDAR_FETCH_DEADLINE_SECONDS = 15
_calendar_events_cache: dict[tuple[str, str, str], tuple[float, list[dict]]] = {}
_calendar_events_cache_lock = threading.Lock()


def clear_calendar_events_cache() -> None:
    with _calendar_events_cache_lock:
        _calendar_events_cache.clear()


def _list_calendar_events(
    creds, calendar_id: str, time_min_str: str, time_max_str: str
) -> list[dict] | None:
    """All events for one calendar, or None if Google refused the request.

    Builds its own service because the underlying httplib2 connection is not
    thread-safe, and this runs on a worker thread.
    """
    service = build_google_service(
        "calendar", "v3", creds, timeout=CALENDAR_FETCH_DEADLINE_SECONDS
    )
    events: list[dict] = []
    page_token = None
    try:
        while True:
            page = (
                service.events()
                .list(
                    calendarId=calendar_id,
                    timeMin=time_min_str,
                    timeMax=time_max_str,
                    singleEvents=True,
                    orderBy="startTime",
                    pageToken=page_token,
                )
                .execute()
            )
            events.extend(page.get("items", []))
            page_token = page.get("nextPageToken")
            if not page_token:
                return events
    except HttpError as e:
        logger.warning(f"Could not list events for calendar {calendar_id}: {e}")
        return None


def list_calendar_events_batch(
    calendar_ids: list[str], time_min: datetime, time_max: datetime
) -> dict[str, list[dict] | None]:
    """Fetch events (expanded recurrences) for each given calendar id in a time range.

    Returns {calendar_id: [event, ...]}. A calendar that errors out (e.g. no access)
    or misses CALENDAR_FETCH_DEADLINE_SECONDS maps to None rather than raising, so
    callers can tell "could not load" from "no events". Calendars are fetched in parallel, and successful results are
    cached for CALENDAR_EVENTS_CACHE_SECONDS.
    """
    time_min_str = time_min.isoformat() + ("Z" if time_min.tzinfo is None else "")
    time_max_str = time_max.isoformat() + ("Z" if time_max.tzinfo is None else "")

    now = time.monotonic()
    results: dict[str, list[dict] | None] = {}
    missing: list[str] = []
    with _calendar_events_cache_lock:
        for calendar_id in calendar_ids:
            cached = _calendar_events_cache.get(
                (calendar_id, time_min_str, time_max_str)
            )
            if cached and now - cached[0] < CALENDAR_EVENTS_CACHE_SECONDS:
                results[calendar_id] = cached[1]
            else:
                missing.append(calendar_id)

    if missing:
        creds = google_authenticate()
        pool = ThreadPoolExecutor(max_workers=CALENDAR_FETCH_WORKERS)
        futures = {
            calendar_id: pool.submit(
                _list_calendar_events, creds, calendar_id, time_min_str, time_max_str
            )
            for calendar_id in missing
        }
        wait(futures.values(), timeout=CALENDAR_FETCH_DEADLINE_SECONDS)
        # Don't wait on stragglers: their own request timeout ends them.
        pool.shutdown(wait=False, cancel_futures=True)

        for calendar_id, future in futures.items():
            if not future.done() or future.cancelled():
                logger.warning(
                    f"Calendar {calendar_id} missed the "
                    f"{CALENDAR_FETCH_DEADLINE_SECONDS}s fetch deadline"
                )
                results[calendar_id] = None
                continue
            if error := future.exception():
                logger.warning(f"Could not fetch calendar {calendar_id}: {error}")
                results[calendar_id] = None
                continue
            events = future.result()
            results[calendar_id] = events
            if events is not None:
                with _calendar_events_cache_lock:
                    _calendar_events_cache[
                        (calendar_id, time_min_str, time_max_str)
                    ] = (time.monotonic(), events)

    return results


def create_placeholder_event(
    calendar_id: str,
    title: str,
    start: datetime,
    end: datetime,
    description: str,
    *,
    client_id: int | None = None,
    reason: str | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> str:
    """Insert a placeholder hold event on an evaluator's calendar. Returns the event id.

    start/end are treated as naive America/New_York wall-clock times, matching how
    appointment times are stored in the database (see put_appointment_in_db).
    client_id, reason, appointment_id, and actor only add context to the audit entry.
    """
    creds = google_authenticate()
    service = build_google_service("calendar", "v3", creds)

    naive_start = start.replace(tzinfo=None) if start.tzinfo else start
    naive_end = end.replace(tzinfo=None) if end.tzinfo else end

    event = (
        service.events()
        .insert(
            calendarId=calendar_id,
            body={
                "summary": title,
                "description": description,
                "start": {
                    "dateTime": naive_start.isoformat(),
                    "timeZone": "America/New_York",
                },
                "end": {
                    "dateTime": naive_end.isoformat(),
                    "timeZone": "America/New_York",
                },
            },
        )
        .execute()
    )
    logger.info(f"Created placeholder event {event['id']} on calendar {calendar_id}")
    _audit_gcal_change(
        "python.gcal.event_created",
        client_id,
        {
            "calendarEventId": event["id"],
            "calendarId": calendar_id,
            "title": title,
            "start": naive_start.isoformat(),
            "end": naive_end.isoformat(),
            "reason": reason,
            "appointmentId": appointment_id,
        },
        actor,
    )
    return event["id"]


def delete_calendar_event(
    calendar_id: str,
    event_id: str,
    *,
    client_id: int | None = None,
    reason: str | None = None,
    appointment_id: str | None = None,
    actor: tuple[str, str] | None = None,
) -> None:
    """Delete a calendar event and record it in the audit log with the event's
    title and start. Used to clean up placeholder holds and planned-office markers.

    client_id, reason, and appointment_id only add context to the audit entry.
    actor is the (user id, email) behind the change; omitted means a system job.
    """
    creds = google_authenticate()
    service = build_google_service("calendar", "v3", creds)
    # Read the event first so the audit entry can say what was deleted.
    title = start = None
    try:
        event = service.events().get(calendarId=calendar_id, eventId=event_id).execute()
        title = event.get("summary")
        start = event.get("start", {}).get("dateTime") or event.get("start", {}).get(
            "date"
        )
    except HttpError as e:
        logger.warning(f"Could not read event {event_id} before deleting it: {e}")

    already_deleted = False
    try:
        service.events().delete(calendarId=calendar_id, eventId=event_id).execute()
        logger.info(f"Deleted calendar event {event_id} on calendar {calendar_id}")
    except HttpError as e:
        if e.resp.status != 410:
            raise
        already_deleted = True
        logger.info(f"Calendar event {event_id} already deleted")

    _audit_gcal_change(
        "python.gcal.event_deleted",
        client_id,
        {
            "calendarEventId": event_id,
            "calendarId": calendar_id,
            "title": title,
            "start": start,
            "reason": reason,
            "appointmentId": appointment_id,
            "alreadyDeleted": already_deleted,
        },
        actor,
    )


PLANNED_OFFICE_TITLE_PREFIX = "Planned: "


def create_all_day_event(
    calendar_id: str,
    title: str,
    date: date,
    actor: tuple[str, str] | None = None,
) -> str:
    """Insert an all-day event on an evaluator's calendar. Returns the event id.

    Used to mark a "planned" office for a day the evaluator hasn't booked
    anything on yet - see clear_planned_office_events, which removes it once a
    real booking lands. actor only adds context to the audit entry.
    """
    creds = google_authenticate()
    service = build_google_service("calendar", "v3", creds)

    end_date = date + timedelta(days=1)
    event = (
        service.events()
        .insert(
            calendarId=calendar_id,
            body={
                "summary": title,
                "start": {"date": date.isoformat()},
                "end": {"date": end_date.isoformat()},
            },
        )
        .execute()
    )
    logger.info(f"Created all-day event {event['id']} on calendar {calendar_id}")
    _audit_gcal_change(
        "python.gcal.event_created",
        None,
        {
            "calendarEventId": event["id"],
            "calendarId": calendar_id,
            "title": title,
            "start": date.isoformat(),
            "end": end_date.isoformat(),
            "reason": "planned_office",
        },
        actor,
    )
    return event["id"]


def clear_planned_office_events(
    calendar_id: str, date: date, actor: tuple[str, str] | None = None
) -> None:
    """Delete any "Planned: <office>" all-day events on the given calendar/date.

    Called once a placeholder or real appointment lands on that evaluator's
    day, so a stale "planned" marker doesn't linger once the day is actually
    booked.
    """
    creds = google_authenticate()
    service = build_google_service("calendar", "v3", creds)

    time_min = datetime.combine(date, datetime.min.time()).isoformat() + "Z"
    time_max = (
        datetime.combine(date + timedelta(days=1), datetime.min.time()).isoformat()
        + "Z"
    )

    try:
        events = (
            service.events()
            .list(
                calendarId=calendar_id,
                timeMin=time_min,
                timeMax=time_max,
                singleEvents=True,
            )
            .execute()
            .get("items", [])
        )
    except HttpError as e:
        logger.warning(f"Could not list events for calendar {calendar_id}: {e}")
        return

    for event in events:
        summary = event.get("summary") or ""
        if summary.startswith(PLANNED_OFFICE_TITLE_PREFIX):
            delete_calendar_event(
                calendar_id,
                event["id"],
                reason="planned_office_cleared",
                actor=actor,
            )
