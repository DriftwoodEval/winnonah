import threading
from datetime import UTC, datetime
from unittest.mock import MagicMock

import pytest

from utils import google

START = datetime(2026, 11, 25, tzinfo=UTC)
END = datetime(2026, 11, 26, tzinfo=UTC)


@pytest.fixture(autouse=True)
def fake_google(monkeypatch):
    google.clear_calendar_events_cache()
    monkeypatch.setattr(google, "google_authenticate", MagicMock())
    fetch = MagicMock(side_effect=lambda _creds, cid, *_: [{"id": cid}])
    monkeypatch.setattr(google, "_list_calendar_events", fetch)
    yield fetch
    google.clear_calendar_events_cache()


def test_second_call_is_served_from_cache(fake_google):
    first = google.list_calendar_events_batch(["a", "b"], START, END)
    second = google.list_calendar_events_batch(["a", "b"], START, END)

    assert first == second == {"a": [{"id": "a"}], "b": [{"id": "b"}]}
    assert fake_google.call_count == 2


def test_clearing_the_cache_refetches(fake_google):
    google.list_calendar_events_batch(["a"], START, END)
    google.clear_calendar_events_cache()
    google.list_calendar_events_batch(["a"], START, END)

    assert fake_google.call_count == 2


def test_slow_or_crashing_calendar_does_not_sink_the_batch(fake_google, monkeypatch):
    monkeypatch.setattr(google, "CALENDAR_FETCH_DEADLINE_SECONDS", 0.2)
    release = threading.Event()

    def fetch(_creds, cid, *_):
        if cid == "slow":
            release.wait(5)
        if cid == "broken":
            raise TimeoutError("timed out")
        return [{"id": cid}]

    fake_google.side_effect = fetch
    try:
        result = google.list_calendar_events_batch(["a", "slow", "broken"], START, END)
    finally:
        release.set()

    assert result == {"a": [{"id": "a"}], "slow": None, "broken": None}
    google.list_calendar_events_batch(["a", "slow", "broken"], START, END)
    assert fake_google.call_count == 5  # only "a" was cached


def test_failed_calendar_is_none_and_not_cached(fake_google):
    fake_google.side_effect = lambda *_: None
    assert google.list_calendar_events_batch(["a"], START, END) == {"a": None}
    google.list_calendar_events_batch(["a"], START, END)

    assert fake_google.call_count == 2
