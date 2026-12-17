"""Faxes to Disability Determination Services (DDS).

When staff approve a request on the Issues page, page 2 of the original DDS
fax is completed (payee name and address filled in, authorized signature
added) and faxed back as the first page, followed by the psychological
evaluation PDF staff selected. Each approved request is faxed once.
"""

import io
import os
import re
from collections import defaultdict
from pathlib import Path

import pymupdf
import pytesseract
from loguru import logger
from PIL import Image

import utils.database
from utils.constants import (
    TABLE_CLIENT,
    TABLE_DDS_FAX_REQUEST,
    TABLE_FAX_CATEGORIZATION,
)
from utils.google import (
    find_latest_pdf_containing,
    get_file_as_bytes,
    get_file_by_id,
    send_gmail,
    upload_file,
)
from utils.task_tracker import track_task

# Heading phrases that identify the psychological evaluation PDF in a client's
# Drive folder, which DDS faxes ask for.
PSYCH_EVAL_PHRASES = [
    "Psychological Evaluation",
    "Release Only with Parent/Client Permission",
]

SIGNATURE_PATH = Path("forms/dds_signature.png")
FROM_ADDR = "me"

# Environment variable holding the DDS records fax number (10 digits).
ENV_DDS_FAX_NUMBER = "DDS_FAX_NUMBER"

# The form has a single payee field, so the name and address share it, one per line.
PAYEE_LINES = (
    "DRIFTWOOD EVALUATION CENTER LLC",
    "118A Springhall Drive",
    "Goose Creek, SC 29445",
)

# Page 2 of the incoming fax is the payee form (zero-based index).
FORM_PAGE_INDEX = 1

# The form is located by its printed labels. Text goes just right of the payee
# labels, and the signature image sits on the line directly above its label.
PAYEE_LABEL = "Payee Name and Address:"
SIGNATURE_LABEL = "Authorized Signature"
TEXT_FONT_SIZE = 10
# The payee lines are centered on the form's blank lines, which start at the
# label's left edge, are this wide, and are this far apart. The first one sits
# TEXT_FIRST_LINE_OFFSET below the label.
PAYEE_LINE_WIDTH = 197
TEXT_LINE_HEIGHT = 24
TEXT_FIRST_LINE_OFFSET = 18
SIGNATURE_SIZE = (100, 27)
# Points the signature overlaps down into the label so it rests on the line.
SIGNATURE_DROP = 6
SIGNATURE_OFFSET_X = 15

# A staff-written note, for requests sent as the cover page alone, sits in a box
# this far in from the left and right page edges and above the page bottom.
NOTE_FONT_SIZE = 11
NOTE_LEFT_MARGIN = 65
NOTE_RIGHT_MARGIN = 40
NOTE_BOTTOM_MARGIN = 12
NOTE_HEIGHT = 90

# The incoming fax is usually a scanned image with no text layer, so labels
# are found by OCR on a render of the page at this zoom (72 dpi * zoom).
OCR_ZOOM = 3

# A page normally OCRs in a few seconds. The limit kills a stuck tesseract
# so it can't hold an API worker thread indefinitely.
OCR_TIMEOUT_SECONDS = 60


def find_psych_eval(drive_id: str | None) -> dict | None:
    """The newest psychological evaluation PDF ({"id", "name"}) in the client's
    Drive folder, or None. driveId is NULL or "N/A" when the client has no folder."""
    if not drive_id or drive_id == "N/A":
        return None
    return find_latest_pdf_containing(drive_id, PSYCH_EVAL_PHRASES)


def ocr_lines(page: pymupdf.Page) -> list[list[tuple[str, pymupdf.Rect]]]:
    """OCR a render of the page into lines of (word, rect in page points).
    Raises ValueError if OCR takes longer than OCR_TIMEOUT_SECONDS."""
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(OCR_ZOOM, OCR_ZOOM))
    try:
        data = pytesseract.image_to_data(
            Image.open(io.BytesIO(pixmap.tobytes("png"))),
            output_type=pytesseract.Output.DICT,
            timeout=OCR_TIMEOUT_SECONDS,
        )
    except pytesseract.TesseractError:
        # A real tesseract failure (bad image, missing language data), not a timeout.
        raise
    except RuntimeError as e:
        # pytesseract kills the process and raises a plain RuntimeError on timeout.
        raise ValueError("Reading the DDS fax timed out, try again shortly") from e
    lines = defaultdict(list)
    for i, text in enumerate(data["text"]):
        if not text.strip():
            continue
        left, top = data["left"][i] / OCR_ZOOM, data["top"][i] / OCR_ZOOM
        rect = pymupdf.Rect(
            left,
            top,
            left + data["width"][i] / OCR_ZOOM,
            top + data["height"][i] / OCR_ZOOM,
        )
        key = (data["block_num"][i], data["par_num"][i], data["line_num"][i])
        lines[key].append((text, rect))
    return list(lines.values())


