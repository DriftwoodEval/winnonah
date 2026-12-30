"""One-off: queue DDS faxes that never got a request row.

Before the cron queued a client-less request for a DDS fax with no matched
client, such a fax was marked reviewed with no row in the DDS list, so it was
invisible. This finds reviewed faxes with no DDS request whose letterhead is
DDS and adds one client-less request each, for staff to assign a client to.

Needs the migration that makes emr_dds_fax_request.clientId nullable.
Faxes from before the DDS queue existed were reviewed by hand, so pass
--since YYYY-MM-DD to queue only faxes discovered on or after that date.
Dry run by default. Pass --apply to write. Prints ids and counts only.

Run from python/: uv run python -m oneoff.requeue_unmatched_dds
"""

import argparse

from loguru import logger

from utils.constants import TABLE_DDS_FAX_REQUEST, TABLE_FAX_CATEGORIZATION
from utils.database import db_session
from utils.document_categorizer import is_dds_fax


def main(apply: bool, since: str | None) -> None:
    with db_session() as conn, conn.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT f.id, f.extractedText
            FROM {TABLE_FAX_CATEGORIZATION} f
            LEFT JOIN {TABLE_DDS_FAX_REQUEST} r ON r.faxCategorizationId = f.id
            WHERE f.status = 'reviewed' AND r.id IS NULL
              AND f.extractedText IS NOT NULL
              AND (%s IS NULL OR f.discoveredAt >= %s)
            """,
            (since, since),
        )
        fax_ids = [
            row["id"] for row in cursor.fetchall() if is_dds_fax(row["extractedText"])
        ]
        logger.info(f"{len(fax_ids)} DDS fax(es) with no request: {fax_ids}")
        if not apply:
            logger.info("Dry run, pass --apply to queue them")
            return
        for fax_id in fax_ids:
            cursor.execute(
                f"INSERT INTO {TABLE_DDS_FAX_REQUEST} (faxCategorizationId) VALUES (%s)",
                (fax_id,),
            )
        conn.commit()
        logger.info(f"Queued {len(fax_ids)} request(s)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--since", help="only faxes discovered on or after YYYY-MM-DD")
    args = parser.parse_args()
    main(args.apply, args.since)
