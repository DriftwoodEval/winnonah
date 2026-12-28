from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
from datetime import UTC, date, datetime, timedelta
from typing import Annotated

import requests
from driftwood_common.holidays import current_no_text_holiday, no_text_holiday
from driftwood_common.log_format import json_log_format
from driftwood_common.quo import fill_placeholders
from driftwood_common.quo_client import QuoClient
from driftwood_common.timezone import (
    business_to_utc,
    now_business,
    now_utc,
    utc_to_business,
)
from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Request
from loguru import logger
from pymysql.connections import Connection
from pymysql.cursors import DictCursor

from utils.constants import (
    TABLE_APPOINTMENT,
    TABLE_APPOINTMENT_REMINDER_LOGS,
    TABLE_APPOINTMENT_REMINDER_REPLIES,
    TABLE_APPOINTMENT_REMINDER_SETTINGS,
    TABLE_APPOINTMENT_REMINDER_TEMPLATES,
    TABLE_CLIENT,
    TABLE_EI_CONTACT,
    TABLE_INTERPRETER,
    TABLE_OFFICE,
)
from utils.database import SYSTEM_ACTOR, provide_connection, record_audit_log
from utils.google import (
    append_gcal_event_description,
    find_gcal_event_by_client_and_time,
    update_gcal_event_title,
)
from utils.task_tracker import track_task
from utils.webhook import verify_quo_signature

logger.add(
    "logs/appointment-reminders.log",
    format=json_log_format,
    rotation="500 MB",
    filter=lambda r: r["name"] in {"api.appointment_reminders", "utils.webhook"},
)

OPENPHONE_API_TOKEN = os.getenv("OPENPHONE_API_TOKEN", "")
OPENPHONE_NUMBER_ID = os.getenv("OPENPHONE_NUMBER_ID", "")
OPENPHONE_SIGNING_SECRET = os.getenv("OPENPHONE_SIGNING_SECRET", "")

VIRTUAL_LOCATION_KEY = "Virtual"


def _office_fields(appt: dict) -> tuple[str | None, str | None]:
    """Returns (officeLabel, officeLocationPhrase) for an appointment.

    Virtual appointments have no row in the office table (they aren't a physical
    location with a lat/long), so they're special-cased here instead.
    """
    if appt.get("locationKey") == VIRTUAL_LOCATION_KEY:
        return VIRTUAL_LOCATION_KEY, "virtually"
    return appt.get("officeLabel"), appt.get("officeLocationPhrase")


def _channel(template: dict) -> str:
    """Who a template is for: "ei", "interpreter", or "family"."""
    if template.get("isEiReminder"):
        return "ei"
    if template.get("isInterpreterReminder"):
        return "interpreter"
    return "family"


def _reminder_destination(appt: dict, template: dict) -> str | None:
    """Returns the phone number this reminder should go to.

    Goes to the EI or interpreter phone number instead of the client's own
    number when the template is for that channel and the client has that
    channel's reminders enabled with a number on file.
    """
    if (
        template.get("isInterpreterReminder")
        and appt.get("interpreterRemindersEnabled")
        and appt.get("interpreterPhoneNumber")
    ):
        return appt["interpreterPhoneNumber"]
    if (
        template.get("isEiReminder")
        and appt.get("eiRemindersEnabled")
        and appt.get("eiPhoneNumber")
    ):
        return appt["eiPhoneNumber"]
    return appt.get("phoneNumber")


_quo_client: QuoClient | None = None


def get_quo_client() -> QuoClient:
    global _quo_client  # noqa: PLW0603
    if _quo_client is None:
        _quo_client = QuoClient(
            OPENPHONE_API_TOKEN, phone_number_id=OPENPHONE_NUMBER_ID
        )
    return _quo_client


@provide_connection
def is_within_quiet_window(connection) -> bool:
    """Checks if we are in the quiet window."""
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT quietWindowStart, quietWindowEnd FROM {TABLE_APPOINTMENT_REMINDER_SETTINGS} LIMIT 1"
        )
        settings = cursor.fetchone()

    # Quiet-window settings (e.g. "don't send after 9pm") are configured in
    # business-local wall-clock time.
    _, in_window = adjust_for_quiet_window(now_business(), settings)
    return in_window


def _to_utc_iso(dt: datetime) -> str:
    """Tags a naive UTC datetime (as read from the DB) with UTC tzinfo so JS
    `Date` parsing is deterministic regardless of the reading process's own
    timezone.
    """
    return dt.replace(tzinfo=UTC).isoformat()


def client_display_name(appt: dict) -> str:
    """ "Preferred (First)", or just the first name if there is no preferred name."""
    first = appt.get("firstName") or ""
    preferred = appt.get("preferredName")
    return f"{preferred} ({first})" if preferred else first


def format_message(template: str, appointment: dict) -> str:
    """Replaces placeholders with actual data."""
    office_label, office_location_phrase = _office_fields(appointment)
    start_time_business = utc_to_business(appointment["startTime"])
    variables = {
        "$CLIENT_FNAME": client_display_name(appointment),
        "$START_TIME": start_time_business.strftime("%-I:%M %p"),
        "$DATE": start_time_business.strftime("%A, %B %d"),
        "$OFFICE_NAME": office_label or "",
        "$LOCATION": office_location_phrase or "",
    }

    return fill_placeholders(template, {k: str(v) for k, v in variables.items()})


