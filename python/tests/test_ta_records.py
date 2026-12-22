import pandas as pd
import pytest

from utils.ta_records import (
    TaRecord,
    compare_exports,
    read_appointments,
    read_clients,
)


def _appointment(npi=1, start="2027-01-05T15:00:00", removed=False) -> TaRecord:
    fields = {"startTime": start, "evaluatorNpi": npi}
    return TaRecord(10, {npi}, fields, removed)


def _client(*npis: int, removed=False) -> TaRecord:
    return TaRecord(10, set(npis), {}, removed)


def _kinds(changes) -> list[tuple[str, str]]:
    return [(c.kind, c.record_id) for c in changes]


class TestReadExports:
    def test_appointment_fields_match_the_database(self):
        row = {
            "APPOINTMENT_ID": "a1",
            "CLIENT_ID": "10",
            "NAME": "Jane Doe (90791)",
            "NPI": "1",
            "STARTTIME": "2027-07-05 10:00:00",
            "ENDTIME": None,
            "CANCELBYNAME": float("nan"),
        }
        test_client = {**row, "APPOINTMENT_ID": "a2", "NAME": "Testman Testson (90791)"}
        records = read_appointments(pd.DataFrame([row, test_client]))
        assert records == {
            "a1": TaRecord(
                10,
                {1},
                {
                    "startTime": "2027-07-05T14:00:00",
                    "endTime": None,
                    "evaluatorNpi": 1,
                    "cpt": "90791",
                    "cancelled": False,
                },
            )
        }

    def test_client_collects_every_therapist(self):
        row = {"CLIENT_ID": "10", "FIRSTNAME": "Jane", "LASTNAME": "Doe"}
        df = pd.DataFrame([{**row, "THERAPIST_NPI": n} for n in ("1", "2")])
        assert read_clients(df) == {"10": _client(1, 2)}


class TestCompareExports:
    def test_nothing_changed(self):
        records = {"a": _appointment()}
        assert compare_exports(records, records) == ([], {})

    def test_added_changed_and_removed(self):
        previous = {"moved": _appointment(), "gone": _appointment()}
        moved = _appointment(start="2027-01-06T15:00:00")
        changes, to_store = compare_exports(
            previous, {"moved": moved, "new": _appointment()}
        )
        assert _kinds(changes) == [
            ("changed", "moved"),
            ("added", "new"),
            ("removed", "gone"),
        ]
        assert changes[0].changes == {
            "startTime": {"old": "2027-01-05T15:00:00", "new": "2027-01-06T15:00:00"}
        }
        assert to_store["gone"].removed

    def test_removal_is_reported_once_and_so_is_a_return(self):
        removed = {"a": _appointment(removed=True)}
        other = {"b": _appointment()}
        assert compare_exports({**removed, **other}, other) == ([], {})
        changes, to_store = compare_exports(removed, {"a": _appointment()})
        assert _kinds(changes) == [("returned", "a")]
        assert not to_store["a"].removed

    @pytest.mark.parametrize(
        ("last_seen_under", "exported", "is_removed"),
        [((1,), (1, 2), True), ((1, 2), (1,), False), ((2,), (1,), False)],
    )
    def test_missing_therapist_export_is_not_a_removal(
        self, last_seen_under, exported, is_removed
    ):
        changes, _ = compare_exports(
            {"a": _client(*last_seen_under), "b": _client(*exported)},
            {"b": _client(*exported)},
        )
        assert _kinds(changes) == ([("removed", "a")] if is_removed else [])

    def test_client_keeps_a_therapist_whose_export_is_missing(self):
        """Otherwise the next run could mistake them for removed."""
        _, to_store = compare_exports({"a": _client(1, 2)}, {"a": _client(1)})
        assert to_store == {}

    def test_client_loses_a_therapist_who_was_exported(self):
        other = {"b": _client(2)}
        _, to_store = compare_exports(
            {"a": _client(1, 2), **other}, {"a": _client(1), **other}
        )
        assert to_store["a"].therapists == {1}
