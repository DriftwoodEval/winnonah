"""Holidays on which the practice starts no automated texts.

Replies to someone who texted us, and texts staff send by hand, still go out.
"""

from datetime import date, timedelta

from driftwood_common.constants import BUSINESS_TIMEZONE
from driftwood_common.timezone import now_business

THURSDAY = 3


class NoTextHolidayError(Exception):
    """Raised instead of sending a text on a no-text holiday."""

    def __init__(self, holiday: str):
        super().__init__(f"Texts are not sent on {holiday}.")
        self.holiday = holiday


def easter_sunday(year: int) -> date:
    """Western Easter, by the anonymous Gregorian algorithm."""
    a = year % 19
    b, c = divmod(year, 100)
    d, e = divmod(b, 4)
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    weekday_offset = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * weekday_offset) // 451
    month, day = divmod(h + weekday_offset - 7 * m + 114, 31)
    return date(year, month, day + 1)


def thanksgiving(year: int) -> date:
    """The fourth Thursday of November."""
    november_first = date(year, 11, 1)
    days_to_thursday = (THURSDAY - november_first.weekday()) % 7
    return november_first + timedelta(days=days_to_thursday + 21)


def no_text_holiday(day: date) -> str | None:
    """The name of the no-text holiday on `day`, or None on any other day."""
    if (day.month, day.day) == (12, 25):
        return "Christmas Day"
    # A datetime never equals a date, so compare the calendar parts.
    calendar_day = date(day.year, day.month, day.day)
    if calendar_day == easter_sunday(day.year):
        return "Easter"
    if calendar_day == thanksgiving(day.year):
        return "Thanksgiving"
    return None


def current_no_text_holiday(business_timezone: str = BUSINESS_TIMEZONE) -> str | None:
    """The name of today's no-text holiday in business time, or None."""
    return no_text_holiday(now_business(business_timezone).date())
