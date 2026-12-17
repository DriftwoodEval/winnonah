import asyncio
import json
from datetime import UTC, datetime, timedelta
from typing import ClassVar
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from pywaze.route_calculator import CalcRoutesResponse

from api import app as api_app
from api.app import (
    MovePlaceholderAppointmentRequest,
    _apply_confirmed_marker,
    _find_duplicates,
    col_num_to_letter,
    find_drive_folder,
    get_current_user,
    get_user_folder,
    get_writer_id,
    office_drive_times,
)


class TestColNumToLetter:
    @pytest.mark.parametrize(
        ("col_num", "expected"),
        [
            (0, "A"),
            (1, "B"),
            (25, "Z"),
            (26, "AA"),
            (27, "AB"),
            (51, "AZ"),
            (52, "BA"),
            (701, "ZZ"),
            (702, "AAA"),
        ],
    )
    def test_converts_zero_based_index_to_column_letter(self, col_num, expected):
        assert col_num_to_letter(col_num) == expected


class FakeCursor:
    def __init__(self, fetchone_result=None, fetchall_result=None):
        self.fetchone_result = fetchone_result
        self.fetchall_result = fetchall_result or []
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query, params=None):
        self.executed.append((" ".join(query.split()), params))

    def fetchone(self):
        return self.fetchone_result

    def fetchall(self):
        return self.fetchall_result


class FakeConnection:
    def __init__(self, cursor=None):
        self._cursor = cursor or FakeCursor()
        self.closed = False
        self.commits = 0

    def cursor(self):
        return self._cursor

    def close(self):
        self.closed = True

    def commit(self):
        self.commits += 1


def _mock_request(cookies: dict):
    request = MagicMock()
    request.cookies = cookies
    return request


class TestApplyConfirmedMarker:
    def test_adds_marker_when_confirming(self):
        assert _apply_confirmed_marker("Jane Doe DA", True) == "Jane Doe DA [CONFIRMED]"

    def test_removes_marker_when_unconfirming(self):
        assert (
            _apply_confirmed_marker("Jane Doe DA [CONFIRMED]", False) == "Jane Doe DA"
        )

    def test_no_change_when_already_confirmed(self):
        assert _apply_confirmed_marker("Jane Doe DA [CONFIRMED]", True) is None

    def test_no_change_when_already_unconfirmed(self):
        assert _apply_confirmed_marker("Jane Doe DA", False) is None

    def test_removes_marker_with_no_leading_space(self):
        assert _apply_confirmed_marker("[CONFIRMED]", False) == ""


class TestGetCurrentUser:
    def test_raises_401_when_no_session_cookie(self):
        request = _mock_request({})
        with pytest.raises(HTTPException) as exc_info:
            get_current_user(request)
        assert exc_info.value.status_code == 401

    def test_checks_each_known_cookie_name_in_order(self):
        request = _mock_request({"next-auth.session-token": "tok"})
        row = {
            "id": "u1",
            "email": "a@example.com",
            "name": "Alice",
            "permissions": None,
            "archived": 0,
            "roleId": None,
            "role_permissions": None,
            "expires": datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
        }
        conn = FakeConnection(FakeCursor(fetchone_result=row))
        with patch("api.app.get_db", return_value=conn):
            user = get_current_user(request)
        assert user["email"] == "a@example.com"

    def test_raises_401_for_unknown_session_token(self):
        request = _mock_request({"authjs.session-token": "tok"})
        conn = FakeConnection(FakeCursor(fetchone_result=None))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException) as exc_info,
        ):
            get_current_user(request)
        assert exc_info.value.status_code == 401

    def test_raises_401_for_expired_session(self):
        request = _mock_request({"authjs.session-token": "tok"})
        row = {
            "id": "u1",
            "email": "a@example.com",
            "name": "Alice",
            "permissions": None,
            "archived": 0,
            "roleId": None,
            "role_permissions": None,
            "expires": datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1),
        }
        conn = FakeConnection(FakeCursor(fetchone_result=row))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException) as exc_info,
        ):
            get_current_user(request)
        assert exc_info.value.status_code == 401

    def test_raises_403_for_archived_account(self):
        request = _mock_request({"authjs.session-token": "tok"})
        row = {
            "id": "u1",
            "email": "a@example.com",
            "name": "Alice",
            "permissions": None,
            "archived": 1,
            "roleId": None,
            "role_permissions": None,
            "expires": datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
        }
        conn = FakeConnection(FakeCursor(fetchone_result=row))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException) as exc_info,
        ):
            get_current_user(request)
        assert exc_info.value.status_code == 403

    def test_merges_role_permissions_under_user_overrides(self):
        request = _mock_request({"authjs.session-token": "tok"})
        row = {
            "id": "u1",
            "email": "a@example.com",
            "name": "Alice",
            "permissions": json.dumps({"reports:notifications": True}),
            "archived": 0,
            "roleId": 5,
            "role_permissions": json.dumps(
                {"reports:notifications": False, "clients:view": True}
            ),
            "expires": datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
        }
        conn = FakeConnection(FakeCursor(fetchone_result=row))
        with patch("api.app.get_db", return_value=conn):
            user = get_current_user(request)
        assert user["permissions"] == {
            "reports:notifications": True,
            "clients:view": True,
        }

    def test_closes_connection_after_lookup(self):
        request = _mock_request({"authjs.session-token": "tok"})
        row = {
            "id": "u1",
            "email": "a@example.com",
            "name": "Alice",
            "permissions": None,
            "archived": 0,
            "roleId": None,
            "role_permissions": None,
            "expires": datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
        }
        conn = FakeConnection(FakeCursor(fetchone_result=row))
        with patch("api.app.get_db", return_value=conn):
            get_current_user(request)
        assert conn.closed

    def test_closes_connection_even_when_session_invalid(self):
        request = _mock_request({"authjs.session-token": "tok"})
        conn = FakeConnection(FakeCursor(fetchone_result=None))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException),
        ):
            get_current_user(request)
        assert conn.closed