def adjust_for_quiet_window(
    dt: datetime,
    quiet_settings: dict | None,
) -> tuple[datetime, bool]:
    if not quiet_settings:
        return dt, False

    start_val = quiet_settings.get("quietWindowStart")
    end_val = quiet_settings.get("quietWindowEnd")
    if start_val is None or end_val is None:
        return dt, False

    def to_time(val):
        if isinstance(val, timedelta):
            return (datetime.min + val).time()
        return val

    window_start = to_time(start_val)
    window_end = to_time(end_val)
    dt_time = dt.time()
    is_overnight = window_start > window_end

    if is_overnight:
        in_window = dt_time >= window_start or dt_time <= window_end
    else:
        in_window = window_start <= dt_time <= window_end

    if not in_window:
        return dt, False

    if is_overnight and dt_time >= window_start:
        next_day = dt + timedelta(days=1)
        result = next_day.replace(
            hour=window_end.hour, minute=window_end.minute, second=0, microsecond=0
        )
    else:
        result = dt.replace(
            hour=window_end.hour, minute=window_end.minute, second=0, microsecond=0
        )

    return result, True


def adjust_for_holiday(
    dt: datetime,
    quiet_settings: dict | None,
) -> tuple[datetime, bool]:
    """Moves a business-local send time off a no-text holiday, to the first
    moment outside quiet hours on the following day."""
    if not no_text_holiday(dt):
        return dt, False

    next_midnight = (dt + timedelta(days=1)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    adjusted, _ = adjust_for_quiet_window(next_midnight, quiet_settings)
    return adjusted, True


def _is_outdated_by_holiday(appt: dict, template: dict, send_day: date) -> bool:
    """Whether a holiday held this reminder until its wording is wrong.

    Only confirmed follow-ups ("appointment tomorrow") are dropped: they name a
    relative day, so they are outdated once the appointment is fewer than N
    calendar days away. Every other template is still useful late, so a holiday
    hold never drops it. `send_day` is the business-local day it would go out.
    Offsets under 24h have N = 0, so they never become outdated.
    """
    if not template.get("isConfirmedFollowUp"):
        return False

    offset_hours = template["sendOffsetHours"]
    start = appt["startTime"]
    days_left = (utc_to_business(start).date() - send_day).days
    if days_left >= offset_hours // 24:
        return False

    due_day = utc_to_business(start - timedelta(hours=offset_hours)).date()
    days_waited = (send_day - due_day).days
    return any(
        no_text_holiday(due_day + timedelta(days=n)) for n in range(days_waited + 1)
    )


def _compute_age_years(dob: date | datetime | None) -> int | None:
    """Age in whole years as of business-local today, or None if dob is missing."""
    if dob is None:
        return None
    dob_date = dob.date() if isinstance(dob, datetime) else dob
    today = now_business().date()
    return (
        today.year
        - dob_date.year
        - ((today.month, today.day) < (dob_date.month, dob_date.day))
    )


def _matches_template(
    appt: dict,
    template: dict,
    *,
    has_prior_sent: bool = False,
) -> bool:
    """Returns whether an appointment should receive a given reminder template.

    Used as a post-fetch filter in process_reminders and directly in get_reminder_preview
    so both always share the same criteria. Update this function when matching logic changes.

    Confirmed follow-up templates are filtered by SQL in process_reminders (confirmedAt IS NOT NULL);
    this function returns True for them so get_reminder_preview can show them as conditionally pending.
    """
    min_age = template.get("minAgeYears")
    max_age = template.get("maxAgeYears")
    if min_age is not None or max_age is not None:
        age = _compute_age_years(appt.get("dob"))
        if age is None:
            return False
        if min_age is not None and age < min_age:
            return False
        if max_age is not None and age > max_age:
            return False

    if template.get("isNoReplyFollowUp"):
        return has_prior_sent and not appt.get("confirmedAt")

    if template.get("isConfirmedFollowUp"):
        # An N-day-ahead reminder ("appointment tomorrow") is about calendar days,
        # not elapsed hours: the appointment must fall at least N business-local
        # days after today. Otherwise a client who confirms mid-day, with the
        # appointment inside the 24h window but still today, gets "TOMORROW".
        # Offsets under 24h (e.g. "today" reminders) have N = 0 and always pass.
        start = appt.get("startTime")
        days_ahead = template.get("sendOffsetHours", 0) // 24
        if days_ahead and start:
            gap = utc_to_business(start).date() - now_business().date()
            return gap.days >= days_ahead
        return True

    # Standard: only for unconfirmed appointments
    if appt.get("confirmedAt"):
        return False

    raw_location = template.get("triggerLocationKey")
    if isinstance(raw_location, str):
        raw_location = json.loads(raw_location)
    trigger_location_keys = raw_location or None
    trigger_keyword = template.get("triggerKeyword")
    trigger_da_eval = template.get("triggerDaEval")

    matches_keyword = bool(
        trigger_keyword
        and appt.get("calendarEventTitle")
        and trigger_keyword in appt["calendarEventTitle"]
    )
    matches_da_eval_location = bool(
        (trigger_da_eval is not None or bool(trigger_location_keys))
        and (trigger_da_eval is None or appt.get("daEval") == trigger_da_eval)
        and (
            not trigger_location_keys
            or appt.get("locationKey") in trigger_location_keys
        )
    )

    return matches_keyword or matches_da_eval_location


@provide_connection
def get_reminder_preview(
    appointment_id: str,
    connection: Connection[DictCursor],
) -> dict | None:
    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT quietWindowStart, quietWindowEnd FROM {TABLE_APPOINTMENT_REMINDER_SETTINGS} LIMIT 1"
        )
        quiet_settings = cursor.fetchone()

        cursor.execute(
            f"""
            SELECT a.id, a.startTime, a.daEval, a.locationKey, a.calendarEventTitle,
                   a.cancelled, a.rescheduled, a.placeholder, a.doNotRemind, a.billingOnly,
                   a.confirmedAt, c.language, c.phoneNumber, c.dob,
                   c.firstName, c.preferredName,
                   o.prettyName AS officeLabel, o.locationPhrase AS officeLocationPhrase
            FROM {TABLE_APPOINTMENT} a
            JOIN {TABLE_CLIENT} c ON a.clientId = c.id
            LEFT JOIN {TABLE_OFFICE} o ON a.locationKey = o.`key`
            WHERE a.id = %s
            """,
            (appointment_id,),
        )
        appt = cursor.fetchone()

        if not appt:
            return None

        cursor.execute(
            f"SELECT * FROM {TABLE_APPOINTMENT_REMINDER_TEMPLATES} WHERE isActive = 1"
        )
        templates = list(cursor.fetchall())

        cursor.execute(
            f"""
            SELECT l.sentAt, l.reminderTemplateId, t.name AS templateName, t.messageTemplate
            FROM {TABLE_APPOINTMENT_REMINDER_LOGS} l
            JOIN {TABLE_APPOINTMENT_REMINDER_TEMPLATES} t ON l.reminderTemplateId = t.id
            WHERE l.appointmentId = %s
            ORDER BY l.sentAt
            """,
            (appointment_id,),
        )
        sent_logs = list(cursor.fetchall())

    # appt["startTime"] and all reminder-timing arithmetic below stay in the
    # naive-UTC domain (matching what pymysql returns for these columns) so
    # they compare directly; only the quiet-window check needs a detour
    # through business-local wall-clock time, since quiet hours are
    # configured in business time.
    now = now_utc().replace(tzinfo=None)
    start_time = appt["startTime"]

    suppressed_reason = None
    if appt.get("cancelled"):
        suppressed_reason = "cancelled"
    elif appt.get("rescheduled"):
        suppressed_reason = "rescheduled"
    elif appt.get("placeholder"):
        suppressed_reason = "placeholder"
    elif appt.get("doNotRemind"):
        suppressed_reason = "doNotRemind"
    elif appt.get("billingOnly"):
        suppressed_reason = "billingOnly"

    sent = [
        {
            "sentAt": _to_utc_iso(log["sentAt"]),
            "templateName": log["templateName"],
            "templateId": log["reminderTemplateId"],
            "messageTemplate": log["messageTemplate"],
        }
        for log in sent_logs
    ]

    sent_template_ids = {log["reminderTemplateId"] for log in sent_logs}
    pending = []

    if not suppressed_reason:
        templates.sort(
            key=lambda t: (
                bool(t.get("isNoReplyFollowUp") or t.get("isConfirmedFollowUp")),
                t["sendOffsetHours"],
            )
        )

        for template in templates:
            if template["id"] in sent_template_ids:
                continue

            raw_scheduled = start_time - timedelta(hours=template["sendOffsetHours"])
            adjusted_business, quiet_adjusted = adjust_for_quiet_window(
                utc_to_business(raw_scheduled), quiet_settings
            )
            adjusted_business, holiday_adjusted = adjust_for_holiday(
                adjusted_business, quiet_settings
            )
            scheduled_for = (
                business_to_utc(adjusted_business).replace(tzinfo=None)
                if quiet_adjusted or holiday_adjusted
                else raw_scheduled
            )
            # Reminders are never sent once the appointment has started.
            if holiday_adjusted and scheduled_for > start_time:
                continue
            send_day = max(adjusted_business.date(), now_business().date())
            if _is_outdated_by_holiday(appt, template, send_day):
                continue

            is_overdue = scheduled_for <= now

            appointment_is_past = start_time <= now
            if (
                is_overdue
                and appointment_is_past
                and not template.get("isConfirmedFollowUp")
            ):
                continue

            has_prior = bool(sent_logs)
            if not _matches_template(appt, template, has_prior_sent=has_prior):
                continue

            if template.get("isNoReplyFollowUp"):
                condition = "if still unconfirmed"
            elif template.get("isConfirmedFollowUp"):
                condition = None if appt.get("confirmedAt") else "if confirmed"
            else:
                condition = None

            pending.append(
                {
                    "scheduledFor": _to_utc_iso(scheduled_for),
                    "quietAdjusted": quiet_adjusted,
                    "holidayAdjusted": holiday_adjusted,
                    "templateName": template["name"],
                    "condition": condition,
                    "messageTemplate": template["messageTemplate"],
                    "isOverdue": is_overdue,
                }
            )

    pending.sort(key=lambda p: p["scheduledFor"])

    office_label, office_location_phrase = _office_fields(appt)
    return {
        "appointmentTime": _to_utc_iso(start_time),
        "officeName": office_label,
        "officeLocationPhrase": office_location_phrase,
        "clientPreferredName": client_display_name(appt),
        "suppressed": bool(suppressed_reason),
        "suppressedReason": suppressed_reason,
        "clientLanguage": appt.get("language"),
        "hasPhone": bool(appt.get("phoneNumber")),
        "sent": sent,
        "pending": pending,
    }


