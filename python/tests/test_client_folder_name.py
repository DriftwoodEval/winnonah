"""Tests for how client Drive folders are named, filed, and put back."""

from contextlib import nullcontext
from datetime import datetime
from unittest.mock import Mock, patch

import pytest

from utils.appointments import (
    build_client_folder_name,
    folder_name_has_date,
    move_client_folders_for_upcoming_appointments,
)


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
    current_name, new_name
):
    row = {
        "needs_move": 0,
        "appointment_id": "appt-1",
        "filed_appointment_id": "appt-1",
        "client_id": 12345,
        "client_name": "Jane Doe",
        "client_drive_id": "folder-id",
        "evaluator_name": "Sam Smith",
        "appointment_start_time": datetime(2027, 3, 10, 15),
        "da_eval": "EVAL",
        "asd_adhd": None,
        "writes_own_reports": 0,
    }
    with (
        patch(
            "utils.appointments.get_upcoming_appointments_for_client_folders",
            return_value=[row],
        ),
        patch(
            "utils.appointments.get_client_folders_for_cancelled_appointments",
            return_value=[],
        ),
        patch(
            "utils.appointments.get_drive_names",
            return_value={"folder-id": current_name},
        ),
        patch("utils.appointments.rename_drive_folder") as rename,
        patch("utils.appointments.move_drive_folder") as move,
    ):
        move_client_folders_for_upcoming_appointments()

    move.assert_not_called()
    if new_name is None:
        rename.assert_not_called()
    else:
        rename.assert_called_once_with("folder-id", new_name)


@pytest.fixture
def filing(monkeypatch):
    """Mocks of everything the folder job reads from and writes to."""
    mocks = Mock()
    mocks.get_upcoming_appointments_for_client_folders.return_value = []
    mocks.get_client_folders_for_cancelled_appointments.return_value = []
    mocks.get_drive_names.return_value = {}
    mocks.track_task.return_value = nullcontext(Mock())
    for name in (
        "get_upcoming_appointments_for_client_folders",
        "get_client_folders_for_cancelled_appointments",
        "get_drive_names",
        "get_drive_folder_location",
        "move_drive_folder",
        "rename_drive_folder",
        "set_client_drive_folder_appointment",
        "set_client_drive_folder_evaluator",
        "clear_client_drive_folder_filing",
        "send_gmail",
        "track_task",
    ):
        monkeypatch.setattr(f"utils.appointments.{name}", getattr(mocks, name))
    monkeypatch.setenv("ERROR_EMAILS", "errors@example.com")
    return mocks


@pytest.mark.parametrize(
    ("origin", "current_parent", "moved_to", "emails_staff"),
    [
        ("origin", "evaluator", "origin", False),
        # Staff moved it somewhere else by hand, so it stays there.
        ("origin", "elsewhere", None, False),
        # It was already in the evaluator's folder before the appointment.
        ("evaluator", "evaluator", None, False),
        # Filed before origins were recorded.
        (None, "evaluator", None, True),
    ],
)
def test_cancelled_appointment_puts_the_folder_back(
    filing, origin, current_parent, moved_to, emails_staff
):
    filing.get_client_folders_for_cancelled_appointments.return_value = [
        {
            "client_id": 12345,
            "client_name": "Jane Doe",
            "client_drive_id": "folder-id",
            "origin_folder_id": origin,
            "placed_folder_id": "evaluator" if origin else None,
        }
    ]
    filing.get_drive_folder_location.return_value = (
        "20270114 Jane Doe [12345] MOVE TO 001",
        current_parent,
    )

    move_client_folders_for_upcoming_appointments()

    if moved_to:
        filing.move_drive_folder.assert_called_once_with("folder-id", moved_to)
    else:
        filing.move_drive_folder.assert_not_called()
    filing.rename_drive_folder.assert_called_once_with("folder-id", "Jane Doe [12345]")
    filing.clear_client_drive_folder_filing.assert_called_once_with(12345, moved_to)
    assert filing.send_gmail.called is emails_staff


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
        "appointment_start_time": datetime(2027, 1, 14, 15),
        "da_eval": "DA",
        "asd_adhd": None,
        "writes_own_reports": 1,
        "filed_appointment_id": None,
        "origin_folder_id": None,
        "placed_folder_id": None,
        "filed_appointment_took_place": 0,
        **overrides,
    }


FILED_FOR_OLD = {
    "filed_appointment_id": "old",
    "origin_folder_id": "origin",
    "placed_folder_id": "old-evaluator",
}


@pytest.mark.parametrize(
    ("overrides", "previous_parent", "expected_origin"),
    [
        ({}, "origin", "origin"),
        # The old appointment was cancelled and rebooked with another evaluator.
        (FILED_FOR_OLD, "old-evaluator", "origin"),
        # The old appointment happened, so its folder is where this one came from.
        (
            {**FILED_FOR_OLD, "filed_appointment_took_place": 1},
            "old-evaluator",
            "old-evaluator",
        ),
        # Staff moved it by hand after it was filed.
        (FILED_FOR_OLD, "elsewhere", "elsewhere"),
    ],
)
def test_moving_a_folder_records_where_it_came_from(
    filing, overrides, previous_parent, expected_origin
):
    filing.get_upcoming_appointments_for_client_folders.return_value = [
        upcoming_row(**overrides)
    ]
    filing.move_drive_folder.return_value = (True, "Jane Doe", previous_parent)

    move_client_folders_for_upcoming_appointments()

    filing.set_client_drive_folder_appointment.assert_called_once_with(
        12345, "new", expected_origin, "evaluator"
    )


@pytest.mark.parametrize(
    ("took_place", "expected_location"),
    [(0, ("origin", "old-evaluator")), (1, ("current", "current"))],
)
def test_new_appointment_with_the_same_evaluator_is_recorded(
    filing, took_place, expected_location
):
    filing.get_upcoming_appointments_for_client_folders.return_value = [
        upcoming_row(
            **FILED_FOR_OLD, needs_move=0, filed_appointment_took_place=took_place
        )
    ]
    filing.get_drive_folder_location.return_value = ("Jane Doe", "current")

    move_client_folders_for_upcoming_appointments()

    filing.move_drive_folder.assert_not_called()
    filing.set_client_drive_folder_appointment.assert_called_once_with(
        12345, "new", *expected_location
    )
