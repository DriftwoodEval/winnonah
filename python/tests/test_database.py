import asyncio
import datetime as dt
import json
from typing import Any, cast
from unittest.mock import MagicMock, patch

import pandas as pd
import pytest

from utils.database import (
    MEDICAID_RECHECK_BATCH_SIZE,
    MEDICAID_SHORT_NAMES,
    _build_reactivation_note_block,
    _build_reactivation_review_separator,
    _get_date_cache,
    _humanize_month_gap,
    _reactivation_review_note_text,
    _send_admin_review_reminder_emails,
    _set_date_cache,
    activate_reactivation_admin_review,
    dedupe_contact_rows,
    diff_contact_rows,
    enable_due_admin_review_reminders,
    filter_clients_with_changed_address,
    get_medicaid_clients_with_ids,
    get_open_balances,
    get_python_config,
    get_services_config,
    get_sync_report_date,
    insert_by_matching_criteria_incremental,
    mark_posteval_pending_questionnaires,
    provide_connection,
    put_appointment_in_db,
    put_client_contacts_in_db,
    put_client_insurance_policies_in_db,
    put_clients_in_db,
    second_review_from_cell,
    set_referral_fax_date,
    sync_client_outstanding_balances,
    update_client_medicaid_eligibility,
)


class FakeCursor:
    def __init__(self, fetchone_result=None, fetchall_result=None, rowcount_result=0):
        self.fetchone_result = fetchone_result
        self.fetchall_result = fetchall_result or []
        self.rowcount = rowcount_result
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query, params=None):
        self.executed.append((" ".join(query.split()), params))

    def executemany(self, query, params_list=None):
        for params in params_list or []:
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
        self.rollbacks = 0

    def cursor(self):
        return self._cursor

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = True


class TestProvideConnection:
    def test_opens_new_connection_when_none_provided(self):
        conn = FakeConnection()

        @provide_connection
        def do_work(x, connection=None):
            return (x, connection)

        with patch("utils.database.get_db", return_value=conn):
            result = do_work(1)

        assert result == (1, conn)
        assert conn.closed

    def test_uses_provided_keyword_connection_without_opening_new_one(self):
        provided_conn = FakeConnection()

        @provide_connection
        def do_work(x, connection=None):
            return (x, connection)

        with patch("utils.database.get_db") as mock_get_db:
            result = do_work(1, connection=provided_conn)

        mock_get_db.assert_not_called()
        assert result == (1, provided_conn)
        assert not provided_conn.closed

    def test_uses_provided_positional_connection_without_opening_new_one(self):
        provided_conn = FakeConnection()

        @provide_connection
        def do_work(x, connection=None):
            return (x, connection)

        with patch("utils.database.get_db") as mock_get_db:
            result = do_work(1, provided_conn)

        mock_get_db.assert_not_called()
        assert result == (1, provided_conn)

    def test_closes_opened_connection_even_if_function_raises(self):
        conn = FakeConnection()

        @provide_connection
        def do_work(connection=None):  # noqa: ARG001
            raise ValueError("boom")

        with (
            patch("utils.database.get_db", return_value=conn),
            pytest.raises(ValueError, match="boom"),
        ):
            do_work()

        assert conn.closed

    def test_async_function_opens_new_connection_when_none_provided(self):
        conn = FakeConnection()

        @provide_connection
        async def do_work(x, connection=None):
            return (x, connection)

        with patch("utils.database.get_db", return_value=conn):
            result = asyncio.run(do_work(1))

        assert result == (1, conn)
        assert conn.closed

    def test_async_function_uses_provided_connection(self):
        provided_conn = FakeConnection()

        @provide_connection
        async def do_work(x, connection=None):
            return (x, connection)

        with patch("utils.database.get_db") as mock_get_db:
            result = asyncio.run(do_work(1, connection=provided_conn))

        mock_get_db.assert_not_called()
        assert result == (1, provided_conn)


class TestGetPythonConfig:
    def test_returns_parsed_json_string_data(self):
        cursor = FakeCursor(fetchone_result={"data": json.dumps({"foo": "bar"})})
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert get_python_config(config_id=2) == {"foo": "bar"}

    def test_returns_dict_data_as_is(self):
        cursor = FakeCursor(fetchone_result={"data": {"foo": "bar"}})
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert get_python_config(config_id=2) == {"foo": "bar"}

    def test_raises_when_no_row_found(self):
        cursor = FakeCursor(fetchone_result=None)
        conn = FakeConnection(cursor)
        with (
            patch("utils.database.get_db", return_value=conn),
            pytest.raises(RuntimeError, match="No python config found"),
        ):
            get_python_config(config_id=2)

    def test_raises_when_data_field_is_empty(self):
        cursor = FakeCursor(fetchone_result={"data": None})
        conn = FakeConnection(cursor)
        with (
            patch("utils.database.get_db", return_value=conn),
            pytest.raises(RuntimeError, match="No python config found"),
        ):
            get_python_config(config_id=2)

    def test_wraps_db_errors_in_runtime_error(self):
        cursor = MagicMock()
        cursor.__enter__.side_effect = Exception("db exploded")
        conn = MagicMock()
        conn.cursor.return_value = cursor
        conn.__enter__.return_value = conn
        with (
            patch("utils.database.get_db", return_value=conn),
            pytest.raises(RuntimeError, match="Error fetching python config"),
        ):
            get_python_config(config_id=2)


class TestGetServicesConfig:
    def test_returns_services_key_from_config(self):
        cursor = FakeCursor(
            fetchone_result={"data": json.dumps({"services": {"foo": "bar"}})}
        )
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert get_services_config() == {"foo": "bar"}

    def test_returns_empty_dict_when_no_services_key(self):
        cursor = FakeCursor(fetchone_result={"data": json.dumps({})})
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert get_services_config() == {}


