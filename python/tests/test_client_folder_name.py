"""Tests for the Drive folder names given to clients with an upcoming appointment."""

from datetime import datetime

import pytest

from utils.appointments import build_client_folder_name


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