def _normalize(word: str) -> str:
    return re.sub(r"[^\w:]", "", word).lower()


def find_label(page: pymupdf.Page, label: str) -> pymupdf.Rect:
    """Rect of the label (case-insensitive) from the page's text layer, or by
    OCR when the page has none. Raises ValueError when not found."""
    hits = page.search_for(label)
    if hits:
        return hits[0]

    wanted = [_normalize(word) for word in label.split()]
    for line in ocr_lines(page):
        words = [_normalize(word) for word, _ in line]
        for start in range(len(words) - len(wanted) + 1):
            if words[start : start + len(wanted)] == wanted:
                rects = [rect for _, rect in line[start : start + len(wanted)]]
                return pymupdf.Rect(
                    min(r.x0 for r in rects),
                    min(r.y0 for r in rects),
                    max(r.x1 for r in rects),
                    max(r.y1 for r in rects),
                )
    raise ValueError(f'Could not find "{label}" on the DDS fax')


def fill_dds_form(
    fax_pdf: bytes, signature_png: bytes | None, note: str | None = None
) -> pymupdf.Document:
    """Page 2 of the DDS fax alone, with payee name and address filled in, the
    signature placed (if given) and the note (if any) at the page bottom. Raises
    ValueError if the fax has no page 2, a label is not found or the note does
    not fit."""
    doc = pymupdf.open(stream=fax_pdf, filetype="pdf")
    if len(doc) <= FORM_PAGE_INDEX:
        raise ValueError("The DDS fax has no page 2")
    doc.select([FORM_PAGE_INDEX])
    page = doc[0]

    rect = find_label(page, PAYEE_LABEL)
    for i, line in enumerate(PAYEE_LINES):
        text_width = pymupdf.get_text_length(line, fontsize=TEXT_FONT_SIZE)
        page.insert_text(
            (
                rect.x0 + (PAYEE_LINE_WIDTH - text_width) / 2,
                rect.y1 + TEXT_FIRST_LINE_OFFSET + i * TEXT_LINE_HEIGHT,
            ),
            line,
            fontsize=TEXT_FONT_SIZE,
        )

    if signature_png:
        rect = find_label(page, SIGNATURE_LABEL)
        width, height = SIGNATURE_SIZE
        page.insert_image(
            pymupdf.Rect(
                rect.x0 + SIGNATURE_OFFSET_X,
                rect.y0 - height + SIGNATURE_DROP,
                rect.x0 + SIGNATURE_OFFSET_X + width,
                rect.y0 + SIGNATURE_DROP,
            ),
            stream=signature_png,
            keep_proportion=True,
        )

    if note:
        leftover = page.insert_textbox(
            pymupdf.Rect(
                NOTE_LEFT_MARGIN,
                page.rect.height - NOTE_BOTTOM_MARGIN - NOTE_HEIGHT,
                page.rect.width - NOTE_RIGHT_MARGIN,
                page.rect.height - NOTE_BOTTOM_MARGIN,
            ),
            note,
            fontsize=NOTE_FONT_SIZE,
        )
        if leftover < 0:
            raise ValueError("The note is too long to fit on the cover page")
    return doc


def build_dds_fax_pdf(
    fax_pdf: bytes,
    signature_png: bytes,
    evaluation_pdf: bytes | None = None,
    note: str | None = None,
) -> bytes:
    """Completed page 2 of the DDS fax as page one, with the note (if any) at
    its bottom, followed by the evaluation PDF (if any). The cover page is only
    signed when an evaluation is attached; a note-only fax goes out unsigned."""
    doc = fill_dds_form(fax_pdf, signature_png if evaluation_pdf else None, note)
    if evaluation_pdf:
        with pymupdf.open(stream=evaluation_pdf, filetype="pdf") as evaluation:
            doc.insert_pdf(evaluation)
    pdf_bytes = doc.tobytes()
    doc.close()
    return pdf_bytes


_REQUEST_SELECT = f"""
    SELECT r.id, r.clientId, r.faxCategorizationId, r.selectedFileId, r.selectedFileName, r.coverNote,
           f.driveFileId AS faxFileId,
           c.firstName, c.lastName, c.driveId
    FROM {TABLE_DDS_FAX_REQUEST} r
    JOIN {TABLE_FAX_CATEGORIZATION} f ON f.id = r.faxCategorizationId
    JOIN {TABLE_CLIENT} c ON c.id = r.clientId
"""