@provide_connection
async def process_reminders(connection: Connection[DictCursor]) -> None:
    holiday = current_no_text_holiday()
    if holiday:
        logger.info(f"Reminders are not sent on {holiday}, skipping.")
        return

    if is_within_quiet_window():
        logger.info("Within quiet window, skipping reminders.")
        return

    with connection.cursor() as cursor:
        cursor.execute(
            f"SELECT * FROM {TABLE_APPOINTMENT_REMINDER_TEMPLATES} WHERE isActive = 1"
        )
        templates = list(cursor.fetchall())

    if not templates:
        logger.info("No active reminder templates found.")
        return

    # Process standard templates most-immediate-first so late-scheduled appointments
    # only get the closest applicable reminder, not every template that covers them.
    templates.sort(
        key=lambda t: (
            bool(t.get("isNoReplyFollowUp") or t.get("isConfirmedFollowUp")),
            t["sendOffsetHours"],
        )
    )

    logger.info(f"Processing {len(templates)} active reminder template(s).")
    total_sent = 0
    total_skipped = 0
    # Keyed by (appointmentId, channel) so an EI, interpreter, and family send
    # for the same appointment don't defer each other within a cycle.
    already_sent_this_cycle: set[tuple[str, str]] = set()

    with track_task("appointment_reminders", "Appointment reminders") as task:
        if task is None:
            # A previous cycle is still sending; skip rather than double-send.
            return
        task.progress(0, len(templates))

        with connection.cursor() as cursor:
            for template_index, template in enumerate(templates, start=1):
                # startTime is naive-UTC, so the cutoff needs to be too.
                max_lead_time = now_utc().replace(tzinfo=None) + timedelta(
                    hours=template["sendOffsetHours"]
                )

                template_name = template.get("name") or f"id={template['id']}"
                if template.get("isNoReplyFollowUp"):
                    template_type = "no-reply follow-up"
                elif template.get("isConfirmedFollowUp"):
                    template_type = "confirmed follow-up"
                else:
                    raw_location = template.get("triggerLocationKey")
                    if isinstance(raw_location, str):
                        raw_location = json.loads(raw_location)
                    criteria_parts = []
                    if template.get("triggerKeyword"):
                        criteria_parts.append(f"keyword={template['triggerKeyword']!r}")
                    if template.get("triggerDaEval"):
                        criteria_parts.append(f"daEval={template['triggerDaEval']}")
                    if raw_location:
                        criteria_parts.append(f"locations={raw_location}")
                    if template.get("minAgeYears") is not None:
                        criteria_parts.append(f"minAge={template['minAgeYears']}")
                    if template.get("maxAgeYears") is not None:
                        criteria_parts.append(f"maxAge={template['maxAgeYears']}")
                    template_type = (
                        f"standard ({', '.join(criteria_parts) or 'global'})"
                    )
                logger.info(
                    f"Template [{template_name}] ({template_type}): "
                    f"window={template['sendOffsetHours']}h, "
                    f"cutoff={max_lead_time.strftime('%Y-%m-%d %H:%M')} UTC"
                )

                # EI reminder templates only ever go to clients with EI reminders
                # enabled and an EI number on file (never to the family's own
                # number as a fallback), and regardless of the client's
                # language, since it's the EI coordinator reading it, not the
                # family. Non-EI templates keep the normal language filter and
                # are unaffected by EI settings.
                if template.get("isEiReminder"):
                    language_clause = (
                        "c.eiRemindersEnabled = 1 AND ei.phoneNumber IS NOT NULL"
                    )
                elif template.get("isInterpreterReminder"):
                    language_clause = (
                        "c.interpreterRemindersEnabled = 1 "
                        "AND ip.phoneNumber IS NOT NULL"
                    )
                else:
                    language_clause = "c.language = 'English'"

                if template.get("isNoReplyFollowUp"):
                    # Candidates: not yet sent this template, at least one other template in
                    # the same channel (EI vs. family) was sent, not suppressed.
                    # _matches_template post-filter enforces confirmedAt IS NULL.
                    query = f"""
                        SELECT a.*, c.firstName, c.lastName, c.preferredName, c.phoneNumber, c.dob,
                               ei.phoneNumber AS eiPhoneNumber, c.eiRemindersEnabled,
                               ip.phoneNumber AS interpreterPhoneNumber, c.interpreterRemindersEnabled,
                               o.prettyName AS officeLabel, o.locationPhrase AS officeLocationPhrase
                        FROM {TABLE_APPOINTMENT} a
                        JOIN {TABLE_CLIENT} c ON a.clientId = c.id
                        LEFT JOIN {TABLE_OFFICE} o ON a.locationKey = o.`key`
                        LEFT JOIN {TABLE_EI_CONTACT} ei ON c.eiContactId = ei.id
                        LEFT JOIN {TABLE_INTERPRETER} ip ON c.interpreterId = ip.id
                        LEFT JOIN {TABLE_APPOINTMENT_REMINDER_LOGS} l_this ON a.id = l_this.appointmentId AND l_this.reminderTemplateId = %s AND l_this.sentAt >= COALESCE(a.remindersResetAt, '1970-01-01')
                        JOIN {TABLE_APPOINTMENT_REMINDER_LOGS} l_prev ON a.id = l_prev.appointmentId AND l_prev.reminderTemplateId != %s AND l_prev.sentAt >= COALESCE(a.remindersResetAt, '1970-01-01')
                        JOIN {TABLE_APPOINTMENT_REMINDER_TEMPLATES} t_prev ON l_prev.reminderTemplateId = t_prev.id AND t_prev.isEiReminder = %s AND t_prev.isInterpreterReminder = %s
                        WHERE l_this.id IS NULL
                        AND l_prev.id IS NOT NULL
                        AND a.cancelled = 0
                        AND a.rescheduled = 0
                        AND a.doNotRemind = 0
                        AND a.placeholder = 0
                        AND a.billingOnly = 0
                        AND {language_clause}
                        AND a.startTime <= %s
                        AND a.startTime >= NOW()
                    """
                    params = (
                        template["id"],
                        template["id"],
                        bool(template.get("isEiReminder")),
                        bool(template.get("isInterpreterReminder")),
                        max_lead_time,
                    )
                elif template.get("isConfirmedFollowUp"):
                    # Candidates: not yet sent, appointment is confirmed, not suppressed.
                    # confirmedAt IS NOT NULL stays in SQL (not mirrored in _matches_template)
                    # because preview and sending have different semantics for confirmed follow-ups.
                    query = f"""
                        SELECT a.*, c.firstName, c.lastName, c.preferredName, c.phoneNumber, c.dob,
                               ei.phoneNumber AS eiPhoneNumber, c.eiRemindersEnabled,
                               ip.phoneNumber AS interpreterPhoneNumber, c.interpreterRemindersEnabled,
                               o.prettyName AS officeLabel, o.locationPhrase AS officeLocationPhrase
                        FROM {TABLE_APPOINTMENT} a
                        JOIN {TABLE_CLIENT} c ON a.clientId = c.id
                        LEFT JOIN {TABLE_OFFICE} o ON a.locationKey = o.`key`
                        LEFT JOIN {TABLE_EI_CONTACT} ei ON c.eiContactId = ei.id
                        LEFT JOIN {TABLE_INTERPRETER} ip ON c.interpreterId = ip.id
                        LEFT JOIN {TABLE_APPOINTMENT_REMINDER_LOGS} l_this ON a.id = l_this.appointmentId AND l_this.reminderTemplateId = %s AND l_this.sentAt >= COALESCE(a.remindersResetAt, '1970-01-01')
                        WHERE l_this.id IS NULL
                        AND a.confirmedAt IS NOT NULL
                        AND a.cancelled = 0
                        AND a.rescheduled = 0
                        AND a.doNotRemind = 0
                        AND a.placeholder = 0
                        AND a.billingOnly = 0
                        AND {language_clause}
                        AND a.startTime <= %s
                        AND a.startTime >= NOW()
                    """
                    params = (
                        template["id"],
                        max_lead_time,
                    )
                else:
                    # Candidates: not yet sent, not suppressed, within time window.
                    # _matches_template post-filter enforces confirmedAt IS NULL and keyword/daEval/location.
                    query = f"""
                        SELECT a.*, c.firstName, c.lastName, c.preferredName, c.phoneNumber, c.dob,
                               ei.phoneNumber AS eiPhoneNumber, c.eiRemindersEnabled,
                               ip.phoneNumber AS interpreterPhoneNumber, c.interpreterRemindersEnabled,
                               o.prettyName AS officeLabel, o.locationPhrase AS officeLocationPhrase
                        FROM {TABLE_APPOINTMENT} a
                        JOIN {TABLE_CLIENT} c ON a.clientId = c.id
                        LEFT JOIN {TABLE_OFFICE} o ON a.locationKey = o.`key`
                        LEFT JOIN {TABLE_EI_CONTACT} ei ON c.eiContactId = ei.id
                        LEFT JOIN {TABLE_INTERPRETER} ip ON c.interpreterId = ip.id
                        LEFT JOIN {TABLE_APPOINTMENT_REMINDER_LOGS} l ON a.id = l.appointmentId AND l.reminderTemplateId = %s AND l.sentAt >= COALESCE(a.remindersResetAt, '1970-01-01')
                        WHERE l.id IS NULL
                        AND a.cancelled = 0
                        AND a.rescheduled = 0
                        AND a.doNotRemind = 0
                        AND a.placeholder = 0
                        AND a.billingOnly = 0
                        AND {language_clause}
                        AND a.startTime <= %s
                        AND a.startTime >= NOW()
                    """
                    params = (
                        template["id"],
                        max_lead_time,
                    )

                cursor.execute(query, params)
                raw_appointments = cursor.fetchall()
                pending_appointments = (
                    [
                        a
                        for a in raw_appointments
                        if _matches_template(a, template, has_prior_sent=True)
                    ]
                    if template.get("isNoReplyFollowUp")
                    else [a for a in raw_appointments if _matches_template(a, template)]
                )

                today = now_business().date()
                current_appointments = [
                    a
                    for a in pending_appointments
                    if not _is_outdated_by_holiday(a, template, today)
                ]
                outdated_count = len(pending_appointments) - len(current_appointments)
                if outdated_count:
                    logger.info(
                        f"Template [{template_name}]: skipped {outdated_count} appointment(s) because a holiday held the reminder past the day it describes."
                    )
                pending_appointments = current_appointments

                is_standard = not template.get(
                    "isNoReplyFollowUp"
                ) and not template.get("isConfirmedFollowUp")
                channel = _channel(template)
                if is_standard and already_sent_this_cycle:
                    deferred = [
                        a
                        for a in pending_appointments
                        if (a["id"], channel) in already_sent_this_cycle
                    ]
                    pending_appointments = [
                        a
                        for a in pending_appointments
                        if (a["id"], channel) not in already_sent_this_cycle
                    ]
                    if deferred:
                        logger.info(
                            f"Template [{template_name}]: deferred {len(deferred)} appointment(s) already handled by a more immediate template this cycle."
                        )

                logger.info(
                    f"Template [{template_name}]: {len(pending_appointments)} appointment(s) matched."
                )

                for appt in pending_appointments:
                    client_label = f"{appt.get('firstName', '')} {appt.get('lastName', '')} (client {appt['clientId']}, appt {appt['id']})"
                    appt_date = (
                        utc_to_business(appt["startTime"]).strftime("%Y-%m-%d %H:%M")
                        if appt.get("startTime")
                        else "unknown date"
                    )

                    destination = _reminder_destination(appt, template)

                    if not destination:
                        logger.warning(
                            f"Skipping [{template_name}] for {client_label} on {appt_date}: no phone number."
                        )
                        total_skipped += 1
                        continue

                    message = format_message(template["messageTemplate"], appt)

                    try:
                        message_id = await send_sms(destination, message)
                    except Exception as e:
                        # A single bad/unreachable number shouldn't abort the whole
                        # cycle and keep every other appointment from being reminded.
                        logger.error(
                            f"Failed to send [{template_name}] to {client_label} on {appt_date} (to={destination}): {e}"
                        )
                        total_skipped += 1
                        continue
                    logger.info(
                        f"Sent [{template_name}] to {client_label} on {appt_date} "
                        f"(msg_id={message_id})."
                    )
                    total_sent += 1
                    if is_standard:
                        already_sent_this_cycle.add((appt["id"], channel))

                    try:
                        cursor.execute(
                            f"INSERT INTO {TABLE_APPOINTMENT_REMINDER_LOGS}(appointmentId, clientId, reminderTemplateId, openphoneMessageId, sentAt) VALUES (%s, %s, %s, %s, NOW())",
                            (appt["id"], appt["clientId"], template["id"], message_id),
                        )
                        # Commit per text: an uncommitted log row lost to a crash
                        # would make the next cycle send this reminder again.
                        connection.commit()
                    except Exception as e:
                        logger.error(f"Failed to log reminder for {client_label}: {e}")

                task.progress(template_index, len(templates))

        connection.commit()

        with connection.cursor() as cursor:
            cursor.execute(
                f"SELECT COUNT(*) AS count FROM {TABLE_APPOINTMENT_REMINDER_LOGS} WHERE DATE(sentAt) = CURDATE()"
            )
            count_row = cursor.fetchone()
            sent_today = count_row["count"] if count_row else 0

        task.progress(
            len(templates),
            len(templates),
            detail=f"{sent_today} sent today, {total_sent} this run",
        )
        logger.info(
            f"Reminder cycle complete: {total_sent} sent, {total_skipped} skipped (no phone). "
            f"{sent_today} sent so far today."
        )


