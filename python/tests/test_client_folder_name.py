"""Tests for the Drive folder names given to clients with an upcoming appointment."""

from datetime import datetime
from unittest.mock import patch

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