class TestDateCache:
    def test_get_date_cache_parses_stored_date(self):
        cursor = FakeCursor(
            fetchone_result={"data": json.dumps({"date": "2026-03-05"})}
        )
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            result = _get_date_cache(3)
        assert result is not None
        assert result.isoformat() == "2026-03-05"

    def test_get_date_cache_returns_none_when_no_date_key(self):
        cursor = FakeCursor(fetchone_result={"data": json.dumps({})})
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert _get_date_cache(3) is None

    def test_get_date_cache_returns_none_for_unparseable_date(self):
        cursor = FakeCursor(
            fetchone_result={"data": json.dumps({"date": "not-a-date"})}
        )
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            assert _get_date_cache(3) is None

    def test_set_date_cache_writes_isoformat_date(self):
        cursor = FakeCursor()
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            _set_date_cache(3, dt.date(2026, 3, 5))
        assert cursor.executed
        _query, params = cursor.executed[0]
        assert params[0] == 3
        assert json.loads(params[1]) == {"date": "2026-03-05"}
        assert conn.commits == 1

    def test_set_date_cache_swallows_db_errors(self):
        conn = MagicMock()
        conn.cursor.side_effect = Exception("db exploded")
        conn.__enter__.return_value = conn
        with patch("utils.database.get_db", return_value=conn):
            _set_date_cache(3, dt.date(2026, 3, 5))  # should not raise

    def test_get_sync_report_date_uses_correct_config_id(self):
        cursor = FakeCursor(
            fetchone_result={"data": json.dumps({"date": "2026-01-01"})}
        )
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            get_sync_report_date()
        _query, params = cursor.executed[0]
        assert params == (4,)

    def test_set_referral_fax_date_uses_correct_config_id(self):
        cursor = FakeCursor()
        conn = FakeConnection(cursor)
        with patch("utils.database.get_db", return_value=conn):
            set_referral_fax_date(dt.date(2026, 1, 1))
        _query, params = cursor.executed[0]
        assert params[0] == 3


class TestBuildReactivationNoteBlock:
    def test_includes_reactivation_date_in_heading_text(self):
        blocks = _build_reactivation_note_block("03/05/2026")
        heading_text = blocks[0]["content"][0]["text"]
        assert "03/05/2026" in heading_text

    def test_returns_heading_rule_and_paragraph(self):
        blocks = _build_reactivation_note_block("03/05/2026")
        assert [b["type"] for b in blocks] == ["heading", "horizontalRule", "paragraph"]


class TestActivateReactivationAdminReview:
    def test_keeps_existing_review_content_and_prepends_marker(self):
        existing = json.dumps(
            {
                "type": "doc",
                "content": [
                    {
                        "type": "paragraph",
                        "content": [{"type": "text", "text": "OLD REVIEW NOTE"}],
                    }
                ],
            }
        )
        cursor = FakeCursor(
            fetchone_result={
                "content": existing,
                "title": None,
                "updatedBy": "someone@example.com",
            }
        )
        conn = FakeConnection(cursor)

        activate_reactivation_admin_review(123, None, connection=conn)

        review_update = next(
            params
            for query, params in cursor.executed
            if query.startswith("UPDATE `emr_admin_review` SET content")
        )
        new_content = json.dumps(json.loads(review_update[0]))
        assert "OLD REVIEW NOTE" in new_content
        assert "Reactivated on" in new_content
        assert any(
            "INSERT INTO `emr_admin_review_history`" in query
            for query, _ in cursor.executed
        )


class TestPutClientsInDb:
    def _existing_row(self, **overrides):
        row = {
            "id": 1,
            "status": True,
            "deactivatedAt": None,
            "addedDate": "2020-01-01",
            "dob": "1990-05-04",
            "firstName": "Jane",
            "lastName": "Doe",
            "preferredName": None,
            "fullName": "Jane Doe",
            "address": "123 Main St",
            "schoolDistrict": "Some District",
            "latitude": "33.50000000",
            "longitude": "-80.00000000",
            "asdAdhd": "ASD",
            "language": "English",
            "paAssignedTo": "PA1",
            "gender": "Female",
            "phoneNumber": "8035551234",
            "email": "jane@example.com",
            "flag": None,
            "taUser": "jdoe",
            "referralSource": "web",
        }
        row.update(overrides)
        return row

    def _client_df(self, **overrides):
        row = {
            "CLIENT_ID": 1,
            "FIRSTNAME": "Jane",
            "LASTNAME": "Doe",
            "PREFERRED_NAME": None,
            "ADDED_DATE": dt.date(2020, 1, 1),
            "DOB": dt.date(1990, 5, 4),
            "GENDER": "Female",
            "PHONE1": "8035551234",
            "EMAIL": "jane@example.com",
            "STATUS": "Active",
            "LANGUAGE": "English",
            "ADDRESS": "123 Main St",
            "SCHOOL_DISTRICT": "Some District",
            "LATITUDE": 33.5,
            "LONGITUDE": -80.0,
            "ASD_ADHD": "ASD",
            "PA_ASSIGNED_TO": "PA1",
            "FLAG": None,
            "LOGIN_NAME": "jdoe",
            "REFERRAL_SOURCE": "web",
        }
        row.update(overrides)
        return pd.DataFrame([row])

    def test_no_audit_log_when_nothing_actually_changes(self):
        cursor = FakeCursor(fetchall_result=[self._existing_row()])
        conn = FakeConnection(cursor)

        put_clients_in_db(self._client_df(), connection=conn)

        assert not any(
            "INSERT INTO `emr_audit_log`" in query for query, _ in cursor.executed
        )

    def test_audit_log_written_only_for_changed_field(self):
        cursor = FakeCursor(fetchall_result=[self._existing_row()])
        conn = FakeConnection(cursor)

        put_clients_in_db(self._client_df(PHONE1="8039998888"), connection=conn)

        audit_inserts = [
            params
            for query, params in cursor.executed
            if "INSERT INTO `emr_audit_log`" in query
        ]
        assert len(audit_inserts) == 1
        _, _, action, client_id, detail, _, _ = audit_inserts[0]
        assert action == "python.client.update"
        assert client_id == 1
        parsed = json.loads(detail)
        assert set(parsed) == {"phoneNumber"}
        assert parsed["phoneNumber"] == {"old": "8035551234", "new": "8039998888"}

    def test_bad_row_is_reported_without_aborting_the_rest(self):
        """A bad row must not abort the whole batch: the bulk insert fails,
        the retry-one-at-a-time fallback isolates the bad row, and the rest
        still land."""

        class FailingBulkCursor(FakeCursor):
            def executemany(self, query, params_list=None):  # noqa: ARG002
                raise Exception("simulated bulk insert failure")

            def execute(self, query, params=None):
                if params and str(params[0]) == "2":
                    raise Exception("simulated row failure")
                super().execute(query, params)

        cursor = FailingBulkCursor()
        conn = FakeConnection(cursor)

        clients_df = pd.concat(
            [
                self._client_df(CLIENT_ID=1, FIRSTNAME="Good", LASTNAME="Client"),
                self._client_df(CLIENT_ID=2, FIRSTNAME="Bad", LASTNAME="Client"),
            ],
            ignore_index=True,
        )

        result = put_clients_in_db(clients_df, connection=conn)

        inserted_ids = {
            params[0]
            for query, params in cursor.executed
            if query.startswith("INSERT INTO `emr_client`")
        }
        assert inserted_ids == {1}
        assert result["new_clients"] == 1
        assert result["errors"]["Database rejected client row"]["count"] == 1
        assert (
            result["errors"]["Database rejected client row"]["clients"][0]["name"]
            == "Bad Client"
        )


