"""Tracks what TherapyAppointment itself says, separately from the EMR's data.

The import only applies what it finds in the export, so a client or appointment
that disappears from TherapyAppointment, or an appointment the sync skips,
leaves no trace. This compares each export with the previous one, kept in
emr_ta_record, and writes every difference to the audit log.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import pandas as pd
from driftwood_common.timezone import business_to_utc, now_utc
from loguru import logger
from pymysql.connections import Connection
from pymysql.cursors import DictCursor

import utils.spreadsheets
from utils.constants import (
    TABLE_APPOINTMENT,
    TABLE_CLIENT,
    TABLE_TA_RECORD,
    TEST_NAMES_LOWER,
)
from utils.database import provide_connection, record_audit_log

INPUT_DIR = Path("temp/input")
IMPORT_ACTOR = ("system:csv-sync", "TA import")

RecordKind = Literal["client", "appointment"]


@dataclass
class TaRecord:
    """One client or appointment as TherapyAppointment exported it."""

    client_id: int
    # NPIs of the therapists whose exports it appeared in.
    therapists: set[int]
    fields: dict[str, Any] = field(default_factory=dict)
    removed: bool = False


@dataclass
class TaChange:
    kind: Literal["added", "changed", "removed", "returned"]
    record_id: str
    record: TaRecord
    changes: dict[str, dict[str, Any]] = field(default_factory=dict)


def _parse_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _utc_iso(value: Any) -> str | None:
    """The export's business-local wall-clock time as naive UTC, like the database."""
    parsed = pd.to_datetime(value, errors="coerce")
    if pd.isna(parsed):
        return None
    return business_to_utc(parsed.to_pydatetime()).replace(tzinfo=None).isoformat()


def read_appointments(df: pd.DataFrame) -> dict[str, TaRecord]:
    """Appointments in the export by id, with the field names emr_appointment uses."""
    records: dict[str, TaRecord] = {}
    for row in df.to_dict("records"):
        appointment_id = row["APPOINTMENT_ID"]
        client_id = _parse_int(row["CLIENT_ID"])
        if pd.isna(appointment_id) or client_id is None:
            continue
        name = "" if pd.isna(row["NAME"]) else str(row["NAME"])
        if re.sub(r"[\d()]", "", name).strip().lower() in TEST_NAMES_LOWER:
            continue
        npi = _parse_int(row["NPI"])
        records[str(appointment_id)] = TaRecord(
            client_id=client_id,
            therapists=set() if npi is None else {npi},
            fields={
                "startTime": _utc_iso(row["STARTTIME"]),
                "endTime": _utc_iso(row["ENDTIME"]),
                "evaluatorNpi": npi,
                "cpt": re.sub(r"\D", "", name) or "N/A",
                "cancelled": isinstance(row["CANCELBYNAME"], str),
            },
        )
    return records


def read_clients(df: pd.DataFrame) -> dict[str, TaRecord]:
    """Clients in the export by id. A client has a row for each of their therapists."""
    records: dict[str, TaRecord] = {}
    for row in df.to_dict("records"):
        client_id = _parse_int(row["CLIENT_ID"])
        if client_id is None:
            continue
        if f"{row['FIRSTNAME']} {row['LASTNAME']}".lower() in TEST_NAMES_LOWER:
            continue
        record = records.setdefault(str(client_id), TaRecord(client_id, set()))
        npi = _parse_int(row["THERAPIST_NPI"])
        if npi is not None:
            record.therapists.add(npi)
    return records


def compare_exports(
    previous: dict[str, TaRecord], current: dict[str, TaRecord]
) -> tuple[list[TaChange], dict[str, TaRecord]]:
    """The changes between two exports, and the records to store for next time.

    A therapist's export can fail, or the therapist can be excluded from the
    download, while the rest of the run succeeds. A record therefore only counts
    as removed when every therapist it was last seen under is in this export.
    """
    exported_therapists = {
        npi for record in current.values() for npi in record.therapists
    }
    changes: list[TaChange] = []
    to_store: dict[str, TaRecord] = {}

    for record_id, record in current.items():
        old = previous.get(record_id)
        if old is None:
            changes.append(TaChange("added", record_id, record))
            to_store[record_id] = record
            continue

        diff = {
            name: {"old": old.fields.get(name), "new": value}
            for name, value in record.fields.items()
            if old.fields.get(name) != value
        }
        if old.removed:
            changes.append(TaChange("returned", record_id, record))
        elif diff:
            changes.append(TaChange("changed", record_id, record, diff))

        # A client seen under a therapist missing from this export is still theirs.
        # An appointment only ever has the one therapist in its fields.
        therapists = record.therapists
        if "evaluatorNpi" not in record.fields:
            therapists = therapists | (old.therapists - exported_therapists)
        stored = TaRecord(record.client_id, therapists, record.fields)
        if stored != old:
            to_store[record_id] = stored

    for record_id, old in previous.items():
        if record_id in current or old.removed:
            continue
        if old.therapists and old.therapists <= exported_therapists:
            changes.append(TaChange("removed", record_id, old))
            to_store[record_id] = TaRecord(
                old.client_id, old.therapists, old.fields, removed=True
            )
    return changes, to_store


