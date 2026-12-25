"""Tests for how client Drive folders are named, filed, and put back."""

from contextlib import nullcontext
from datetime import datetime
from unittest.mock import Mock

import pytest

from utils.appointments import (
    build_client_folder_name,
    folder_name_has_date,
    move_client_folders_for_upcoming_appointments,
)
from utils.google import DriveFolder, FolderFiling, file_drive_folder, get_drive_folder


@pytest.mark.parametrize(
    "current_name",
    [
        "Jane Doe [12345]",
        "0114 Jane Doe [12345] MOVE TO 000",
        "20261201 Jane Doe [12345] MOVE TO 001",
        "20270114 Jane Doe [12345] MOVE TO 001",
    ],
)
def test_replaces_any_existing_date_and_tags(current_name):
    name = build_client_folder_name(
        current_name, datetime(2027, 1, 14, 15), "EVAL", None, "Sam Smith", False
    )
    assert name == "20270114 Jane Doe [12345] MOVE TO 001"


def test_uses_the_business_local_date():
    # 01:00 UTC on Jan 1 is the evening of Dec 31 in New York.
    name = build_client_folder_name(
        "Jane Doe [12345]", datetime(2027, 1, 1, 1), "EVAL", None, "Sam Smith", True
    )
    assert name == "20261231 Jane Doe [12345]"


@pytest.mark.parametrize(
    ("current_name", "expected"),
    [
        ("20270310 Jane Doe [12345]", True),
        ("0310 Jane Doe [12345]", True),
        ("20260310 Jane Doe [12345]", False),
        ("0114 Jane Doe [12345]", False),
        ("Jane Doe [12345]", False),
    ],
)
def test_folder_name_has_date(current_name, expected):
    assert folder_name_has_date(current_name, datetime(2027, 3, 10, 15)) is expected


@pytest.fixture
def job(monkeypatch):
    """Mocks of everything the folder job reads from and writes to."""
    mocks = Mock()
    mocks.get_upcoming_appointments_for_client_folders.return_value = []
    mocks.get_cancelled_appointments_for_client_folders.return_value = []
    mocks.track_task.return_value = nullcontext(Mock())
    for name in (
        "get_upcoming_appointments_for_client_folders",
        "get_cancelled_appointments_for_client_folders",
        "appointment_took_place",
        "get_drive_folder",
        "get_drive_folders",
        "file_drive_folder",
        "rename_drive_folder",
        "set_client_drive_folder_evaluator",
        "clear_client_drive_folder_evaluator",
        "send_gmail",
        "track_task",
    ):
        monkeypatch.setattr(f"utils.appointments.{name}", getattr(mocks, name))
    monkeypatch.setenv("ERROR_EMAILS", "errors@example.com")
    return mocks


def upcoming_row(**overrides):
    return {
        "needs_move": 1,
        "appointment_id": "new",
        "client_id": 12345,
        "client_name": "Jane Doe",
        "client_first_name": "Jane",
        "client_drive_id": "folder-id",
        "evaluator_npi": 1,
        "evaluator_name": "Sam Smith",
        "evaluator_drive_folder_id": "evaluator",
        "evaluator_eval_drive_folder_id": None,
        "target_is_eval": 0,
        "appointment_start_time": datetime(2027, 3, 10, 15),
        "da_eval": "EVAL",
        "asd_adhd": None,
        "writes_own_reports": 0,
        **overrides,
    }


@pytest.mark.parametrize(
    ("current_name", "new_name"),
    [
        # A DA folder whose client now has an EVAL with the same evaluator.
        (
            "20270114 Jane Doe [12345] MOVE TO 000",
            "20270310 Jane Doe [12345] MOVE TO 001",
        ),
        # The date is right, so a tag staff removed is not added back.
        ("20270310 Jane Doe [12345]", None),
    ],
)
def test_folder_that_stays_put_is_renamed_only_when_its_date_is_outdated(
    job, current_name, new_name
):
    job.get_upcoming_appointments_for_client_folders.return_value = [
        upcoming_row(needs_move=0)
    ]
    job.get_drive_folders.return_value = {
        "folder-id": DriveFolder("folder-id", current_name, "evaluator", None)
    }

    move_client_folders_for_upcoming_appointments()

    job.file_drive_folder.assert_not_called()
    if new_name is None:
        job.rename_drive_folder.assert_not_called()
    else:
        job.rename_drive_folder.assert_called_once_with("folder-id", new_name)


FILED_FOR_OLD = FolderFiling("old", "origin", "old-evaluator")


@pytest.mark.parametrize(
    ("filing", "took_place", "parent", "expected_origin"),
    [
        (None, False, "origin", "origin"),
        # The old appointment was cancelled and rebooked with another evaluator.
        (FILED_FOR_OLD, False, "old-evaluator", "origin"),
        # The old appointment happened, so its folder is where this one came from.
        (FILED_FOR_OLD, True, "old-evaluator", "old-evaluator"),
        # Staff moved it by hand after it was filed.
        (FILED_FOR_OLD, False, "elsewhere", "elsewhere"),
    ],
)
def test_moving_a_folder_records_where_it_came_from(
    job, filing, took_place, parent, expected_origin
):
    job.get_upcoming_appointments_for_client_folders.return_value = [upcoming_row()]
    job.appointment_took_place.return_value = took_place
    folder = DriveFolder("folder-id", "Jane Doe", parent, filing)
    job.get_drive_folder.return_value = folder

    move_client_folders_for_upcoming_appointments()

    job.file_drive_folder.assert_called_once_with(
        folder,
        "20270310 Jane Doe MOVE TO 001",
        "evaluator",
        FolderFiling("new", expected_origin, "evaluator"),
    )
    job.set_client_drive_folder_evaluator.assert_called_once_with(12345, 1, False)


