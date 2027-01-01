"""
Fax Categorization

Polls a Google Drive folder for incoming faxes, categorizes each one
(Referral, Records Request, Insurance, Patient Documents, Unsure) with a
conservative self-reported confidence score, identifies the client(s) it's
about, fuzzy-matches those names against emr_client, and records the fax
plus any candidate client matches for staff to review on the
/fax-categorization page.

Usage:
    uv run python -m cron.fax_categorization
"""

import json
import os
import tempfile
from pathlib import Path

from dotenv import load_dotenv
from driftwood_common.log_format import json_log_format
from loguru import logger

from utils.config import validate_config
from utils.constants import (
    FAX_CATEGORIZATION_START_DATE,
    TABLE_CLIENT,
    TABLE_DDS_FAX_REQUEST,
    TABLE_FAX_CATEGORIZATION,
    TABLE_FAX_CATEGORIZATION_CLIENT_LINK,
)
from utils.database import SYSTEM_ACTOR, db_session, get_all_clients, record_audit_log
from utils.dds_fax import find_psych_eval
from utils.document_categorizer import (
    ModelLoadError,
    VisionOcrError,
    categorize_document,
    extract_text,
    is_dds_fax,
    limit_cpu_usage,
    loaded_model,
    unload_vision_model,
)
from utils.google import (
    build_client_lookup,
    client_match_confidence,
    get_file_as_bytes,
    get_file_by_id,
    list_files_in_folder,
    normalize_name_tokens,
    update_file_content,
)
from utils.task_tracker import track_task

logger.add(
    "logs/fax-categorization.log",
    format=json_log_format,
    rotation="50 MB",
)
load_dotenv()

# How many runs may fail to read a page of the same fax before giving up on it.
MAX_READ_ATTEMPTS = 3
# Failed read attempts per Drive file ID. Kept in the cache volume so the counts
# survive both the end of a run and a container update.
READ_ATTEMPTS_FILE = Path("cache/fax_read_attempts.json")


