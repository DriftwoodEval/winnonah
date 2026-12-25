from __future__ import annotations

import hashlib
import inspect
import json
import os
import queue
import re
import threading
import time
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from datetime import date, datetime, timedelta
from functools import wraps
from typing import Any, Literal, cast
from urllib.parse import urlparse

import pandas as pd
import pymysql.cursors
from dateutil.relativedelta import relativedelta
from dotenv import load_dotenv
from driftwood_common.timezone import (
    business_to_utc,
    now_business,
    now_utc,
    utc_to_business,
)
from loguru import logger
from pymysql.connections import Connection
from pymysql.cursors import DictCursor

import utils.google
import utils.relationships
from utils.constants import (
    CLIENT_COLUMN_MAPPING,
    REPORT_QUEUE_FOLDER_ID,
    REPORT_TRACKING_START_DATE,
    TABLE_ADMIN_REVIEW,
    TABLE_ADMIN_REVIEW_CLAIM_HISTORY,
    TABLE_ADMIN_REVIEW_HISTORY,
    TABLE_APPOINTMENT,
    TABLE_ASSESSMENT_TYPE,
    TABLE_AUDIT_LOG,
    TABLE_BLOCKED_SCHOOL_DISTRICT,
    TABLE_BLOCKED_ZIP_CODE,
    TABLE_CLIENT,
    TABLE_CLIENT_CONTACT,
    TABLE_CLIENT_EVAL,
    TABLE_CLIENT_INSURANCE_POLICY,
    TABLE_EVALUATOR,
    TABLE_EVALUATORS_TO_INSURANCES,
    TABLE_EXTERNAL_RECORD,
    TABLE_EXTERNAL_RECORD_HISTORY,
    TABLE_FAILURE,
    TABLE_IN_PERSON_ASSESSMENT,
    TABLE_IN_PERSON_ASSESSMENT_HISTORY,
    TABLE_INSURANCE,
    TABLE_INSURANCE_ALIAS,
    TABLE_INTERPRETER,
    TABLE_NOTE,
    TABLE_NOTE_HISTORY,
    TABLE_PYTHON_CONFIG,
    TABLE_QUESTIONNAIRE,
    TABLE_QUESTIONNAIRE_RULE,
    TABLE_REPORT,
    TABLE_ROLE,
    TABLE_SCHOOL_DISTRICT,
    TABLE_SPECIAL_ACCOMMODATIONS_NOTICE,
    TABLE_USER,
    TEST_NAMES_LOWER,
)
from utils.misc import (
    capitalize_name_with_exceptions,
    format_date,
    format_gender,
    format_phone_number,
    get_column,
    get_full_name,
)
from utils.permissions import effective_permissions, has_permission

load_dotenv()


DB_CONNECT_MAX_ATTEMPTS = 3
DB_CONNECT_BACKOFF_SECONDS = 1


def _connect() -> Connection[DictCursor]:
    """Opens a new database connection, retrying on transient connect failures."""
    db_url = urlparse(os.getenv("DATABASE_URL", ""))
    for attempt in range(1, DB_CONNECT_MAX_ATTEMPTS + 1):
        try:
            return pymysql.connect(
                host=db_url.hostname,
                port=db_url.port or 3306,
                user=db_url.username,
                password=db_url.password or "",
                database=db_url.path[1:],
                cursorclass=pymysql.cursors.DictCursor,
                init_command="SET time_zone = '+00:00'",
            )
        except (OSError, pymysql.err.OperationalError) as e:
            if attempt == DB_CONNECT_MAX_ATTEMPTS:
                raise
            wait = DB_CONNECT_BACKOFF_SECONDS * 2 ** (attempt - 1)
            logger.warning(
                f"DB connect attempt {attempt}/{DB_CONNECT_MAX_ATTEMPTS} failed"
                f" ({e}), retrying in {wait}s"
            )
            time.sleep(wait)
    raise AssertionError("unreachable")


POOL_SIZE = 10
POOL_WAIT_SECONDS = 30


class _ConnectionPool:
    """Thread-safe pool of open connections, shared by the whole process."""

    def __init__(self, size: int) -> None:
        self._idle: queue.LifoQueue[Connection[DictCursor]] = queue.LifoQueue()
        self._slots = threading.BoundedSemaphore(size)

    def get(self) -> _PooledConnection:
        if not self._slots.acquire(timeout=POOL_WAIT_SECONDS):
            raise TimeoutError("No database connection became free in time")
        try:
            try:
                conn = self._idle.get_nowait()
                # Reopens the connection if MySQL closed it while idle.
                conn.ping(reconnect=True)
            except queue.Empty:
                conn = _connect()
        except BaseException:
            self._slots.release()
            raise
        return _PooledConnection(conn, self)

    def release(self, conn: Connection[DictCursor]) -> None:
        try:
            # Drops any transaction the caller left open.
            conn.rollback()
            self._idle.put(conn)
        except pymysql.err.Error:
            conn.close()
        finally:
            self._slots.release()


class _PooledConnection:
    """A pooled connection whose `close()` returns it to the pool."""

    def __init__(self, conn: Connection[DictCursor], pool: _ConnectionPool) -> None:
        self._conn: Connection[DictCursor] | None = conn
        self._pool = pool

    def __getattr__(self, name: str) -> Any:
        if self._conn is None:
            raise pymysql.err.InterfaceError("Connection already returned to pool")
        return getattr(self._conn, name)

    def close(self) -> None:
        if self._conn is not None:
            conn, self._conn = self._conn, None
            self._pool.release(conn)

    def __enter__(self) -> _PooledConnection:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


_pool = _ConnectionPool(POOL_SIZE)


def get_db() -> Connection[DictCursor]:
    """Returns a pooled connection. `close()` hands it back to the pool instead of closing it."""
    # cast: the proxy forwards every attribute to the real connection.
    return cast("Connection[DictCursor]", _pool.get())


def provide_connection(func: Callable) -> Callable:
    """Decorator to automatically provide a DB connection if not present."""

    if inspect.iscoroutinefunction(func):

        @wraps(func)
        async def async_wrapper(*args, **kwargs):
            if kwargs.get("connection") is not None:
                return await func(*args, **kwargs)

            # Check if connection is in positional args
            sig = inspect.signature(func)
            bound_args = sig.bind_partial(*args, **kwargs)
            if (
                "connection" in bound_args.arguments
                and bound_args.arguments["connection"] is not None
            ):
                return await func(*args, **kwargs)

            with db_session() as new_conn:
                kwargs["connection"] = new_conn
                return await func(*args, **kwargs)

        return async_wrapper

    @wraps(func)
    def wrapper(*args, **kwargs):
        if kwargs.get("connection") is not None:
            return func(*args, **kwargs)

        # Check if connection is in positional args
        sig = inspect.signature(func)
        bound_args = sig.bind_partial(*args, **kwargs)
        if (
            "connection" in bound_args.arguments
            and bound_args.arguments["connection"] is not None
        ):
            return func(*args, **kwargs)

        with db_session() as new_conn:
            kwargs["connection"] = new_conn
            return func(*args, **kwargs)

    return wrapper


@contextmanager
def db_session():
    """Context manager for database connections."""
    connection = get_db()
    try:
        yield connection
    finally:
        connection.close()


def get_python_config(config_id: int = 2) -> dict:
    """Fetches python configuration from the database."""
    sql = f"SELECT data FROM {TABLE_PYTHON_CONFIG} WHERE id = %s"

    try:
        with db_session() as db_connection, db_connection.cursor() as cursor:
            cursor.execute(sql, (config_id,))
            result = cursor.fetchone()

            if result and result["data"]:
                data = result["data"]
                if isinstance(data, str):
                    return json.loads(data)
                return data
    except Exception as e:
        raise RuntimeError(
            f"Error fetching python config (id={config_id}) from DB: {e}"
        ) from e

    raise RuntimeError(f"No python config found in DB for id={config_id}")


def get_services_config() -> dict:
    """Fetches the services credentials config (config_id=1) from the database."""
    full_config = get_python_config(config_id=1)
    return full_config.get("services", {})


_REFERRAL_FAX_DATE_ID = 3
_SYNC_REPORT_DATE_ID = 4


def _get_date_cache(config_id: int) -> date | None:
    data = get_python_config(config_id)
    date_str = data.get("date")
    if date_str:
        try:
            return datetime.strptime(date_str, "%Y-%m-%d").date()
        except ValueError:
            return None
    return None


def _set_date_cache(config_id: int, value: date) -> None:
    sql = f"INSERT INTO {TABLE_PYTHON_CONFIG} (id, data) VALUES (%s, %s) ON DUPLICATE KEY UPDATE data = VALUES(data)"
    try:
        with db_session() as conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    sql, (config_id, json.dumps({"date": value.isoformat()}))
                )
            conn.commit()
    except Exception as e:
        logger.error(f"Error writing date cache to DB: {e}")


def get_referral_fax_date() -> date | None:
    return _get_date_cache(_REFERRAL_FAX_DATE_ID)


def set_referral_fax_date(value: date) -> None:
    _set_date_cache(_REFERRAL_FAX_DATE_ID, value)


def get_sync_report_date() -> date | None:
    return _get_date_cache(_SYNC_REPORT_DATE_ID)


def set_sync_report_date(value: date) -> None:
    _set_date_cache(_SYNC_REPORT_DATE_ID, value)


@provide_connection
def filter_clients_with_changed_address(
    clients: pd.DataFrame, connection: Connection[DictCursor]
) -> pd.DataFrame:
    """Identifies clients with new or changed addresses by comparing them to records in the database. Also, filters out clients with no address."""
    initial_count = len(clients)
    clients_with_address = clients.dropna(subset=["ADDRESS"])
    clients_with_address = cast(
        pd.DataFrame,
        clients_with_address[clients_with_address["ADDRESS"].str.strip() != ""],
    )
    no_address_count = initial_count - len(clients_with_address)
    if no_address_count > 0:
        logger.debug(f"Skipping {no_address_count} clients with no address.")

    if clients_with_address.empty:
        logger.debug("No clients with an address to process.")
        return clients_with_address

    with connection.cursor() as cursor:
        cursor.execute(f"SELECT id, address FROM {TABLE_CLIENT}")
        db_addresses = pd.DataFrame(cursor.fetchall())

    if db_addresses.empty:
        logger.debug(
            "No existing clients found in the database. All clients will be geocoded."
        )
        return clients_with_address.copy()

    db_addresses = db_addresses.rename(
        columns={"id": "CLIENT_ID", "address": "DB_ADDRESS"}
    )
    db_addresses["CLIENT_ID"] = db_addresses["CLIENT_ID"].astype(str)

    clients_with_address["CLIENT_ID"] = clients_with_address["CLIENT_ID"].astype(str)
    clients_with_address["NORMALIZED_ADDRESS"] = (
        clients_with_address["ADDRESS"].fillna("").str.lower().str.strip()
    )
    db_addresses["NORMALIZED_ADDRESS"] = (
        db_addresses["DB_ADDRESS"].fillna("").str.lower().str.strip()
    )

    merged_df = clients_with_address.merge(
        db_addresses,
        on="CLIENT_ID",
        how="left",
        suffixes=("_new", "_db"),
    )

    changed_mask = (
        merged_df["NORMALIZED_ADDRESS_new"] != merged_df["NORMALIZED_ADDRESS_db"]
    ) | merged_df["NORMALIZED_ADDRESS_db"].isna()

    changed_clients = cast(pd.DataFrame, merged_df[changed_mask])

    logger.debug(
        f"Skipping {len(clients_with_address) - len(changed_clients)} clients with same address "
        f"({len(changed_clients)} clients with new/changed addresses)."
    )

    return clients_with_address[
        clients_with_address["CLIENT_ID"].isin(changed_clients["CLIENT_ID"])
    ].copy()


@provide_connection
def get_all_clients(connection: Connection[DictCursor]) -> pd.DataFrame:
    """Fetches all clients from the database that do not have an ID of 5 characters."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT * FROM {TABLE_CLIENT} WHERE LENGTH(id) != 5")
        clients_data = cursor.fetchall()

    df = pd.DataFrame(clients_data) if clients_data else pd.DataFrame()

    if not df.empty:
        df = df.rename(columns=CLIENT_COLUMN_MAPPING)
    return df


def build_client_errors(
    row_errors: list[tuple[str, str, str]],
) -> dict[str, dict]:
    """Converts a list of (reason, client_hash, name) failures into the run
    summary's `errors` shape, so the app can link each error to the
    client(s) it applies to."""
    errors: dict[str, dict] = {}
    for reason, client_hash, name in row_errors:
        entry = errors.setdefault(reason, {"count": 0, "clients": []})
        entry["count"] += 1
        entry["clients"].append({"hash": client_hash, "name": name})
    return errors


@provide_connection
def put_clients_in_db(
    clients_df: pd.DataFrame, connection: Connection[DictCursor]
) -> dict[str, Any]:
    """Inserts or updates client data in the database from a DataFrame.

    Returns counts of new clients and clients whose address changed, for the
    run summary shown in the app.
    """
    logger.debug("Inserting clients into database")

    values_to_insert = []
    new_status_by_id: dict[str, bool] = {}
    client_updates: dict[str, dict] = {}
    full_name_by_id: dict[str, str] = {}
    row_errors: list[tuple[str, str, str]] = []  # (reason, client_hash, full_name)

    incoming_ids = [str(cid) for cid in clients_df["CLIENT_ID"] if pd.notna(cid)]
    existing_by_id: dict[str, dict] = {}
    if incoming_ids:
        placeholders = ", ".join(["%s"] * len(incoming_ids))
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                SELECT id, status, deactivatedAt, addedDate, dob, firstName, lastName,
                       preferredName, fullName, address, schoolDistrict, latitude,
                       longitude, asdAdhd, language, paAssignedTo, gender, phoneNumber,
                       email, flag, taUser, referralSource
                FROM `{TABLE_CLIENT}` WHERE id IN ({placeholders})
                """,
                incoming_ids,
            )
            existing_by_id = {str(row["id"]): row for row in cursor.fetchall()}

    for _, client in clients_df.iterrows():
        client_id = get_column(client, "CLIENT_ID")
        if client_id is None:
            logger.warning(
                f"Skipping {get_column(client, 'FIRSTNAME')} {get_column(client, 'LASTNAME')} with no ID"
            )
            continue

        firstname = get_column(client, "FIRSTNAME")
        lastname = get_column(client, "LASTNAME")
        preferred_name = get_column(client, "PREFERRED_NAME")
        full_name = get_full_name(firstname, lastname, preferred_name)

        try:
            added_date = get_column(client, "ADDED_DATE")
            added_date_formatted: str | None = None
            if isinstance(added_date, (str, date)):
                added_date_formatted = format_date(added_date)

            dob = get_column(client, "DOB")
            dob_formatted: str | None = "1900-01-01"
            if isinstance(dob, (str, date)):
                dob_formatted = format_date(dob)

            gender = format_gender(get_column(client, "GENDER"))
            phone_number = format_phone_number(get_column(client, "PHONE1"))
            email = get_column(client, "EMAIL")

            new_status = get_column(client, "STATUS") != "Inactive"

            existing = existing_by_id.get(str(client_id))

            language = get_column(client, "LANGUAGE")
            if language is None and (existing is None or existing["language"] is None):
                language = "English"

            values = (
                client_id,
                hashlib.md5(str(client_id).encode("utf-8")).hexdigest(),
                new_status,
                added_date_formatted,
                dob_formatted,
                firstname,
                lastname,
                preferred_name,
                full_name,
                get_column(client, "ADDRESS"),
                get_column(client, "SCHOOL_DISTRICT"),
                None
                if get_column(client, "LATITUDE") == "Unknown"
                else get_column(client, "LATITUDE"),
                None
                if get_column(client, "LONGITUDE") == "Unknown"
                else get_column(client, "LONGITUDE"),
                get_column(client, "ASD_ADHD"),
                language,
                get_column(client, "PA_ASSIGNED_TO"),
                gender,
                phone_number,
                email,
                get_column(client, "FLAG"),
                get_column(client, "LOGIN_NAME", default=None),
                get_column(client, "REFERRAL_SOURCE", default=None),
            )

            # Mirror the ON DUPLICATE KEY UPDATE's CASE rules to compute the
            # value each column will actually end up with, so we diff against
            # what's really changing rather than logging a no-op on every sync.
            diff: dict | None = None
            if existing is not None:
                school_district = get_column(client, "SCHOOL_DISTRICT")
                effective = {
                    "status": new_status,
                    "addedDate": added_date_formatted,
                    "dob": dob_formatted,
                    "firstName": firstname,
                    "lastName": lastname,
                    "preferredName": preferred_name,
                    "fullName": full_name,
                    "address": get_column(client, "ADDRESS"),
                    "schoolDistrict": school_district
                    if school_district is not None and school_district != "Unknown"
                    else existing["schoolDistrict"],
                    "latitude": values[11]
                    if values[11] is not None
                    else existing["latitude"],
                    "longitude": values[12]
                    if values[12] is not None
                    else existing["longitude"],
                    "asdAdhd": get_column(client, "ASD_ADHD")
                    if get_column(client, "ASD_ADHD") is not None
                    else existing["asdAdhd"],
                    "language": language
                    if language is not None
                    else existing["language"],
                    "paAssignedTo": get_column(client, "PA_ASSIGNED_TO")
                    if get_column(client, "PA_ASSIGNED_TO") is not None
                    else existing["paAssignedTo"],
                    "gender": gender,
                    "phoneNumber": phone_number,
                    "email": email,
                    "flag": get_column(client, "FLAG"),
                    "taUser": get_column(client, "LOGIN_NAME", default=None),
                    "referralSource": get_column(
                        client, "REFERRAL_SOURCE", default=None
                    )
                    if get_column(client, "REFERRAL_SOURCE", default=None) is not None
                    else existing["referralSource"],
                }

                # latitude/longitude come back from MySQL as Decimal but are
                # computed here as strings/floats from the CSV, so compare them
                # numerically rather than by type-sensitive equality. dob/addedDate
                # come back as datetime.date but are computed here as strings, so
                # a type-sensitive != always looks like a change even when the
                # calendar date is identical.
                def _differs(field: str, new_value, existing=existing) -> bool:
                    old_value = existing[field]
                    if field in ("latitude", "longitude"):
                        if old_value is None or new_value is None:
                            return old_value != new_value
                        return float(old_value) != float(new_value)
                    if field in ("dob", "addedDate"):
                        if old_value is None or new_value is None:
                            return old_value != new_value
                        return format_date(old_value) != format_date(new_value)
                    return new_value != old_value

                diff = {
                    field: {"old": existing[field], "new": new_value}
                    for field, new_value in effective.items()
                    if _differs(field, new_value)
                }
        except Exception as e:
            logger.error(f"Skipping client {client_id} ({full_name}): {e}")
            client_hash = hashlib.md5(str(client_id).encode("utf-8")).hexdigest()
            row_errors.append(("Could not process client row", client_hash, full_name))
            continue

        new_status_by_id[str(client_id)] = new_status
        full_name_by_id[str(client_id)] = full_name
        values_to_insert.append(values)
        if diff:
            client_updates[str(client_id)] = diff

    sql = f"""
        INSERT INTO `{TABLE_CLIENT}` (id, hash, status, addedDate, dob, firstName, lastName, preferredName, fullName, address, schoolDistrict, latitude, longitude, asdAdhd, language, paAssignedTo, gender, phoneNumber, email, flag, taUser, referralSource)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            hash = VALUES(hash),
            status = VALUES(status),
            addedDate = VALUES(addedDate),
            dob = VALUES(dob),
            firstName = VALUES(firstName),
            lastName = VALUES(lastName),
            preferredName = VALUES(preferredName),
            fullName = VALUES(fullName),
            address = VALUES(address),
            schoolDistrict = CASE WHEN VALUES(schoolDistrict) IS NOT NULL AND VALUES(schoolDistrict) != 'Unknown' THEN VALUES(schoolDistrict) ELSE schoolDistrict END,
            latitude = CASE WHEN VALUES(latitude) IS NOT NULL THEN VALUES(latitude) ELSE latitude END,
            longitude = CASE WHEN VALUES(longitude) IS NOT NULL THEN VALUES(longitude) ELSE longitude END,
            asdAdhd = CASE WHEN VALUES(asdAdhd) IS NOT NULL THEN VALUES(asdAdhd) ELSE asdAdhd END,
            language = CASE WHEN VALUES(language) IS NOT NULL THEN VALUES(language) ELSE language END,
            paAssignedTo = CASE WHEN VALUES(paAssignedTo) IS NOT NULL THEN VALUES(paAssignedTo) ELSE paAssignedTo END,
            gender = VALUES(gender),
            phoneNumber = VALUES(phoneNumber),
            email = VALUES(email),
            flag = VALUES(flag),
            taUser = VALUES(taUser),
            referralSource = CASE WHEN VALUES(referralSource) IS NOT NULL THEN VALUES(referralSource) ELSE referralSource END;
    """

    old_status_by_id: dict[str, bool] = {
        client_id: bool(row["status"]) for client_id, row in existing_by_id.items()
    }
    old_deactivated_at_by_id: dict[str, datetime | None] = {
        client_id: row["deactivatedAt"] for client_id, row in existing_by_id.items()
    }

    try:
        with connection.cursor() as cursor:
            cursor.executemany(sql, values_to_insert)
    except Exception:
        # The bulk statement is all-or-nothing, so one bad row aborts every
        # row in the batch. Retry one row at a time to find the bad one(s)
        # and still land the rest; ON DUPLICATE KEY UPDATE makes each retry
        # idempotent, so re-running already-inserted rows is harmless.
        connection.rollback()
        logger.warning(
            "Bulk client insert failed; retrying rows individually to isolate the failure(s)"
        )
        failed_ids: set[str] = set()
        for row in values_to_insert:
            row_client_id = str(row[0])
            try:
                with connection.cursor() as cursor:
                    cursor.execute(sql, row)
                connection.commit()
            except Exception as e:
                connection.rollback()
                logger.error(f"Failed to insert client {row_client_id}: {e}")
                failed_ids.add(row_client_id)
                row_errors.append(
                    (
                        "Database rejected client row",
                        row[1],  # precomputed md5 hash
                        full_name_by_id.get(row_client_id, row_client_id),
                    )
                )
        values_to_insert = [
            row for row in values_to_insert if str(row[0]) not in failed_ids
        ]
        client_updates = {
            cid: diff for cid, diff in client_updates.items() if cid not in failed_ids
        }

    client_ids = [str(v[0]) for v in values_to_insert]

    for client_id, diff in client_updates.items():
        record_audit_log(
            connection,
            "python.client.update",
            int(client_id),
            "system:csv-sync",
            "TA import",
            detail=diff,
        )

    new_client_ids = [
        client_id for client_id in client_ids if client_id not in existing_by_id
    ]
    for client_id in new_client_ids:
        record_audit_log(
            connection,
            "python.client.create",
            int(client_id),
            "system:csv-sync",
            "TA import",
        )

    connection.commit()

    logger.info(f"Successfully inserted/updated {len(values_to_insert)} clients.")

    # Stamp deactivatedAt when a client flips Active -> Inactive, so that a
    # later reactivation can tell how long they were gone.
    deactivated_ids = [
        client_id
        for client_id in client_ids
        if old_status_by_id.get(client_id) is True
        and new_status_by_id.get(client_id) is False
    ]
    if deactivated_ids:
        placeholders = ", ".join(["%s"] * len(deactivated_ids))
        deactivated_at = now_utc()
        with connection.cursor() as cursor:
            cursor.execute(
                f"UPDATE `{TABLE_CLIENT}` SET deactivatedAt = %s WHERE id IN ({placeholders})",
                [deactivated_at, *deactivated_ids],
            )
        for client_id in deactivated_ids:
            record_audit_log(
                connection,
                "python.client.deactivate",
                int(client_id),
                "system:csv-sync",
                "TA import",
                detail={"deactivatedAt": deactivated_at.isoformat()},
            )
        connection.commit()
        logger.info(f"Marked {len(deactivated_ids)} client(s) deactivated.")

    reactivated_ids = [
        client_id
        for client_id in client_ids
        if old_status_by_id.get(client_id) is False
        and new_status_by_id.get(client_id) is True
    ]
    twelve_months_ago = now_business().replace(tzinfo=None) - relativedelta(months=12)
    for client_id in reactivated_ids:
        deactivated_at = old_deactivated_at_by_id.get(client_id)
        # An unknown deactivation date (client went inactive before this was
        # tracked) is treated as a recent reactivation.
        inactive_12_months_or_more = (
            deactivated_at is not None
            and utc_to_business(deactivated_at) <= twelve_months_ago
        )
        try:
            if inactive_12_months_or_more:
                logger.info(
                    f"Client {client_id} reactivated after 12+ months - starting a new session"
                )
                reset_client_session(
                    int(client_id), deactivated_at, connection=connection
                )
            else:
                logger.info(
                    f"Client {client_id} reactivated within 12 months - activating admin review"
                )
                activate_reactivation_admin_review(
                    int(client_id), deactivated_at, connection=connection
                )
        except Exception as e:
            logger.error(f"Failed to handle reactivation for client {client_id}: {e}")
            connection.rollback()
            continue
        with connection.cursor() as cursor:
            cursor.execute(
                f"UPDATE `{TABLE_CLIENT}` SET deactivatedAt = NULL WHERE id = %s",
                (int(client_id),),
            )
        connection.commit()

    address_change_count = sum(
        1 for diff in client_updates.values() if "address" in diff
    )
    return {
        "new_clients": len(new_client_ids),
        "address_changes": address_change_count,
        "deactivated": len(deactivated_ids),
        "reactivated": len(reactivated_ids),
        "errors": build_client_errors(row_errors),
    }