class _DefaultNoneDict(dict):
    """Dict that returns None for any column not explicitly set, so tests
    don't have to enumerate every one of the insurance policy table's ~70
    columns just to assert on the one or two that changed."""

    def __missing__(self, key):
        return None


class _RoutingCursor:
    """Fake cursor that returns a different canned `fetchall` result per
    query, matched by substring. Needed for functions (like the insurance
    sync) that run several distinct SELECTs in one call."""

    def __init__(self, routes: list[tuple[str, list]]):
        self.routes = routes
        self.executed = []
        self.rowcount = 0
        self._pending = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, query, params=None):
        q = " ".join(query.split())
        self.executed.append((q, params))
        self._pending = next(
            (result for substr, result in self.routes if substr in q), []
        )
        self.rowcount = len(self._pending)

    def executemany(self, query, params_list=None):
        for params in params_list or []:
            self.executed.append((" ".join(query.split()), params))

    def fetchall(self):
        return self._pending

    def fetchone(self):
        return self._pending[0] if self._pending else None


def _audit_entries(cursor) -> list[tuple]:
    """(action, client_id, detail) of every audit log row written."""
    return [
        (params[2], params[3], json.loads(params[4]))
        for query, params in cursor.executed
        if "INSERT INTO `emr_audit_log`" in query
    ]


class TestPutClientInsurancePoliciesInDb:
    def _routes(self, existing_policy_row):
        return [
            ("FROM `emr_client` WHERE id IN", [{"id": 1}]),
            ("FROM `emr_user`", []),
            (
                "FROM `emr_client_insurance_policy` WHERE policyId IN",
                [existing_policy_row],
            ),
            ("AND policyId NOT IN", []),
        ]

    def _policy_df(self, **overrides):
        row = {
            "CLIENT_ID": 1,
            "POLICY_ID": "p1",
            "POLICY_ADDEDBYNAME": "TherapyAppointment System",
            "POLICY_ENDDATE": dt.date(2025, 1, 1),
        }
        row.update(overrides)
        return pd.DataFrame([row])

    def test_no_audit_log_when_nothing_actually_changes(self):
        existing = _DefaultNoneDict(
            {
                "policyId": "p1",
                "clientId": 1,
                "policyAddedByName": "TherapyAppointment System",
                "policyEndDate": "2025-01-01",
            }
        )
        cursor = _RoutingCursor(self._routes(existing))
        conn = FakeConnection(cursor)

        put_client_insurance_policies_in_db(self._policy_df(), connection=conn)

        assert not any(
            "INSERT INTO `emr_audit_log`" in query for query, _ in cursor.executed
        )

    def test_no_audit_log_when_date_unchanged_but_returned_as_date_object(self):
        """pymysql's DictCursor returns DATE columns as datetime.date objects,
        not strings, unlike the string-keyed fixtures above. An unchanged date
        must not be reported as a diff just because of that type mismatch."""
        existing = _DefaultNoneDict(
            {
                "policyId": "p1",
                "clientId": 1,
                "policyAddedByName": "TherapyAppointment System",
                "policyEndDate": dt.date(2025, 1, 1),
            }
        )
        cursor = _RoutingCursor(self._routes(existing))
        conn = FakeConnection(cursor)

        put_client_insurance_policies_in_db(self._policy_df(), connection=conn)

        assert not any(
            "INSERT INTO `emr_audit_log`" in query for query, _ in cursor.executed
        )

    def test_audit_log_written_only_for_changed_field(self):
        existing = _DefaultNoneDict(
            {
                "policyId": "p1",
                "clientId": 1,
                "policyAddedByName": "TherapyAppointment System",
                "policyEndDate": "2024-06-01",
            }
        )
        cursor = _RoutingCursor(self._routes(existing))
        conn = FakeConnection(cursor)

        put_client_insurance_policies_in_db(self._policy_df(), connection=conn)

        audit_inserts = [
            params
            for query, params in cursor.executed
            if "INSERT INTO `emr_audit_log`" in query
        ]
        assert len(audit_inserts) == 1
        _, _, action, client_id, detail, _, _ = audit_inserts[0]
        assert action == "python.insurance.updatePolicy"
        assert client_id == 1
        parsed = json.loads(detail)
        assert parsed["policyId"] == "p1"
        assert set(parsed["changes"]) == {"policyEndDate"}
        assert parsed["changes"]["policyEndDate"] == {
            "old": "2024-06-01",
            "new": "2025-01-01",
        }

    @staticmethod
    def _recheck_flags(cursor):
        """Client ids flagged by each flag UPDATE. Also checks the UPDATE only
        touches clients with a Medicaid portal policy."""
        flagged = []
        for query, params in cursor.executed:
            if "SET medicaidRecheck = TRUE" not in query:
                continue
            assert "COALESCE(p.insuranceCompanyName, p.policyCompanyName) IN" in query
            assert "NOT (`emr_client`.babyNet = 1" in query
            names = MEDICAID_SHORT_NAMES * 2 + ["BabyNet"] * 2
            assert params[-len(names) :] == names
            flagged.append(list(params[: -len(names)]))
        return flagged

    def _existing(self, **overrides):
        return _DefaultNoneDict(
            {
                "policyId": "p1",
                "clientId": 1,
                "policyAddedByName": "TherapyAppointment System",
                "policyEndDate": "2025-01-01",
                **overrides,
            }
        )

    def test_medicaid_relevant_change_flags_client_for_recheck(self):
        cursor = _RoutingCursor(
            self._routes(self._existing(policyEndDate="2024-06-01"))
        )

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        assert self._recheck_flags(cursor) == [[1]]

    def test_irrelevant_change_does_not_flag_client(self):
        cursor = _RoutingCursor(self._routes(self._existing(memo="old note")))

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        assert any(
            "python.insurance.updatePolicy" in str(p) for _, p in cursor.executed
        )
        assert self._recheck_flags(cursor) == []

    def test_unchanged_policy_does_not_flag_client(self):
        cursor = _RoutingCursor(self._routes(self._existing()))

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        assert self._recheck_flags(cursor) == []

    def test_new_policy_flags_client_for_recheck(self):
        routes = [r for r in self._routes(None) if "policyId IN" not in r[0]]
        cursor = _RoutingCursor(routes)

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        assert self._recheck_flags(cursor) == [[1]]

    def test_removed_policy_flags_client_for_recheck(self):
        routes = self._routes(self._existing())
        routes[-1] = (
            "AND policyId NOT IN",
            [_DefaultNoneDict({"clientId": 1, "policyId": "gone"})],
        )
        cursor = _RoutingCursor(routes)

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        assert self._recheck_flags(cursor) == [[1]]

    def test_added_policy_is_audited_and_counted(self):
        routes = [r for r in self._routes(None) if "policyId IN" not in r[0]]
        cursor = _RoutingCursor(routes)

        changed = put_client_insurance_policies_in_db(
            self._policy_df(INSURANCE_COMPANYNAME="Aetna"),
            connection=FakeConnection(cursor),
        )

        assert changed == 1
        [(action, client_id, detail)] = _audit_entries(cursor)
        assert (action, client_id) == ("python.insurance.addPolicy", 1)
        assert detail["policyId"] == "p1"
        assert detail["insuranceCompanyName"] == "Aetna"
        assert detail["policyEndDate"] == "2025-01-01"

    def test_removed_policy_audit_keeps_what_the_policy_was(self):
        routes = self._routes(self._existing())
        routes[-1] = (
            "AND policyId NOT IN",
            [
                _DefaultNoneDict(
                    {
                        "clientId": 1,
                        "policyId": "gone",
                        "insuranceCompanyName": "Aetna",
                    }
                )
            ],
        )
        cursor = _RoutingCursor(routes)

        put_client_insurance_policies_in_db(
            self._policy_df(), connection=FakeConnection(cursor)
        )

        [(action, client_id, detail)] = _audit_entries(cursor)
        assert (action, client_id) == ("python.insurance.removeStalePolicy", 1)
        assert detail["insuranceCompanyName"] == "Aetna"

    def test_no_audit_log_for_superseded_duplicate_policy_rows(self):
        """The export can contain multiple rows for the same POLICY_ID (one per
        benefits-check event). Only the last row's state should be diffed and
        inserted, otherwise an earlier, superseded row looks like a change."""
        existing = _DefaultNoneDict(
            {
                "policyId": "p1",
                "clientId": 1,
                "policyAddedByName": "TherapyAppointment System",
                "policyEndDate": "2025-01-01",
            }
        )
        cursor = _RoutingCursor(self._routes(existing))
        conn = FakeConnection(cursor)
        df = pd.DataFrame(
            [
                {
                    "CLIENT_ID": 1,
                    "POLICY_ID": "p1",
                    "POLICY_ADDEDBYNAME": "TherapyAppointment System",
                    "POLICY_ENDDATE": dt.date(2024, 6, 1),
                },
                {
                    "CLIENT_ID": 1,
                    "POLICY_ID": "p1",
                    "POLICY_ADDEDBYNAME": "TherapyAppointment System",
                    "POLICY_ENDDATE": dt.date(2025, 1, 1),
                },
            ]
        )

        put_client_insurance_policies_in_db(df, connection=conn)

        assert not any(
            "INSERT INTO `emr_audit_log`" in query for query, _ in cursor.executed
        )
        insert_calls = [
            params
            for query, params in cursor.executed
            if "INSERT INTO `emr_client_insurance_policy`" in query
        ]
        assert len(insert_calls) == 1


