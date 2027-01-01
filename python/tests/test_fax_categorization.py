from contextlib import contextmanager
from unittest.mock import MagicMock, patch

import pytest

from cron.fax_categorization import (
    MAX_READ_ATTEMPTS,
    _already_seen_drive_file_ids,
    _extract_and_categorize,
    _load_read_attempts,
    _match_clients,
    _process_fax,
    _queue_dds_requests,
    _reprocess_fax,
    process_faxes,
)
from utils.document_categorizer import ModelLoadError, VisionOcrError


def _client(client_id, tokens):
    return {"id": client_id, "tokens": tokens}


class TestMatchClients:
    def test_exact_name_match_gets_full_confidence(self):
        client_lookup = [_client(1, {"john", "smith"})]
        matched = _match_clients(["John Smith"], client_lookup)
        assert matched == {1: ("John Smith", 1.0)}

    def test_typo_in_name_still_matches_with_lower_confidence(self):
        client_lookup = [_client(1, {"jonathan", "smith"})]
        matched = _match_clients(["Jonathon Smith"], client_lookup)
        assert 1 in matched
        assert matched[1][1] < 1.0

    def test_unrelated_name_does_not_match(self):
        client_lookup = [_client(1, {"john", "smith"})]
        matched = _match_clients(["Alice Jones"], client_lookup)
        assert matched == {}

    def test_no_extracted_names_returns_empty(self):
        client_lookup = [_client(1, {"john", "smith"})]
        assert _match_clients([], client_lookup) == {}

    def test_keeps_best_match_across_multiple_names_for_same_client(self):
        client_lookup = [_client(1, {"john", "smith"})]
        matched = _match_clients(["Jonh Smith", "John Smith"], client_lookup)
        assert matched[1] == ("John Smith", 1.0)

    def test_exact_match_drops_low_confidence_matches(self):
        client_lookup = [
            _client(1, {"john", "smith"}),
            _client(2, {"jon", "smithe"}),
        ]
        matched = _match_clients(["John Smith"], client_lookup)
        assert matched == {1: ("John Smith", 1.0)}

    def test_matches_multiple_distinct_clients(self):
        client_lookup = [
            _client(1, {"john", "smith"}),
            _client(2, {"alice", "jones"}),
        ]
        matched = _match_clients(["John Smith", "Alice Jones"], client_lookup)
        assert set(matched.keys()) == {1, 2}


class TestAlreadySeenDriveFileIds:
    def test_returns_set_of_seen_ids(self):
        cursor = MagicMock()
        cursor.fetchall.return_value = [
            {"driveFileId": "abc"},
            {"driveFileId": "def"},
        ]
        cursor.__enter__.return_value = cursor
        conn = MagicMock()
        conn.cursor.return_value = cursor
        conn.__enter__.return_value = conn
        with patch("cron.fax_categorization.db_session", return_value=conn):
            result = _already_seen_drive_file_ids()
        assert result == {"abc", "def"}

    def test_returns_empty_set_when_no_rows(self):
        cursor = MagicMock()
        cursor.fetchall.return_value = []
        cursor.__enter__.return_value = cursor
        conn = MagicMock()
        conn.cursor.return_value = cursor
        conn.__enter__.return_value = conn
        with patch("cron.fax_categorization.db_session", return_value=conn):
            result = _already_seen_drive_file_ids()
        assert result == set()