def _build_reactivation_note_block(reactivated_on: str) -> list[dict]:
    """ProseMirror/TipTap nodes marking where a new session's notes begin."""
    return [
        {
            "type": "heading",
            "attrs": {"level": 3},
            "content": [
                {
                    "type": "text",
                    "text": (
                        f"Client reactivated on {reactivated_on} - data above is "
                        "new, data below is from before and excluded from "
                        "calculations"
                    ),
                }
            ],
        },
        {"type": "horizontalRule"},
        {"type": "paragraph"},
    ]


def _build_reactivation_review_separator(
    reactivated_on: str, gap: str | None
) -> list[dict]:
    """TipTap nodes prepended to a reactivated client's admin review.

    Unlike the notes separator, this keeps the prior review content in place and
    makes no claim about it being excluded from anything: an admin review is
    ongoing case history, not session-scoped data.
    """
    label = f"Reactivated on {reactivated_on}"
    if gap:
        label += f" (inactive {gap})"
    return [
        {
            "type": "heading",
            "attrs": {"level": 3},
            "content": [{"type": "text", "text": label}],
        },
        {"type": "horizontalRule"},
        {"type": "paragraph"},
    ]


ANDREW_EMAIL = "andrew@driftwoodeval.com"


def _humanize_month_gap(earlier: datetime, later: datetime) -> str:
    """A rough human-readable span like '1 year, 3 months' between two datetimes."""
    delta = relativedelta(later, earlier)
    parts: list[str] = []
    if delta.years:
        parts.append(f"{delta.years} year{'s' if delta.years != 1 else ''}")
    if delta.months:
        parts.append(f"{delta.months} month{'s' if delta.months != 1 else ''}")
    if delta.days and not delta.years:
        parts.append(f"{delta.days} day{'s' if delta.days != 1 else ''}")
    return ", ".join(parts) if parts else "less than a day"


def _reactivation_review_note_text(
    reactivated_on: str, deactivated_on: str | None, distance: str | None
) -> str:
    """The sentence recorded when a client reactivates within 12 months."""
    if deactivated_on is not None:
        return (
            f"Reactivated on {reactivated_on}, after being deactivated on "
            f"{deactivated_on} ({distance} apart)"
        )
    return (
        f"Reactivated on {reactivated_on}, after being deactivated "
        "(deactivation date unknown)"
    )


@provide_connection
def activate_reactivation_admin_review(
    client_id: int,
    deactivated_at: datetime | None,
    connection: Connection[DictCursor],
    actor_id: str = "system:csv-sync",
    actor_email: str = "TA import",
) -> None:
    """Handles a client who reactivated within 12 months of going inactive.

    Unlike reset_client_session, the existing session continues: the client's
    admin review is enabled and assigned to Andrew, and a note recording
    the gap is written to both the admin review and the client's notes.
    """
    now_business_naive = now_business().replace(tzinfo=None)
    reactivated_on = now_business_naive.date().isoformat()
    if deactivated_at is not None:
        deactivated_business = utc_to_business(deactivated_at)
        deactivated_on = deactivated_business.date().isoformat()
        distance = _humanize_month_gap(deactivated_business, now_business_naive)
    else:
        deactivated_on = None
        distance = None

    text = _reactivation_review_note_text(reactivated_on, deactivated_on, distance)
    # A big-font heading so the reactivation stands out in the notes and review,
    # matching the separator reset_client_session prepends.
    marker_blocks = [
        {
            "type": "heading",
            "attrs": {"level": 3},
            "content": [{"type": "text", "text": text}],
        },
        {"type": "paragraph"},
    ]

    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT content, updatedBy FROM `{TABLE_ADMIN_REVIEW}` WHERE clientId = %s",
            (client_id,),
        )
        review = cursor.fetchone()
        if review is None:
            cursor.execute(
                f"INSERT INTO `{TABLE_ADMIN_REVIEW}` "
                "(clientId, content, enabled, waiting, claimedUserEmail, updatedBy) "
                "VALUES (%s, %s, 1, 0, %s, %s)",
                (
                    client_id,
                    json.dumps({"type": "doc", "content": marker_blocks}),
                    ANDREW_EMAIL,
                    ANDREW_EMAIL,
                ),
            )
        else:
            if review["content"] is not None:
                cursor.execute(
                    f"INSERT INTO `{TABLE_ADMIN_REVIEW_HISTORY}` (reviewId, content, updatedBy) "
                    "VALUES (%s, %s, %s)",
                    (client_id, review["content"], review["updatedBy"]),
                )
            # Prepend the marker, keep the prior review content. An admin review
            # is an ongoing back-and-forth between staff, not session-scoped data.
            existing_review = (
                json.loads(review["content"])
                if review["content"]
                else {"type": "doc", "content": []}
            )
            new_review = {
                "type": "doc",
                "content": [*marker_blocks, *(existing_review.get("content") or [])],
            }
            cursor.execute(
                f"UPDATE `{TABLE_ADMIN_REVIEW}` SET content = %s, enabled = 1, "
                "waiting = 0, claimedUserEmail = %s, submittedToNotesAt = NULL, "
                "updatedBy = %s WHERE clientId = %s",
                (json.dumps(new_review), ANDREW_EMAIL, ANDREW_EMAIL, client_id),
            )

        cursor.execute(
            f"SELECT content, title, updatedBy FROM `{TABLE_NOTE}` WHERE clientId = %s",
            (client_id,),
        )
        note = cursor.fetchone()
        note_blocks = marker_blocks
        if note is None:
            cursor.execute(
                f"INSERT INTO `{TABLE_NOTE}` (clientId, content) VALUES (%s, %s)",
                (client_id, json.dumps({"type": "doc", "content": note_blocks})),
            )
        else:
            if note["content"] is not None:
                cursor.execute(
                    f"INSERT INTO `{TABLE_NOTE_HISTORY}` (noteId, content, title, updatedBy) "
                    "VALUES (%s, %s, %s, %s)",
                    (client_id, note["content"], note["title"], note["updatedBy"]),
                )
            existing_content = (
                json.loads(note["content"])
                if note["content"]
                else {"type": "doc", "content": []}
            )
            new_content = {
                "type": "doc",
                "content": [*note_blocks, *(existing_content.get("content") or [])],
            }
            cursor.execute(
                f"UPDATE `{TABLE_NOTE}` SET content = %s WHERE clientId = %s",
                (json.dumps(new_content), client_id),
            )

    record_audit_log(
        connection,
        "python.reactivation.activateReview",
        client_id,
        actor_id,
        actor_email,
        detail={
            "reactivatedOn": reactivated_on,
            "deactivatedOn": deactivated_on,
            "monthsGap": distance,
        },
    )
    connection.commit()


@provide_connection
def reset_client_session(
    client_id: int,
    deactivated_at: datetime | None,
    connection: Connection[DictCursor],
    actor_id: str = "system:csv-sync",
    actor_email: str = "TA import",
) -> None:
    """Archives a reactivated client's prior-session data and starts a fresh one.

    Runs when a client's status flips from Inactive back to Active in the TA
    import. Mutable "current state" rows (in-person assessments, external
    records note) are archived into their history tables and reset in place;
    `recordsNeeded` is cleared so staff re-triage it; failures are cleared
    outright; a separator is prepended to the client's notes; and
    `sessionStartedAt` is stamped so calculations can exclude everything
    before it. Records request history (`emr_external_record_request`) is
    left in place, since queries scope it by `sessionStartedAt` instead.

    The admin review is the exception: its content is kept, with a dated
    separator prepended, since it is an ongoing back-and-forth between staff
    rather than session-scoped data.
    """
    now = now_utc()
    reactivated_on = now_business().date().isoformat()
    gap = (
        _humanize_month_gap(
            utc_to_business(deactivated_at), now_business().replace(tzinfo=None)
        )
        if deactivated_at is not None
        else None
    )

    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT id, status, addedDate, appointmentId FROM `{TABLE_IN_PERSON_ASSESSMENT}` "
            "WHERE clientId = %s",
            (client_id,),
        )
        assessments = cursor.fetchall()

        for assessment in assessments:
            content = {
                "status": assessment["status"],
                "addedDate": assessment["addedDate"].isoformat()
                if assessment["addedDate"]
                else None,
                "appointmentId": assessment["appointmentId"],
            }
            cursor.execute(
                f"INSERT INTO `{TABLE_IN_PERSON_ASSESSMENT_HISTORY}` (assessmentId, content) "
                "VALUES (%s, %s)",
                (assessment["id"], json.dumps(content)),
            )
            cursor.execute(
                f"UPDATE `{TABLE_IN_PERSON_ASSESSMENT}` SET status = NULL, addedDate = NULL, "
                "appointmentId = NULL WHERE id = %s",
                (assessment["id"],),
            )

        cursor.execute(
            f"SELECT content FROM `{TABLE_ADMIN_REVIEW}` WHERE clientId = %s",
            (client_id,),
        )
        review = cursor.fetchone()
        if review and review["content"] is not None:
            existing_review = json.loads(review["content"])
            new_review = {
                "type": "doc",
                "content": [
                    *_build_reactivation_review_separator(reactivated_on, gap),
                    *(existing_review.get("content") or []),
                ],
            }
            cursor.execute(
                f"UPDATE `{TABLE_ADMIN_REVIEW}` SET content = %s, "
                "submittedToNotesAt = NULL WHERE clientId = %s",
                (json.dumps(new_review), client_id),
            )

        cursor.execute(
            f"SELECT content, updatedBy FROM `{TABLE_EXTERNAL_RECORD}` WHERE clientId = %s",
            (client_id,),
        )
        external_record = cursor.fetchone()
        if external_record and external_record["content"] is not None:
            cursor.execute(
                f"INSERT INTO `{TABLE_EXTERNAL_RECORD_HISTORY}` (externalRecordId, content, updatedBy) "
                "VALUES (%s, %s, %s)",
                (client_id, external_record["content"], external_record["updatedBy"]),
            )
            cursor.execute(
                f"UPDATE `{TABLE_EXTERNAL_RECORD}` SET content = NULL WHERE clientId = %s",
                (client_id,),
            )

        cursor.execute(
            f"UPDATE `{TABLE_CLIENT}` SET recordsNeeded = NULL WHERE id = %s",
            (client_id,),
        )

        cursor.execute(
            f"DELETE FROM `{TABLE_FAILURE}` WHERE clientId = %s", (client_id,)
        )

        cursor.execute(
            f"SELECT content, title, updatedBy FROM `{TABLE_NOTE}` WHERE clientId = %s",
            (client_id,),
        )
        note = cursor.fetchone()
        separator = _build_reactivation_note_block(reactivated_on)

        if note is None:
            cursor.execute(
                f"INSERT INTO `{TABLE_NOTE}` (clientId, content) VALUES (%s, %s)",
                (client_id, json.dumps({"type": "doc", "content": separator})),
            )
        else:
            if note["content"] is not None:
                cursor.execute(
                    f"INSERT INTO `{TABLE_NOTE_HISTORY}` (noteId, content, title, updatedBy) "
                    "VALUES (%s, %s, %s, %s)",
                    (client_id, note["content"], note["title"], note["updatedBy"]),
                )
            existing_content = (
                json.loads(note["content"])
                if note["content"]
                else {"type": "doc", "content": []}
            )
            new_content = {
                "type": "doc",
                "content": [*separator, *(existing_content.get("content") or [])],
            }
            cursor.execute(
                f"UPDATE `{TABLE_NOTE}` SET content = %s WHERE clientId = %s",
                (json.dumps(new_content), client_id),
            )

        cursor.execute(
            f"UPDATE `{TABLE_CLIENT}` SET sessionStartedAt = %s WHERE id = %s",
            (now, client_id),
        )

    record_audit_log(
        connection,
        "python.session.reset",
        client_id,
        actor_id,
        actor_email,
        detail={
            "reactivatedOn": reactivated_on,
            "monthsGap": gap,
            "sessionStartedAt": now.isoformat(),
            "inPersonAssessmentsArchived": len(assessments),
            "externalRecordArchived": bool(
                external_record and external_record["content"] is not None
            ),
        },
    )
    connection.commit()


@provide_connection
def sync_client_insurance_from_policies(connection: Connection[DictCursor]):
    """Derives client-level insurance summary fields from the clientInsurancePolicies table."""
    logger.debug("Syncing client insurance summary from policies")
    sql = f"""
        UPDATE `{TABLE_CLIENT}` c SET
            primaryInsurance = (
                SELECT COALESCE(insuranceCompanyName, policyCompanyName)
                FROM `{TABLE_CLIENT_INSURANCE_POLICY}` p
                WHERE p.clientId = c.id
                  AND p.policyType = 'PRIMARY'
                  AND (p.policyEndDate IS NULL OR p.policyEndDate >= CURDATE())
                ORDER BY p.policyStartDate DESC
                LIMIT 1
            ),
            secondaryInsurance = (
                SELECT JSON_ARRAYAGG(name)
                FROM (
                    SELECT DISTINCT COALESCE(insuranceCompanyName, policyCompanyName) AS name
                    FROM `{TABLE_CLIENT_INSURANCE_POLICY}` p
                    WHERE p.clientId = c.id
                      AND p.policyType = 'SECONDARY'
                      AND (p.policyEndDate IS NULL OR p.policyEndDate >= CURDATE())
                ) AS secondary_names
            ),
            precertExpires = (
                SELECT MAX(p.precertExpireDate)
                FROM `{TABLE_CLIENT_INSURANCE_POLICY}` p
                WHERE p.clientId = c.id
            ),
            privatePay = COALESCE((
                SELECT MAX(COALESCE(p.privatePay, 0))
                FROM `{TABLE_CLIENT_INSURANCE_POLICY}` p
                WHERE p.clientId = c.id
                  AND (p.policyEndDate IS NULL OR p.policyEndDate >= CURDATE())
            ), 0)
    """
    with connection.cursor() as cursor:
        cursor.execute(sql)
    connection.commit()
    logger.info("Client insurance summary synced from policies.")


SCM_ALIAS = "SCM"

# Insurances whose members are looked up on the SC Medicaid portal.
MEDICAID_SHORT_NAMES = [
    "SCM",
    "SH",
    "HB",
    "ATC",
    "Humana",
    "Molina",
    "MolinaMarketplace",
]
# Clients are rechecked once per calendar month (business time). Each cron run
# rechecks at most this many of them, oldest first, so the portal isn't hit with
# every active client at once on the 1st. Clients never checked are not capped.
MEDICAID_RECHECK_BATCH_SIZE = 30
# Policy fields kept in the audit log when a policy is added or removed, enough
# to tell which policy it was once its row is gone.
POLICY_AUDIT_COLUMNS = (
    "policyId",
    "policyType",
    "insuranceCompanyName",
    "policyCompanyName",
    "insuranceNumber",
    "policyStartDate",
    "policyEndDate",
)
# Policy fields that change which client or number the portal lookup uses, or
# whether the policy counts as active. A change to any of them, or a policy
# being added or removed, flags the client for a Medicaid recheck.
MEDICAID_RELEVANT_POLICY_COLUMNS = {
    "policyType",
    "policyStartDate",
    "policyEndDate",
    "insuranceNumber",
    "policyCompanyName",
    "insuranceCompanyName",
}