def _load_records(cursor: DictCursor, kind: RecordKind) -> dict[str, TaRecord]:
    cursor.execute(
        f"SELECT id, clientId, data, removedAt FROM `{TABLE_TA_RECORD}` WHERE kind = %s",
        (kind,),
    )
    records = {}
    for row in cursor.fetchall():
        data = json.loads(row["data"])
        records[row["id"]] = TaRecord(
            client_id=row["clientId"],
            therapists=set(data["therapists"]),
            fields=data["fields"],
            removed=row["removedAt"] is not None,
        )
    return records


def _store_records(
    cursor: DictCursor, kind: RecordKind, records: dict[str, TaRecord]
) -> None:
    now = now_utc()
    cursor.executemany(
        f"""
        INSERT INTO `{TABLE_TA_RECORD}` (kind, id, clientId, data, removedAt)
        VALUES (%s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            clientId = VALUES(clientId),
            data = VALUES(data),
            removedAt = VALUES(removedAt)
        """,
        [
            (
                kind,
                record_id,
                record.client_id,
                json.dumps(
                    {"therapists": sorted(record.therapists), "fields": record.fields}
                ),
                now if record.removed else None,
            )
            for record_id, record in records.items()
        ],
    )


def _load_emr_appointments(
    cursor: DictCursor, appointment_ids: list[str]
) -> dict[str, dict[str, Any]]:
    """The EMR's own version of these appointments, in the shape of TaRecord.fields."""
    if not appointment_ids:
        return {}
    placeholders = ", ".join(["%s"] * len(appointment_ids))
    cursor.execute(
        f"""SELECT id, startTime, endTime, evaluatorNpi, cpt, cancelled
            FROM `{TABLE_APPOINTMENT}` WHERE id IN ({placeholders})""",
        appointment_ids,
    )
    return {
        row["id"]: {
            "startTime": row["startTime"].isoformat(),
            "endTime": row["endTime"].isoformat(),
            "evaluatorNpi": row["evaluatorNpi"],
            "cpt": row["cpt"],
            "cancelled": bool(row["cancelled"]),
        }
        for row in cursor.fetchall()
    }


def _log_appointment_changes(
    connection: Connection[DictCursor], changes: list[TaChange]
) -> None:
    with connection.cursor() as cursor:
        emr = _load_emr_appointments(cursor, [c.record_id for c in changes])
    for change in changes:
        emr_fields = emr.get(change.record_id)
        detail = {
            "appointmentId": change.record_id,
            **change.record.fields,
            "inEmr": emr_fields is not None,
            "cancelledInEmr": bool(emr_fields and emr_fields["cancelled"]),
        }
        if change.kind == "changed":
            detail["changes"] = change.changes
            detail["emrDiffersOn"] = [
                name
                for name, values in change.changes.items()
                if emr_fields and emr_fields[name] != values["new"]
            ]
        record_audit_log(
            connection,
            f"python.appointments.{change.kind}InTa",
            change.record.client_id,
            *IMPORT_ACTOR,
            detail=detail,
        )


def _log_client_changes(
    connection: Connection[DictCursor], changes: list[TaChange]
) -> None:
    """Logs clients leaving and coming back. New clients are always imported, and
    the import logs those itself."""
    changes = [c for c in changes if c.kind in ("removed", "returned")]
    if not changes:
        return
    placeholders = ", ".join(["%s"] * len(changes))
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT id FROM `{TABLE_CLIENT}` WHERE id IN ({placeholders})",
            [c.record.client_id for c in changes],
        )
        emr_ids = {row["id"] for row in cursor.fetchall()}
    for change in changes:
        record_audit_log(
            connection,
            f"python.client.{change.kind}InTa",
            change.record.client_id,
            *IMPORT_ACTOR,
            detail={"inEmr": change.record.client_id in emr_ids},
        )


@provide_connection
def record_ta_changes(connection: Connection[DictCursor]) -> None:
    """Logs what changed in TherapyAppointment since the previous import.

    Runs after the import and appointment sync, on a connection of its own, so
    that the EMR data it compares against includes what they just applied. The
    first run for each kind only stores the starting point.
    """
    appointments_df = utils.spreadsheets.open_local(
        INPUT_DIR / "clients-appointments.csv", dtype=str
    )
    clients_df = utils.spreadsheets.open_local(
        INPUT_DIR / "clients-demographic.csv", dtype=str
    )
    exports: dict[RecordKind, dict[str, TaRecord]] = {
        "appointment": read_appointments(appointments_df)
    }
    if "THERAPIST_NPI" in clients_df.columns:
        exports["client"] = read_clients(clients_df)
    else:
        logger.warning(
            "The client export does not say which therapist each row came from, "
            "so removed clients can't be checked until the next download."
        )

    try:
        for kind, current in exports.items():
            with connection.cursor() as cursor:
                previous = _load_records(cursor, kind)
            changes, to_store = compare_exports(previous, current)
            if not previous:
                logger.info(f"Storing {len(current)} {kind}s as the starting point.")
            elif kind == "appointment":
                _log_appointment_changes(connection, changes)
            else:
                _log_client_changes(connection, changes)
            if to_store:
                with connection.cursor() as cursor:
                    _store_records(cursor, kind, to_store)
            connection.commit()
    except Exception:
        connection.rollback()
        raise