class TestPutAppointmentInDb:
    def _routes(self, existing_row):
        return [
            ("FROM `emr_client` WHERE id", [{"1": 1}]),
            (
                "FROM `emr_appointment` WHERE id",
                [existing_row] if existing_row is not None else [],
            ),
        ]

    def _call(self, connection, **overrides):
        params = {
            "appointment_id": "appt1",
            "client_id": 1,
            "evaluator_npi": 1234567890,
            "cpt": "96130",
            "start_time": dt.datetime(2025, 1, 1, 14, 0, tzinfo=dt.UTC),
            "end_time": dt.datetime(2025, 1, 1, 15, 0, tzinfo=dt.UTC),
            "da_eval": "EVAL",
            "asd_adhd": "ASD",
            "cancelled": False,
            "location": "COL",
            "gcal_event_id": "evt1",
            "gcal_event_title": "[COL-E]",
        }
        params.update(overrides)
        put_appointment_in_db(connection=connection, **params)

    def _audit_inserts(self, cursor):
        return [
            params
            for query, params in cursor.executed
            if "INSERT INTO `emr_audit_log`" in query
        ]

    def _existing_row(self, **overrides):
        row = _DefaultNoneDict(
            {
                "startTime": dt.datetime(2025, 1, 1, 14, 0),
                "endTime": dt.datetime(2025, 1, 1, 15, 0),
                "cancelled": False,
                "evaluatorNpi": 1234567890,
                "daEval": "EVAL",
                "asdAdhd": "ASD",
                "locationKey": "COL",
                "calendarEventId": "evt1",
                "cpt": "96130",
                "calendarEventTitle": "[COL-E]",
                "billingOnly": False,
            }
        )
        row.update(overrides)
        return row

    def test_logs_create_for_new_appointment(self):
        cursor = _RoutingCursor(self._routes(None))
        conn = FakeConnection(cursor)

        self._call(conn)

        inserts = self._audit_inserts(cursor)
        assert len(inserts) == 1
        _, _, action, client_id, detail, _, _ = inserts[0]
        assert action == "python.appointments.create"
        assert client_id == 1
        assert json.loads(detail)["appointmentId"] == "appt1"

    def test_no_audit_log_when_nothing_changes(self):
        cursor = _RoutingCursor(self._routes(self._existing_row()))
        conn = FakeConnection(cursor)

        self._call(conn)

        assert self._audit_inserts(cursor) == []

    def _reminders_reset_updates(self, cursor):
        return [
            params
            for query, params in cursor.executed
            if "SET remindersResetAt" in query
        ]

    def test_reschedule_resets_reminders(self):
        cursor = _RoutingCursor(self._routes(self._existing_row()))
        conn = FakeConnection(cursor)

        self._call(conn, start_time=dt.datetime(2025, 1, 2, 14, 0, tzinfo=dt.UTC))

        assert self._reminders_reset_updates(cursor) == [("appt1",)]

    def test_unchanged_start_time_keeps_reminders(self):
        cursor = _RoutingCursor(self._routes(self._existing_row()))
        conn = FakeConnection(cursor)

        self._call(conn)

        assert self._reminders_reset_updates(cursor) == []

    def test_logs_reschedule_when_start_time_changes(self):
        cursor = _RoutingCursor(self._routes(self._existing_row()))
        conn = FakeConnection(cursor)

        self._call(conn, start_time=dt.datetime(2025, 1, 2, 14, 0, tzinfo=dt.UTC))

        actions = [params[2] for params in self._audit_inserts(cursor)]
        assert "python.appointments.reschedule" in actions

    def test_logs_cancel_when_newly_cancelled(self):
        cursor = _RoutingCursor(self._routes(self._existing_row(cancelled=False)))
        conn = FakeConnection(cursor)

        self._call(conn, cancelled=True)

        actions = [params[2] for params in self._audit_inserts(cursor)]
        assert "python.appointments.cancel" in actions

    def test_logs_uncancel_when_no_longer_cancelled(self):
        cursor = _RoutingCursor(self._routes(self._existing_row(cancelled=True)))
        conn = FakeConnection(cursor)

        self._call(conn, cancelled=False)

        actions = [params[2] for params in self._audit_inserts(cursor)]
        assert "python.appointments.uncancel" in actions

    def test_logs_update_for_other_field_change(self):
        cursor = _RoutingCursor(self._routes(self._existing_row(evaluatorNpi=999)))
        conn = FakeConnection(cursor)

        self._call(conn, evaluator_npi=1234567890)

        inserts = self._audit_inserts(cursor)
        update_inserts = [p for p in inserts if p[2] == "python.appointments.update"]
        assert len(update_inserts) == 1
        detail = json.loads(update_inserts[0][4])
        assert detail["changes"]["evaluatorNpi"] == {"old": 999, "new": 1234567890}