def _medicaid_company_sql() -> str:
    """SQL condition matching policies (alias `p`) from a Medicaid portal insurer.

    Contains two copies of the short-name placeholder list, so bind
    MEDICAID_SHORT_NAMES * 2.
    """
    placeholders = ", ".join(["%s"] * len(MEDICAID_SHORT_NAMES))
    return f"""COALESCE(p.insuranceCompanyName, p.policyCompanyName) IN (
                    SELECT i.shortName FROM `{TABLE_INSURANCE}` i
                    WHERE i.shortName IN ({placeholders})
                    UNION
                    SELECT a.name FROM `{TABLE_INSURANCE_ALIAS}` a
                    JOIN `{TABLE_INSURANCE}` i ON i.id = a.insuranceId
                    WHERE i.shortName IN ({placeholders})
                )"""


def _babynet_client_sql(client_ref: str) -> str:
    """SQL condition matching clients with BabyNet at all: the BabyNet flag, or
    any BabyNet policy, current or past. `client_ref` is the client table or its
    alias. Medicaid portal lookups skip these clients.

    Contains two placeholders, so bind [BABYNET_SHORT_NAME] * 2.
    """
    return f"""({client_ref}.babyNet = 1 OR EXISTS (
                    SELECT 1 FROM `{TABLE_CLIENT_INSURANCE_POLICY}` bp
                    WHERE bp.clientId = {client_ref}.id
                      AND COALESCE(bp.insuranceCompanyName, bp.policyCompanyName) IN (
                        SELECT i.shortName FROM `{TABLE_INSURANCE}` i
                        WHERE i.shortName = %s
                        UNION
                        SELECT a.name FROM `{TABLE_INSURANCE_ALIAS}` a
                        JOIN `{TABLE_INSURANCE}` i ON i.id = a.insuranceId
                        WHERE i.shortName = %s
                      )
                ))"""


DEFAULT_EMAIL = "barbara@driftwoodeval.com"


@provide_connection
def enable_due_admin_review_reminders(connection: Connection[DictCursor]) -> int:
    """Turns admin reviews back on once their remindOn date (business time) arrives.

    Mirrors the web app's setEnabled: the review reappears as not submitted and
    the reminder date is cleared. It goes to remindUserEmail when one was chosen
    (recorded in the claim history), otherwise the existing assignee is kept.
    """
    today = now_business().date().isoformat()
    due = "enabled = 0 AND remindOn IS NOT NULL AND remindOn <= %s"
    with connection.cursor() as cursor:
        # Collected before the update clears the reminder fields.
        cursor.execute(
            "SELECT COALESCE(ar.remindUserEmail, ar.claimedUserEmail) AS email, "
            "c.fullName, c.hash, u.permissions, r.permissions AS role_permissions, "
            "ar.remindSetBy, s.name AS setByName "
            f"FROM `{TABLE_ADMIN_REVIEW}` ar "
            f"LEFT JOIN `{TABLE_USER}` s ON s.email = ar.remindSetBy "
            f"JOIN `{TABLE_CLIENT}` c ON c.id = ar.clientId "
            f"LEFT JOIN `{TABLE_USER}` u ON u.email = "
            "COALESCE(ar.remindUserEmail, ar.claimedUserEmail) AND u.archived = 0 "
            f"LEFT JOIN `{TABLE_ROLE}` r ON u.roleId = r.id "
            "WHERE ar.enabled = 0 AND ar.remindOn IS NOT NULL AND ar.remindOn <= %s "
            # Locks the rows so a web edit mid-run cannot change them before the UPDATE.
            "FOR UPDATE OF ar",
            (today,),
        )
        to_notify = cursor.fetchall()
        cursor.execute(
            f"INSERT INTO `{TABLE_ADMIN_REVIEW_CLAIM_HISTORY}` "
            "(reviewId, userEmail, setBy) "
            f"SELECT clientId, remindUserEmail, 'Reminder' FROM `{TABLE_ADMIN_REVIEW}` "
            f"WHERE {due} AND remindUserEmail IS NOT NULL "
            "AND (claimedUserEmail IS NULL OR claimedUserEmail <> remindUserEmail)",
            (today,),
        )
        # MySQL applies SET assignments left to right, so claimedUserEmail must
        # be set before remindUserEmail is cleared.
        count = cursor.execute(
            f"UPDATE `{TABLE_ADMIN_REVIEW}` "
            "SET claimedUserEmail = COALESCE(remindUserEmail, claimedUserEmail), "
            "enabled = 1, remindOn = NULL, remindUserEmail = NULL, "
            f"remindSetBy = NULL, submittedToNotesAt = NULL WHERE {due}",
            (today,),
        )
    # Emails go out before the commit: if the process dies in between, the
    # update rolls back and the next run re-sends, so no reminder is lost.
    _send_admin_review_reminder_emails(to_notify)
    connection.commit()
    if count:
        logger.info(f"Re-enabled {count} admin review(s) from reminder dates")
    return count


def _send_admin_review_reminder_emails(rows: Iterable[dict]):
    """Emails each reminded reviewer who opted in to admin review notifications."""
    app_url = os.getenv("EMR_APP_URL", "https://emr.driftwoodeval.com")
    for row in rows:
        email = row["email"]
        if not email or (not row["permissions"] and not row["role_permissions"]):
            continue
        permissions = effective_permissions(row["permissions"], row["role_permissions"])
        if not has_permission(permissions, "clients:admin:review:email-notifications"):
            continue
        name = row["fullName"]
        link = f"{app_url}/clients/{row['hash']}?tab=admin-review"
        # Name the setter only when someone other than the recipient set it.
        setter = (
            row["setByName"] or row["remindSetBy"]
            if row["remindSetBy"] and row["remindSetBy"] != email
            else None
        )
        intro = f"{setter} set a reminder" if setter else "Your reminder"
        body = (
            f"{intro} for {name}'s admin review, and it is due. "
            "It is back on and assigned to you."
        )
        try:
            utils.google.send_gmail(
                message_text=f"{body}\n\nView client: {link}",
                subject=f"Admin review reminder: {name}",
                to_addr=email,
                from_addr="tech@driftwoodeval.com",
                html=(
                    f"<p>{body}</p>"
                    f'<p><a href="{link}">View {name}\'s admin review tab</a></p>'
                ),
            )
        except Exception:
            # One failed email must not stop the rest; the review is already on.
            logger.exception(f"Failed to send admin review reminder to {email}")


@provide_connection
def sync_scm_admin_reviews(connection: Connection[DictCursor]):
    """Creates admin_review rows for SCM clients that don't have one yet."""
    logger.debug("Syncing SCM admin review records")

    # Collect all insurance names (shortName + aliases) that map to SCM
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT i.id, i.shortName
            FROM `{TABLE_INSURANCE}` i
            LEFT JOIN `{TABLE_INSURANCE_ALIAS}` a ON a.insuranceId = i.id
            WHERE i.shortName = %s OR a.name = %s
            """,
            (SCM_ALIAS, SCM_ALIAS),
        )
        scm_insurance_rows = cursor.fetchall()

    if not scm_insurance_rows:
        logger.info("No SCM insurance found; skipping review sync.")
        return

    scm_ids = list({row["id"] for row in scm_insurance_rows})
    id_placeholders = ", ".join(["%s"] * len(scm_ids))

    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT i.shortName AS name FROM `{TABLE_INSURANCE}` i WHERE i.id IN ({id_placeholders})
            UNION
            SELECT a.name FROM `{TABLE_INSURANCE_ALIAS}` a WHERE a.insuranceId IN ({id_placeholders})
            """,
            scm_ids + scm_ids,
        )
        name_rows = cursor.fetchall()

    scm_names = [row["name"] for row in name_rows]
    if not scm_names:
        return

    name_placeholders = ", ".join(["%s"] * len(scm_names))

    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT c.id
            FROM `{TABLE_CLIENT}` c
            LEFT JOIN `{TABLE_ADMIN_REVIEW}` ir ON ir.clientId = c.id
            WHERE c.primaryInsurance IN ({name_placeholders})
              AND ir.clientId IS NULL
              AND c.status = 1
            """,
            scm_names,
        )
        clients_to_backfill = cursor.fetchall()

    if not clients_to_backfill:
        logger.info("All SCM clients already have admin review records.")
        return

    rows = [
        (client["id"], True, DEFAULT_EMAIL, DEFAULT_EMAIL)
        for client in clients_to_backfill
    ]

    with connection.cursor() as cursor:
        cursor.executemany(
            f"""
            INSERT INTO `{TABLE_ADMIN_REVIEW}` (clientId, enabled, claimedUserEmail, updatedBy)
            VALUES (%s, %s, %s, %s)
            """,
            rows,
        )
    for client in clients_to_backfill:
        record_audit_log(
            connection,
            "python.adminReview.scmBackfill",
            client["id"],
            "system:csv-sync",
            "TA import",
        )
    connection.commit()
    logger.info(f"Created {len(rows)} SCM admin review record(s).")


def get_open_balances(
    billing: pd.DataFrame, ignored_insurances: set[str]
) -> dict[str, float]:
    """Returns each lowercased "first last" name in the billing CSV mapped to what they owe.

    A row counts when its balance is above zero and its CSV Insurance is not in
    ignored_insurances (compared case-insensitively). Rows with no insurance
    always count. The open-balances export is merged with one row per
    submitted claim, which repeats a client's balance row once per claim, so
    exact duplicates of the balance columns are dropped before summing.
    """
    balances = pd.to_numeric(
        billing["Balance ($)"].astype(str).str.replace(r"[$,]", "", regex=True),
        errors="coerce",
    )
    ignored = {name.lower() for name in ignored_insurances}
    insurance = billing["Insurance"].fillna("").astype(str).str.strip().str.lower()
    owing = billing.assign(balance=balances)[(balances > 0) & ~insurance.isin(ignored)]
    owing = owing.dropna(subset=["Client"]).drop_duplicates(
        subset=["Client", "Balance ($)", "Client Resp. ($)", "Insurance Resp. ($)"]
    )
    names = owing["Client"].map(lambda name: " ".join(str(name).split()).lower())
    return {str(k): float(v) for k, v in owing["balance"].groupby(names).sum().items()}


def sync_client_outstanding_balances(
    billing: pd.DataFrame, connection: Connection[DictCursor]
):
    """Stores each client's open balance from the billing CSV.

    The CSV only carries "First Last" names (no preferred names, no IDs), so
    clients are matched case-insensitively on firstName + lastName. Rows whose
    CSV Insurance matches an insurance (shortName or alias) marked
    ignoreBalance do not count. The client's own insurance in the database is
    not consulted.
    """
    logger.debug("Syncing client outstanding balances")
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT i.shortName AS name FROM `{TABLE_INSURANCE}` i WHERE i.ignoreBalance = 1
            UNION
            SELECT a.name FROM `{TABLE_INSURANCE_ALIAS}` a
            JOIN `{TABLE_INSURANCE}` i ON i.id = a.insuranceId
            WHERE i.ignoreBalance = 1
            """
        )
        ignored_insurances = {row["name"] for row in cursor.fetchall()}

        cursor.execute(
            f"SELECT id, firstName, lastName, outstandingBalance FROM `{TABLE_CLIENT}`"
        )
        clients = cursor.fetchall()

    balances = get_open_balances(billing, ignored_insurances)
    updates = [
        (balances[name], client["id"])
        for client in clients
        if (name := f"{client['firstName']} {client['lastName']}".lower()) in balances
    ]

    with connection.cursor() as cursor:
        cursor.execute(f"UPDATE `{TABLE_CLIENT}` SET outstandingBalance = 0")
        cursor.executemany(
            f"UPDATE `{TABLE_CLIENT}` SET outstandingBalance = %s WHERE id = %s",
            updates,
        )

    new_balance_by_id = {client_id: balance for balance, client_id in updates}
    for client in clients:
        old_balance = round(float(client["outstandingBalance"]), 2)
        new_balance = round(float(new_balance_by_id.get(client["id"], 0)), 2)
        if old_balance != new_balance:
            record_audit_log(
                connection,
                "python.client.balanceUpdate",
                client["id"],
                "system:csv-sync",
                "TA import",
                detail={"outstandingBalance": {"old": old_balance, "new": new_balance}},
            )
    connection.commit()
    logger.info(f"{len(updates)} client(s) have an outstanding balance.")


@provide_connection
def update_client_medicaid_eligibility(
    client_id: int,
    eligibility: dict[str, str | None] | None,
    policy_id: str,
    connection: Connection[DictCursor],
) -> None:
    """Stores the scraped portal fields and the policy searched, and stamps medicaidCheckedAt.

    With eligibility=None (client not found on the portal), the timestamp is
    updated so the client is retried next month instead of every run, and
    medicaidNotFound is set so the app can flag the client.
    """
    with connection.cursor() as cursor:
        if eligibility is None:
            cursor.execute(
                f"UPDATE `{TABLE_CLIENT}` SET medicaidCheckedAt = UTC_TIMESTAMP(), medicaidNotFound = TRUE, medicaidRecheck = FALSE WHERE id = %s",
                (client_id,),
            )
        else:
            cursor.execute(
                f"""
                UPDATE `{TABLE_CLIENT}`
                SET qualCategory = %s, paymentCategory = %s, medicaidOrganization = %s,
                    medicaidProviderId = %s,
                    medicaidCarrier1 = %s, medicaidCarrier2 = %s, limitedBenefit = %s,
                    medicaidSpecialProgram = %s, medicaidSpecialProgramMessage = %s,
                    medicaidBeneficiaryStatus = %s,
                    medicaidPolicyId = %s, medicaidCheckedAt = UTC_TIMESTAMP(),
                    medicaidNotFound = FALSE, medicaidRecheck = FALSE
                WHERE id = %s
                """,
                (
                    eligibility["qualCategory"],
                    eligibility["paymentCategory"],
                    eligibility["medicaidOrganization"],
                    eligibility["medicaidProviderId"],
                    eligibility["medicaidCarrier1"],
                    eligibility["medicaidCarrier2"],
                    eligibility["limitedBenefit"],
                    eligibility["medicaidSpecialProgram"],
                    eligibility["medicaidSpecialProgramMessage"],
                    eligibility["medicaidBeneficiaryStatus"],
                    policy_id,
                    client_id,
                ),
            )
    record_audit_log(
        connection,
        "python.medicaidEligibility.update",
        client_id,
        "system:csv-sync",
        "TA import",
        detail=eligibility,
    )
    connection.commit()


@provide_connection
def get_medicaid_clients_with_ids(
    only_due: bool = True,
    stale_days: int | None = None,
    limit: int | None = None,
    not_found_only: bool = False,
    connection: Connection[DictCursor] | None = None,
) -> list[dict]:
    """Returns active clients with a Medicaid-portal insurance as primary or secondary.

    Only policy numbers made of letters and digits are considered. Clients with
    BabyNet at all (the flag or any BabyNet policy) are skipped.
    Each client appears once with the policy number to search, preferring the
    primary policy. With only_due, restricts to clients never checked, plus a
    batch of MEDICAID_RECHECK_BATCH_SIZE (oldest first) last checked before the
    start of this calendar month, plus every client with medicaidRecheck set.
    With stale_days, restricts instead to every client never checked, flagged
    for recheck, or last checked more than stale_days ago, flagged first, then
    never checked, then oldest first, capped at limit when given (no cap otherwise).
    This catches clients whose last check predates a mid-month change.
    With not_found_only, restricts to clients the portal could not find on their
    last check, regardless of when that was, capped at limit when given.
    """
    assert connection is not None
    if stale_days is not None:
        only_due = True
        checked_before = now_utc().replace(tzinfo=None) - timedelta(days=stale_days)
    else:
        checked_before = business_to_utc(
            now_business().replace(
                day=1, hour=0, minute=0, second=0, microsecond=0, tzinfo=None
            )
        ).replace(tzinfo=None)

    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT c.id, {
                "c.medicaidCheckedAt, c.medicaidRecheck, " if only_due else ""
            }c.firstName, c.lastName, p.policyId, TRIM(p.insuranceNumber) AS insuranceNumber
            FROM `{TABLE_CLIENT}` c
            JOIN `{TABLE_CLIENT_INSURANCE_POLICY}` p ON p.clientId = c.id
            WHERE {_medicaid_company_sql()}
              AND NOT {_babynet_client_sql("c")}
              AND c.status = 1
              AND p.policyType IN ('PRIMARY', 'SECONDARY')
              AND (p.policyEndDate IS NULL OR p.policyEndDate >= CURDATE())
              AND TRIM(p.insuranceNumber) REGEXP '^[0-9A-Za-z]+$'
              {" AND c.medicaidNotFound = TRUE" if not_found_only else ""}
              {
                " AND (c.medicaidCheckedAt IS NULL OR c.medicaidRecheck = TRUE OR c.medicaidCheckedAt < %s)"
                if only_due
                else ""
            }
            ORDER BY c.lastName, c.firstName, c.id, p.policyType = 'PRIMARY' DESC
            """,
            MEDICAID_SHORT_NAMES * 2
            + [BABYNET_SHORT_NAME] * 2
            + ([checked_before] if only_due else []),
        )
        rows = cursor.fetchall()

    # Rows are ordered primary-first, so the first row per client wins.
    clients_by_id: dict[int, dict] = {}
    for row in rows:
        clients_by_id.setdefault(row["id"], row)
    result = list(clients_by_id.values())
    if not only_due:
        return result[:limit]

    if stale_days is not None:
        result.sort(
            key=lambda c: (
                not c["medicaidRecheck"],
                c["medicaidCheckedAt"] is not None,
                c["medicaidCheckedAt"] or datetime.min,
            )
        )
        return result[:limit]

    # Never-checked and recheck-requested clients are always included, not
    # counted against the stale batch.
    new_clients = [
        c for c in result if c["medicaidCheckedAt"] is None or c["medicaidRecheck"]
    ]
    stale = sorted(
        (
            c
            for c in result
            if c["medicaidCheckedAt"] is not None and not c["medicaidRecheck"]
        ),
        key=lambda c: c["medicaidCheckedAt"],
    )
    return new_clients + stale[:MEDICAID_RECHECK_BATCH_SIZE]


BABYNET_SHORT_NAME = "BabyNet"


def _resolve_insurance_names(cursor: DictCursor, short_name: str) -> list[str]:
    """All insurance names (shortName + aliases) of the insurance with this
    short name or alias."""
    cursor.execute(
        f"""
        SELECT i.id
        FROM `{TABLE_INSURANCE}` i
        LEFT JOIN `{TABLE_INSURANCE_ALIAS}` a ON a.insuranceId = i.id
        WHERE i.shortName = %s OR a.name = %s
        """,
        (short_name, short_name),
    )
    insurance_ids = list({row["id"] for row in cursor.fetchall()})
    if not insurance_ids:
        return []

    id_placeholders = ", ".join(["%s"] * len(insurance_ids))
    cursor.execute(
        f"""
        SELECT i.shortName AS name FROM `{TABLE_INSURANCE}` i WHERE i.id IN ({id_placeholders})
        UNION
        SELECT a.name FROM `{TABLE_INSURANCE_ALIAS}` a WHERE a.insuranceId IN ({id_placeholders})
        """,
        insurance_ids + insurance_ids,
    )
    return [row["name"] for row in cursor.fetchall()]


@provide_connection
def get_non_english_medicaid_clients_for_notice(
    client_ids: Iterable[int],
    connection: Connection[DictCursor] | None = None,
) -> list[dict]:
    """Active, non-English-speaking BabyNet clients among client_ids who also
    have an SCM (Medicaid) policy, with no Special Accommodations notice row yet
    (pending, approved, denied or sent). A client counts as BabyNet when the
    BabyNet flag is set or they have a current BabyNet policy. The SCM policy
    can be primary or secondary and needs a policy number.

    A client with both a primary and a secondary SCM policy gets the primary
    policy's number.
    Returns id, firstName, lastName, language, insuranceNumber.
    """
    assert connection is not None
    ids = sorted({int(cid) for cid in client_ids})
    if not ids:
        return []

    with connection.cursor() as cursor:
        scm_names = _resolve_insurance_names(cursor, SCM_ALIAS)
        if not scm_names:
            return []
        babynet_names = _resolve_insurance_names(cursor, BABYNET_SHORT_NAME)

        id_placeholders = ", ".join(["%s"] * len(ids))
        scm_placeholders = ", ".join(["%s"] * len(scm_names))
        # With no BabyNet insurance configured, only the flag qualifies.
        babynet_policy_clause = ""
        if babynet_names:
            babynet_placeholders = ", ".join(["%s"] * len(babynet_names))
            babynet_policy_clause = f"""
                OR EXISTS (
                    SELECT 1 FROM `{TABLE_CLIENT_INSURANCE_POLICY}` bp
                    WHERE bp.clientId = c.id
                      AND COALESCE(bp.insuranceCompanyName, bp.policyCompanyName) IN ({babynet_placeholders})
                      AND (bp.policyEndDate IS NULL OR bp.policyEndDate >= CURDATE())
                )"""
        cursor.execute(
            f"""
            SELECT c.id, c.firstName, c.lastName, c.language, p.insuranceNumber
            FROM `{TABLE_CLIENT}` c
            JOIN `{TABLE_CLIENT_INSURANCE_POLICY}` p ON p.clientId = c.id
            WHERE c.id IN ({id_placeholders})
              AND c.status = 1
              AND (c.babyNet = 1{babynet_policy_clause})
              AND c.language IS NOT NULL
              AND LOWER(c.language) NOT IN ('', 'english')
              AND COALESCE(p.insuranceCompanyName, p.policyCompanyName) IN ({scm_placeholders})
              AND p.policyType IN ('PRIMARY', 'SECONDARY')
              AND (p.policyEndDate IS NULL OR p.policyEndDate >= CURDATE())
              AND p.insuranceNumber IS NOT NULL
              AND p.insuranceNumber != ''
              AND NOT EXISTS (
                  SELECT 1 FROM `{TABLE_SPECIAL_ACCOMMODATIONS_NOTICE}` n
                  WHERE n.clientId = c.id
              )
            ORDER BY c.lastName, c.firstName, c.id, p.policyType = 'PRIMARY' DESC
            """,
            ids + babynet_names + scm_names,
        )
        rows = cursor.fetchall()

    # Rows are ordered primary-first, so the first row per client wins.
    clients_by_id: dict[int, dict] = {}
    for row in rows:
        clients_by_id.setdefault(row["id"], row)
    return list(clients_by_id.values())


@provide_connection
def queue_special_accommodations_notice(
    client_id: int,
    language: str,
    medicaid_number: str,
    connection: Connection[DictCursor] | None = None,
) -> None:
    """Adds a pending notice for staff to approve or deny on the Issues page.
    An existing row, whatever its status, is left alone."""
    assert connection is not None
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            INSERT IGNORE INTO `{TABLE_SPECIAL_ACCOMMODATIONS_NOTICE}`
                (clientId, status, language, medicaidNumber)
            VALUES (%s, 'pending', %s, %s)
            """,
            (client_id, language, medicaid_number),
        )
    connection.commit()