def _fix_stale_event_id(context: dict, old_event_id: str) -> dict | None:
    """Fallback when stored event ID is stale: find by client+time, log result, return found dict or None."""
    logger.warning(
        f"Event {old_event_id} not found by ID for appt {context['appointment_id']}; searching by client/time..."
    )
    found = find_gcal_event_by_client_and_time(
        context["clientId"], context["startTime"]
    )
    if not found:
        logger.error(
            f"Could not find calendar event for appt {context['appointment_id']} by client/time fallback."
        )
    return found


def _audit_event_relink(connection, context: dict, found: dict, new_title: str) -> None:
    """Audit an appointment's stored calendar event being repointed at the event
    found by the client/time fallback."""
    record_audit_log(
        connection,
        "python.appointments.calendar_event_relinked",
        context["clientId"],
        *SYSTEM_ACTOR,
        detail={
            "appointmentId": context["appointment_id"],
            "oldEventId": context.get("calendarEventId"),
            "oldTitle": context.get("calendarEventTitle"),
            "newEventId": found["event_id"],
            "newCalendarId": found["calendar_id"],
            "newTitle": new_title,
            "reason": "stale_event_id",
        },
    )


def is_confirmation(incoming_text: str) -> bool:
    """
    Checks for a confirmed response with word boundary protection
    and common confirmation emojis (thumbs-up, check marks, hearts).
    """
    confirmation_emojis = [
        "👍",
        "👍🏻",
        "👍🏼",
        "👍🏽",
        "👍🏾",
        "👍🏿",
        "✅",
        "✔️",
        "❤️",
        "❤",
        "🧡",
        "💛",
        "💚",
        "💙",
        "💜",
        "🖤",
        "🤍",
        "🤎",
        "💕",
        "💖",
        "💗",
        "💓",
        "💞",
        "💝",
        "💘",
        "♥️",
        "♥",
    ]
    if any(emoji in incoming_text for emoji in confirmation_emojis):
        return True

    keywords = ["Y", "YES", "YEAH", "YEA", "OK", "OKAY", "CONFIRM", "CONFIRMED"]
    pattern = rf"\b({'|'.join([re.escape(k) for k in keywords])})\b"

    return bool(re.search(pattern, incoming_text, re.IGNORECASE))