class TestBuildReactivationReviewSeparator:
    def test_returns_heading_rule_and_paragraph(self):
        blocks = _build_reactivation_review_separator("2026-03-05", "4 months")
        assert [b["type"] for b in blocks] == ["heading", "horizontalRule", "paragraph"]

    def test_heading_includes_date_and_gap(self):
        heading = _build_reactivation_review_separator("2026-03-05", "4 months")[0]
        text = heading["content"][0]["text"]
        assert "2026-03-05" in text
        assert "inactive 4 months" in text

    def test_heading_omits_gap_when_unknown(self):
        heading = _build_reactivation_review_separator("2026-03-05", None)[0]
        text = heading["content"][0]["text"]
        assert text == "Reactivated on 2026-03-05"

    def test_makes_no_exclusion_claim(self):
        heading = _build_reactivation_review_separator("2026-03-05", "4 months")[0]
        assert "excluded" not in heading["content"][0]["text"]


class TestHumanizeMonthGap:
    def test_years_and_months(self):
        assert (
            _humanize_month_gap(dt.datetime(2024, 1, 10), dt.datetime(2025, 4, 10))
            == "1 year, 3 months"
        )

    def test_months_only(self):
        assert (
            _humanize_month_gap(dt.datetime(2025, 1, 1), dt.datetime(2025, 4, 1))
            == "3 months"
        )

    def test_days_when_under_a_month(self):
        assert (
            _humanize_month_gap(dt.datetime(2025, 1, 1), dt.datetime(2025, 1, 6))
            == "5 days"
        )


class TestReactivationReviewNoteText:
    def test_includes_both_dates_and_distance(self):
        text = _reactivation_review_note_text("2026-08-28", "2026-02-28", "6 months")
        assert "Reactivated on 2026-08-28" in text
        assert "deactivated on 2026-02-28" in text
        assert "(6 months apart)" in text

    def test_unknown_deactivation_date(self):
        text = _reactivation_review_note_text("2026-08-28", None, None)
        assert "deactivation date unknown" in text


class TestFilterClientsWithChangedAddress:
    def test_filters_out_clients_with_no_address(self):
        clients = pd.DataFrame(
            {"CLIENT_ID": ["1", "2"], "ADDRESS": ["123 Main St", None]}
        )
        cursor = FakeCursor(fetchall_result=[])
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert list(result["CLIENT_ID"]) == ["1"]

    def test_filters_out_clients_with_blank_address(self):
        clients = pd.DataFrame(
            {"CLIENT_ID": ["1", "2"], "ADDRESS": ["123 Main St", "  "]}
        )
        cursor = FakeCursor(fetchall_result=[])
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert list(result["CLIENT_ID"]) == ["1"]

    def test_returns_empty_when_no_clients_have_addresses(self):
        clients = pd.DataFrame({"CLIENT_ID": ["1"], "ADDRESS": [None]})
        cursor = FakeCursor(fetchall_result=[])
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert result.empty

    def test_all_clients_kept_when_no_existing_db_records(self):
        clients = pd.DataFrame({"CLIENT_ID": ["1"], "ADDRESS": ["123 Main St"]})
        cursor = FakeCursor(fetchall_result=[])
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert list(result["CLIENT_ID"]) == ["1"]

    def test_keeps_only_clients_with_changed_address(self):
        clients = pd.DataFrame(
            {
                "CLIENT_ID": ["1", "2"],
                "ADDRESS": ["123 Main St", "456 Oak Ave"],
            }
        )
        cursor = FakeCursor(
            fetchall_result=[
                {"id": "1", "address": "123 Main St"},
                {"id": "2", "address": "999 Old Rd"},
            ]
        )
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert list(result["CLIENT_ID"]) == ["2"]

    def test_address_comparison_is_case_and_whitespace_insensitive(self):
        clients = pd.DataFrame({"CLIENT_ID": ["1"], "ADDRESS": [" 123 MAIN ST "]})
        cursor = FakeCursor(fetchall_result=[{"id": "1", "address": "123 main st"}])
        conn = FakeConnection(cursor)
        result = filter_clients_with_changed_address(clients, conn)
        assert result.empty


class TestIncrementalMatchingRestrictToNpis:
    """insert_by_matching_criteria_incremental with restrict_to_npis (single-evaluator rematch)."""

    def _run(self, restrict):
        clients = pd.DataFrame({"CLIENT_ID": ["c1"]})
        # Client currently linked to A and B; matching now says only A is eligible.
        existing = {"c1": {"A", "B"}}
        deletes: list[tuple] = []
        inserts: list[tuple] = []

        with (
            patch(
                "utils.database._get_existing_client_eval_links", return_value=existing
            ),
            patch("utils.database.get_insurance_mappings", return_value={}),
            patch(
                "utils.relationships.match_by_school_district",
                return_value=["A", "C"],
            ),
            patch("utils.relationships.match_by_insurance", return_value=["A", "C"]),
            patch(
                "utils.database._delete_client_eval_links",
                side_effect=lambda cid, npis, **_: deletes.append((cid, set(npis))),
            ),
            patch(
                "utils.database._insert_client_eval_links",
                side_effect=lambda cid, npis, **_: inserts.append((cid, set(npis))),
            ),
        ):
            insert_by_matching_criteria_incremental(
                clients, {}, connection=MagicMock(), restrict_to_npis=restrict
            )
        return deletes, inserts

    def test_restricted_rematch_touches_only_target_evaluator(self):
        deletes, inserts = self._run(restrict={"C"})
        # B is no longer eligible but is not the target, so it stays.
        assert deletes == []
        # C is newly eligible and is the target, so it is added.
        assert inserts == [("c1", {"C"})]

    def test_unrestricted_run_reconciles_everything(self):
        deletes, inserts = self._run(restrict=None)
        assert deletes == [("c1", {"B"})]
        assert inserts == [("c1", {"C"})]