@provide_connection
def get_approved_special_accommodations_notices(
    connection: Connection[DictCursor] | None = None,
) -> list[dict]:
    """Approved notices waiting to be emailed, with the client's name.

    Returns clientId, firstName, lastName, language, medicaidNumber.
    """
    assert connection is not None
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT n.clientId, c.firstName, c.lastName, n.language, n.medicaidNumber
            FROM `{TABLE_SPECIAL_ACCOMMODATIONS_NOTICE}` n
            JOIN `{TABLE_CLIENT}` c ON c.id = n.clientId
            WHERE n.status = 'approved'
            ORDER BY n.createdAt
            """
        )
        return list(cursor.fetchall())


@provide_connection
def mark_special_accommodations_notice_sent(
    client_id: int, connection: Connection[DictCursor] | None = None
) -> None:
    """Marks an approved notice as emailed."""
    assert connection is not None
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            UPDATE `{TABLE_SPECIAL_ACCOMMODATIONS_NOTICE}`
            SET status = 'sent', sentAt = UTC_TIMESTAMP()
            WHERE clientId = %s AND status = 'approved'
            """,
            (client_id,),
        )
    connection.commit()


def _parse_date(val) -> str | None:
    """Formats a CSV date cell as YYYY-MM-DD, or None if blank or unparseable."""
    if pd.isna(val) or val == "":
        return None
    try:
        return format_date(val)
    except Exception:
        return None


def _parse_bool(val) -> bool | None:
    """Parses a CSV boolean cell, or None if blank."""
    if pd.isna(val) or val == "":
        return None
    if isinstance(val, bool):
        return val
    return str(val).strip().upper() in ("TRUE", "YES", "1", "Y")


# Positions in a contact row tuple (see put_client_contacts_in_db).
_CONTACT_CLIENT_ID = 0
_CONTACT_IS_RESPONSIBLE = 1
_CONTACT_IS_EMERGENCY = 2
_CONTACT_LAST_NAME = 5
_CONTACT_FIRST_NAME = 6
_CONTACT_COLUMNS = (
    "clientId",
    "isResponsibleParty",
    "isEmergencyContact",
    "relationship",
    "addedDate",
    "lastName",
    "firstName",
    "middleName",
    "address1",
    "address2",
    "city",
    "state",
    "zip",
    "phone",
    "email",
)


def _contact_person_key(row: tuple) -> tuple:
    """Identifies a person within a client: client id plus case-insensitive
    first and last name."""
    return (
        row[_CONTACT_CLIENT_ID],
        str(row[_CONTACT_FIRST_NAME] or "").strip().casefold(),
        str(row[_CONTACT_LAST_NAME] or "").strip().casefold(),
    )


def dedupe_contact_rows(rows: list[tuple]) -> list[tuple]:
    """Collapses rows for the same person (same client, first and last name)
    into one. TA lists a person once per role or after repeated entry, so the
    row with the most filled fields is kept and the responsible-party and
    emergency-contact flags are merged across all of the person's rows."""
    by_person: dict[tuple, list[tuple]] = {}
    for row in rows:
        by_person.setdefault(_contact_person_key(row), []).append(row)

    deduped = []
    for person_rows in by_person.values():
        # max() returns the first of equal rows, so ties keep export order.
        best = max(
            person_rows,
            key=lambda r: sum(1 for v in r[_CONTACT_IS_EMERGENCY + 1 :] if v),
        )
        merged = list(best)
        merged[_CONTACT_IS_RESPONSIBLE] = any(
            r[_CONTACT_IS_RESPONSIBLE] for r in person_rows
        )
        merged[_CONTACT_IS_EMERGENCY] = any(
            r[_CONTACT_IS_EMERGENCY] for r in person_rows
        )
        deduped.append(tuple(merged))
    return deduped


def diff_contact_rows(
    old_rows: list[tuple], new_rows: list[tuple]
) -> dict[int, dict[str, list]]:
    """Compares contact rows (in _CONTACT_COLUMNS order) person by person.

    Returns, for each client with a difference, the contacts "added" and
    "removed" (each as a column to value dict) and "updated" (the person's name
    and the old and new value of each changed column).
    """

    def _comparable(value):
        if isinstance(value, (date, datetime)):
            return value.strftime("%Y-%m-%d")
        return value or None

    def _by_person(rows: list[tuple]) -> dict[tuple, dict]:
        return {
            _contact_person_key(row): dict(zip(_CONTACT_COLUMNS, row, strict=True))
            for row in rows
        }

    old_by_person = _by_person(old_rows)
    new_by_person = _by_person(new_rows)
    diffs: dict[int, dict[str, list]] = {}

    def _record(kind: str, contact: dict, entry: dict) -> None:
        client_diff = diffs.setdefault(
            contact["clientId"], {"added": [], "removed": [], "updated": []}
        )
        client_diff[kind].append(entry)

    for person, contact in new_by_person.items():
        old_contact = old_by_person.get(person)
        if old_contact is None:
            _record("added", contact, contact)
            continue
        changes = {
            column: {"old": old_contact[column], "new": contact[column]}
            for column in _CONTACT_COLUMNS
            if _comparable(old_contact[column]) != _comparable(contact[column])
        }
        if changes:
            name = " ".join(
                part for part in (contact["firstName"], contact["lastName"]) if part
            )
            _record("updated", contact, {"name": name, "changes": changes})

    for person, contact in old_by_person.items():
        if person not in new_by_person:
            _record("removed", contact, contact)

    return diffs


@provide_connection
def put_client_contacts_in_db(
    contacts_df: pd.DataFrame, connection: Connection[DictCursor]
) -> int:
    """Replaces the stored contacts of every client in the contacts CSV.

    Contacts have no stable id in the export, so each client's rows are deleted
    and re-inserted. A client whose contacts were all removed in TA has no rows
    in the export and keeps its old contacts until it gains one again.
    Returns the number of contacts inserted.
    """
    logger.debug("Inserting client contacts into database")

    with connection.cursor() as cursor:
        cursor.execute(f"SELECT id FROM `{TABLE_CLIENT}`")
        existing_ids = {r["id"] for r in cursor.fetchall()}

    rows = []
    for _, row in contacts_df.iterrows():
        try:
            client_id = int(str(get_column(row, "CLIENT_ID")))
        except ValueError:
            continue
        first = get_column(row, "CONTACT_FIRSTNAME")
        last = get_column(row, "CONTACT_LASTNAME")
        if client_id not in existing_ids or not (first or last):
            continue
        rows.append(
            (
                client_id,
                _parse_bool(get_column(row, "IS_RESPONSIBLE_PARTY")) or False,
                _parse_bool(get_column(row, "IS_EMERGENCY_CONTACT")) or False,
                get_column(row, "RELATIONSHIP"),
                _parse_date(get_column(row, "CONTACT_ADDED_DATE")),
                capitalize_name_with_exceptions(last) or None,
                capitalize_name_with_exceptions(first) or None,
                capitalize_name_with_exceptions(get_column(row, "CONTACT_MIDDLE"))
                or None,
                get_column(row, "ADDRESS1"),
                get_column(row, "ADDRESS2"),
                get_column(row, "CITY"),
                get_column(row, "STATE"),
                get_column(row, "ZIP"),
                format_phone_number(get_column(row, "PHONE")),
                get_column(row, "EMAIL"),
            )
        )

    rows = dedupe_contact_rows(rows)
    if not rows:
        logger.info("No client contacts to insert.")
        return 0

    client_ids = sorted({r[0] for r in rows})
    id_placeholders = ", ".join(["%s"] * len(client_ids))
    row_placeholders = ", ".join(["%s"] * len(_CONTACT_COLUMNS))
    columns = ", ".join(_CONTACT_COLUMNS)
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT {columns} FROM `{TABLE_CLIENT_CONTACT}` WHERE clientId IN ({id_placeholders})",
            client_ids,
        )
        old_rows = [
            tuple(row[column] for column in _CONTACT_COLUMNS)
            for row in cursor.fetchall()
        ]
        cursor.execute(
            f"DELETE FROM `{TABLE_CLIENT_CONTACT}` WHERE clientId IN ({id_placeholders})",
            client_ids,
        )
        cursor.executemany(
            f"""
            INSERT INTO `{TABLE_CLIENT_CONTACT}` ({columns})
            VALUES ({row_placeholders})
            """,
            rows,
        )
    for client_id, diff in diff_contact_rows(old_rows, rows).items():
        record_audit_log(
            connection,
            "python.contacts.update",
            client_id,
            "system:csv-sync",
            "TA import",
            detail=diff,
        )
    connection.commit()
    logger.info(f"Inserted {len(rows)} contacts for {len(client_ids)} clients.")
    return len(rows)


@provide_connection
def put_client_insurance_policies_in_db(
    insurance_df: pd.DataFrame, connection: Connection[DictCursor]
) -> int:
    """Inserts or updates all client insurance policies from the raw insurance CSV.

    Returns the number of distinct clients whose insurance changed, for the
    run summary shown in the app.
    """
    logger.debug("Inserting client insurance policies into database")

    values_to_insert = []

    # Collect all candidate integer client IDs so we can pre-check FK existence.
    candidate_ids: set[int] = set()
    for _, row in insurance_df.iterrows():
        cid = get_column(row, "CLIENT_ID")
        if cid is None or isinstance(cid, list):
            continue
        try:
            candidate_ids.add(int(cid))
        except (ValueError, TypeError):
            continue

    missing_client_ids: set[int] = set()
    if candidate_ids:
        id_csv = ", ".join(str(i) for i in candidate_ids)
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id FROM `{TABLE_CLIENT}` WHERE id IN ({id_csv})")
            existing_ids = {r["id"] for r in cursor.fetchall()}
        missing_client_ids = candidate_ids - existing_ids
        if missing_client_ids:
            logger.warning(
                f"{len(missing_client_ids)} client ID(s) appear in insurance data but have no "
                f"matching emr_client row — these policies will be skipped: {sorted(missing_client_ids)}"
            )

    # Only import policies that originated with us: either added/modified by one of
    # our staff (matched against emr_user.name, archived users included since a
    # departed staffer's policy is still ours), or created by TherapyAppointment
    # itself (POLICY_ADDEDBYNAME starting with "TherapyAppointment").
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT name FROM `{TABLE_USER}`")
        our_user_names = {
            r["name"].strip().lower() for r in cursor.fetchall() if r["name"]
        }

    def _is_ours(val) -> bool:
        if not isinstance(val, str):
            return False
        name = val.strip().lower()
        return name in our_user_names or name.startswith("therapyappointment")

    skipped_external = 0

    for _, row in insurance_df.iterrows():
        policy_id = get_column(row, "POLICY_ID")
        client_id = get_column(row, "CLIENT_ID")
        if policy_id is None or client_id is None:
            continue
        if isinstance(policy_id, list) or isinstance(client_id, list):
            continue

        if not _is_ours(get_column(row, "POLICY_ADDEDBYNAME")) and not _is_ours(
            get_column(row, "POLICY_MODIFIEDBYNAME")
        ):
            skipped_external += 1
            continue

        try:
            client_id = int(client_id)
        except (ValueError, TypeError):
            continue

        if client_id in missing_client_ids:
            continue

        if not os.getenv("DEV_TOGGLE"):
            firstname = get_column(row, "FIRSTNAME")
            lastname = get_column(row, "LASTNAME")
            if f"{firstname} {lastname}".lower() in TEST_NAMES_LOWER:
                continue

        values = (
            policy_id,
            client_id,
            get_column(row, "POLICY_TYPE"),
            _parse_date(get_column(row, "POLICY_STARTDATE")),
            _parse_date(get_column(row, "POLICY_ENDDATE")),
            _parse_date(get_column(row, "POLICY_ADDEDDATE")),
            get_column(row, "POLICY_ADDEDBYNAME"),
            _parse_date(get_column(row, "POLICY_MODIFIEDDATE")),
            get_column(row, "POLICY_MODIFIEDBYNAME"),
            _parse_bool(get_column(row, "POLICY_PRIVATEPAY")),
            get_column(row, "POLICY_PLANNAME"),
            get_column(row, "POLICY_INSURANCENUMBER"),
            get_column(row, "POLICY_GROUPNUMBER"),
            get_column(row, "POLICY_EMPLOYER"),
            get_column(row, "POLICY_COMPANYNAME"),
            format_phone_number(get_column(row, "POLICY_COMPANYPHONE")),
            get_column(row, "POLICY_MEMO"),
            get_column(row, "POLICY_CLIENTMEMO"),
            get_column(row, "INSURANCE_INSURANCETYPE"),
            get_column(row, "INSURANCE_COMPANYNAME"),
            get_column(row, "INSURANCE_PAYERID"),
            format_phone_number(get_column(row, "INSURANCE_PHONE")),
            format_phone_number(get_column(row, "INSURANCE_PRECERTPHONE")),
            get_column(row, "INSURANCE_WEBSITE"),
            get_column(row, "INSURANCE_ADDRESS1"),
            get_column(row, "INSURANCE_ADDRESS2"),
            get_column(row, "INSURANCE_ADDRESS3"),
            get_column(row, "INSURANCE_CITY"),
            get_column(row, "INSURANCE_STATE"),
            get_column(row, "INSURANCE_ZIP"),
            get_column(row, "INSURANCE_COUNTRY"),
            get_column(row, "POLICY_INSUREDFNAME"),
            get_column(row, "POLICY_INSUREDMNAME"),
            get_column(row, "POLICY_INSUREDLNAME"),
            format_phone_number(get_column(row, "POLICY_INSUREDPHONE")),
            _parse_date(get_column(row, "POLICY_INSUREDDOB")),
            format_gender(get_column(row, "POLICY_INSUREDGENDER")),
            get_column(row, "POLICY_INSUREDADDRESS1"),
            get_column(row, "POLICY_INSUREDADDRESS2"),
            get_column(row, "POLICY_INSUREDADDRESS3"),
            get_column(row, "POLICY_INSUREDCITY"),
            get_column(row, "POLICY_INSUREDSTATE"),
            get_column(row, "POLICY_INSUREDZIP"),
            get_column(row, "POLICY_INSUREDCOUNTRY"),
            get_column(row, "POLICY_INSUREDRELATION"),
            get_column(row, "POLICY_INSUREDRELATIONOTHER"),
            get_column(row, "POLICY_REFERROLE"),
            get_column(row, "POLICY_REFERNAME"),
            get_column(row, "POLICY_REFERNPI"),
            get_column(row, "BENEFITS_CPT"),
            get_column(row, "BENEFITS_DEDUCTABLE"),
            get_column(row, "BENEFITS_DEDUCTABLEMET"),
            get_column(row, "BENEFITS_PAYSAT"),
            _parse_bool(get_column(row, "BENEFITS_ISCOPAY")),
            _parse_bool(get_column(row, "BENEFITS_PRECERTREQUIRED")),
            get_column(row, "BENEFITS_TREATFREQUENCY"),
            get_column(row, "BENEFITS_COPAYAMOUNT"),
            get_column(row, "BENEFITS_COPAYPERCENT"),
            _parse_date(get_column(row, "BENEFITS_AUTHDATE")),
            get_column(row, "BENEFITS_AUTHNUMBER"),
            get_column(row, "BENEFITS_SPOKETO"),
            get_column(row, "PRECERT_CPT"),
            _parse_date(get_column(row, "PRECERT_STARTDATE")),
            _parse_date(get_column(row, "PRECERT_EXPIREDATE")),
            get_column(row, "PRECERT_VISITALLOWED"),
            get_column(row, "PRECERT_VISITUSED"),
            _parse_date(get_column(row, "PRECERT_AUTHDATE")),
            get_column(row, "PRECERT_AUTHNUMBER"),
            get_column(row, "PRECERT_SPOKETO"),
            get_column(row, "PRECERT_MEMO"),
        )
        values_to_insert.append(values)

    if skipped_external:
        logger.info(
            f"Skipped {skipped_external} insurance policies not added by one of our users."
        )

    if not values_to_insert:
        logger.info("No insurance policies to insert.")
        return 0

    # Collapse to one row per policyId. A policy can appear on several export
    # rows (one per precert), so keep the row with the latest precert expiration,
    # then latest auth date. The sort is stable, so ties keep the last CSV row.
    # Tuple positions from the end: precertExpireDate is -7, precertAuthDate is -4.
    values_to_insert.sort(key=lambda v: (v[-7] or "", v[-4] or ""))
    values_to_insert = list({values[0]: values for values in values_to_insert}.values())

    cols = (
        "policyId, clientId, policyType, policyStartDate, policyEndDate, "
        "policyAddedDate, policyAddedByName, policyModifiedDate, policyModifiedByName, "
        "privatePay, planName, insuranceNumber, groupNumber, employer, "
        "policyCompanyName, policyCompanyPhone, memo, clientMemo, "
        "insuranceType, insuranceCompanyName, insurancePayerId, insurancePhone, "
        "insurancePrecertPhone, insuranceWebsite, "
        "insuranceAddress1, insuranceAddress2, insuranceAddress3, "
        "insuranceCity, insuranceState, insuranceZip, insuranceCountry, "
        "insuredFirstName, insuredMiddleName, insuredLastName, insuredPhone, "
        "insuredDob, insuredGender, "
        "insuredAddress1, insuredAddress2, insuredAddress3, "
        "insuredCity, insuredState, insuredZip, insuredCountry, "
        "insuredRelation, insuredRelationOther, "
        "referRole, referName, referNpi, "
        "benefitsCpt, deductible, deductibleMet, paysAt, isCopay, precertRequired, "
        "treatFrequency, copayAmount, copayPercent, "
        "benefitsAuthDate, benefitsAuthNumber, benefitsSpokeTO, "
        "precertCpt, precertStartDate, precertExpireDate, "
        "precertVisitAllowed, precertVisitUsed, "
        "precertAuthDate, precertAuthNumber, precertSpokeTO, precertMemo"
    )

    placeholders = ", ".join(["%s"] * len(values_to_insert[0]))

    col_names = [c.strip() for c in cols.split(",")]
    update_cols = [c for c in col_names if c != "policyId"]
    on_duplicate = ", ".join(f"{c} = VALUES({c})" for c in update_cols)

    sql_stmt = f"""
        INSERT INTO `{TABLE_CLIENT_INSURANCE_POLICY}` ({cols})
        VALUES ({placeholders})
        ON DUPLICATE KEY UPDATE {on_duplicate};
    """

    # Diff against the current row so we log only what actually changed,
    # not a no-op on every sync (every column is unconditionally overwritten
    # by ON DUPLICATE KEY UPDATE above, so a straight equality diff matches
    # what will really land in the DB).
    policy_ids = [values[0] for values in values_to_insert]
    existing_by_policy_id: dict[str, dict] = {}
    if policy_ids:
        id_placeholders = ", ".join(["%s"] * len(policy_ids))
        with connection.cursor() as cursor:
            cursor.execute(
                f"SELECT {cols} FROM `{TABLE_CLIENT_INSURANCE_POLICY}` WHERE policyId IN ({id_placeholders})",
                policy_ids,
            )
            existing_by_policy_id = {row["policyId"]: row for row in cursor.fetchall()}

    def _comparable(val):
        # pymysql returns DATE columns as date/datetime objects, while new_row's
        # values are already "YYYY-MM-DD" strings, so normalize both to strings
        # before diffing or every date column looks changed on every sync.
        if isinstance(val, (date, datetime)):
            return val.strftime("%Y-%m-%d")
        return val

    policy_updates: list[tuple[int, str, dict]] = []
    added_policies: list[dict] = []
    recheck_client_ids: set[int] = set()
    for values in values_to_insert:
        new_row = dict(zip(col_names, values, strict=True))
        existing = existing_by_policy_id.get(new_row["policyId"])
        if existing is None:
            added_policies.append(new_row)
            recheck_client_ids.add(new_row["clientId"])
            continue
        diff = {
            col: {"old": existing[col], "new": new_row[col]}
            for col in update_cols
            if _comparable(new_row[col]) != _comparable(existing[col])
        }
        if diff:
            policy_updates.append((new_row["clientId"], new_row["policyId"], diff))
            if MEDICAID_RELEVANT_POLICY_COLUMNS & diff.keys():
                recheck_client_ids.add(new_row["clientId"])

    with connection.cursor() as cursor:
        cursor.executemany(sql_stmt, values_to_insert)

    for client_id, policy_id, diff in policy_updates:
        record_audit_log(
            connection,
            "python.insurance.updatePolicy",
            client_id,
            "system:csv-sync",
            "TA import",
            detail={"policyId": policy_id, "changes": diff},
        )
    for policy in added_policies:
        record_audit_log(
            connection,
            "python.insurance.addPolicy",
            policy["clientId"],
            "system:csv-sync",
            "TA import",
            detail={column: policy[column] for column in POLICY_AUDIT_COLUMNS},
        )

    connection.commit()

    logger.info(
        f"Successfully inserted/updated {len(values_to_insert)} insurance policies."
    )

    # Remove stale policies for clients in this export that are no longer present,
    # e.g. a private-pay policy that TherapyAppointment dropped once real insurance was added.
    imported_client_ids = {values[1] for values in values_to_insert}
    imported_policy_ids = {values[0] for values in values_to_insert}
    client_id_placeholders = ", ".join(["%s"] * len(imported_client_ids))
    policy_id_placeholders = ", ".join(["%s"] * len(imported_policy_ids))
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT clientId, {", ".join(POLICY_AUDIT_COLUMNS)}
            FROM `{TABLE_CLIENT_INSURANCE_POLICY}`
            WHERE clientId IN ({client_id_placeholders})
              AND policyId NOT IN ({policy_id_placeholders})
            """,
            [*imported_client_ids, *imported_policy_ids],
        )
        stale_policies = cursor.fetchall()

        cursor.execute(
            f"""
            DELETE FROM `{TABLE_CLIENT_INSURANCE_POLICY}`
            WHERE clientId IN ({client_id_placeholders})
              AND policyId NOT IN ({policy_id_placeholders})
            """,
            [*imported_client_ids, *imported_policy_ids],
        )
        deleted = cursor.rowcount
    for policy in stale_policies:
        record_audit_log(
            connection,
            "python.insurance.removeStalePolicy",
            policy["clientId"],
            "system:csv-sync",
            "TA import",
            detail={column: policy[column] for column in POLICY_AUDIT_COLUMNS},
        )
    recheck_client_ids.update(policy["clientId"] for policy in stale_policies)
    if recheck_client_ids:
        # Only clients who currently hold a Medicaid portal policy are flagged.
        # A policy that was removed or switched away from Medicaid needs no recheck,
        # and BabyNet clients are never looked up.
        recheck_placeholders = ", ".join(["%s"] * len(recheck_client_ids))
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                UPDATE `{TABLE_CLIENT}` SET medicaidRecheck = TRUE
                WHERE id IN ({recheck_placeholders})
                  AND EXISTS (
                    SELECT 1 FROM `{TABLE_CLIENT_INSURANCE_POLICY}` p
                    WHERE p.clientId = `{TABLE_CLIENT}`.id
                      AND {_medicaid_company_sql()}
                  )
                  AND NOT {_babynet_client_sql(f"`{TABLE_CLIENT}`")}
                """,
                [
                    *recheck_client_ids,
                    *MEDICAID_SHORT_NAMES * 2,
                    *[BABYNET_SHORT_NAME] * 2,
                ],
            )
    connection.commit()

    if deleted:
        logger.info(f"Removed {deleted} stale insurance policies no longer in export.")

    changed_client_ids = {client_id for client_id, _, _ in policy_updates} | {
        policy["clientId"] for policy in [*added_policies, *stale_policies]
    }
    return len(changed_client_ids)


