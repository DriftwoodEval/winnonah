"""Strip identifying info from a log so it can be shared for debugging.

Reads a file (or stdin) and writes the scrubbed log to stdout. Handles pino
JSON lines (redacts PHI keys at any depth) and plain text lines (regex only).

    uv run python -m tools.scrub_log /path/to/debug.log > scrubbed.log
    uv run python -m tools.scrub_log debug.log --also "Jane Doe" --also Doe > scrubbed.log
    uv run python -m tools.scrub_log debug.log --from "2026-11-30 14:00" --to "2026-11-30 14:30" > scrubbed.log

--from/--to are Eastern (business) time, "YYYY-MM-DD HH:MM". Either is optional.
Plain-text lines that start with a timestamp (naive means UTC) are filtered too.
Lines without a timestamp (stack traces) follow the line before them.
Output times are rewritten as Eastern "YYYY-MM-DD HH:MM:SS.mmm".
Output is sorted by time, so several logs can be concatenated into stdin and come
out interleaved (pino "time" is epoch ms, loguru "time" is ISO with an offset).
Free-text names can't be detected, so pass any you know about with --also.
Review the output before sharing it.
"""

import argparse
import json
import re
import sys
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from driftwood_common.timezone import business_to_utc, utc_to_business

# Keys whose values are always replaced, matched case-insensitively. Includes
# the PHI list in src/lib/logger.ts plus common credential and contact keys.
REDACT_KEYS = {
    k.lower()
    for k in (
        "dob",
        "firstName",
        "lastName",
        "preferredName",
        "fullName",
        "name",
        "address",
        "primaryInsurance",
        "secondaryInsurance",
        "phoneNumber",
        "phone",
        "email",
        "insuranceNumber",
        "planName",
        "policyCompanyName",
        "password",
        "token",
        "accessToken",
        "refreshToken",
        "idToken",
        "secret",
        "apiKey",
        "authorization",
        "cookie",
    )
}

STREET_SUFFIXES = "St|Street|Ave|Avenue|Rd|Road|Blvd|Dr|Drive|Ln|Lane|Ct|Court|Way"

# Patterns applied to every string, including plain-text lines.
PATTERNS = [
    (re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"), "[EMAIL]"),
    (
        re.compile(r"(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)"),
        "[PHONE]",
    ),
    (re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), "[SSN]"),
    (re.compile(r"(?i)\bbearer\s+[\w.~+/=-]+"), "Bearer [TOKEN]"),
    (re.compile(r"\beyJ[\w-]+\.[\w-]+\.[\w-]+\b"), "[JWT]"),
    (
        re.compile(
            rf"\b\d{{1,5}}\s+[A-Z][\w.]*(?:\s+[A-Z][\w.]*)*\s+(?:{STREET_SUFFIXES})\b\.?"
        ),
        "[ADDRESS]",
    ),
]


def scrub_text(text: str, extra: list[re.Pattern[str]]) -> str:
    for pattern, replacement in PATTERNS:
        text = pattern.sub(replacement, text)
    for pattern in extra:
        text = pattern.sub("[NAME]", text)
    return text


def scrub_value(value: Any, extra: list[re.Pattern[str]], key: str = "") -> Any:
    if key.lower() in REDACT_KEYS:
        return "[REDACTED]"
    if isinstance(value, str):
        return scrub_text(value, extra)
    if isinstance(value, list):
        return [scrub_value(v, extra) for v in value]
    if isinstance(value, dict):
        return {k: scrub_value(v, extra, k) for k, v in value.items()}
    return value


def record_time(record: dict[str, Any]) -> datetime | None:
    """Return a JSON record's UTC time: pino epoch milliseconds or an ISO string."""
    raw = record.get("time", record.get("timestamp"))
    if isinstance(raw, (int, float)):
        return datetime.fromtimestamp(raw / 1000, tz=UTC)
    if isinstance(raw, str):
        try:
            parsed = datetime.fromisoformat(raw)
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    return None


# Leading timestamp on a plain-text line, e.g. "2026-11-25 11:05:00.123 | INFO ...".
TEXT_TIME = re.compile(
    r"^\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)"
)


def text_time(line: str) -> datetime | None:
    """Return the UTC time a plain-text line starts with, or None. Naive means UTC."""
    match = TEXT_TIME.match(line)
    if not match:
        return None
    try:
        parsed = datetime.fromisoformat(match.group(1).replace(",", "."))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def parse_business_time(text: str | None) -> datetime | None:
    if not text:
        return None
    return business_to_utc(datetime.fromisoformat(text)).astimezone(UTC)


def parse_record(line: str) -> dict[str, Any] | None:
    try:
        parsed = json.loads(line)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def scrub_lines(
    lines: Iterable[str],
    names: list[str],
    start: datetime | None = None,
    end: datetime | None = None,
) -> Iterable[tuple[datetime, str]]:
    extra = [re.compile(re.escape(n), re.IGNORECASE) for n in names if n]
    # Lines with no timestamp share the previous line's decision. Before any
    # timestamp has been seen, drop them when a time range was requested.
    keep = not (start or end)
    last_when = datetime.min.replace(tzinfo=UTC)
    for raw_line in lines:
        line = raw_line.rstrip("\n")
        record = parse_record(line)
        when = record_time(record) if record else text_time(line)
        if when:
            last_when = when
            if record:
                time_key = "time" if "time" in record else "timestamp"
                record[time_key] = utc_to_business(when.astimezone(UTC)).isoformat(
                    sep=" ", timespec="milliseconds"
                )
            keep = (not start or when >= start) and (not end or when < end)
        if not keep:
            continue
        if record:
            yield last_when, json.dumps(scrub_value(record, extra), ensure_ascii=False)
        else:
            yield last_when, scrub_text(line, extra)


def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("file", nargs="?", help="log file (default: stdin)")
    parser.add_argument(
        "--also", action="append", default=[], help="extra string to mask, repeatable"
    )
    parser.add_argument(
        "--from", dest="start", help='start, Eastern time, "YYYY-MM-DD HH:MM"'
    )
    parser.add_argument("--to", dest="end", help="end (exclusive), same format")
    args = parser.parse_args()

    start, end = parse_business_time(args.start), parse_business_time(args.end)
    lines = (
        Path(args.file).open(encoding="utf-8", errors="replace")  # noqa: SIM115
        if args.file
        else sys.stdin
    )
    with lines:
        entries = list(scrub_lines(lines, args.also, start, end))
    entries.sort(key=lambda entry: entry[0])  # stable: stack traces stay put
    for _, out in entries:
        sys.stdout.write(out + "\n")


if __name__ == "__main__":
    main()