@pytest.mark.parametrize(
    ("took_place", "expected_origin"), [(False, "origin"), (True, "old-evaluator")]
)
def test_new_appointment_with_the_same_evaluator_is_recorded(
    job, took_place, expected_origin
):
    job.get_upcoming_appointments_for_client_folders.return_value = [
        upcoming_row(needs_move=0)
    ]
    job.appointment_took_place.return_value = took_place
    folder = DriveFolder(
        "folder-id", "20270310 Jane Doe", "old-evaluator", FILED_FOR_OLD
    )
    job.get_drive_folders.return_value = {"folder-id": folder}

    move_client_folders_for_upcoming_appointments()

    job.file_drive_folder.assert_called_once_with(
        folder,
        "20270310 Jane Doe",
        "old-evaluator",
        FolderFiling("new", expected_origin, "old-evaluator"),
    )


CANCELLED_ROW = {
    "client_id": 12345,
    "client_name": "Jane Doe",
    "client_drive_id": "folder-id",
    "appointment_id": "cancelled",
    "appointment_start_time": datetime(2027, 1, 14, 15),
}


@pytest.mark.parametrize(
    ("filing", "parent", "moved_to", "emails_staff"),
    [
        (
            FolderFiling("cancelled", "origin", "evaluator"),
            "evaluator",
            "origin",
            False,
        ),
        # Staff moved it somewhere else by hand, so it stays there.
        (FolderFiling("cancelled", "origin", "evaluator"), "elsewhere", None, False),
        # It was already in the evaluator's folder before the appointment.
        (FolderFiling("cancelled", "evaluator", "evaluator"), "evaluator", None, False),
        # No filing record, but the name has the cancelled appointment's date.
        (None, "evaluator", None, True),
    ],
)
def test_cancelled_appointment_puts_the_folder_back(
    job, filing, parent, moved_to, emails_staff
):
    job.get_cancelled_appointments_for_client_folders.return_value = [CANCELLED_ROW]
    folder = DriveFolder(
        "folder-id", "20270114 Jane Doe [12345] MOVE TO 001", parent, filing
    )
    job.get_drive_folders.return_value = {"folder-id": folder}

    move_client_folders_for_upcoming_appointments()

    job.file_drive_folder.assert_called_once_with(
        folder, "Jane Doe [12345]", moved_to, filing=None
    )
    job.clear_client_drive_folder_evaluator.assert_called_once_with(12345, moved_to)
    assert job.send_gmail.called is emails_staff


@pytest.mark.parametrize(
    ("name", "filing"),
    [
        ("20270114 Jane Doe", FolderFiling("completed", "origin", "evaluator")),
        ("20261201 Jane Doe", None),
        ("Jane Doe", None),
    ],
)
def test_folder_filed_for_another_appointment_is_left_alone(job, name, filing):
    job.get_cancelled_appointments_for_client_folders.return_value = [CANCELLED_ROW]
    job.get_drive_folders.return_value = {
        "folder-id": DriveFolder("folder-id", name, "evaluator", filing)
    }

    move_client_folders_for_upcoming_appointments()

    job.file_drive_folder.assert_not_called()
    job.clear_client_drive_folder_evaluator.assert_not_called()


@pytest.fixture
def drive_files(monkeypatch):
    service = Mock()
    monkeypatch.setattr("utils.google.get_drive_service", lambda: service)
    return service.files.return_value


@pytest.mark.parametrize(
    ("parent_id", "filing", "move_params"),
    [
        (
            "evaluator",
            FolderFiling("appt", "origin", "evaluator"),
            {"addParents": "evaluator", "removeParents": "origin"},
        ),
        ("origin", FolderFiling("appt", "origin", "origin"), {}),
        (None, None, {}),
    ],
)
def test_file_drive_folder_writes_everything_in_one_request(
    drive_files, parent_id, filing, move_params
):
    folder = DriveFolder("folder-id", "Jane Doe", "origin", None)

    file_drive_folder(folder, "New Name", parent_id, filing)

    values = filing or (None, None, None)
    drive_files.update.assert_called_once_with(
        fileId="folder-id",
        body={
            "name": "New Name",
            "appProperties": dict(
                zip(
                    ("filedAppointmentId", "filedOriginId", "filedPlacedId"),
                    values,
                    strict=True,
                )
            ),
        },
        fields="id",
        **move_params,
    )


@pytest.mark.parametrize(
    ("properties", "expected"),
    [
        ({}, None),
        (
            {
                "appProperties": {
                    "filedAppointmentId": "appt",
                    "filedOriginId": "origin",
                    "filedPlacedId": "evaluator",
                }
            },
            FolderFiling("appt", "origin", "evaluator"),
        ),
    ],
)
def test_get_drive_folder_reads_the_filing_record(drive_files, properties, expected):
    drive_files.get.return_value.execute.return_value = {
        "name": "Jane Doe",
        "parents": ["evaluator"],
        **properties,
    }
    assert get_drive_folder("folder-id") == DriveFolder(
        "folder-id", "Jane Doe", "evaluator", expected
    )