@provide_connection
def update_client_ta_hashes(
    hashes_to_update: dict[str, str], connection: Connection[DictCursor]
) -> None:
    """Updates taHash for multiple clients in a single transaction."""
    if not hashes_to_update:
        return

    updates_for_executemany = [(v, k) for k, v in hashes_to_update.items()]
    sql = f"UPDATE {TABLE_CLIENT} SET taHash = %s WHERE id = %s"

    try:
        with connection.cursor() as cursor:
            try:
                cursor.executemany(sql, updates_for_executemany)
                connection.commit()
                logger.info(
                    f"Successfully updated taHash for {len(updates_for_executemany)} clients."
                )
            except Exception as e:
                logger.error(f"Failed to update taHashes: {e}")
                connection.rollback()

    except Exception as e:
        logger.error(f"Failed to update taHashes: {e}")
        connection.rollback()


def record_audit_log(
    connection: Connection[DictCursor],
    action: str,
    client_id: int | None,
    actor_id: str,
    actor_email: str,
    *,
    success: bool = True,
    error_message: str | None = None,
    detail: dict | None = None,
) -> None:
    """Write a row to emr_audit_log for a direct DB write made by a Python script.

    Called on the same connection as the write it's recording, before that
    write's commit, so the two land in the same transaction. Best-effort:
    a failure here must never take down the caller's actual write, so
    errors are logged and swallowed rather than raised.
    """
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"""
                INSERT INTO `{TABLE_AUDIT_LOG}` (userId, userEmail, action, clientId, detail, success, errorMessage)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    actor_id,
                    actor_email,
                    action,
                    client_id,
                    json.dumps(detail, default=str) if detail is not None else None,
                    success,
                    error_message,
                ),
            )
    except Exception:
        logger.exception(f"Failed to write audit log for action={action}")


def resolve_failure_in_db(
    client_id: int | str, reason: str, connection: Connection[DictCursor]
) -> None:
    """Marks a failure as resolved by bumping reminded past the display threshold."""
    sql = f"UPDATE {TABLE_FAILURE} SET reminded = reminded + 100 WHERE clientId = %s AND reason = %s"
    with connection.cursor() as cursor:
        cursor.execute(sql, (int(client_id), reason))
    connection.commit()


@provide_connection
def put_appointment_in_db(
    appointment_id: str,
    client_id: int,
    evaluator_npi: int,
    cpt: str,
    start_time: datetime,
    end_time: datetime,
    connection: Connection[DictCursor],
    da_eval: Literal["EVAL", "DA", "DAEVAL"] | None = None,
    asd_adhd: Literal["ASD", "ADHD", "ASD+ADHD", "ASD+LD", "ADHD+LD", "LD"]
    | None = None,
    cancelled: bool | None = False,
    location: str | None = None,
    gcal_event_id: str | None = None,
    gcal_event_title: str | None = None,
    confirmed_at: datetime | None = None,
    billing_only: bool = False,
    placeholder: bool = False,
) -> tuple[bool, bool]:
    """Inserts or updates an appointment.

    Returns (created, rescheduled): whether a new appointment row was created, and
    whether an existing appointment's startTime changed (i.e. it was moved), for
    the run summary shown in the app.
    """
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT 1 FROM `{TABLE_CLIENT}` WHERE id = %s", (client_id,))
        if not cursor.fetchone():
            logger.warning(
                f"Skipping appointment {appointment_id}: no client row found for client_id={client_id}"
            )
            return False, False

        cursor.execute(
            f"""SELECT startTime, endTime, confirmedAt, cancelled, evaluatorNpi, daEval,
                       asdAdhd, locationKey, calendarEventId, cpt, calendarEventTitle,
                       billingOnly
                FROM `{TABLE_APPOINTMENT}` WHERE id = %s""",
            (appointment_id,),
        )
        existing = cursor.fetchone()
        # pymysql always returns naive datetimes (representing UTC, since
        # that's what's stored); start_time/end_time are UTC-aware, so compare
        # on the naive wall-clock value.
        start_time_naive_utc = start_time.replace(tzinfo=None)
        end_time_naive_utc = end_time.replace(tzinfo=None)

        rescheduled = False
        if existing is None:
            record_audit_log(
                connection,
                "python.appointments.create",
                client_id,
                "system:csv-sync",
                "TA import",
                detail={
                    "appointmentId": appointment_id,
                    "startTime": start_time_naive_utc.isoformat(),
                    "endTime": end_time_naive_utc.isoformat(),
                    "evaluatorNpi": evaluator_npi,
                    "cpt": cpt,
                    "daEval": da_eval,
                    "asdAdhd": asd_adhd,
                    "cancelled": bool(cancelled),
                    "billingOnly": billing_only,
                },
            )
        else:
            rescheduled = existing["startTime"] != start_time_naive_utc
            if rescheduled:
                logger.warning(
                    f"Appointment {appointment_id}: startTime changed from {existing['startTime']} to {start_time_naive_utc}"
                    + (
                        f" - confirmedAt will be cleared (was {existing['confirmedAt']})"
                        if existing["confirmedAt"] is not None
                        else ""
                    )
                )
                record_audit_log(
                    connection,
                    "python.appointments.reschedule",
                    client_id,
                    "system:csv-sync",
                    "TA import",
                    detail={
                        "appointmentId": appointment_id,
                        "oldStartTime": existing["startTime"].isoformat(),
                        "newStartTime": start_time_naive_utc.isoformat(),
                    },
                )

            # cancelled resets to False on a reschedule regardless of the incoming
            # value, mirroring the CASE logic in the UPDATE below.
            effective_cancelled = False if rescheduled else bool(cancelled)
            existing_cancelled = bool(existing["cancelled"])
            if effective_cancelled != existing_cancelled:
                record_audit_log(
                    connection,
                    "python.appointments.cancel"
                    if effective_cancelled
                    else "python.appointments.uncancel",
                    client_id,
                    "system:csv-sync",
                    "TA import",
                    detail={"appointmentId": appointment_id},
                )

            # Fields the UPDATE below only overwrites when the incoming value is
            # non-null, so compute what each field will actually become before
            # diffing against the existing row.
            effective = {
                "endTime": end_time_naive_utc,
                "evaluatorNpi": evaluator_npi,
                "daEval": da_eval if da_eval is not None else existing["daEval"],
                "asdAdhd": asd_adhd if asd_adhd is not None else existing["asdAdhd"],
                "locationKey": location
                if location is not None
                else existing["locationKey"],
                "calendarEventId": gcal_event_id
                if gcal_event_id is not None
                else existing["calendarEventId"],
                "cpt": cpt,
                "calendarEventTitle": gcal_event_title
                if gcal_event_title is not None
                else existing["calendarEventTitle"],
                "billingOnly": billing_only,
            }
            diff = {
                field: {"old": existing[field], "new": new_value}
                for field, new_value in effective.items()
                if new_value != existing[field]
            }
            if diff:
                record_audit_log(
                    connection,
                    "python.appointments.update",
                    client_id,
                    "system:csv-sync",
                    "TA import",
                    detail={"appointmentId": appointment_id, "changes": diff},
                )

    sql = f"""
        INSERT INTO `{TABLE_APPOINTMENT}` (id, clientId, evaluatorNpi, startTime, endTime, daEval, asdAdhd, cancelled, locationKey, calendarEventId, cpt, calendarEventTitle, confirmedAt, billingOnly, placeholder)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            clientId = VALUES(clientId),
            evaluatorNpi = VALUES(evaluatorNpi),
            endTime = VALUES(endTime),
            daEval = CASE WHEN VALUES(daEval) IS NOT NULL THEN VALUES(daEval) ELSE daEval END,
            asdAdhd = CASE WHEN VALUES(asdAdhd) IS NOT NULL THEN VALUES(asdAdhd) ELSE asdAdhd END,
            cancelled = CASE WHEN startTime != VALUES(startTime) THEN 0 ELSE VALUES(cancelled) END,
            rescheduled = CASE WHEN startTime != VALUES(startTime) THEN 0 ELSE rescheduled END,
            locationKey = CASE WHEN VALUES(locationKey) IS NOT NULL THEN VALUES(locationKey) ELSE locationKey END,
            calendarEventId = CASE WHEN VALUES(calendarEventId) IS NOT NULL THEN VALUES(calendarEventId) ELSE calendarEventId END,
            cpt = VALUES(cpt),
            calendarEventTitle = CASE WHEN VALUES(calendarEventTitle) IS NOT NULL THEN VALUES(calendarEventTitle) ELSE calendarEventTitle END,
            confirmedAt = CASE WHEN startTime != VALUES(startTime) THEN NULL WHEN confirmedAt IS NOT NULL THEN confirmedAt WHEN VALUES(confirmedAt) IS NOT NULL THEN VALUES(confirmedAt) ELSE NULL END,
            billingOnly = VALUES(billingOnly),
            placeholder = VALUES(placeholder),
            -- startTime goes last: MySQL applies assignments left to right, so the
            -- CASE checks above must still see the old startTime.
            startTime = VALUES(startTime);
    """
    params = (
        appointment_id,
        client_id,
        evaluator_npi,
        start_time,
        end_time,
        da_eval,
        asd_adhd,
        cancelled,
        location,
        gcal_event_id,
        cpt,
        gcal_event_title,
        confirmed_at,
        billing_only,
        placeholder,
    )

    with connection.cursor() as cursor:
        cursor.execute(sql, params)
        if rescheduled:
            # Reminder logs are kept as history; sends before this moment no
            # longer count, so the moved appointment gets its reminders again.
            cursor.execute(
                f"UPDATE `{TABLE_APPOINTMENT}` SET remindersResetAt = UTC_TIMESTAMP() WHERE id = %s",
                (appointment_id,),
            )
        connection.commit()

    return existing is None, rescheduled


@provide_connection
def get_evaluator_email(npi: int, connection: Connection[DictCursor]) -> str | None:
    """Returns the evaluator's email (used as their Google Calendar id), or None."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT email FROM {TABLE_EVALUATOR} WHERE npi = %s", (npi,))
        row = cursor.fetchone()
        return row["email"] if row else None


@provide_connection
def get_evaluator_emails(
    npis: list[int], connection: Connection[DictCursor]
) -> dict[int, str]:
    """Returns a map of npi -> email for the given evaluator NPIs."""
    if not npis:
        return {}
    placeholders = ", ".join(["%s"] * len(npis))
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT npi, email FROM {TABLE_EVALUATOR} WHERE npi IN ({placeholders})",
            tuple(npis),
        )
        return {row["npi"]: row["email"] for row in cursor.fetchall()}


@provide_connection
def get_client_name(client_id: int, connection: Connection[DictCursor]) -> str | None:
    """Returns the client's full name, or None if not found."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT fullName FROM {TABLE_CLIENT} WHERE id = %s", (client_id,)
        )
        row = cursor.fetchone()
        return row["fullName"] if row else None


@provide_connection
def get_client_dob(client_id: int, connection: Connection[DictCursor]) -> date | None:
    """Returns the client's date of birth, or None if not found."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT dob FROM {TABLE_CLIENT} WHERE id = %s", (client_id,))
        row = cursor.fetchone()
        return row["dob"] if row else None


@provide_connection
def get_client_asd_adhd(
    client_id: int, connection: Connection[DictCursor]
) -> str | None:
    """Returns the client's evaluation type (ASD, ADHD, LD, ...), or None if unset."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT asdAdhd FROM {TABLE_CLIENT} WHERE id = %s", (client_id,)
        )
        row = cursor.fetchone()
        return row["asdAdhd"] if row else None


@provide_connection
def get_client_language_note(
    client_id: int, connection: Connection[DictCursor]
) -> str | None:
    """Returns the language and interpreter text for a calendar title, or None.

    The language shows only when it is not English. The interpreter shows when
    the client has one. Examples: "Spanish", "Spanish, interpreter Ana Lopez".
    """
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT c.language, i.name AS interpreterName FROM {TABLE_CLIENT} c "
            f"LEFT JOIN {TABLE_INTERPRETER} i ON c.interpreterId = i.id "
            "WHERE c.id = %s",
            (client_id,),
        )
        row = cursor.fetchone()
    if not row:
        return None
    language = (row["language"] or "").strip()
    parts = []
    if language and language.lower() != "english":
        parts.append(language)
    if row["interpreterName"]:
        parts.append(f"interpreter {row['interpreterName']}")
    return ", ".join(parts) or None


@provide_connection
def get_client_drive_id(
    client_id: int, connection: Connection[DictCursor]
) -> str | None:
    """Returns the client's Google Drive folder id, or None if not found or unset."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT driveId FROM {TABLE_CLIENT} WHERE id = %s", (client_id,)
        )
        row = cursor.fetchone()
        return row["driveId"] if row else None