NEGATIVE_KEYWORDS = ["N", "NO", "NOPE", "CANCEL", "STOP"]
NEGATIVE_PATTERN = re.compile(
    rf"\W*({'|'.join(re.escape(k) for k in NEGATIVE_KEYWORDS)})\W*",
    re.IGNORECASE,
)


def is_negative(incoming_text: str) -> bool:
    """
    Checks for a clear decline. The whole message must be a negative keyword
    (or 👎), so "no problem, see you then" is not treated as a decline.
    """
    return "👎" in incoming_text or bool(NEGATIVE_PATTERN.fullmatch(incoming_text))


async def should_handle_reply(
    message_id: str | None,
    sent_at: datetime,
    client_phone: str,
    connection: Connection[DictCursor],
) -> bool:
    """Returns True only if both conditions hold since the last reminder was sent:
    1. No other incoming reply from the patient exists.
    2. No manual outgoing messages from us exist (automated reminder messages are excluded
       by checking the reminder logs table).
    """
    sent_at_utc = (
        sent_at.replace(tzinfo=UTC)
        if sent_at.tzinfo is None
        else sent_at.astimezone(UTC)
    )

    try:
        # A failed or malformed lookup returns no messages, which allows handling.
        recent = await asyncio.to_thread(
            get_quo_client().get_messages, client_phone, sent_at_utc
        )
        messages = [message for message, _ in recent]

        outgoing_ids = []
        for msg in messages:
            if msg.get("id") == message_id:
                continue
            direction = msg.get("direction")
            if direction == "incoming":
                return False
            if direction == "outgoing" and msg.get("id"):
                outgoing_ids.append(msg["id"])

        if outgoing_ids:
            placeholders = ", ".join(["%s"] * len(outgoing_ids))
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT openphoneMessageId FROM {TABLE_APPOINTMENT_REMINDER_LOGS} WHERE openphoneMessageId IN ({placeholders})",
                    tuple(outgoing_ids),
                )
                logged_ids = {row["openphoneMessageId"] for row in cursor.fetchall()}

            for oid in outgoing_ids:
                if oid not in logged_ids:
                    return False

        return True
    except Exception as e:
        logger.error(f"Failed to check prior messages from Quo: {e}")
        return True