class TestGetWriterId:
    def test_maps_full_name_to_initials(self):
        config = {"config": {"piecework": {"name_map": {"AB": "Alice Baker"}}}}
        with patch("api.app.get_python_config", return_value=config):
            assert get_writer_id("Alice Baker") == "AB"

    def test_match_is_case_and_whitespace_insensitive(self):
        config = {"config": {"piecework": {"name_map": {"AB": "Alice Baker"}}}}
        with patch("api.app.get_python_config", return_value=config):
            assert get_writer_id("  ALICE baker  ") == "AB"

    def test_returns_original_name_when_no_match(self):
        config = {"config": {"piecework": {"name_map": {}}}}
        with patch("api.app.get_python_config", return_value=config):
            assert get_writer_id("Unknown Person") == "Unknown Person"

    def test_raises_500_when_config_missing(self):
        with (
            patch("api.app.get_python_config", return_value=None),
            pytest.raises(HTTPException) as exc_info,
        ):
            get_writer_id("Alice Baker")
        assert exc_info.value.status_code == 500


class TestFindDriveFolder:
    def test_returns_first_matching_folder(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [{"id": "f1", "name": "Folder One"}]
        }
        result = find_drive_folder(service, "query", "not found")
        assert result == {"id": "f1", "name": "Folder One"}

    def test_raises_404_when_no_results(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": []
        }
        with pytest.raises(HTTPException) as exc_info:
            find_drive_folder(service, "query", "custom not found message")
        assert exc_info.value.status_code == 404
        assert exc_info.value.detail == "custom not found message"


class TestGetUserFolder:
    def test_raises_400_when_user_name_missing(self):
        service = MagicMock()
        with pytest.raises(HTTPException) as exc_info:
            get_user_folder(service, "", "parent-1")
        assert exc_info.value.status_code == 400

    def test_escapes_single_quotes_in_query(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [{"id": "f1", "name": "O'Brien"}]
        }
        get_user_folder(service, "O'Brien", "parent-1")
        query = service.files.return_value.list.call_args.kwargs["q"]
        assert "O\\'Brien" in query

    def test_returns_matching_folder(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [{"id": "f1", "name": "Alice"}]
        }
        assert get_user_folder(service, "Alice", "parent-1") == {
            "id": "f1",
            "name": "Alice",
        }


