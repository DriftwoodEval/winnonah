from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

import pytest
from driftwood_common import holidays
from driftwood_common.holidays import current_no_text_holiday, no_text_holiday


@pytest.mark.parametrize(
    ("day", "expected"),
    [
        (date(2026, 12, 25), "Christmas Day"),
        (date(2026, 12, 24), None),
        (date(2026, 12, 26), None),
        (date(2024, 3, 31), "Easter"),
        (date(2025, 4, 20), "Easter"),
        (date(2027, 3, 28), "Easter"),
        (date(2038, 4, 25), "Easter"),
        (date(2027, 3, 27), None),
        (date(2027, 3, 29), None),
        (date(2026, 11, 26), "Thanksgiving"),
        (date(2027, 11, 25), "Thanksgiving"),
        (date(2029, 11, 22), "Thanksgiving"),
        (date(2030, 11, 28), "Thanksgiving"),
        (date(2029, 11, 29), None),
        (datetime(2027, 3, 28, 13, 0), "Easter"),
    ],
)
def test_no_text_holiday(day, expected):
    assert no_text_holiday(day) == expected


@pytest.mark.parametrize(
    ("instant", "expected"),
    [
        (datetime(2026, 12, 25, 4, 59, tzinfo=UTC), None),
        (datetime(2026, 12, 25, 5, 0, tzinfo=UTC), "Christmas Day"),
        (datetime(2026, 12, 26, 4, 59, tzinfo=UTC), "Christmas Day"),
        (datetime(2026, 12, 26, 5, 0, tzinfo=UTC), None),
    ],
)
def test_current_holiday_runs_midnight_to_midnight_business_time(
    monkeypatch, instant, expected
):
    monkeypatch.setattr(
        holidays, "now_business", lambda tz: instant.astimezone(ZoneInfo(tz))
    )
    assert current_no_text_holiday() == expected