class TestGetMedicaidClientsWithIds:
    def test_client_with_primary_and_secondary_is_returned_once_using_primary(self):
        primary = {
            "id": 1,
            "medicaidCheckedAt": None,
            "firstName": "A",
            "lastName": "B",
            "insuranceNumber": "1111111111",
        }
        secondary = {**primary, "insuranceNumber": "2222222222"}
        other = {
            "id": 2,
            "medicaidCheckedAt": None,
            "firstName": "C",
            "lastName": "D",
            "insuranceNumber": "3333333333",
        }
        conn = FakeConnection(FakeCursor(fetchall_result=[primary, secondary, other]))

        result = get_medicaid_clients_with_ids(connection=conn)

        assert result == [primary, other]

    def test_query_matches_policy_company_and_requires_ten_digits(self):
        cursor = FakeCursor()

        get_medicaid_clients_with_ids(connection=FakeConnection(cursor))

        query, _ = cursor.executed[0]
        assert "COALESCE(p.insuranceCompanyName, p.policyCompanyName) IN" in query
        assert "p.policyType IN ('PRIMARY', 'SECONDARY')" in query
        assert "REGEXP '^[0-9A-Za-z]+$'" in query

    def test_query_skips_babynet_clients_and_binds_babynet_name(self):
        cursor = FakeCursor()

        get_medicaid_clients_with_ids(only_due=False, connection=FakeConnection(cursor))

        query, params = cursor.executed[0]
        assert "NOT (c.babyNet = 1 OR EXISTS" in query
        assert params == MEDICAID_SHORT_NAMES * 2 + ["BabyNet"] * 2

    def test_not_found_only_filters_on_not_found_flag(self):
        cursor = FakeCursor()
        other_cursor = FakeCursor()

        get_medicaid_clients_with_ids(
            only_due=False, not_found_only=True, connection=FakeConnection(cursor)
        )
        get_medicaid_clients_with_ids(
            only_due=False, connection=FakeConnection(other_cursor)
        )

        assert "c.medicaidNotFound = TRUE" in cursor.executed[0][0]
        assert "medicaidNotFound" not in other_cursor.executed[0][0]

    def test_only_due_adds_recheck_window_parameter(self):
        due_cursor = FakeCursor()
        all_cursor = FakeCursor()

        get_medicaid_clients_with_ids(
            only_due=True, connection=FakeConnection(due_cursor)
        )
        get_medicaid_clients_with_ids(
            only_due=False, connection=FakeConnection(all_cursor)
        )

        due_query, due_params = due_cursor.executed[0]
        all_query, all_params = all_cursor.executed[0]
        assert "medicaidCheckedAt" in due_query
        assert isinstance(due_params[-1], dt.datetime)
        assert "medicaidCheckedAt" not in all_query
        assert len(due_params) == len(all_params) + 1

    def test_flagged_clients_are_always_included_and_come_first_with_stale_days(self):
        def row(i, checked, recheck=False):
            return {
                "id": i,
                "medicaidCheckedAt": checked,
                "medicaidRecheck": recheck,
                "firstName": "A",
                "lastName": "B",
                "insuranceNumber": "1111111111",
            }

        recent = dt.datetime(2026, 11, 1)
        flagged = row(1, recent, recheck=True)
        never = row(2, None)
        old = row(3, dt.datetime(2020, 1, 1))
        conn = FakeConnection(FakeCursor(fetchall_result=[old, never, flagged]))

        result = get_medicaid_clients_with_ids(stale_days=30, connection=conn)

        assert [c["id"] for c in result] == [1, 2, 3]

    def test_only_due_query_selects_flag_and_does_not_cap_flagged_clients(self):
        def row(i, checked, recheck=False):
            return {
                "id": i,
                "medicaidCheckedAt": checked,
                "medicaidRecheck": recheck,
                "firstName": "A",
                "lastName": "B",
                "insuranceNumber": "1111111111",
            }

        stale = [
            row(i, dt.datetime(2020, 1, 1) + dt.timedelta(days=i))
            for i in range(MEDICAID_RECHECK_BATCH_SIZE + 5)
        ]
        flagged = [row(2000 + i, dt.datetime(2026, 11, 1), True) for i in range(3)]
        cursor = FakeCursor(fetchall_result=stale + flagged)

        result = get_medicaid_clients_with_ids(
            only_due=True, connection=FakeConnection(cursor)
        )

        query, _ = cursor.executed[0]
        assert "c.medicaidRecheck = TRUE" in query
        ids = {c["id"] for c in result}
        assert {2000, 2001, 2002} <= ids
        assert len(result) == MEDICAID_RECHECK_BATCH_SIZE + 3

    def test_only_due_caps_rechecks_but_not_new_clients(self):
        def row(i, checked):
            return {
                "id": i,
                "medicaidCheckedAt": checked,
                "medicaidRecheck": False,
                "firstName": "A",
                "lastName": "B",
                "insuranceNumber": "1111111111",
            }

        stale = [
            row(i, dt.datetime(2020, 1, 1) + dt.timedelta(days=i))
            for i in range(MEDICAID_RECHECK_BATCH_SIZE + 5)
        ]
        new = [row(1000, None), row(1001, None)]
        conn = FakeConnection(FakeCursor(fetchall_result=list(reversed(stale)) + new))

        result = get_medicaid_clients_with_ids(only_due=True, connection=conn)

        assert [c["id"] for c in result[:2]] == [1000, 1001]
        assert [c["id"] for c in result[2:]] == list(range(MEDICAID_RECHECK_BATCH_SIZE))

    def test_stale_days_uses_day_cutoff_and_does_not_cap_by_default(self):
        def row(i):
            return {
                "id": i,
                "medicaidCheckedAt": dt.datetime(2020, 1, 1),
                "medicaidRecheck": False,
                "firstName": "A",
                "lastName": "B",
                "insuranceNumber": "1111111111",
            }

        rows = [row(i) for i in range(MEDICAID_RECHECK_BATCH_SIZE + 5)]
        cursor = FakeCursor(fetchall_result=rows)

        before = dt.datetime.now(dt.UTC).replace(tzinfo=None)
        result = get_medicaid_clients_with_ids(
            only_due=False, stale_days=14, connection=FakeConnection(cursor)
        )

        query, params = cursor.executed[0]
        assert "c.medicaidCheckedAt < %s" in query
        cutoff = params[-1]
        assert (
            before - dt.timedelta(days=14, seconds=5)
            <= cutoff
            <= before - dt.timedelta(days=14) + dt.timedelta(seconds=5)
        )
        assert len(result) == MEDICAID_RECHECK_BATCH_SIZE + 5

    def test_stale_days_limit_takes_never_checked_then_oldest(self):
        def row(i, checked):
            return {
                "id": i,
                "medicaidCheckedAt": checked,
                "medicaidRecheck": False,
                "firstName": "A",
                "lastName": "B",
                "insuranceNumber": "1111111111",
            }

        rows = [
            row(1, dt.datetime(2020, 3, 1)),
            row(2, dt.datetime(2020, 1, 1)),
            row(3, None),
            row(4, dt.datetime(2020, 2, 1)),
        ]
        conn = FakeConnection(FakeCursor(fetchall_result=rows))

        result = get_medicaid_clients_with_ids(
            only_due=False, stale_days=14, limit=3, connection=conn
        )

        assert [c["id"] for c in result] == [3, 2, 4]