class TestFindDuplicates:
    def test_returns_empty_list_when_no_bracketed_folders(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [{"id": "f1", "name": "No brackets here"}]
        }
        assert _find_duplicates(service) == []

    def test_returns_empty_list_when_only_one_folder_per_client(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [{"id": "f1", "name": "John Smith [123]"}]
        }
        assert _find_duplicates(service) == []

    def test_finds_duplicate_folders_for_same_client_id(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [
                {"id": "f1", "name": "John Smith [123]", "webViewLink": "url1"},
                {"id": "f2", "name": "John S [123]", "webViewLink": "url2"},
            ]
        }
        conn = FakeConnection(
            FakeCursor(
                fetchall_result=[
                    {
                        "id": 123,
                        "hash": "abc",
                        "fullName": "John Smith",
                        "driveId": "f1",
                    }
                ]
            )
        )
        with patch("api.app.get_db", return_value=conn):
            result = _find_duplicates(service)
        assert len(result) == 1
        assert result[0]["clientId"] == "123"
        assert result[0]["clientFullName"] == "John Smith"
        folder_matches = {f["id"]: f["isDbMatch"] for f in result[0]["folders"]}
        assert folder_matches == {"f1": True, "f2": False}

    def test_skips_client_without_matching_db_hash(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.return_value = {
            "files": [
                {"id": "f1", "name": "John Smith [123]", "webViewLink": "url1"},
                {"id": "f2", "name": "John S [123]", "webViewLink": "url2"},
            ]
        }
        conn = FakeConnection(FakeCursor(fetchall_result=[]))
        with patch("api.app.get_db", return_value=conn):
            result = _find_duplicates(service)
        assert result == []

    def test_follows_pagination_across_pages(self):
        service = MagicMock()
        service.files.return_value.list.return_value.execute.side_effect = [
            {
                "files": [{"id": "f1", "name": "John Smith [123]"}],
                "nextPageToken": "page2",
            },
            {"files": [{"id": "f2", "name": "John S [123]"}]},
        ]
        conn = FakeConnection(
            FakeCursor(
                fetchall_result=[
                    {
                        "id": 123,
                        "hash": "abc",
                        "fullName": "John Smith",
                        "driveId": "f1",
                    }
                ]
            )
        )
        with patch("api.app.get_db", return_value=conn):
            result = _find_duplicates(service)
        assert len(result) == 1
        assert len(result[0]["folders"]) == 2


class RoutingCursor:
    """Cursor whose fetch results depend on which query was last executed:
    the client lookup, the office list, or the cached-drive-times lookup."""

    def __init__(self, client_row, office_rows, cached_rows=None):
        self.client_row = client_row
        self.office_rows = office_rows
        self.cached_rows = cached_rows or []
        self.executed = []
        self._last = ""

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query, params=None):
        self._last = " ".join(query.split())
        self.executed.append((self._last, params))

    def fetchone(self):
        return self.client_row

    def fetchall(self):
        if self._last.startswith("SELECT officeKey"):
            return self.cached_rows
        if "prettyName" in self._last:
            return self.office_rows
        return []


_OFFICE_ROWS = [
    {
        "key": "columbia",
        "prettyName": "Columbia",
        "latitude": "34.0",
        "longitude": "-80.9",
    },
    {
        "key": "charleston",
        "prettyName": "Charleston",
        "latitude": "32.8",
        "longitude": "-79.9",
    },
]


async def _fake_get_drive_time(start, end):  # noqa: ARG001
    if "34.0" in end:
        return CalcRoutesResponse(
            duration=10.0, distance=16.0934, name="", street_names=[]
        )
    return CalcRoutesResponse(duration=90.0, distance=160.934, name="", street_names=[])