def _load_read_attempts() -> dict[str, int]:
    try:
        return json.loads(READ_ATTEMPTS_FILE.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _save_read_attempts(attempts: dict[str, int]) -> None:
    READ_ATTEMPTS_FILE.parent.mkdir(parents=True, exist_ok=True)
    READ_ATTEMPTS_FILE.write_text(json.dumps(attempts))


def _record_failed_read(file_id: str) -> int:
    """Counts one more failed attempt to read a fax and returns the total."""
    attempts = _load_read_attempts()
    attempts[file_id] = attempts.get(file_id, 0) + 1
    _save_read_attempts(attempts)
    return attempts[file_id]


def _clear_failed_reads(file_id: str) -> None:
    attempts = _load_read_attempts()
    if attempts.pop(file_id, None) is not None:
        _save_read_attempts(attempts)


def _match_clients(
    names: list[str], client_lookup: list[dict]
) -> dict[int, tuple[str, float]]:
    """Fuzzy-match extracted names against the client lookup, tolerating
    small typos (e.g. "Jonh Smith" still matches "John Smith"). Returns a
    dict of client_id -> (matched name, confidence), deduped so each client
    is only linked once, keeping its best match across all extracted names."""
    matched: dict[int, tuple[str, float]] = {}
    for name in names:
        tokens = normalize_name_tokens(name)
        for client in client_lookup:
            confidence = client_match_confidence(client["tokens"], tokens)
            if confidence is None:
                continue
            existing = matched.get(client["id"])
            if existing is None or confidence > existing[1]:
                matched[client["id"]] = (name, confidence)
    # Once any client is an exact match, the fuzzy guesses are almost always
    # OCR noise landing on an unrelated client. Keep only the exact matches so
    # the reviewer is not shown low-confidence distractions.
    if any(confidence >= 1.0 for _, confidence in matched.values()):
        matched = {
            client_id: value for client_id, value in matched.items() if value[1] >= 1.0
        }
    return matched


def _queue_dds_requests(cursor, fax_id: int, client_ids: list[int]) -> None:
    """Add one DDS queue row per matched client, preselecting the client's
    most recent psychological evaluation PDF (left empty when none is found,
    for staff to pick). A fax with no matched client gets one row with no
    client, for staff to assign one."""
    if not client_ids:
        cursor.execute(
            f"INSERT INTO {TABLE_DDS_FAX_REQUEST} (faxCategorizationId) VALUES (%s)",
            (fax_id,),
        )
        return
    placeholders = ", ".join(["%s"] * len(client_ids))
    cursor.execute(
        f"SELECT id, driveId FROM {TABLE_CLIENT} WHERE id IN ({placeholders})",
        client_ids,
    )
    for client in cursor.fetchall():
        evaluation = find_psych_eval(client["driveId"])
        cursor.execute(
            f"""
            INSERT INTO {TABLE_DDS_FAX_REQUEST}
                (faxCategorizationId, clientId, selectedFileId, selectedFileName)
            VALUES (%s, %s, %s, %s)
            """,
            (
                fax_id,
                client["id"],
                evaluation["id"] if evaluation else None,
                evaluation["name"] if evaluation else None,
            ),
        )


def _already_seen_drive_file_ids() -> set[str]:
    with db_session() as conn, conn.cursor() as cursor:
        cursor.execute(f"SELECT driveFileId FROM {TABLE_FAX_CATEGORIZATION}")
        return {row["driveFileId"] for row in cursor.fetchall()}


def _extract_and_categorize(
    file: dict, threads: int, *, allow_unread_pages: bool
) -> tuple[str, str, list[str], float]:
    """Download a Drive file, OCR/extract its text, and categorize it.
    Returns (document_text, category, client names, confidence).

    The vision model that reads scans and the model that categorizes them are
    never in memory together, because the host does not have room for both."""
    pdf_bytes = get_file_as_bytes(file)

    with tempfile.NamedTemporaryFile(suffix=".pdf") as tmp:
        tmp.write(pdf_bytes)
        tmp.flush()
        document_text, _sources, corrected_pdf = extract_text(
            tmp.name, allow_unread_pages=allow_unread_pages
        )

    if corrected_pdf is not None:
        logger.info(f"Fixed page orientation for {file['name']}; updating Drive copy.")
        update_file_content(file["id"], corrected_pdf, "application/pdf")

    category = "Unsure"
    clients: list[str] = []
    confidence = 0.0
    if document_text.strip():
        unload_vision_model()
        with loaded_model(threads) as llm:
            category, clients, confidence = categorize_document(llm, document_text)
    else:
        logger.warning(
            f"No text could be extracted from {file['name']} (even with OCR)."
        )

    return document_text, category, clients, confidence


def _process_fax(file: dict, threads: int, client_lookup: list[dict]) -> None:
    """Categorize and record a new fax. If a page can't be read, the fax is left
    unrecorded so the next run tries it again. On the last attempt it is
    recorded with that page blank, so staff still see it."""
    logger.info(f"Categorizing fax: {file['name']} ({file['id']})")
    is_last_attempt = _load_read_attempts().get(file["id"], 0) >= MAX_READ_ATTEMPTS - 1
    try:
        document_text, category, clients, confidence = _extract_and_categorize(
            file, threads, allow_unread_pages=is_last_attempt
        )
    except VisionOcrError as e:
        attempt = _record_failed_read(file["id"])
        logger.warning(
            f"Could not read a page of {file['name']} (attempt {attempt} of "
            f"{MAX_READ_ATTEMPTS}), will try again next run: {e}"
        )
        return

    matched_clients = _match_clients(clients, client_lookup)
    is_dds = is_dds_fax(document_text)

    llm_raw_output = json.dumps(
        {"category": category, "clients": clients, "confidence": confidence}
    )

    with db_session() as conn:
        with conn.cursor() as cursor:
            # DDS faxes are handled in the DDS queue, so they skip the
            # categorization review list.
            cursor.execute(
                f"""
                INSERT INTO {TABLE_FAX_CATEGORIZATION}
                    (driveFileId, fileName, category, llmCategory, confidence, extractedText, llmRawOutput, status)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    file["id"],
                    file["name"],
                    category,
                    category,
                    confidence,
                    document_text,
                    llm_raw_output,
                    "reviewed" if is_dds else "pending",
                ),
            )
            fax_id = cursor.lastrowid

            for client_id, (matched_name, match_confidence) in matched_clients.items():
                cursor.execute(
                    f"""
                    INSERT INTO {TABLE_FAX_CATEGORIZATION_CLIENT_LINK}
                        (faxCategorizationId, clientId, source, matchedName, confidence)
                    VALUES (%s, %s, 'llm', %s, %s)
                    """,
                    (fax_id, client_id, matched_name, match_confidence),
                )

            if is_dds:
                _queue_dds_requests(cursor, fax_id, list(matched_clients))
        record_audit_log(
            conn,
            "python.fax.categorized",
            None,
            *SYSTEM_ACTOR,
            detail={
                "faxCategorizationId": fax_id,
                "driveFileId": file["id"],
                "category": category,
                "confidence": confidence,
                "isDds": is_dds,
                "matchedClientIds": list(matched_clients),
            },
        )
        conn.commit()

    _clear_failed_reads(file["id"])
    logger.info(
        f"Recorded fax {file['name']} as {category} (confidence: {confidence:.2f}) "
        f"with {len(matched_clients)} candidate client match(es)."
    )


def _reprocess_requested_faxes() -> list[dict]:
    with db_session() as conn, conn.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT id, driveFileId, fileName
            FROM {TABLE_FAX_CATEGORIZATION}
            WHERE reprocessRequestedAt IS NOT NULL
            """
        )
        return list(cursor.fetchall())


def _cancel_reprocess(fax_id: int) -> None:
    with db_session() as conn:
        with conn.cursor() as cursor:
            cursor.execute(
                f"UPDATE {TABLE_FAX_CATEGORIZATION} SET reprocessRequestedAt = NULL WHERE id = %s",
                (fax_id,),
            )
        conn.commit()


def _reprocess_fax(fax: dict, threads: int, client_lookup: list[dict]) -> None:
    """Re-run extraction and categorization for a fax staff already
    reviewed. Only refreshes the LLM's own columns (llm_category,
    confidence, extracted_text, llm_raw_output) and adds newly-suggested
    candidate clients; a reviewer's chosen category and any client link
    they've already acted on (confirmed, rejected, or manually added) are
    left untouched.

    If a page can't be read, the request stays queued for the next run. After
    the last attempt it is dropped and the earlier result kept, since a result
    with blank pages could be worse than the one already there."""
    logger.info(f"Re-running categorization for fax: {fax['fileName']} ({fax['id']})")
    file = get_file_by_id(fax["driveFileId"])
    try:
        document_text, category, clients, confidence = _extract_and_categorize(
            file, threads, allow_unread_pages=False
        )
    except VisionOcrError as e:
        attempt = _record_failed_read(fax["driveFileId"])
        if attempt < MAX_READ_ATTEMPTS:
            logger.warning(
                f"Could not read a page of {fax['fileName']} (attempt {attempt} of "
                f"{MAX_READ_ATTEMPTS}), will try again next run: {e}"
            )
            return
        logger.error(
            f"Could not read a page of {fax['fileName']} after {attempt} attempts, "
            f"keeping its earlier result: {e}"
        )
        _cancel_reprocess(fax["id"])
        _clear_failed_reads(fax["driveFileId"])
        return

    matched_clients = _match_clients(clients, client_lookup)

    llm_raw_output = json.dumps(
        {"category": category, "clients": clients, "confidence": confidence}
    )

    with db_session() as conn:
        with conn.cursor() as cursor:
            cursor.execute(
                f"""
                UPDATE {TABLE_FAX_CATEGORIZATION}
                SET llmCategory = %s, confidence = %s, extractedText = %s,
                    llmRawOutput = %s, reprocessRequestedAt = NULL,
                    lastReprocessedAt = CURRENT_TIMESTAMP
                WHERE id = %s
                """,
                (category, confidence, document_text, llm_raw_output, fax["id"]),
            )

            for client_id, (matched_name, match_confidence) in matched_clients.items():
                # INSERT IGNORE: if staff already has a link (confirmed,
                # rejected, or manually added) for this client, leave it as
                # they left it rather than overwriting their decision.
                cursor.execute(
                    f"""
                    INSERT IGNORE INTO {TABLE_FAX_CATEGORIZATION_CLIENT_LINK}
                        (faxCategorizationId, clientId, source, matchedName, confidence)
                    VALUES (%s, %s, 'llm', %s, %s)
                    """,
                    (fax["id"], client_id, matched_name, match_confidence),
                )
        conn.commit()

    _clear_failed_reads(fax["driveFileId"])
    logger.info(
        f"Re-ran fax {fax['fileName']}: LLM now guesses {category} "
        f"(confidence: {confidence:.2f})."
    )


def process_faxes() -> None:
    folder_id = os.getenv("FAX_CATEGORIZATION_FOLDER_ID")
    if not folder_id:
        logger.error("FAX_CATEGORIZATION_FOLDER_ID is not set")
        return

    with track_task("fax_categorization", "AI fax categorization") as task:
        if task is None:
            # A previous run is still processing faxes (e.g. the LLM lookup
            # is taking longer than the cron interval); skip this run rather
            # than starting a second LLM load in parallel.
            return

        files = list_files_in_folder(
            folder_id, created_after=FAX_CATEGORIZATION_START_DATE
        )
        seen = _already_seen_drive_file_ids()
        new_files = [f for f in files if f["id"] not in seen]
        reprocess_faxes = _reprocess_requested_faxes()

        if not new_files and not reprocess_faxes:
            logger.info("No new or re-run-requested faxes to categorize.")
            return

        total = len(new_files) + len(reprocess_faxes)
        logger.info(
            f"Found {len(new_files)} new fax(es) and {len(reprocess_faxes)} "
            "re-run-requested fax(es) to categorize."
        )
        task.progress(0, total)

        client_lookup = build_client_lookup(get_all_clients())

        threads = max(1, (os.cpu_count() or 4) - 2)
        limit_cpu_usage(threads)

        done = 0
        for file in new_files:
            task.progress(done, total, detail=file["name"])
            try:
                _process_fax(file, threads, client_lookup)
            except ModelLoadError:
                # Every other fax would fail the same way, after a slow read.
                raise
            except Exception:
                logger.exception(f"Failed to categorize fax {file['name']}")
            done += 1
            task.progress(done, total)

        for fax in reprocess_faxes:
            task.progress(done, total, detail=fax["fileName"])
            try:
                _reprocess_fax(fax, threads, client_lookup)
            except ModelLoadError:
                raise
            except Exception:
                logger.exception(f"Failed to re-run fax {fax['fileName']}")
            done += 1
            task.progress(done, total)


def main() -> None:
    try:
        validate_config()
        process_faxes()
    except Exception:
        logger.exception("Failed to run fax categorization")


if __name__ == "__main__":
    main()