@provide_connection
async def handle_incoming_reply(
    phone_number: str,
    incoming_text: str,
    message_id: str | None,
    received_at: datetime | None,
    connection: Connection[DictCursor],
):
    clean_phone = phone_number.removeprefix("+1")

    with connection.cursor() as cursor:
        # Find the most recent unconfirmed appointment for this client
        query = f"""
            SELECT a.id as appointment_id, a.clientId, t.confirmationReply, a.startTime,
                   a.calendarEventId, a.calendarEventTitle,
                   o.prettyName AS officeLabel, o.locationPhrase AS officeLocationPhrase,
                   l.sentAt AS lastReminderSentAt, c.fullName, c.firstName, c.preferredName
            FROM {TABLE_APPOINTMENT} a
            JOIN {TABLE_CLIENT} c ON a.clientId = c.id
            LEFT JOIN {TABLE_OFFICE} o ON a.locationKey = o.`key`
            LEFT JOIN {TABLE_EI_CONTACT} ei ON c.eiContactId = ei.id
            LEFT JOIN {TABLE_INTERPRETER} ip ON c.interpreterId = ip.id
            JOIN {TABLE_APPOINTMENT_REMINDER_LOGS} l ON a.id = l.appointmentId
            JOIN {TABLE_APPOINTMENT_REMINDER_TEMPLATES} t ON l.reminderTemplateId = t.id
            WHERE (
                (c.phoneNumber = %s AND t.isEiReminder = 0 AND t.isInterpreterReminder = 0)
                OR (c.eiRemindersEnabled = 1 AND ei.phoneNumber = %s AND t.isEiReminder = 1)
                OR (c.interpreterRemindersEnabled = 1 AND ip.phoneNumber = %s AND t.isInterpreterReminder = 1)
            )
            AND a.confirmedAt IS NULL
            AND a.cancelled = 0
            AND a.rescheduled = 0
            AND a.doNotRemind = 0
            AND a.startTime > NOW()
            ORDER BY l.sentAt DESC
            LIMIT 1
        """
        # An EI number that covers multiple children matches all of them here;
        # like a shared household phoneNumber, the most-recently-texted
        # appointment wins, same heuristic as normal replies.
        cursor.execute(query, (clean_phone, clean_phone, clean_phone))
        context = cursor.fetchone()

        if not context:
            return

        appt_date = (
            utc_to_business(context["startTime"]).strftime("%Y-%m-%d %H:%M")
            if context.get("startTime")
            else "unknown date"
        )

        # Only the first reply can confirm. Our own record of earlier replies
        # does not depend on the Quo lookup below, which can fail open.
        cursor.execute(
            f"SELECT 1 FROM {TABLE_APPOINTMENT_REMINDER_REPLIES} "
            "WHERE appointmentId = %s AND (openphoneMessageId IS NULL OR openphoneMessageId != %s) "
            "LIMIT 1",
            (context["appointment_id"], message_id or ""),
        )
        if cursor.fetchone():
            logger.info(
                f"Reply from {phone_number} ignored: appt {context['appointment_id']} already has a reply."
            )
            return

        should_handle = await should_handle_reply(
            message_id, context["lastReminderSentAt"], clean_phone, connection
        )
        if not should_handle:
            logger.debug(
                f"Reply from {phone_number} ignored: not first reply or manual messages exist since last reminder for appt {context['appointment_id']}."
            )
            return

        ts = utc_to_business(received_at) if received_at else now_business()
        description_note = f"From: {phone_number} - {ts.strftime('%m/%d/%Y %-I:%M %p')} - {incoming_text}"

        if is_confirmation(incoming_text):
            logger.info(
                f"Confirmation received from {phone_number} ({context['fullName']}) for appt {context['appointment_id']} on {appt_date}: {incoming_text!r}."
            )

            confirmation_reply_text = None
            if context["confirmationReply"]:
                confirmation_reply_text = format_message(
                    context["confirmationReply"], context
                )
                await send_sms(phone_number, confirmation_reply_text, is_reply=True)
                logger.info(f"Sent confirmation reply to {phone_number}.")

            cursor.execute(
                f"INSERT INTO {TABLE_APPOINTMENT_REMINDER_REPLIES}"
                "(appointmentId, clientId, incomingText, isConfirmation, confirmationReplyText, openphoneMessageId, receivedAt) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (
                    context["appointment_id"],
                    context["clientId"],
                    incoming_text,
                    True,
                    confirmation_reply_text,
                    message_id,
                    ts,
                ),
            )

            cursor.execute(
                f"UPDATE {TABLE_APPOINTMENT} SET confirmedAt = NOW() WHERE id = %s",
                (context["appointment_id"],),
            )
            record_audit_log(
                connection,
                "python.appointments.confirmed_by_reply",
                context["clientId"],
                *SYSTEM_ACTOR,
                detail={
                    "appointmentId": context["appointment_id"],
                    "openphoneMessageId": message_id,
                },
            )

            event_id = context.get("calendarEventId")
            effective_event_id = event_id
            current_title = context.get("calendarEventTitle") or ""
            if event_id and "[confirmed]" not in current_title.lower():
                new_title = f"{current_title} [CONFIRMED]".strip()
                try:
                    updated = await asyncio.to_thread(
                        update_gcal_event_title,
                        event_id,
                        new_title,
                        client_id=context["clientId"],
                        reason="client_confirmed_reply",
                        appointment_id=context["appointment_id"],
                    )
                    if updated:
                        logger.info(
                            f"Updated calendar event {event_id} title to {new_title!r}."
                        )
                    else:
                        found = await asyncio.to_thread(
                            _fix_stale_event_id, context, event_id
                        )
                        if found:
                            effective_event_id = found["event_id"]
                            found_title = found["title"]
                            if "[confirmed]" in found_title.lower():
                                logger.info(
                                    f"Calendar event for appt {context['appointment_id']} already has [CONFIRMED]; updating DB only."
                                )
                                new_title = found_title
                            else:
                                new_title = f"{found_title} [CONFIRMED]".strip()
                                await asyncio.to_thread(
                                    update_gcal_event_title,
                                    found["event_id"],
                                    new_title,
                                    calendar_id=found["calendar_id"],
                                    client_id=context["clientId"],
                                    reason="client_confirmed_reply",
                                    appointment_id=context["appointment_id"],
                                )
                            cursor.execute(
                                f"UPDATE {TABLE_APPOINTMENT} SET calendarEventId = %s, calendarEventTitle = %s WHERE id = %s",
                                (
                                    found["event_id"],
                                    new_title,
                                    context["appointment_id"],
                                ),
                            )
                            _audit_event_relink(connection, context, found, new_title)
                            logger.info(
                                f"Corrected stale event ID for appt {context['appointment_id']}: "
                                f"{event_id!r} → {found['event_id']!r}, updated title to {new_title!r}."
                            )
                        else:
                            effective_event_id = None
                except Exception as e:
                    logger.error(f"Failed to update calendar event title: {e}")

            if effective_event_id:
                try:
                    await asyncio.to_thread(
                        append_gcal_event_description,
                        effective_event_id,
                        description_note,
                        client_id=context["clientId"],
                        reason="client_confirmed_reply",
                        appointment_id=context["appointment_id"],
                    )
                except Exception as e:
                    logger.error(f"Failed to append to calendar event description: {e}")
        else:
            logger.info(
                f"Non-confirmation reply from {phone_number} ({context['fullName']}) for appt {context['appointment_id']} on {appt_date}: {incoming_text!r}."
            )

            cursor.execute(
                f"INSERT INTO {TABLE_APPOINTMENT_REMINDER_REPLIES}"
                "(appointmentId, clientId, incomingText, isConfirmation, confirmationReplyText, openphoneMessageId, receivedAt) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                (
                    context["appointment_id"],
                    context["clientId"],
                    incoming_text,
                    False,
                    None,
                    message_id,
                    ts,
                ),
            )

            if is_negative(incoming_text):
                logger.info(
                    f"Negative reply: stopping reminders for appt {context['appointment_id']}."
                )
                cursor.execute(
                    f"UPDATE {TABLE_APPOINTMENT} SET doNotRemind = 1 WHERE id = %s",
                    (context["appointment_id"],),
                )
                record_audit_log(
                    connection,
                    "python.appointments.reminders_stopped_by_reply",
                    context["clientId"],
                    *SYSTEM_ACTOR,
                    detail={
                        "appointmentId": context["appointment_id"],
                        "openphoneMessageId": message_id,
                    },
                )

            event_id = context.get("calendarEventId")
            if event_id:
                try:
                    appended = await asyncio.to_thread(
                        append_gcal_event_description,
                        event_id,
                        description_note,
                        client_id=context["clientId"],
                        reason="client_reply",
                        appointment_id=context["appointment_id"],
                    )
                    if not appended:
                        found = await asyncio.to_thread(
                            _fix_stale_event_id, context, event_id
                        )
                        if found:
                            await asyncio.to_thread(
                                append_gcal_event_description,
                                found["event_id"],
                                description_note,
                                calendar_id=found["calendar_id"],
                                client_id=context["clientId"],
                                reason="client_reply",
                                appointment_id=context["appointment_id"],
                            )
                            cursor.execute(
                                f"UPDATE {TABLE_APPOINTMENT} SET calendarEventId = %s, calendarEventTitle = %s WHERE id = %s",
                                (
                                    found["event_id"],
                                    found["title"],
                                    context["appointment_id"],
                                ),
                            )
                            _audit_event_relink(
                                connection, context, found, found["title"]
                            )
                            logger.info(
                                f"Corrected stale event ID for appt {context['appointment_id']}: "
                                f"{event_id!r} → {found['event_id']!r}."
                            )
                except Exception as e:
                    logger.error(f"Failed to append to calendar event description: {e}")

        connection.commit()