def get_dds_request(request_id: int) -> dict | None:
    """A request with its selected PDF, the original fax's Drive id and the
    client's name, whatever its status."""
    with utils.database.get_db() as conn, conn.cursor() as cursor:
        cursor.execute(f"{_REQUEST_SELECT} WHERE r.id = %s", (request_id,))
        return cursor.fetchone()


def get_approved_dds_requests() -> list[dict]:
    """Approved requests with a selected PDF."""
    with utils.database.get_db() as conn, conn.cursor() as cursor:
        cursor.execute(
            f"""
            {_REQUEST_SELECT}
            WHERE r.status = 'approved'
              AND (r.selectedFileId IS NOT NULL OR r.coverNote IS NOT NULL)
            ORDER BY r.decidedAt
            """
        )
        return list(cursor.fetchall())


def build_request_fax_pdf(request: dict) -> bytes:
    """The completed fax for a request: the filled form page (with the cover
    note, if any), then the selected evaluation. A request with no selected
    evaluation is the unsigned cover page alone. This is exactly what gets sent to DDS."""
    evaluation_id = request["selectedFileId"]
    return build_dds_fax_pdf(
        get_file_as_bytes(get_file_by_id(request["faxFileId"])),
        SIGNATURE_PATH.read_bytes(),
        get_file_as_bytes(get_file_by_id(evaluation_id)) if evaluation_id else None,
        request["coverNote"],
    )


def mark_dds_request_sent(request: dict) -> None:
    """Mark an approved request sent and audit which evaluation PDF went out."""
    with utils.database.get_db() as conn, conn.cursor() as cursor:
        cursor.execute(
            f"""
            UPDATE {TABLE_DDS_FAX_REQUEST}
            SET status = 'sent', sentAt = UTC_TIMESTAMP()
            WHERE id = %s AND status = 'approved'
            """,
            (request["id"],),
        )
        utils.database.record_audit_log(
            conn,
            "python.dds_fax.sent",
            request["clientId"],
            *utils.database.SYSTEM_ACTOR,
            detail={
                "requestId": request["id"],
                "faxCategorizationId": request["faxCategorizationId"],
                "selectedFileId": request["selectedFileId"],
                "selectedFileName": request["selectedFileName"],
                "hasCoverNote": bool(request["coverNote"]),
            },
        )
        conn.commit()


def fax_file_name(request: dict) -> str:
    """File name for a request's fax, first initial then last name: "J Smith.pdf"."""
    return f"{request['firstName'][:1]} {request['lastName']}.pdf"


def save_sent_fax(request: dict, pdf_bytes: bytes) -> None:
    """Save the cover sheet (page one of the faxed PDF, without the evaluation)
    in the client's Drive folder as "F Last.pdf". The fax is already sent and
    marked sent, so a failure is logged and never retried (a retry would fax
    DDS twice)."""
    drive_id = request["driveId"]
    if not drive_id or drive_id == "N/A":
        logger.warning(f"No Drive folder to save DDS fax for request {request['id']}")
        return
    try:
        with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
            doc.select([0])
            cover_bytes = doc.tobytes()
        upload_file(fax_file_name(request), cover_bytes, "application/pdf", drive_id)
    except Exception:
        logger.exception(f"Failed to save DDS fax for request {request['id']}")


def send_approved_dds_requests() -> None:
    """Fax each approved request, then mark it sent. A failure leaves the
    request approved so the next run retries it. Runs with approved requests
    are recorded as a task so sent and failed counts are visible."""
    requests = get_approved_dds_requests()
    if not requests:
        return

    with track_task("dds_fax_send", "Send DDS fax replies") as task:
        if task is None:
            return

        fax_number = os.getenv(ENV_DDS_FAX_NUMBER)
        if not fax_number:
            raise RuntimeError(f"{ENV_DDS_FAX_NUMBER} is not set, cannot fax DDS")

        sent = 0
        for request in requests:
            try:
                pdf_bytes = build_request_fax_pdf(request)
            except Exception:
                logger.exception(f"Failed to build DDS fax for request {request['id']}")
                continue

            result = send_gmail(
                message_text="Fax",
                subject="Fax",
                to_addr=f"{fax_number}@redfax.com",
                from_addr=FROM_ADDR,
                attachments=[(pdf_bytes, fax_file_name(request))],
            )
            if result is None:
                logger.error(f"Failed to send DDS fax for request {request['id']}")
                continue

            mark_dds_request_sent(request)
            save_sent_fax(request, pdf_bytes)
            logger.info(f"Sent DDS fax for request {request['id']}")
            sent += 1

        task.set_summary({"sent": sent, "failed": len(requests) - sent})