class TestOfficeDriveTimes:
    def test_persists_results_and_sorts_fastest_first(self):
        cursor = RoutingCursor({"latitude": "33.9", "longitude": "-81.0"}, _OFFICE_ROWS)
        conn = FakeConnection(cursor)

        with (
            patch("api.app.get_db", return_value=conn),
            patch("api.app.get_drive_time", side_effect=_fake_get_drive_time),
            patch("api.app.WAZE_REQUEST_STAGGER_SECONDS", 0),
        ):
            results = asyncio.run(office_drive_times(client_id=42, current_user={}))

        assert [r.key for r in results] == ["columbia", "charleston"]
        assert results[0].duration_minutes == 10.0
        assert results[0].distance_miles == 10.0

        insert_calls = [
            params
            for query, params in cursor.executed
            if query.startswith("INSERT INTO emr_office_drive_time")
        ]
        assert len(insert_calls) == 2
        assert {params[0] for params in insert_calls} == {42}
        assert {params[1] for params in insert_calls} == {"columbia", "charleston"}

    def test_serves_fresh_cache_without_calling_waze(self):
        recent = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1)
        cached_rows = [
            {
                "officeKey": "columbia",
                "durationMinutes": 12.0,
                "distanceMiles": 7.0,
                "computedAt": recent,
            },
            {
                "officeKey": "charleston",
                "durationMinutes": 88.0,
                "distanceMiles": 95.0,
                "computedAt": recent,
            },
        ]
        cursor = RoutingCursor(
            {"latitude": "33.9", "longitude": "-81.0"}, _OFFICE_ROWS, cached_rows
        )
        conn = FakeConnection(cursor)
        waze = MagicMock()

        with (
            patch("api.app.get_db", return_value=conn),
            patch("api.app.get_drive_time", waze),
        ):
            results = asyncio.run(office_drive_times(client_id=42, current_user={}))

        waze.assert_not_called()
        assert [r.key for r in results] == ["columbia", "charleston"]
        assert results[0].duration_minutes == 12.0
        assert not any(
            query.startswith("INSERT INTO emr_office_drive_time")
            for query, _ in cursor.executed
        )

    def test_refetches_stale_cache(self):
        stale = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
        cached_rows = [
            {
                "officeKey": "columbia",
                "durationMinutes": 99.0,
                "distanceMiles": 99.0,
                "computedAt": stale,
            },
        ]
        cursor = RoutingCursor(
            {"latitude": "33.9", "longitude": "-81.0"}, _OFFICE_ROWS, cached_rows
        )
        conn = FakeConnection(cursor)

        with (
            patch("api.app.get_db", return_value=conn),
            patch("api.app.get_drive_time", side_effect=_fake_get_drive_time),
            patch("api.app.WAZE_REQUEST_STAGGER_SECONDS", 0),
        ):
            results = asyncio.run(office_drive_times(client_id=42, current_user={}))

        assert results[0].duration_minutes == 10.0
        insert_keys = {
            params[1]
            for query, params in cursor.executed
            if query.startswith("INSERT INTO emr_office_drive_time")
        }
        assert insert_keys == {"columbia", "charleston"}

    def test_falls_back_to_straight_line_distance_when_waze_fails(self):
        cursor = RoutingCursor({"latitude": "33.9", "longitude": "-81.0"}, _OFFICE_ROWS)
        conn = FakeConnection(cursor)

        with (
            patch("api.app.get_db", return_value=conn),
            patch("api.app.get_drive_time", side_effect=Exception("Unavailable")),
            patch("api.app.WAZE_REQUEST_STAGGER_SECONDS", 0),
        ):
            results = asyncio.run(office_drive_times(client_id=42, current_user={}))

        for r in results:
            assert r.duration_minutes is None
            assert r.distance_miles is None
            assert r.straight_line_miles is not None
            assert r.straight_line_miles > 0

    def test_raises_404_for_unknown_client(self):
        conn = FakeConnection(RoutingCursor(None, []))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException) as exc_info,
        ):
            asyncio.run(office_drive_times(client_id=999, current_user={}))
        assert exc_info.value.status_code == 404

    def test_raises_422_when_client_has_no_coordinates(self):
        conn = FakeConnection(RoutingCursor({"latitude": None, "longitude": None}, []))
        with (
            patch("api.app.get_db", return_value=conn),
            pytest.raises(HTTPException) as exc_info,
        ):
            asyncio.run(office_drive_times(client_id=42, current_user={}))
        assert exc_info.value.status_code == 422


class TestMovePlaceholderOrder:
    """The new calendar event is created before the old one is deleted."""

    APPT: ClassVar[dict] = {
        "clientId": 1,
        "daEval": "EVAL",
        "calendarEventId": "old-event",
        "evaluatorEmail": "old@example.com",
        "calendarEventTitle": "title",
    }

    def _move(self, calls, db_error=None, delete_error=None):
        def record(name, result=None, error=None):
            def fn(*args, **_kwargs):
                calls.append((name, args[1] if len(args) > 1 else None))
                if error:
                    raise error
                return result

            return fn

        request = MovePlaceholderAppointmentRequest(
            evaluator_npi=1,
            start_time=datetime(2026, 12, 1, 9, 0),
            end_time=datetime(2026, 12, 1, 10, 0),
            location_key="office",
        )
        user = {
            "user_id": "u",
            "email": "e@example.com",
            "permissions": {"pages:scheduling-helper": True},
        }
        patches = {
            "has_permission": lambda *_: True,
            "get_placeholder_appointment": lambda _id: self.APPT,
            "get_client_name": lambda _id: "Client",
            "get_client_dob": lambda _id: None,
            "get_client_asd_adhd": lambda _id: None,
            "get_client_language_note": lambda _id: None,
            "get_gcal_event": lambda *_: None,
            "get_client_drive_id": lambda _id: None,
            "get_evaluator_email": lambda _npi: "new@example.com",
            "build_placeholder_title": lambda *_: "title",
            "build_placeholder_description": lambda *_: "desc",
            "create_placeholder_event": record("create", "new-event"),
            "put_appointment_in_db": record("save", error=db_error),
            "delete_calendar_event": record("delete", error=delete_error),
            "clear_planned_office_events": lambda *_, **__: None,
        }
        with patch.multiple(api_app, **patches):
            return api_app.move_placeholder_appointment("a1", request, user)

    def test_creates_new_event_then_saves_then_deletes_old(self):
        calls = []
        self._move(calls)
        assert [c[0] for c in calls] == ["create", "save", "delete"]
        assert calls[2][1] == "old-event"

    def test_failed_save_deletes_the_new_event_and_keeps_the_old(self):
        calls = []
        with pytest.raises(RuntimeError):
            self._move(calls, db_error=RuntimeError("db down"))
        assert [c[0] for c in calls] == ["create", "save", "delete"]
        assert calls[2][1] == "new-event"

    def test_failed_old_delete_does_not_fail_the_move(self):
        calls = []
        result = self._move(calls, delete_error=RuntimeError("google down"))
        assert result["calendarEventId"] == "new-event"