async def reminder_cron():
    """Background loop to process reminders every 15 minutes."""
    if os.getenv("DEV_TOGGLE"):
        logger.info("Dev mode: Reminder dispatch disabled.")
        return

    while True:
        logger.info("Starting reminder dispatch cycle...")
        try:
            # process_reminders makes blocking database and Google Calendar
            # calls, so it runs on its own thread and event loop to keep the
            # API's main loop free to answer requests.
            await asyncio.to_thread(asyncio.run, process_reminders())
        except Exception as e:
            logger.error(f"Failed to process reminders: {e}")

        # Wait 15 minutes
        await asyncio.sleep(900)


async def send_sms(to: str, body: str, *, is_reply: bool = False) -> str | None:
    """Sends a text. Only replies go out on a no-text holiday."""
    try:
        data = await asyncio.to_thread(
            get_quo_client().send_text,
            body,
            to,
            mark_done=True,
            allow_on_holiday=is_reply,
        )
        return (data or {}).get("id")
    except requests.HTTPError as e:
        status = e.response.status_code if e.response is not None else "unknown"
        detail = e.response.text if e.response is not None else str(e)
        logger.error(f"Failed to send SMS to {to}: HTTP {status} - {detail}")
        raise
    except Exception as e:
        logger.error(f"Failed to send SMS to {to}: {e}")
        raise