class TestProcessFaxes:
    def test_returns_early_when_folder_id_not_set(self, monkeypatch):
        monkeypatch.delenv("FAX_CATEGORIZATION_FOLDER_ID", raising=False)
        with patch("cron.fax_categorization.track_task") as mock_track:
            process_faxes()
        mock_track.assert_not_called()

    def test_skips_when_another_run_holds_the_lock(self, monkeypatch):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        track_cm = MagicMock()
        track_cm.__enter__.return_value = None
        track_cm.__exit__.return_value = False
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder") as mock_list,
        ):
            process_faxes()
        mock_list.assert_not_called()

    def test_returns_when_no_new_or_reprocess_faxes(self, monkeypatch):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        task = MagicMock()
        track_cm = MagicMock()
        track_cm.__enter__.return_value = task
        track_cm.__exit__.return_value = False
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder", return_value=[]),
            patch(
                "cron.fax_categorization._already_seen_drive_file_ids",
                return_value=set(),
            ),
            patch(
                "cron.fax_categorization._reprocess_requested_faxes", return_value=[]
            ),
            patch("cron.fax_categorization.build_client_lookup") as mock_lookup,
        ):
            process_faxes()
        mock_lookup.assert_not_called()

    def test_returns_when_all_files_already_seen_and_none_reprocessing(
        self, monkeypatch
    ):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        task = MagicMock()
        track_cm = MagicMock()
        track_cm.__enter__.return_value = task
        track_cm.__exit__.return_value = False
        files = [{"id": "file-1", "name": "fax.pdf"}]
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder", return_value=files),
            patch(
                "cron.fax_categorization._already_seen_drive_file_ids",
                return_value={"file-1"},
            ),
            patch(
                "cron.fax_categorization._reprocess_requested_faxes", return_value=[]
            ),
            patch("cron.fax_categorization.build_client_lookup") as mock_lookup,
        ):
            process_faxes()
        mock_lookup.assert_not_called()

    def test_raises_when_llm_fails_to_load(self, monkeypatch):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        task = MagicMock()
        track_cm = MagicMock()
        track_cm.__enter__.return_value = task
        track_cm.__exit__.return_value = False
        files = [
            {"id": "file-1", "name": "fax1.pdf"},
            {"id": "file-2", "name": "fax2.pdf"},
        ]
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder", return_value=files),
            patch(
                "cron.fax_categorization._already_seen_drive_file_ids",
                return_value=set(),
            ),
            patch(
                "cron.fax_categorization._reprocess_requested_faxes", return_value=[]
            ),
            patch("cron.fax_categorization.build_client_lookup", return_value=[]),
            patch("cron.fax_categorization.get_all_clients", return_value=[]),
            patch("cron.fax_categorization.limit_cpu_usage"),
            patch(
                "cron.fax_categorization._process_fax",
                side_effect=ModelLoadError("Could not load LLM"),
            ) as mock_process,
        ):
            try:
                process_faxes()
                raised = False
            except RuntimeError:
                raised = True
        assert raised
        # The run stops at the first fax instead of reading the rest in vain.
        mock_process.assert_called_once()

    def test_processes_each_new_file_and_continues_after_a_failure(self, monkeypatch):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        task = MagicMock()
        track_cm = MagicMock()
        track_cm.__enter__.return_value = task
        track_cm.__exit__.return_value = False
        files = [
            {"id": "file-1", "name": "fax1.pdf"},
            {"id": "file-2", "name": "fax2.pdf"},
        ]
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder", return_value=files),
            patch(
                "cron.fax_categorization._already_seen_drive_file_ids",
                return_value=set(),
            ),
            patch(
                "cron.fax_categorization._reprocess_requested_faxes", return_value=[]
            ),
            patch("cron.fax_categorization.build_client_lookup", return_value=[]),
            patch("cron.fax_categorization.get_all_clients", return_value=[]),
            patch("cron.fax_categorization.limit_cpu_usage"),
            patch(
                "cron.fax_categorization._process_fax",
                side_effect=[Exception("boom"), None],
            ) as mock_process,
        ):
            process_faxes()
        assert mock_process.call_count == 2

    def test_reprocesses_requested_faxes_and_continues_after_a_failure(
        self, monkeypatch
    ):
        monkeypatch.setenv("FAX_CATEGORIZATION_FOLDER_ID", "folder-1")
        task = MagicMock()
        track_cm = MagicMock()
        track_cm.__enter__.return_value = task
        track_cm.__exit__.return_value = False
        reprocess_faxes = [
            {"id": 1, "driveFileId": "file-1", "fileName": "fax1.pdf"},
            {"id": 2, "driveFileId": "file-2", "fileName": "fax2.pdf"},
        ]
        with (
            patch("cron.fax_categorization.track_task", return_value=track_cm),
            patch("cron.fax_categorization.list_files_in_folder", return_value=[]),
            patch(
                "cron.fax_categorization._already_seen_drive_file_ids",
                return_value=set(),
            ),
            patch(
                "cron.fax_categorization._reprocess_requested_faxes",
                return_value=reprocess_faxes,
            ),
            patch("cron.fax_categorization.build_client_lookup", return_value=[]),
            patch("cron.fax_categorization.get_all_clients", return_value=[]),
            patch("cron.fax_categorization.limit_cpu_usage"),
            patch(
                "cron.fax_categorization._reprocess_fax",
                side_effect=[Exception("boom"), None],
            ) as mock_reprocess,
        ):
            process_faxes()
        assert mock_reprocess.call_count == 2