class TestPlaceholderDetails:
    """The edit endpoint keeps the marker, and the read endpoint prefers the live event."""

    APPT: ClassVar[dict] = {
        "clientId": 1,
        "calendarEventId": "evt",
        "evaluatorEmail": "ev@example.com",
        "calendarEventTitle": "plchldr Client EVAL [OFF-D]",
    }
    USER: ClassVar[dict] = {
        "user_id": "u",
        "email": "e@example.com",
        "permissions": {"pages:scheduling-helper": True},
    }

    def _patch(self, **extra):
        patches = {
            "has_permission": lambda *_: True,
            "get_placeholder_appointment": lambda _id: self.APPT,
            "update_gcal_event_details": lambda *_, **__: True,
            "set_appointment_calendar_title": lambda *_: None,
            "get_gcal_event": lambda *_: None,
            **extra,
        }
        return patch.multiple(api_app, **patches)

    def test_rejects_a_title_without_the_marker(self):
        request = api_app.UpdatePlaceholderDetailsRequest(title="Client EVAL")
        with self._patch(), pytest.raises(HTTPException) as exc:
            api_app.update_placeholder_details("a1", request, self.USER)
        assert exc.value.status_code == 422

    LIVE: ClassVar[dict] = {
        "summary": "plchldr Client EVAL [OFF-D]",
        "description": "d",
    }

    def _update(self, **fields):
        request = api_app.UpdatePlaceholderDetailsRequest(
            base_title=self.LIVE["summary"], base_description="d", **fields
        )
        with self._patch(get_gcal_event=lambda *_: self.LIVE):
            return api_app.update_placeholder_details("a1", request, self.USER)

    def test_accepts_a_name_edit_that_keeps_the_tail(self):
        result = self._update(title="plchldr Client call first EVAL [OFF-D]")
        assert result["calendarEventTitle"] == "plchldr Client call first EVAL [OFF-D]"

    def test_rejects_a_changed_tail(self):
        with pytest.raises(HTTPException) as exc:
            self._update(title="plchldr Client EVAL [COL-D]")
        assert exc.value.status_code == 422

    def test_refuses_when_the_event_changed_in_gcal(self):
        request = api_app.UpdatePlaceholderDetailsRequest(
            description="mine", base_title="x", base_description="stale"
        )
        with (
            self._patch(get_gcal_event=lambda *_: self.LIVE),
            pytest.raises(HTTPException) as exc,
        ):
            api_app.update_placeholder_details("a1", request, self.USER)
        assert exc.value.status_code == 409

    def test_refuses_when_the_live_event_cannot_be_read(self):
        request = api_app.UpdatePlaceholderDetailsRequest(
            description="mine", base_description="d"
        )
        with self._patch(), pytest.raises(HTTPException) as exc:
            api_app.update_placeholder_details("a1", request, self.USER)
        assert exc.value.status_code == 502

    def test_get_returns_live_event_text(self):
        live = {"summary": "plchldr edited", "description": "notes"}
        with self._patch(get_gcal_event=lambda *_: live):
            result = api_app.get_placeholder_details("a1", self.USER)
        assert result == {"title": "plchldr edited", "description": "notes"}

    def test_get_falls_back_to_stored_title(self):
        with self._patch():
            result = api_app.get_placeholder_details("a1", self.USER)
        assert result == {"title": self.APPT["calendarEventTitle"], "description": ""}