@provide_connection
def get_appointment_calendar_title(
    appointment_id: str, connection: Connection[DictCursor]
) -> str | None:
    """Returns the title of an appointment's Google Calendar event, or None if
    the appointment is missing or has no recorded title."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT calendarEventTitle FROM `{TABLE_APPOINTMENT}` WHERE id = %s",
            (appointment_id,),
        )
        row = cursor.fetchone()
    return row["calendarEventTitle"] if row else None


@provide_connection
def get_placeholder_appointment(
    appointment_id: str, connection: Connection[DictCursor]
) -> dict | None:
    """Returns a placeholder appointment's id, clientId, evaluatorNpi, daEval,
    calendarEventId, calendarEventTitle, startTime and the evaluator's email (their calendar id), or None if not
    found or not a placeholder.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT a.id, a.clientId, a.evaluatorNpi, a.daEval, a.calendarEventId,
                   a.calendarEventTitle, a.startTime, e.email AS evaluatorEmail
            FROM `{TABLE_APPOINTMENT}` a
            JOIN {TABLE_EVALUATOR} e ON e.npi = a.evaluatorNpi
            WHERE a.id = %s AND a.placeholder = 1
            """,
            (appointment_id,),
        )
        return cursor.fetchone()


# Placeholders are created with this id prefix. A placeholder staff marked as
# booked stops being flagged `placeholder` (so it shows as a real appointment)
# but keeps the prefix, so the TA sync still recognizes it as the hold to replace.
PLACEHOLDER_ID_PREFIX = "plchldr-"
# `%%` is a literal `%` in a parameterized query.
_HOLD_ROW_CONDITION = f"(a.placeholder = 1 OR a.id LIKE '{PLACEHOLDER_ID_PREFIX}%%')"


@provide_connection
def set_appointment_calendar_title(
    appointment_id: str, title: str, connection: Connection[DictCursor]
) -> None:
    """Records the title of an appointment's Google Calendar event."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE `{TABLE_APPOINTMENT}` SET calendarEventTitle = %s WHERE id = %s",
            (title, appointment_id),
        )
        connection.commit()


@provide_connection
def mark_placeholder_booked(
    appointment_id: str, title: str, connection: Connection[DictCursor]
) -> None:
    """Turns a placeholder into a regular (non-placeholder) appointment with the
    given calendar event title. The row keeps its id until TA's real appointment
    replaces it."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            UPDATE `{TABLE_APPOINTMENT}`
            SET placeholder = 0, calendarEventTitle = %s
            WHERE id = %s AND placeholder = 1
            """,
            (title, appointment_id),
        )
        connection.commit()


@provide_connection
def get_client_placeholder_appointments(
    client_id: int, connection: Connection[DictCursor]
) -> list[dict]:
    """Returns a client's placeholder appointments, including ones marked as
    booked that TA hasn't replaced yet (id, placeholder flag, daEval, startTime,
    calendarEventId, and the evaluator's email, which is their calendar id).
    startTime is a naive datetime representing UTC.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT a.id, a.placeholder, a.daEval, a.startTime, a.calendarEventId,
                   e.email AS evaluatorEmail
            FROM `{TABLE_APPOINTMENT}` a
            LEFT JOIN {TABLE_EVALUATOR} e ON e.npi = a.evaluatorNpi
            WHERE a.clientId = %s AND {_HOLD_ROW_CONDITION}
            """,
            (client_id,),
        )
        return list(cursor.fetchall())


@provide_connection
def delete_superseded_placeholder(
    placeholder_id: str,
    client_id: int,
    replaced_by_appointment_id: str,
    detail: dict,
    connection: Connection[DictCursor],
) -> None:
    """Deletes a placeholder appointment that a real TA appointment replaced,
    recording the swap in the audit log in the same transaction. `detail` holds
    the extra context to log (hold event, how it matched, calendar delete outcome)."""
    record_audit_log(
        connection,
        "python.appointments.placeholder_replaced",
        client_id,
        "system:csv-sync",
        "TA import",
        detail={
            "placeholderId": placeholder_id,
            "replacedByAppointmentId": replaced_by_appointment_id,
            **detail,
        },
    )
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            DELETE FROM `{TABLE_APPOINTMENT}`
            WHERE id = %s
              AND (placeholder = 1 OR id LIKE '{PLACEHOLDER_ID_PREFIX}%%')
            """,
            (placeholder_id,),
        )
        connection.commit()


SYSTEM_ACTOR = ("system:python", "Python script")


@provide_connection
def record_gcal_event_change(
    action: str,
    client_id: int | None,
    detail: dict,
    actor: tuple[str, str] | None,
    connection: Connection[DictCursor],
) -> None:
    """Records a change made to a Google Calendar event (title edit or delete)
    in the audit log. actor is the (user id, email) behind the change, or None
    for a system job. Best-effort like record_audit_log."""
    actor_id, actor_email = actor or SYSTEM_ACTOR
    record_audit_log(
        connection, action, client_id, actor_id, actor_email, detail=detail
    )
    connection.commit()


@provide_connection
def delete_appointment(appointment_id: str, connection: Connection[DictCursor]) -> None:
    """Deletes an appointment row. Only ever called for placeholder appointments,
    gated by get_placeholder_appointment's placeholder=1 check beforehand."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"DELETE FROM `{TABLE_APPOINTMENT}` WHERE id = %s AND placeholder = 1",
            (appointment_id,),
        )
        connection.commit()


@provide_connection
def get_evaluators_with_blocked_locations(
    connection: Connection[DictCursor],
    npi: int | None = None,
):
    """Fetches evaluators from the database, including their blocked zip codes and school districts.

    Archived evaluators are excluded: they are not eligible for any client, so
    they must never land in emr_client_eval or the matching math.

    Pass npi to fetch a single evaluator; omit to fetch all.
    """
    evaluators: dict[int, dict] = {}
    evaluator_filter = (
        "WHERE npi = %s AND archived = 0" if npi is not None else "WHERE archived = 0"
    )
    npi_join_filter = "WHERE bsd.evaluatorNpi = %s" if npi is not None else ""
    npi_zip_filter = "WHERE evaluatorNpi = %s" if npi is not None else ""
    npi_ins_filter = "WHERE eti.evaluatorNpi = %s" if npi is not None else ""
    params = (npi,) if npi is not None else ()

    with connection.cursor() as cursor:
        cursor.execute(f"SELECT * FROM {TABLE_EVALUATOR} {evaluator_filter}", params)
        for row in cursor.fetchall():
            evaluators[row["npi"]] = {
                **row,
                "blockedSchoolDistricts": [],
                "blockedZipCodes": [],
            }

        cursor.execute(
            f"""
            SELECT bsd.evaluatorNpi, sd.fullName AS schoolDistrictName
            FROM {TABLE_BLOCKED_SCHOOL_DISTRICT} AS bsd
            JOIN {TABLE_SCHOOL_DISTRICT} AS sd ON bsd.schoolDistrictId = sd.id
            {npi_join_filter}
            """,
            params,
        )
        for row in cursor.fetchall():
            if row["evaluatorNpi"] in evaluators:
                evaluators[row["evaluatorNpi"]]["blockedSchoolDistricts"].append(
                    row["schoolDistrictName"]
                )

        cursor.execute(
            f"SELECT evaluatorNpi, zipCode FROM {TABLE_BLOCKED_ZIP_CODE} {npi_zip_filter}",
            params,
        )
        for row in cursor.fetchall():
            if row["evaluatorNpi"] in evaluators:
                evaluators[row["evaluatorNpi"]]["blockedZipCodes"].append(
                    row["zipCode"]
                )

        cursor.execute(
            f"""
            SELECT eti.evaluatorNpi, i.shortName
            FROM {TABLE_EVALUATORS_TO_INSURANCES} AS eti
            JOIN {TABLE_INSURANCE} AS i ON eti.insuranceId = i.id
            {npi_ins_filter}
            """,
            params,
        )
        for row in cursor.fetchall():
            if row["evaluatorNpi"] in evaluators:
                evaluators[row["evaluatorNpi"]][row["shortName"]] = True

    return evaluators


@provide_connection
def _get_existing_client_eval_links(
    connection: Connection[DictCursor],
) -> dict[str, set[str]]:
    """Gets all existing client-evaluator relationships from the database."""
    existing_links: dict[str, set[str]] = {}

    with connection.cursor() as cursor:
        sql = f"SELECT clientId, evaluatorNpi FROM {TABLE_CLIENT_EVAL}"
        try:
            cursor.execute(sql)
            results = cursor.fetchall()
            for row in results:
                client_id_str = str(row["clientId"])
                evaluator_npi_str = str(row["evaluatorNpi"])
                if client_id_str not in existing_links:
                    existing_links[client_id_str] = set()
                existing_links[client_id_str].add(evaluator_npi_str)
            logger.debug(
                f"Found {len(results)} existing client-evaluator relationships"
            )
        except Exception as e:
            logger.error(f"Failed to fetch existing relationships: {e}")

    return existing_links


@provide_connection
def _delete_client_eval_links(
    client_id: str,
    evaluator_npis: set[str],
    connection: Connection[DictCursor],
) -> None:
    """Deletes specific client-evaluator relationships from the database."""
    if not evaluator_npis:
        return

    placeholders = ",".join(["%s"] * len(evaluator_npis))
    sql = f"DELETE FROM {TABLE_CLIENT_EVAL} WHERE clientId = %s AND evaluatorNpi IN ({placeholders})"
    params = [client_id, *list(evaluator_npis)]

    with connection.cursor() as cursor:
        try:
            cursor.execute(sql, params)
            connection.commit()
            logger.debug(
                f"Deleted {len(evaluator_npis)} relationships for client {client_id}"
            )
        except Exception as e:
            logger.error(f"Failed to delete relationships for client {client_id}: {e}")
            connection.rollback()


@provide_connection
def _insert_client_eval_links(
    client_id: str,
    evaluator_npis: set[str],
    connection: Connection[DictCursor],
) -> None:
    """Inserts specific client-evaluator relationships."""
    if not evaluator_npis:
        return

    sql = f"""
    INSERT INTO {TABLE_CLIENT_EVAL} (clientId, evaluatorNpi)
    VALUES (%s, %s)
    ON DUPLICATE KEY UPDATE
        clientId = VALUES(clientId),
        evaluatorNpi = VALUES(evaluatorNpi)
    """
    with connection.cursor() as cursor:
        cursor.executemany(sql, [(client_id, npi) for npi in evaluator_npis])
    connection.commit()


@provide_connection
def _delete_all_relationships_for_clients(
    client_ids: set[str], connection: Connection[DictCursor]
) -> None:
    """Deletes all relationships for specific clients."""
    if not client_ids:
        return

    placeholders = ",".join(["%s"] * len(client_ids))
    sql = f"DELETE FROM {TABLE_CLIENT_EVAL} WHERE clientId IN ({placeholders})"
    params = list(client_ids)

    with connection.cursor() as cursor:
        try:
            cursor.execute(sql, params)
            deleted_count = cursor.rowcount
            connection.commit()
            logger.debug(
                f"Deleted {deleted_count} existing relationships for {len(client_ids)} clients"
            )
        except Exception as e:
            logger.error(f"Failed to delete relationships for clients: {e}")
            connection.rollback()


def _replace_client_eval_links(
    client_id: str, evaluator_npis: set[str], connection: Connection[DictCursor]
) -> None:
    """Replaces all of a client's evaluator links in one transaction, so a
    failure partway through leaves the old links in place instead of none."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"DELETE FROM {TABLE_CLIENT_EVAL} WHERE clientId = %s", (client_id,)
            )
            if evaluator_npis:
                cursor.executemany(
                    f"INSERT INTO {TABLE_CLIENT_EVAL} (clientId, evaluatorNpi) VALUES (%s, %s)",
                    [(client_id, npi) for npi in evaluator_npis],
                )
        connection.commit()
    except Exception:
        connection.rollback()
        raise


@provide_connection
def insert_by_matching_criteria_incremental(
    clients: pd.DataFrame,
    evaluators: dict,
    connection: Connection[DictCursor],
    progress_callback: Callable[[int, int], None] | None = None,
    restrict_to_npis: set[str] | None = None,
    row_errors: list[tuple[str, str, str]] | None = None,
) -> int:
    """Inserts client-provider links based on matching criteria using incremental updates.

    Returns the number of clients whose evaluator matches changed.

    `evaluators` must be the full eligible-evaluator set, since the matching
    math (for example "does any evaluator accept this primary insurance") is
    computed across all of them. To reconcile only some evaluators' links
    without touching the rest, pass their NPIs as `restrict_to_npis`: adds and
    removes are then limited to that set, so a single evaluator can be
    rematched without wiping every other evaluator's links for each client.

    When `row_errors` is passed, a client whose links fail to write is
    skipped (and left for the next run) instead of aborting the whole batch,
    and its failure is appended as (reason, client_hash, name) for the run
    summary shown in the app.
    """
    logger.debug("Starting incremental client-evaluator matching...")

    existing_links = _get_existing_client_eval_links(connection=connection)
    insurance_mappings = get_insurance_mappings(connection=connection)

    total = len(clients)
    processed_count = 0
    updated_count = 0
    report_interval = 500

    for _, client in clients.iterrows():
        client_id_raw = get_column(client, "CLIENT_ID")
        client_id = str(client_id_raw)

        if not client_id or client_id in {"nan", "None"}:
            logger.warning(
                f"Skipping client with invalid ID: {client.get('FIRSTNAME')} {client.get('LASTNAME')}"
            )
            continue

        processed_count += 1
        if processed_count % report_interval == 0:
            logger.info(
                f"Processed {processed_count} clients, updated {updated_count}..."
            )
            if progress_callback:
                progress_callback(processed_count, total)

        eligible_evaluators_by_district = utils.relationships.match_by_school_district(
            client, evaluators
        )
        eligible_evaluators_by_insurance = utils.relationships.match_by_insurance(
            client, evaluators, insurance_mappings
        )
        current_should_be = set(
            set(eligible_evaluators_by_district) & set(eligible_evaluators_by_insurance)
        )
        current_should_be = {str(npi) for npi in current_should_be}
        current_exists = existing_links.get(client_id, set())

        to_add = current_should_be - current_exists
        to_remove = current_exists - current_should_be

        if restrict_to_npis is not None:
            to_add &= restrict_to_npis
            to_remove &= restrict_to_npis

        if to_add or to_remove:
            try:
                if to_remove:
                    _delete_client_eval_links(
                        client_id, to_remove, connection=connection
                    )
                if to_add:
                    _insert_client_eval_links(client_id, to_add, connection=connection)
            except Exception as e:
                logger.error(
                    f"Failed to update evaluator matches for client {client_id}: {e}"
                )
                if row_errors is not None:
                    row_errors.append(
                        (
                            "Failed to update evaluator matches",
                            str(get_column(client, "HASH") or client_id),
                            get_full_name(
                                get_column(client, "FIRSTNAME"),
                                get_column(client, "LASTNAME"),
                                get_column(client, "PREFERRED_NAME"),
                            ),
                        )
                    )
                continue
            updated_count += 1
            existing_links[client_id] = (current_exists - to_remove) | to_add

    if progress_callback:
        progress_callback(processed_count, total)

    logger.info(
        f"Completed incremental matching: {processed_count} clients processed, {updated_count} clients updated"
    )
    return updated_count


@provide_connection
def insert_by_matching_criteria_client_specific(
    clients: pd.DataFrame,
    evaluators: dict,
    specific_client_ids: set[str],
    connection: Connection[DictCursor],
    row_errors: list[tuple[str, str, str]] | None = None,
) -> int:
    """Updates client-evaluator relationships for specific clients only.

    Returns the number of clients whose evaluator matches changed.

    When `row_errors` is passed, a client whose links fail to write is
    skipped instead of aborting the whole batch, and its failure is
    appended as (reason, client_hash, name) for the run summary shown in
    the app.
    """
    logger.debug(
        f"Starting client-specific matching for {len(specific_client_ids)} clients..."
    )

    specific_client_ids = {str(client_id).strip() for client_id in specific_client_ids}
    clients_to_process = clients[
        clients["CLIENT_ID"].astype(str).isin(list(specific_client_ids))
    ]

    # Requested clients with no row to match against just lose their links.
    _delete_all_relationships_for_clients(
        specific_client_ids - set(clients_to_process["CLIENT_ID"].astype(str)),
        connection=connection,
    )
    insurance_mappings = get_insurance_mappings(connection=connection)

    updated_count = 0

    for _, client in clients_to_process.iterrows():
        client_id_raw = get_column(client, "CLIENT_ID")
        client_id = str(client_id_raw)

        if not client_id or client_id in {"nan", "None"}:
            continue

        eligible_evaluators_by_district = utils.relationships.match_by_school_district(
            client, evaluators
        )
        eligible_evaluators_by_insurance = utils.relationships.match_by_insurance(
            client, evaluators, insurance_mappings
        )
        matched_evaluator_npis = {
            str(npi)
            for npi in set(eligible_evaluators_by_district)
            & set(eligible_evaluators_by_insurance)
        }

        full_name = (
            f"{client.get('FIRSTNAME', '')} {client.get('LASTNAME', '')}".strip()
        )
        try:
            _replace_client_eval_links(
                client_id, matched_evaluator_npis, connection=connection
            )
        except Exception as e:
            logger.error(
                f"Failed to update evaluator matches for client {client_id}: {e}"
            )
            if row_errors is not None:
                row_errors.append(
                    (
                        "Failed to update evaluator matches",
                        str(get_column(client, "HASH") or client_id),
                        full_name,
                    )
                )
            continue

        updated_count += 1
        logger.debug(
            f"Updated relationships for {full_name} (ID: {client_id}): {len(matched_evaluator_npis)} matches"
        )

    logger.info(f"Completed client-specific matching: {updated_count} clients updated")
    return updated_count


def insert_by_matching_criteria(
    clients: pd.DataFrame,
    evaluators: dict,
    connection: Connection[DictCursor],
    force_client_ids: set[str] | None = None,
    progress_callback: Callable[[int, int], None] | None = None,
    row_errors: list[tuple[str, str, str]] | None = None,
) -> int:
    """Enhanced client-evaluator matching with options for full or partial updates.

    Returns the number of clients whose evaluator matches changed.

    When `row_errors` is passed, a client whose links fail to write is
    skipped instead of aborting the whole batch; see
    `insert_by_matching_criteria_incremental`.
    """
    if force_client_ids:
        logger.info(
            f"Force-updating relationships for {len(force_client_ids)} specific clients"
        )
        return insert_by_matching_criteria_client_specific(
            clients,
            evaluators,
            force_client_ids,
            connection=connection,
            row_errors=row_errors,
        )
    logger.info("Running incremental update for all clients")
    return insert_by_matching_criteria_incremental(
        clients,
        evaluators,
        connection=connection,
        progress_callback=progress_callback,
        row_errors=row_errors,
    )


@provide_connection
def get_insurance_mappings(
    connection: Connection[DictCursor],
) -> dict[str, str]:
    """Fetches insurance aliases and their canonical short names from the database."""
    mappings: dict[str, str] = {}

    with connection.cursor() as cursor:
        sql_short = f"SELECT shortName FROM {TABLE_INSURANCE}"
        cursor.execute(sql_short)
        for row in cursor.fetchall():
            mappings[row["shortName"]] = row["shortName"]

        sql_aliases = f"""
            SELECT
                ia.name AS alias,
                i.shortName
            FROM
                {TABLE_INSURANCE_ALIAS} AS ia
            JOIN
                {TABLE_INSURANCE} AS i
            ON
                ia.insuranceId = i.id
        """
        cursor.execute(sql_aliases)
        for row in cursor.fetchall():
            mappings[row["alias"]] = row["shortName"]

    return mappings


@provide_connection
def get_client_id_to_asd_adhd_map(
    connection: Connection[DictCursor],
) -> dict[int, str]:
    """Returns a dictionary mapping client ID (int) to their asdAdhd value (str)."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id, asdAdhd FROM {TABLE_CLIENT}")
            results = cursor.fetchall()
            return {row["id"]: row["asdAdhd"] for row in results if row["asdAdhd"]}
    except Exception:
        logger.exception("Error fetching client ID to asdAdhd map")
        return {}


@provide_connection
def get_all_evaluators_npi_map(
    connection: Connection[DictCursor],
) -> dict[str, int]:
    """Gets a map of email (str) to NPI (int) for all evaluators."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT npi, email FROM {TABLE_EVALUATOR}")
        results = cursor.fetchall()
        return {row["email"]: row["npi"] for row in results}


@provide_connection
def get_archived_evaluator_npis(connection: Connection[DictCursor]) -> set[int]:
    """Returns the NPIs of archived evaluators, who have no live Google Calendar."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT npi FROM {TABLE_EVALUATOR} WHERE archived = 1")
        return {row["npi"] for row in cursor.fetchall()}