FIELDS = {
    "qualCategory": "DISABLED",
    "paymentCategory": "TEFRA",
    "medicaidBeneficiaryStatus": "ELIGIBLE",
    "medicaidOrganization": "SELECT HEALTH OF SOUTH CAR",
    "medicaidProviderId": "HM4200",
    "medicaidCarrier1": "ONE",
    "medicaidCarrier2": None,
    "limitedBenefit": "NO",
    "medicaidSpecialProgram": "WAIVER",
    "medicaidSpecialProgramMessage": "Enrolled",
}


class TestUpdateClientMedicaidEligibility:
    def test_stores_all_fields_and_stamps_checked_time(self):
        cursor = FakeCursor()
        conn = FakeConnection(cursor)

        update_client_medicaid_eligibility(5, FIELDS, "policy-1", connection=conn)

        query, params = cursor.executed[0]
        assert "medicaidCheckedAt = UTC_TIMESTAMP()" in query
        assert "medicaidRecheck = FALSE" in query
        assert params == (
            "DISABLED",
            "TEFRA",
            "SELECT HEALTH OF SOUTH CAR",
            "HM4200",
            "ONE",
            None,
            "NO",
            "WAIVER",
            "Enrolled",
            "ELIGIBLE",
            "policy-1",
            5,
        )
        assert conn.commits == 1

    def test_not_found_only_stamps_checked_time(self):
        cursor = FakeCursor()

        update_client_medicaid_eligibility(
            5, None, "policy-1", connection=FakeConnection(cursor)
        )

        query, params = cursor.executed[0]
        assert "qualCategory" not in query
        assert "medicaidCheckedAt = UTC_TIMESTAMP()" in query
        assert "medicaidRecheck = FALSE" in query
        assert params == (5,)


class TestMarkPostevalPendingQuestionnaires:
    def test_logs_an_audit_entry_per_affected_client(self):
        cursor = FakeCursor(
            fetchall_result=[
                {"id": 1, "clientId": 10, "questionnaireType": "DP-4"},
                {"id": 2, "clientId": 10, "questionnaireType": "Vineland-3"},
                {"id": 3, "clientId": 20, "questionnaireType": "DP-4"},
            ],
            rowcount_result=3,
        )
        conn = FakeConnection(cursor)

        mark_posteval_pending_questionnaires(connection=conn)

        audit_rows = [
            params for query, params in cursor.executed if "emr_audit_log" in query
        ]
        assert len(audit_rows) == 2

        actor_id, _actor_email, action, client_id, detail, success, error = audit_rows[
            0
        ]
        assert actor_id == "system:questionnaire-sweep"
        assert action == "python.questionnaire.markPostevalPending"
        assert client_id == 10
        assert json.loads(detail) == {"questionnaireTypes": ["DP-4", "Vineland-3"]}
        assert success is True
        assert error is None

        assert audit_rows[1][3] == 20
        assert json.loads(audit_rows[1][4]) == {"questionnaireTypes": ["DP-4"]}

        assert conn.commits == 1

    def test_no_affected_rows_logs_nothing(self):
        cursor = FakeCursor(fetchall_result=[], rowcount_result=0)
        conn = FakeConnection(cursor)

        mark_posteval_pending_questionnaires(connection=conn)

        audit_rows = [
            params for query, params in cursor.executed if "emr_audit_log" in query
        ]
        assert audit_rows == []
        assert conn.commits == 1


class TestGetOpenBalances:
    def test_keeps_positive_balances_case_insensitively(self):
        billing = pd.DataFrame(
            {
                "Client": ["Jane  DOE", "John Smith", "Amy Zero", None],
                "Balance ($)": ["$1,200.50", "0.00", "0", "5"],
                "Client Resp. ($)": ["0", "0", "0", "0"],
                "Insurance Resp. ($)": ["0", "0", "0", "0"],
                "Insurance": ["Aetna", "Aetna", None, "Aetna"],
            }
        )
        assert get_open_balances(billing, set()) == {"jane doe": 1200.5}

    def test_skips_ignored_insurance_and_collapses_claim_duplicates(self):
        billing = pd.DataFrame(
            {
                "Client": ["Jane Doe", "John Smith", "John Smith", "Amy Blank"],
                "Balance ($)": ["10", "20", "20", "30"],
                "Client Resp. ($)": ["10", "20", "20", "30"],
                "Insurance Resp. ($)": ["0", "0", "0", "0"],
                "Insurance": ["  babynet ", "Aetna", "Cigna", None],
            }
        )
        assert get_open_balances(billing, {"BabyNet"}) == {
            "john smith": 20.0,
            "amy blank": 30.0,
        }

    def test_sums_distinct_balance_rows(self):
        billing = pd.DataFrame(
            {
                "Client": ["Jane Doe", "Jane Doe"],
                "Balance ($)": ["10", "25"],
                "Client Resp. ($)": ["10", "25"],
                "Insurance Resp. ($)": ["0", "0"],
                "Insurance": ["Aetna", "Aetna"],
            }
        )
        assert get_open_balances(billing, set()) == {"jane doe": 35.0}


def _contact(**overrides):
    """Contact row tuple in put_client_contacts_in_db column order."""
    fields = {
        "client_id": 1,
        "resp": False,
        "emerg": False,
        "rel": None,
        "added": None,
        "last": "Smith",
        "first": "Ann",
        "middle": None,
        "a1": None,
        "a2": None,
        "city": None,
        "state": None,
        "zip": None,
        "phone": None,
        "email": None,
    }
    fields.update(overrides)
    return tuple(fields.values())


def test_dedupe_contact_rows_keeps_most_complete_duplicate():
    sparse = _contact()
    full = _contact(rel="Mother", phone="(843) 555-0100", added="2024-01-01")
    assert dedupe_contact_rows([sparse, full]) == [full]


def test_dedupe_contact_rows_matches_name_case_insensitively_and_merges_flags():
    resp = _contact(resp=True, phone="(843) 555-0100")
    emerg = _contact(last="SMITH", first="ann", emerg=True, phone="(843) 555-0199")
    [merged] = dedupe_contact_rows([resp, emerg])
    assert merged[1] is True and merged[2] is True
    assert merged[13] == "(843) 555-0100"