class TestExtractAndCategorize:
    def test_models_are_never_loaded_together(self):
        events = []

        @contextmanager
        def fake_loaded_model(_threads):
            events.append("load text model")
            yield MagicMock()
            events.append("free text model")

        def fake_extract(*_args, **_kwargs):
            events.append("read pages")
            return "some text", [], None

        with (
            patch("cron.fax_categorization.get_file_as_bytes", return_value=b""),
            patch("cron.fax_categorization.extract_text", side_effect=fake_extract),
            patch(
                "cron.fax_categorization.unload_vision_model",
                side_effect=lambda: events.append("unload vision model"),
            ),
            patch("cron.fax_categorization.loaded_model", fake_loaded_model),
            patch(
                "cron.fax_categorization.categorize_document",
                return_value=("Referral", [], 0.5),
            ),
        ):
            _extract_and_categorize(
                {"id": "f", "name": "fax.pdf"}, 2, allow_unread_pages=False
            )
        assert events == [
            "read pages",
            "unload vision model",
            "load text model",
            "free text model",
        ]


UNREAD_FILE = {"id": "file-1", "name": "fax.pdf"}
UNREAD_FAX = {"id": 7, "driveFileId": "file-1", "fileName": "fax.pdf"}


class TestUnreadPages:
    @pytest.fixture(autouse=True)
    def _attempts_file(self, tmp_path, monkeypatch):
        monkeypatch.setattr(
            "cron.fax_categorization.READ_ATTEMPTS_FILE",
            tmp_path / "cache" / "attempts.json",
        )

    @pytest.fixture
    def db(self):
        with patch("cron.fax_categorization.db_session") as mock_db:
            yield mock_db

    def test_new_fax_is_retried_then_recorded_with_a_blank_page(self, db):
        calls = []

        def fake_extract(_file, _threads, *, allow_unread_pages):
            calls.append(allow_unread_pages)
            if not allow_unread_pages:
                raise VisionOcrError("killed")
            return "", "Unsure", [], 0.0

        with (
            patch("cron.fax_categorization._extract_and_categorize", fake_extract),
            patch("cron.fax_categorization.record_audit_log"),
        ):
            for _ in range(MAX_READ_ATTEMPTS - 1):
                _process_fax(UNREAD_FILE, 2, [])
            db.assert_not_called()
            _process_fax(UNREAD_FILE, 2, [])

        assert calls == [False] * (MAX_READ_ATTEMPTS - 1) + [True]
        db.assert_called_once()
        assert _load_read_attempts() == {}

    def test_rerun_keeps_the_earlier_result_after_the_last_attempt(self, db):
        with (
            patch("cron.fax_categorization.get_file_by_id", return_value=UNREAD_FILE),
            patch(
                "cron.fax_categorization._extract_and_categorize",
                side_effect=VisionOcrError("killed"),
            ),
        ):
            for _ in range(MAX_READ_ATTEMPTS - 1):
                _reprocess_fax(UNREAD_FAX, 2, [])
            db.assert_not_called()
            _reprocess_fax(UNREAD_FAX, 2, [])

        cursor = db.return_value.__enter__.return_value.cursor.return_value.__enter__
        cursor.return_value.execute.assert_called_once()
        sql, params = cursor.return_value.execute.call_args.args
        assert "reprocessRequestedAt = NULL" in sql
        assert "llmCategory" not in sql
        assert params == (7,)
        assert _load_read_attempts() == {}


class TestQueueDdsRequests:
    def _cursor(self, clients):
        cursor = MagicMock()
        cursor.fetchall.return_value = clients
        return cursor

    def test_preselects_latest_evaluation_for_client_with_folder(self):
        cursor = self._cursor([{"id": 1, "driveId": "folder1"}])
        with patch(
            "cron.fax_categorization.find_psych_eval",
            return_value={"id": "f1", "name": "Eval.pdf"},
        ):
            _queue_dds_requests(cursor, 9, [1])
        assert cursor.execute.call_args.args[1] == (9, 1, "f1", "Eval.pdf")

    def test_unmatched_fax_gets_one_row_with_no_client(self):
        cursor = self._cursor([])
        _queue_dds_requests(cursor, 9, [])
        assert cursor.execute.call_args.args[1] == (9,)
        assert "clientId" not in cursor.execute.call_args.args[0]

    def test_leaves_selection_empty_when_no_evaluation_found(self):
        cursor = self._cursor([{"id": 1, "driveId": "N/A"}])
        _queue_dds_requests(cursor, 9, [1])
        assert cursor.execute.call_args.args[1] == (9, 1, None, None)