router = APIRouter()


@router.post("/pyapi/appointment-reminders/sms")
async def handle_webhook(
    request: Request,
    background_tasks: BackgroundTasks,
    openphone_signature: Annotated[str | None, Header()] = None,
):
    if not openphone_signature:
        logger.warning("Webhook rejected: missing openphone-signature header")
        raise HTTPException(status_code=401, detail="Missing signature")

    await verify_quo_signature(request, openphone_signature, OPENPHONE_SIGNING_SECRET)

    payload = await request.json()

    if payload.get("type") != "message.received":
        return {"status": "ignored"}

    data = payload.get("data", {}).get("object", {})
    sender_phone = data.get("from")
    message_body = data.get("body")
    message_id = data.get("id")

    received_at = None
    created_at_str = data.get("createdAt")
    if created_at_str:
        with contextlib.suppress(Exception):
            received_at = datetime.fromisoformat(created_at_str)

    # A sync task runs on the threadpool, and asyncio.run gives the reply its
    # own event loop there, so its blocking database calls never stall the
    # API's main loop (the same approach as reminder_cron).
    background_tasks.add_task(
        asyncio.run,
        handle_incoming_reply(sender_phone, message_body, message_id, received_at),
    )

    return {"status": "ok"}


# A plain `def` runs on the threadpool; the preview queries the database.
@router.get("/pyapi/appointment-reminders/preview/{appointment_id}")
def preview_appointment_reminders(appointment_id: str):
    data = get_reminder_preview(appointment_id)
    if data is None:
        raise HTTPException(status_code=404, detail="Appointment not found")
    return data