def test_dedupe_contact_rows_keeps_different_people_and_clients():
    ann = _contact()
    bob = _contact(first="Bob")
    other_client = _contact(client_id=2)
    assert len(dedupe_contact_rows([ann, bob, other_client])) == 3


def test_diff_contact_rows_ignores_how_the_database_returns_values():
    old = _contact(resp=1, emerg=0, added=dt.date(2024, 1, 1), email=None)
    new = _contact(resp=True, emerg=False, added="2024-01-01", email="")
    assert diff_contact_rows([old], [new]) == {}


def test_diff_contact_rows_reports_added_removed_and_updated():
    old = [_contact(phone="(843) 555-0100"), _contact(first="Bob")]
    new = [
        _contact(phone="(843) 555-0199"),
        _contact(first="Cy", rel="Father"),
        _contact(client_id=2),
    ]
    diffs = diff_contact_rows(old, new)

    assert diffs[1]["updated"] == [
        {
            "name": "Ann Smith",
            "changes": {"phone": {"old": "(843) 555-0100", "new": "(843) 555-0199"}},
        }
    ]
    assert [c["firstName"] for c in diffs[1]["removed"]] == ["Bob"]
    assert [c["relationship"] for c in diffs[1]["added"]] == ["Father"]
    assert len(diffs[2]["added"]) == 1


def test_put_client_contacts_audits_only_changed_clients():
    columns = [
        "clientId", "isResponsibleParty", "isEmergencyContact", "relationship",
        "addedDate", "lastName", "firstName", "middleName", "address1", "address2",
        "city", "state", "zip", "phone", "email",
    ]  # fmt: skip
    cursor = _RoutingCursor(
        [
            ("SELECT id FROM `emr_client`", [{"id": 1}, {"id": 2}]),
            (
                "SELECT clientId, isResponsibleParty",
                [
                    dict(zip(columns, _contact(), strict=True)),
                    dict(zip(columns, _contact(client_id=2), strict=True)),
                ],
            ),
        ]
    )
    contacts = pd.DataFrame(
        [
            {
                "CLIENT_ID": "1",
                "CONTACT_FIRSTNAME": "Ann",
                "CONTACT_LASTNAME": "Smith",
            },
            {
                "CLIENT_ID": "2",
                "CONTACT_FIRSTNAME": "Ann",
                "CONTACT_LASTNAME": "Smith",
                "EMAIL": "ann@example.com",
            },
        ]
    )

    put_client_contacts_in_db(contacts, connection=FakeConnection(cursor))

    [(action, client_id, detail)] = _audit_entries(cursor)
    assert (action, client_id) == ("python.contacts.update", 2)
    assert detail["updated"][0]["changes"] == {
        "email": {"old": None, "new": "ann@example.com"}
    }


def test_balance_sync_audits_only_changed_balances():
    cursor = _RoutingCursor(
        [
            ("i.ignoreBalance = 1", []),
            (
                "SELECT id, firstName, lastName, outstandingBalance",
                [
                    {"id": 1, "firstName": "Jane", "lastName": "Doe", "outstandingBalance": 35},
                    {"id": 2, "firstName": "John", "lastName": "Roe", "outstandingBalance": 20},
                ],
            ),
        ]
    )  # fmt: skip
    with patch("utils.database.get_open_balances", return_value={"jane doe": 35.0}):
        sync_client_outstanding_balances(
            pd.DataFrame(), connection=cast(Any, FakeConnection(cursor))
        )

    assert _audit_entries(cursor) == [
        (
            "python.client.balanceUpdate",
            2,
            {"outstandingBalance": {"old": 20.0, "new": 0.0}},
        )
    ]


class TestEnableDueAdminReviewReminders:
    def test_updates_only_disabled_rows_due_today_or_earlier(self):
        cursor = MagicMock()
        cursor.__enter__.return_value = cursor
        cursor.execute.return_value = 2
        conn = MagicMock()
        conn.cursor.return_value = cursor

        with patch("utils.database.now_business") as now:
            now.return_value.date.return_value.isoformat.return_value = "2026-12-05"
            assert enable_due_admin_review_reminders(connection=conn) == 2

        history_sql, history_params = cursor.execute.call_args_list[1].args
        assert "emr_admin_review_claim_history" in history_sql
        assert history_params == ("2026-12-05",)

        sql, params = cursor.execute.call_args.args
        assert "enabled = 0 AND remindOn IS NOT NULL AND remindOn <= %s" in sql
        assert "COALESCE(remindUserEmail, claimedUserEmail)" in sql
        assert params == ("2026-12-05",)
        conn.commit.assert_called_once()


class TestSendAdminReviewReminderEmails:
    def test_emails_only_opted_in_users(self):
        opted_in = {"clients:admin:review:email-notifications": True}
        rows = [
            {
                "email": "a@x.com",
                "fullName": "Jane Doe",
                "hash": "abc",
                "permissions": json.dumps(opted_in),
                "role_permissions": None,
                "remindSetBy": None,
                "setByName": None,
            },
            {
                "email": "b@x.com",
                "fullName": "John Roe",
                "hash": "def",
                "permissions": "{}",
                "role_permissions": None,
                "remindSetBy": None,
                "setByName": None,
            },
        ]
        with patch("utils.database.utils.google.send_gmail") as send:
            _send_admin_review_reminder_emails(rows)

        send.assert_called_once()
        assert send.call_args.kwargs["to_addr"] == "a@x.com"
        assert "tab=admin-review" in send.call_args.kwargs["message_text"]

    def test_names_the_setter_when_it_is_someone_else(self):
        row = {
            "email": "a@x.com",
            "fullName": "Jane Doe",
            "hash": "abc",
            "permissions": json.dumps(
                {"clients:admin:review:email-notifications": True}
            ),
            "role_permissions": None,
            "remindSetBy": "boss@x.com",
            "setByName": "Pat Boss",
        }
        with patch("utils.database.utils.google.send_gmail") as send:
            _send_admin_review_reminder_emails([row])
            _send_admin_review_reminder_emails([{**row, "remindSetBy": "a@x.com"}])

        first, second = (c.kwargs["message_text"] for c in send.call_args_list)
        assert first.startswith("Pat Boss set a reminder")
        assert second.startswith("Your reminder")


@pytest.mark.parametrize(
    ("color", "ticked", "expected"),
    [
        (None, False, (False, False)),
        (None, True, (True, False)),
        ("red", False, (True, False)),
        ("green", True, (True, True)),
        ("green", False, (True, True)),
    ],
)
def test_second_review_from_cell(color, ticked, expected):
    assert second_review_from_cell(color, ticked=ticked) == expected