@provide_connection
def get_npi_to_name_map(
    connection: Connection[DictCursor],
) -> dict[int, str]:
    """Returns a dictionary mapping NPI (int) to Evaluator Name (str)."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT npi, providerName FROM {TABLE_EVALUATOR}")
            results = cursor.fetchall()
            return {row["npi"]: row["providerName"] for row in results}
    except Exception:
        logger.exception("Error fetching NPI to Name map")
        return {}


@provide_connection
def get_queue_notify_users(connection: Connection[DictCursor]):
    """Returns a list of users who have the reports:notifications permission (directly or through their role) and no active claimed report."""
    users = []
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
                SELECT
                    u.email, u.name, u.permissions, u.claimedReportFolder,
                    u.blockedEvaluatorNpis, r.permissions AS role_permissions
                FROM {TABLE_USER} u
                LEFT JOIN {TABLE_ROLE} r ON u.roleId = r.id
                WHERE u.archived = 0
            """
        )
        rows = cursor.fetchall()

        for row in rows:
            permissions = effective_permissions(
                row["permissions"], row["role_permissions"]
            )
            if (
                has_permission(permissions, "reports:notifications")
                and not row["claimedReportFolder"]
            ):
                users.append(row)

    return users


@provide_connection
def get_exclusion_check_notify_users(connection: Connection[DictCursor]):
    """Returns a list of users who have the settings:exclusion-check:notifications permission (directly or through their role)."""
    users = []
    with connection.cursor() as cursor:
        cursor.execute(
            f"""
                SELECT u.email, u.name, u.permissions, r.permissions AS role_permissions
                FROM {TABLE_USER} u
                LEFT JOIN {TABLE_ROLE} r ON u.roleId = r.id
                WHERE u.archived = 0
            """
        )
        rows = cursor.fetchall()

        for row in rows:
            permissions = effective_permissions(
                row["permissions"], row["role_permissions"]
            )
            if has_permission(permissions, "settings:exclusion-check:notifications"):
                users.append(row)

    return users


@provide_connection
def get_active_workers(connection: Connection[DictCursor]):
    """Returns non-archived users and evaluators to screen against exclusion lists.

    Each row has `name`, `email`, and `npi` (None for plain users).
    """
    workers = []
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT name, email FROM {TABLE_USER} WHERE archived = 0")
        workers.extend(
            {"name": row["name"], "email": row["email"], "npi": None}
            for row in cursor.fetchall()
        )

        cursor.execute(
            f"SELECT providerName AS name, email, npi FROM {TABLE_EVALUATOR} WHERE archived = 0"
        )
        workers.extend(
            {"name": row["name"], "email": row["email"], "npi": row["npi"]}
            for row in cursor.fetchall()
        )

    return workers


@provide_connection
def get_most_recent_non_billing_evaluator_npi(
    client_id: str, connection: Connection[DictCursor]
) -> int | None:
    """Returns the evaluator NPI from the most recent non-billing-only appointment for the client."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"SELECT evaluatorNpi FROM `{TABLE_APPOINTMENT}` "
                "WHERE clientId = %s AND billingOnly = 0 AND cancelled = 0 AND placeholder = 0 "
                "ORDER BY startTime DESC LIMIT 1",
                (client_id,),
            )
            row = cursor.fetchone()
            return row["evaluatorNpi"] if row else None
    except Exception:
        logger.exception(f"Error fetching evaluator NPI for client {client_id}")
        return None


@provide_connection
def get_upcoming_appointments_for_client_folders(
    connection: Connection[DictCursor],
) -> list[dict]:
    """Find the upcoming appointment that decides each client's Drive folder and its name.

    A client is skipped (not returned) if they have more than one future
    non-cancelled, non-rescheduled, non-billing-only, non-placeholder appointment,
    since it's then ambiguous which evaluator's folder the client's folder should
    move to. `needs_move` is 1 when the folder hasn't already been moved for that
    appointment's evaluator and eval/non-eval target, per
    `client.driveFolderEvaluatorNpi` and `client.driveFolderIsEval`. There's no
    lead-time window: a client is returned as soon as we learn of the qualifying
    future appointment. Past appointments are never returned.

    `filed_appointment_took_place` is 1 when the appointment the folder was last
    filed for (`client.driveFolderAppointmentId`) is over and wasn't cancelled.
    """
    sql = f"""
        SELECT
            t.*,
            (
                drive_folder_evaluator_npi IS NULL
                OR drive_folder_evaluator_npi != evaluator_npi
                OR drive_folder_is_eval != target_is_eval
            ) AS needs_move
        FROM (
            SELECT
                a.id AS appointment_id,
                a.clientId AS client_id,
                a.evaluatorNpi AS evaluator_npi,
                a.startTime AS appointment_start_time,
                a.daEval AS da_eval,
                a.asdAdhd AS asd_adhd,
                c.fullName AS client_name,
                c.firstName AS client_first_name,
                c.driveId AS client_drive_id,
                c.driveFolderEvaluatorNpi AS drive_folder_evaluator_npi,
                c.driveFolderIsEval AS drive_folder_is_eval,
                c.driveFolderAppointmentId AS filed_appointment_id,
                c.driveFolderOriginId AS origin_folder_id,
                c.driveFolderPlacedId AS placed_folder_id,
                COALESCE(
                    filed.startTime <= %s
                    AND filed.cancelled = 0
                    AND filed.rescheduled = 0,
                    0
                ) AS filed_appointment_took_place,
                e.providerName AS evaluator_name,
                e.driveFolderId AS evaluator_drive_folder_id,
                e.evalDriveFolderId AS evaluator_eval_drive_folder_id,
                e.writesOwnReports AS writes_own_reports,
                CASE
                    WHEN a.daEval = 'EVAL' AND e.evalDriveFolderId IS NOT NULL THEN 1
                    ELSE 0
                END AS target_is_eval,
                COUNT(*) OVER (PARTITION BY a.clientId) AS appt_count
            FROM `{TABLE_APPOINTMENT}` a
            JOIN `{TABLE_CLIENT}` c ON c.id = a.clientId
            JOIN `{TABLE_EVALUATOR}` e ON e.npi = a.evaluatorNpi
            LEFT JOIN `{TABLE_APPOINTMENT}` filed
                ON filed.id = c.driveFolderAppointmentId
            WHERE a.startTime > %s
              AND a.cancelled = 0
              AND a.rescheduled = 0
              AND a.billingOnly = 0
              AND a.placeholder = 0
        ) t
        WHERE appt_count = 1
    """
    now = now_utc().replace(tzinfo=None)
    with connection.cursor() as cursor:
        cursor.execute(sql, (now, now))
        return list(cursor.fetchall())


@provide_connection
def get_client_folders_for_cancelled_appointments(
    connection: Connection[DictCursor],
) -> list[dict]:
    """Find clients whose Drive folder is filed for an appointment that was cancelled.

    A client with any other future real appointment is left out: their folder is
    refiled for that appointment instead of being put back.
    """
    sql = f"""
        SELECT
            c.id AS client_id,
            c.fullName AS client_name,
            c.driveId AS client_drive_id,
            c.driveFolderOriginId AS origin_folder_id,
            c.driveFolderPlacedId AS placed_folder_id
        FROM `{TABLE_CLIENT}` c
        JOIN `{TABLE_APPOINTMENT}` filed ON filed.id = c.driveFolderAppointmentId
        WHERE (filed.cancelled = 1 OR filed.rescheduled = 1)
          AND c.driveId IS NOT NULL
          AND c.driveId NOT IN ('', 'N/A')
          AND NOT EXISTS (
              SELECT 1
              FROM `{TABLE_APPOINTMENT}` a
              WHERE a.clientId = c.id
                AND a.startTime > %s
                AND a.cancelled = 0
                AND a.rescheduled = 0
                AND a.billingOnly = 0
                AND a.placeholder = 0
          )
    """
    with connection.cursor() as cursor:
        cursor.execute(sql, (now_utc().replace(tzinfo=None),))
        return list(cursor.fetchall())


@provide_connection
def set_client_drive_folder_appointment(
    client_id: int,
    appointment_id: str,
    origin_folder_id: str | None,
    placed_folder_id: str | None,
    connection: Connection[DictCursor],
) -> None:
    """Record the appointment a client's Drive folder is filed for, where the folder
    was before that, and where it was filed."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE `{TABLE_CLIENT}` SET driveFolderAppointmentId = %s, "
            "driveFolderOriginId = %s, driveFolderPlacedId = %s WHERE id = %s",
            (appointment_id, origin_folder_id, placed_folder_id, client_id),
        )
    connection.commit()


@provide_connection
def clear_client_drive_folder_filing(
    client_id: int,
    moved_to_folder_id: str | None,
    connection: Connection[DictCursor],
) -> None:
    """Forget where a client's Drive folder was filed, after its appointment was
    cancelled, so the next appointment files it again.

    moved_to_folder_id is the folder it was put back in, or None if it wasn't moved.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE `{TABLE_CLIENT}` SET driveFolderEvaluatorNpi = NULL, "
            "driveFolderIsEval = 0, driveFolderAppointmentId = NULL, "
            "driveFolderOriginId = NULL, driveFolderPlacedId = NULL WHERE id = %s",
            (client_id,),
        )
    record_audit_log(
        connection,
        "python.client.driveFolderReturned",
        client_id,
        "system:csv-sync",
        "TA import",
        detail={"movedToFolderId": moved_to_folder_id},
    )
    connection.commit()


@provide_connection
def set_client_drive_folder_evaluator(
    client_id: str,
    evaluator_npi: int,
    is_eval: bool,
    connection: Connection[DictCursor],
) -> None:
    """Record which of an evaluator's folders a client's Drive folder was last moved to."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE `{TABLE_CLIENT}` SET driveFolderEvaluatorNpi = %s, "
            "driveFolderIsEval = %s WHERE id = %s",
            (evaluator_npi, is_eval, client_id),
        )
    record_audit_log(
        connection,
        "python.client.driveFolderMoved",
        int(client_id),
        "system:csv-sync",
        "TA import",
        detail={"evaluatorNpi": evaluator_npi, "isEval": is_eval},
    )
    connection.commit()


@provide_connection
def get_client_id_to_hash_map(
    connection: Connection[DictCursor],
) -> dict[int, str]:
    """Returns a dictionary mapping client ID (int) to their hash (str)."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id, hash FROM {TABLE_CLIENT}")
            results = cursor.fetchall()
            return {row["id"]: row["hash"] for row in results if row["hash"]}
    except Exception:
        logger.exception("Error fetching client ID to hash map")
        return {}


@provide_connection
def get_client_id_to_dob_map(
    connection: Connection[DictCursor],
) -> dict[int, date]:
    """Returns a dictionary mapping client ID (int) to their date of birth."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(f"SELECT id, dob FROM {TABLE_CLIENT} WHERE dob IS NOT NULL")
            results = cursor.fetchall()
            return {row["id"]: row["dob"] for row in results if row["dob"]}
    except Exception:
        logger.exception("Error fetching client ID to DOB map")
        return {}


@provide_connection
def get_client_id_to_drive_id_map(
    connection: Connection[DictCursor],
) -> dict[int, str]:
    """Returns a dictionary mapping client ID (int) to their Google Drive folder ID,
    excluding clients with no drive folder or the 'N/A' sentinel value."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                f"SELECT id, driveId FROM {TABLE_CLIENT} "
                "WHERE driveId IS NOT NULL AND driveId != 'N/A'"
            )
            results = cursor.fetchall()
            return {row["id"]: row["driveId"] for row in results}
    except Exception:
        logger.exception("Error fetching client ID to drive ID map")
        return {}


@provide_connection
def get_client_id_to_name_variants_map(
    connection: Connection[DictCursor],
) -> dict[int, list[str]]:
    """Returns a dictionary mapping client ID (int) to a list of name variants
    to match against: their full name (which folds the legal first name into
    parens after their preferred name, e.g. "Jon (Jonathan) Smith"), their
    plain legal "<firstName> <lastName>", and, where they have a preferred
    name, "<preferredName> <lastName>" on its own."""
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT id, fullName, firstName, preferredName, lastName "
                f"FROM {TABLE_CLIENT} WHERE fullName IS NOT NULL"
            )
            results = cursor.fetchall()
            variants: dict[int, list[str]] = {}
            for row in results:
                names = [row["fullName"]]
                if row["firstName"] and row["lastName"]:
                    names.append(f"{row['firstName']} {row['lastName']}")
                if row["preferredName"] and row["lastName"]:
                    names.append(f"{row['preferredName']} {row['lastName']}")
                variants[row["id"]] = names
            return variants
    except Exception:
        logger.exception("Error fetching client ID to name variants map")
        return {}


@provide_connection
def get_questionnaire_rules_with_in_person(
    connection: Connection[DictCursor],
) -> list[dict]:
    """Load assessment battery rules, returning both online and in-person assessments."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT daeval, diagnosis, minAge, maxAge, questionnaires, inPersonAssessments FROM {TABLE_QUESTIONNAIRE_RULE}"
        )
        rows = cursor.fetchall()

    rules = []
    for row in rows:
        qs = row["questionnaires"]
        if isinstance(qs, str):
            qs = json.loads(qs)
        ip = row["inPersonAssessments"]
        if isinstance(ip, str):
            ip = json.loads(ip)
        rules.append(
            {
                "daeval": row["daeval"],
                "diagnosis": row["diagnosis"],
                "minAge": row["minAge"],
                "maxAge": row["maxAge"],
                "questionnaires": qs or [],
                "inPersonAssessments": ip or [],
            }
        )
    return rules


def get_in_person_assessments_for_client(
    age: int,
    asd_adhd: str | None,
    da_eval: str | None,
    rules: list[dict],
) -> list[str]:
    """Return in-person assessment names for a client based on battery rules.

    Mirrors the online questionnaire lookup but uses the inPersonAssessments field.
    Returns an empty list if no matching rules found.
    """
    if da_eval is None or asd_adhd is None:
        return []

    check = asd_adhd
    if check in ("ASD+LD", "Both"):
        check = "ASD"
    elif check == "ADHD+LD":
        check = "ADHD"

    def _lookup(daeval_key: str, diagnosis_key: str | None) -> list[str]:
        matches = [
            r
            for r in rules
            if r["daeval"] == daeval_key
            and r["diagnosis"] == diagnosis_key
            and r["minAge"] <= age <= r["maxAge"]
        ]
        result: list[str] = []
        for m in matches:
            for a in m["inPersonAssessments"]:
                if a not in result:
                    result.append(a)
        return result

    if check == "ASD+ADHD":
        asd = _lookup(da_eval, "ASD")
        adhd = _lookup(da_eval, "ADHD")
        combined = asd[:]
        for a in adhd:
            if a not in combined:
                combined.append(a)
        return combined

    diagnosis_key = check if check in ("ASD", "ADHD") else None
    specific = _lookup(da_eval, diagnosis_key)
    if specific:
        return specific
    return _lookup(da_eval, None)


@provide_connection
def rematch_evaluator(npi: int, connection: Connection[DictCursor]) -> None:
    """Re-runs client matching for a single evaluator after their settings change.

    Reconciles only this evaluator's links (in either direction, including
    removing them all when the evaluator is now archived), leaving every other
    evaluator's links untouched. The full evaluator set is still loaded because
    the matching math depends on it.
    """
    logger.info(f"Running rematch for evaluator NPI {npi}")

    clients = get_all_clients(connection=connection)
    if clients.empty:
        return

    evaluators = get_evaluators_with_blocked_locations(connection=connection)

    insert_by_matching_criteria_incremental(
        clients,
        evaluators,
        connection=connection,
        restrict_to_npis={str(npi)},
    )


@provide_connection
def rematch_client(client_id: str, connection: Connection[DictCursor]) -> None:
    """Re-runs evaluator matching for a single client after their eligibility data changes."""
    logger.info(f"Running rematch for client {client_id}")

    clients = get_all_clients(connection=connection)
    if clients.empty:
        return

    evaluators = get_evaluators_with_blocked_locations(connection=connection)
    if not evaluators:
        return

    insert_by_matching_criteria_client_specific(
        clients, evaluators, {str(client_id)}, connection=connection
    )


@provide_connection
def get_client_eligibility_debug(
    client_id: str, connection: Connection[DictCursor]
) -> dict | None:
    """Returns a per-evaluator eligibility breakdown for a single client, for debugging."""
    with connection.cursor() as cursor:
        cursor.execute(f"SELECT * FROM {TABLE_CLIENT} WHERE id = %s", (client_id,))
        row = cursor.fetchone()

    if not row:
        return None

    client = pd.Series(row).rename(index=CLIENT_COLUMN_MAPPING)
    evaluators = get_evaluators_with_blocked_locations(connection=connection)
    insurance_mappings = get_insurance_mappings(connection=connection)

    return utils.relationships.explain_eligibility(
        client, evaluators, insurance_mappings
    )


@provide_connection
def get_possible_private_pay_reasons(
    client_ids: list[str], connection: Connection[DictCursor]
) -> dict[str, str]:
    """Returns a short reason per client explaining why they have no eligible evaluators.

    Clients with at least one eligible evaluator, or no evaluators in the system at all,
    are omitted from the result.
    """
    if not client_ids:
        return {}

    placeholders = ", ".join(["%s"] * len(client_ids))
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT * FROM {TABLE_CLIENT} WHERE id IN ({placeholders})", client_ids
        )
        rows = cursor.fetchall()

    evaluators = get_evaluators_with_blocked_locations(connection=connection)
    insurance_mappings = get_insurance_mappings(connection=connection)

    reasons: dict[str, str] = {}
    for row in rows:
        client = pd.Series(row).rename(index=CLIENT_COLUMN_MAPPING)
        reason = utils.relationships.summarize_no_match_reason(
            client, evaluators, insurance_mappings
        )
        if reason:
            reasons[str(row["id"])] = reason

    return reasons


@provide_connection
def put_in_person_assessments_in_db(
    client_id: int,
    assessment_types: list[str],
    added_date: date,
    connection: Connection[DictCursor],
    appointment_id: str | None = None,
) -> int:
    """Insert in-person assessments for a client, skipping any that already exist.

    Returns the number of assessments actually inserted.
    """
    if not assessment_types:
        return 0

    with connection.cursor() as cursor:
        cursor.executemany(
            f"""
            INSERT IGNORE INTO {TABLE_IN_PERSON_ASSESSMENT}
                (clientId, assessmentType, addedDate, appointmentId)
            VALUES (%s, %s, %s, %s)
            """,
            [
                (client_id, assessment_type, added_date, appointment_id)
                for assessment_type in assessment_types
            ],
        )
        added = cursor.rowcount
    connection.commit()
    return added


@provide_connection
def mark_posteval_pending_questionnaires(connection: Connection[DictCursor]) -> None:
    """Set PENDING questionnaires to POSTEVAL_PENDING for clients whose eval appointment has passed.

    A client is considered post-eval when they have at least one non-cancelled EVAL
    appointment whose startTime is in the past.
    """
    cutoff = now_utc().replace(tzinfo=None)
    select_sql = f"""
        SELECT q.id, q.clientId, q.questionnaireType
        FROM {TABLE_QUESTIONNAIRE} q
        JOIN (
            SELECT DISTINCT clientId
            FROM {TABLE_APPOINTMENT}
            WHERE daEval IN ('EVAL', 'DAEVAL')
              AND cancelled = 0
              AND startTime < %s
        ) past_eval ON past_eval.clientId = q.clientId
        WHERE q.status = 'PENDING'
    """
    sql = f"""
        UPDATE {TABLE_QUESTIONNAIRE} q
        JOIN (
            SELECT DISTINCT clientId
            FROM {TABLE_APPOINTMENT}
            WHERE daEval IN ('EVAL', 'DAEVAL')
              AND cancelled = 0
              AND startTime < %s
        ) past_eval ON past_eval.clientId = q.clientId
        SET q.status = 'POSTEVAL_PENDING'
        WHERE q.status = 'PENDING'
    """
    with connection.cursor() as cursor:
        cursor.execute(select_sql, (cutoff,))
        affected = cursor.fetchall()
        cursor.execute(sql, (cutoff,))
        updated = cursor.rowcount

    affected_by_client: dict[int, list[str]] = {}
    for row in affected:
        affected_by_client.setdefault(row["clientId"], []).append(
            row["questionnaireType"]
        )
    for client_id, types in affected_by_client.items():
        record_audit_log(
            connection,
            "python.questionnaire.markPostevalPending",
            client_id,
            "system:questionnaire-sweep",
            "Posteval questionnaire sweep",
            detail={"questionnaireTypes": types},
        )

    connection.commit()
    if updated:
        logger.info(f"Marked {updated} questionnaire(s) as POSTEVAL_PENDING")


@provide_connection
def compute_and_store_assessment_snapshot(
    client_id: int,
    connection: Connection[DictCursor],
) -> bool:
    """Compute and store the assessment snapshot for a client.

    Mirrors TypeScript computeAndStoreAssessmentSnapshot. Run when a 90791
    non-DAEVAL appointment is added so the insurance appointment data is locked in.

    Returns True if a snapshot was skipped because it was already locked in.
    """
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT dob, asdAdhd, assessmentData FROM {TABLE_CLIENT} WHERE id = %s",
            (client_id,),
        )
        client = cursor.fetchone()

    if not client or not client.get("dob"):
        logger.warning(f"Cannot compute snapshot for client {client_id}: missing dob")
        return False

    if client.get("assessmentData") is not None:
        return True

    dob = client["dob"]
    asd_adhd: str | None = client.get("asdAdhd")

    today = now_business().date()
    age_in_years = (today - dob).days // 365

    # Load and filter rules by age
    rules = get_questionnaire_rules_with_in_person(connection=connection)
    age_filtered = [r for r in rules if r["minAge"] <= age_in_years <= r["maxAge"]]

    # Determine wanted diagnoses (mirrors TypeScript wantedDiagnoses logic)
    if not asd_adhd:
        wanted_diagnoses: set[str | None] = {"ASD", "ADHD"}
    else:
        wanted_diagnoses = set()
        if "ASD" in asd_adhd:
            wanted_diagnoses.add("ASD")
        if "ADHD" in asd_adhd:
            wanted_diagnoses.add("ADHD")

    applicable_rules = [
        r
        for r in age_filtered
        if (r["daeval"] == "DAEVAL" and r["diagnosis"] is None)
        or (r["daeval"] != "DAEVAL" and r["diagnosis"] in wanted_diagnoses)
    ]

    needed_types: set[str] = set()
    for rule in applicable_rules:
        for q in rule.get("questionnaires") or []:
            needed_types.add(q)
        for ipa in rule.get("inPersonAssessments") or []:
            needed_types.add(ipa)

    if not needed_types:
        snapshot = {
            "minutes": 0,
            "computedAt": now_utc().isoformat(),
            "ageInYears": age_in_years,
            "asdAdhd": asd_adhd,
            "includedTypes": [],
            "excludedExternal": [],
        }
        _store_snapshot(client_id, snapshot, connection=connection)
        return False

    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT questionnaireType AS type FROM {TABLE_QUESTIONNAIRE} "
            f"WHERE clientId = %s AND status = 'EXTERNAL'",
            (client_id,),
        )
        external_qs = {row["type"] for row in cursor.fetchall()}

        cursor.execute(
            f"SELECT assessmentType AS type FROM {TABLE_IN_PERSON_ASSESSMENT} "
            f"WHERE clientId = %s AND status = 'EXTERNAL'",
            (client_id,),
        )
        external_ipas = {row["type"] for row in cursor.fetchall()}

    external_types = external_qs | external_ipas
    excluded_external = [t for t in needed_types if t in external_types]
    billable_types = [t for t in needed_types if t not in external_types]

    minutes = 0
    included_types: list[str] = []
    if billable_types:
        with connection.cursor() as cursor:
            placeholders = ",".join(["%s"] * len(billable_types))
            cursor.execute(
                f"SELECT name, minutes FROM {TABLE_ASSESSMENT_TYPE} "
                f"WHERE name IN ({placeholders})",
                billable_types,
            )
            rows = cursor.fetchall()
        for row in rows:
            included_types.append(row["name"])
            minutes += row["minutes"] or 0

    snapshot = {
        "minutes": minutes,
        "computedAt": now_utc().isoformat(),
        "ageInYears": age_in_years,
        "asdAdhd": asd_adhd,
        "includedTypes": included_types,
        "excludedExternal": excluded_external,
    }
    _store_snapshot(client_id, snapshot, connection=connection)
    logger.info(
        f"Stored assessment snapshot for client {client_id}: {minutes} minutes, "
        f"{len(included_types)} types"
    )
    return False


@provide_connection
def _store_snapshot(
    client_id: int,
    snapshot: dict,
    connection: Connection[DictCursor],
) -> None:
    with connection.cursor() as cursor:
        cursor.execute(
            f"UPDATE {TABLE_CLIENT} SET assessmentData = %s WHERE id = %s",
            (json.dumps(snapshot), client_id),
        )
    record_audit_log(
        connection,
        "python.assessment.snapshotUpdate",
        client_id,
        "system:csv-sync",
        "TA import",
        detail=snapshot,
    )
    connection.commit()


@provide_connection
def reconcile_reports_from_appointments(
    connection: Connection[DictCursor],
) -> int:
    """Create report rows for clients with an evaluation appointment that do not
    yet have one.

    A report is warranted once a client has a non-cancelled EVAL or DAEVAL
    appointment that has already started (future appointments are ignored), or a standalone DA for an ADHD-only evaluation (asdAdhd of
    'ADHD'), since those never get a separate EVAL. ADHD+LD gets a full EVAL
    like any other diagnosis, so it is not treated as ADHD-only here. Keyed on the
    client, not the appointment (a DA plus an EVAL for the same client is still
    one report). A new row is created only when the client's most recent
    qualifying appointment is newer than their newest existing report, so
    archiving a finished report does not immediately respawn one for the same
    eval cycle, while a genuine re-evaluation later does.

    Evals before REPORT_TRACKING_START_DATE are ignored so enabling the feature
    does not backfill the whole history of past evaluations; older reports that
    still need writing enter through the Drive report-writing queue folder.

    Returns the number of report rows created.
    """
    cutoff = business_to_utc(REPORT_TRACKING_START_DATE).replace(tzinfo=None)
    try:
        adhd_npi_raw = (
            get_python_config(1)
            .get("config", {})
            .get("piecework", {})
            .get("adhd_piecework_evaluator_npi", "")
        )
        adhd_npi = int(adhd_npi_raw) if str(adhd_npi_raw).strip().isdigit() else None
    except Exception:
        adhd_npi = None

    adhd_only_types = {"ADHD"}

    with connection.cursor() as cursor:
        # Most recent eval appointment per client, plus the evaluator's
        # writes-own-reports flag and the client's newest existing report time.
        cursor.execute(
            f"""
            SELECT
                a.clientId,
                a.evaluatorNpi,
                a.asdAdhd,
                a.startTime AS lastEvalAt,
                e.writesOwnReports,
                e.email AS evaluatorEmail,
                r.newestReportAt
            FROM `{TABLE_APPOINTMENT}` a
            JOIN `{TABLE_EVALUATOR}` e ON e.npi = a.evaluatorNpi
            JOIN (
                SELECT clientId, MAX(startTime) AS maxStart
                FROM `{TABLE_APPOINTMENT}`
                WHERE (
                        daEval IN ('EVAL', 'DAEVAL')
                        OR (daEval = 'DA' AND asdAdhd = 'ADHD')
                      )
                  AND cancelled = 0 AND rescheduled = 0
                  AND placeholder = 0 AND billingOnly = 0
                  AND startTime >= %s
                  AND startTime <= %s
                GROUP BY clientId
            ) latest ON latest.clientId = a.clientId AND latest.maxStart = a.startTime
            LEFT JOIN (
                SELECT clientId, MAX(createdAt) AS newestReportAt
                FROM `{TABLE_REPORT}`
                GROUP BY clientId
            ) r ON r.clientId = a.clientId
            """,
            (cutoff, now_utc().replace(tzinfo=None)),
        )
        rows = cursor.fetchall()

        created = 0
        for row in rows:
            # Skip if an eval report already exists at/after this eval cycle, or
            # if any non-archived report is currently open for the client.
            if row["newestReportAt"] and row["newestReportAt"] >= row["lastEvalAt"]:
                continue
            cursor.execute(
                f"SELECT id FROM `{TABLE_REPORT}` WHERE clientId = %s AND archivedAt IS NULL",
                (row["clientId"],),
            )
            if cursor.fetchone():
                continue

            self_written = bool(row["writesOwnReports"])
            asd_adhd = row["asdAdhd"]
            billable = (
                not asd_adhd
                or asd_adhd not in adhd_only_types
                or (adhd_npi is not None and row["evaluatorNpi"] == adhd_npi)
            )

            cursor.execute(
                f"""
                INSERT INTO `{TABLE_REPORT}`
                    (clientId, evaluatorNpi, asdAdhd, selfWritten, billablePiecework,
                     status, writerEmail, source)
                VALUES (%s, %s, %s, %s, %s, %s, %s, 'auto')
                """,
                (
                    row["clientId"],
                    row["evaluatorNpi"],
                    asd_adhd,
                    self_written,
                    billable,
                    # Self-written reports are pre-assigned to the evaluator as
                    # "claimed". Pool reports start "pending" and are promoted to
                    # "queued" by reconcile_pool_report_queue_state once the
                    # client folder reaches the report-writing queue.
                    "claimed" if self_written else "pending",
                    row["evaluatorEmail"] if self_written else None,
                ),
            )
            record_audit_log(
                connection,
                "python.report.createFromAppointment",
                row["clientId"],
                "system:csv-sync",
                "TA import",
                detail={
                    "evaluatorNpi": row["evaluatorNpi"],
                    "asdAdhd": asd_adhd,
                    "selfWritten": self_written,
                    "billablePiecework": billable,
                },
            )
            created += 1

        connection.commit()

    if created:
        logger.info(f"Created {created} report row(s) from eval appointments")
    return created


@provide_connection
def reconcile_pool_report_queue_state(
    connection: Connection[DictCursor],
) -> tuple[int, int, int]:
    """Sync pool report rows to the live contents of the Drive report-writing
    queue folder.

    - promote "pending" -> "queued" once the client folder is in the queue,
    - demote an unclaimed "queued" -> "pending" when the folder is gone,
    - create a "queued" row for a queued folder that has no open report yet.

    The EMR runs the same reconcile on page load for near-instant feedback; this
    is the backstop so piecework and queue notifications also see fresh state.
    Returns (promoted, demoted, created).
    """
    items = utils.google.get_items_in_folder(REPORT_QUEUE_FOLDER_ID) or []
    queued_client_ids: set[int] = set()
    for item in items:
        match = re.search(r"\[([A-Za-z0-9-]+)\]", item["name"])
        if match and match.group(1).isdigit():
            queued_client_ids.add(int(match.group(1)))

    now = now_utc().replace(tzinfo=None)
    promoted = demoted = created = 0

    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT id, clientId, status, writerUserId, claimedAt
            FROM `{TABLE_REPORT}`
            WHERE selfWritten = 0 AND archivedAt IS NULL
            """
        )
        open_pool = cursor.fetchall()
        # Any open report, self-written or not, means the client already has one.
        cursor.execute(
            f"SELECT DISTINCT clientId FROM `{TABLE_REPORT}` WHERE archivedAt IS NULL"
        )
        seen = {row["clientId"] for row in cursor.fetchall()}

        for report in open_pool:
            in_queue = report["clientId"] in queued_client_ids
            if in_queue and report["status"] == "pending":
                cursor.execute(
                    f"UPDATE `{TABLE_REPORT}` SET status = 'queued', queueReadyAt = %s WHERE id = %s",
                    (now, report["id"]),
                )
                record_audit_log(
                    connection,
                    "python.report.promoteToQueued",
                    report["clientId"],
                    "system:report-sync",
                    "Report queue sync",
                    detail={"reportId": report["id"]},
                )
                promoted += 1
            elif (
                not in_queue
                and report["status"] == "queued"
                and not report["writerUserId"]
                and not report["claimedAt"]
            ):
                cursor.execute(
                    f"UPDATE `{TABLE_REPORT}` SET status = 'pending', queueReadyAt = NULL WHERE id = %s",
                    (report["id"],),
                )
                record_audit_log(
                    connection,
                    "python.report.demoteToPending",
                    report["clientId"],
                    "system:report-sync",
                    "Report queue sync",
                    detail={"reportId": report["id"]},
                )
                demoted += 1

        for client_id in queued_client_ids - seen:
            cursor.execute(
                f"SELECT id FROM `{TABLE_CLIENT}` WHERE id = %s", (client_id,)
            )
            if not cursor.fetchone():
                continue
            cursor.execute(
                f"""
                INSERT INTO `{TABLE_REPORT}`
                    (clientId, status, selfWritten, source, queueReadyAt)
                VALUES (%s, 'queued', 0, 'auto', %s)
                """,
                (client_id, now),
            )
            record_audit_log(
                connection,
                "python.report.createFromQueueFolder",
                client_id,
                "system:report-sync",
                "Report queue sync",
            )
            created += 1

        connection.commit()

    if promoted or demoted or created:
        logger.info(
            f"Report queue reconcile: {promoted} promoted, {demoted} demoted, "
            f"{created} created"
        )
    return promoted, demoted, created


# Sentinel actor recorded on report fields last changed by the punch-list sync,
# matching the EMR side (src/lib/integrations/google.ts syncPunchData), so an audit reader can
# tell a spreadsheet edit from an in-app one.
PUNCHLIST_SYNC_ACTOR_EMAIL = "Punchlist sync"

_ALLOWED_ASD_ADHD = {"ASD", "ADHD", "ASD+ADHD", "ASD+LD", "ADHD+LD", "LD"}

# Punch-list header -> emr_client column, applied when the sheet cell is
# non-empty and differs (and, for "For", is a recognised value).
_PUNCHLIST_CLIENT_FIELDS = {
    "For": "asdAdhd",
    "Language": "language",
    "PA Assigned to": "paAssignedTo",
}

# Punch-list header -> (emr_report boolean column, at column, by column).
_PUNCHLIST_REPORT_FIELDS = {
    "Billed?": ("billed", "billedAt", "billedByEmail"),
    "AJP Review Done/Hold for payroll": (
        "firstReviewDone",
        "firstReviewAt",
        "firstReviewByEmail",
    ),
}

# The second review is tracked by the cell color of this column, not its text:
# red means the review is needed, green means it is done.
_PUNCHLIST_SECOND_REVIEW_HEADER = "MCS Review Needed"
_SECOND_REVIEW_NEEDED_FIELD = (
    "secondReviewNeeded",
    "secondReviewNeededAt",
    "secondReviewByEmail",
)
_SECOND_REVIEW_DONE_FIELD = (
    "secondReviewDone",
    "secondReviewDoneAt",
    "secondReviewDoneByEmail",
)


@provide_connection
def sync_punchlist_to_db(
    connection: Connection[DictCursor],
) -> int:
    """Pull punch-list columns into the EMR on a schedule.

    The headless counterpart of the EMR's page-triggered `syncPunchData`: it
    applies the same client fields (ASD/ADHD type, language, PA assignee) to
    `emr_client`, plus the report billing/review checkboxes to open `emr_report`
    rows. Only cells that are non-empty and differ from the DB are written. A
    report cell counts as checked only when it is exactly "TRUE"
    (case-insensitive), matching how piecework reads the sheet. The second review
    is read from the "MCS Review Needed" cell color instead: red sets "needed",
    green sets "done", and any other color clears both. Small
    last-writer races with an in-app edit are possible and acceptable for the
    transition; the whole mirror is removed with the sheet.

    Returns the number of fields changed.
    """
    headers = list(_PUNCHLIST_CLIENT_FIELDS) + list(_PUNCHLIST_REPORT_FIELDS)
    rows_by_client = utils.google.get_punchlist_rows(headers)
    second_review_colors = utils.google.get_punchlist_review_colors(
        _PUNCHLIST_SECOND_REVIEW_HEADER
    )

    now = now_utc().replace(tzinfo=None)
    changed = 0

    with connection.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT id, asdAdhd, language, paAssignedTo
            FROM `{TABLE_CLIENT}`
            """
        )
        clients_by_id = {row["id"]: row for row in cursor.fetchall()}

        cursor.execute(
            f"""
            SELECT id, clientId, status, writerCompletedAt, billed, firstReviewDone,
                   secondReviewNeeded, secondReviewDone
            FROM `{TABLE_REPORT}`
            WHERE archivedAt IS NULL
            """
        )
        open_reports = cursor.fetchall()

        for client_key, cols in rows_by_client.items():
            if not client_key.isdigit():
                continue
            client = clients_by_id.get(int(client_key))
            if not client:
                continue
            for header, db_col in _PUNCHLIST_CLIENT_FIELDS.items():
                value = cols.get(header, "").strip()
                if not value or value == (client[db_col] or ""):
                    continue
                if header == "For" and value not in _ALLOWED_ASD_ADHD:
                    continue
                cursor.execute(
                    f"UPDATE `{TABLE_CLIENT}` SET `{db_col}` = %s WHERE id = %s",
                    (value, int(client_key)),
                )
                record_audit_log(
                    connection,
                    "python.punchlist.updateClientField",
                    int(client_key),
                    "system:punchlist-sync",
                    PUNCHLIST_SYNC_ACTOR_EMAIL,
                    detail={
                        "field": db_col,
                        "oldValue": client[db_col],
                        "newValue": value,
                    },
                )
                changed += 1

        for report in open_reports:
            client_key = str(report["clientId"])
            cols = rows_by_client.get(client_key, {})
            # (emr_report columns, value the sheet says it should have)
            wanted = []
            for header, fields in _PUNCHLIST_REPORT_FIELDS.items():
                raw = cols.get(header)
                if raw is not None:
                    wanted.append((fields, 1 if raw.strip().upper() == "TRUE" else 0))
            if client_key in second_review_colors:
                color = second_review_colors[client_key]
                # A finished (green) review was also needed.
                wanted.append(
                    (_SECOND_REVIEW_NEEDED_FIELD, int(color in ("red", "green")))
                )
                wanted.append((_SECOND_REVIEW_DONE_FIELD, int(color == "green")))
            sheet_values = {fields[0]: value for fields, value in wanted}
            # Billing or reviewing a report means the writer has finished it.
            if (
                not report["writerCompletedAt"]
                and report["status"] in ("claimed", "submitted", "approved")
                and any(
                    sheet_values.get(col, int(report[col]))
                    for col in (
                        "billed",
                        "firstReviewDone",
                        "secondReviewNeeded",
                        "secondReviewDone",
                    )
                )
            ):
                cursor.execute(
                    f"""
                    UPDATE `{TABLE_REPORT}`
                    SET writerCompletedAt = %s, writerCompletedByEmail = %s,
                        status = IF(status = 'claimed', 'submitted', status)
                    WHERE id = %s
                    """,
                    (now, PUNCHLIST_SYNC_ACTOR_EMAIL, report["id"]),
                )
                record_audit_log(
                    connection,
                    "python.punchlist.updateReportField",
                    report["clientId"],
                    "system:punchlist-sync",
                    PUNCHLIST_SYNC_ACTOR_EMAIL,
                    detail={
                        "reportId": report["id"],
                        "field": "writerCompletedAt",
                        "newValue": 1,
                    },
                )
                changed += 1
            for (col, at_col, by_col), sheet_value in wanted:
                if int(report[col]) == sheet_value:
                    continue
                cursor.execute(
                    f"""
                    UPDATE `{TABLE_REPORT}`
                    SET `{col}` = %s, `{at_col}` = %s, `{by_col}` = %s
                    WHERE id = %s
                    """,
                    (
                        sheet_value,
                        now if sheet_value else None,
                        PUNCHLIST_SYNC_ACTOR_EMAIL if sheet_value else None,
                        report["id"],
                    ),
                )
                record_audit_log(
                    connection,
                    "python.punchlist.updateReportField",
                    report["clientId"],
                    "system:punchlist-sync",
                    PUNCHLIST_SYNC_ACTOR_EMAIL,
                    detail={
                        "reportId": report["id"],
                        "field": col,
                        "newValue": sheet_value,
                    },
                )
                changed += 1

        connection.commit()

    if changed:
        logger.info(f"Pulled {changed} field(s) from the punch list")
    return changed
