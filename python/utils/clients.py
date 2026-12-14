import os
import re
import string
from pathlib import Path
from typing import cast

import numpy as np
import pandas as pd
from loguru import logger
from pandas._libs.missing import NAType

import utils.spreadsheets
from utils.constants import TEST_NAMES_LOWER
from utils.misc import capitalize_name_with_exceptions
from utils.therapyappointment import download_csvs

# The demographic export is Latin-1 and writes "?" for any character outside it,
# which turns the curly apostrophe in names like O'Brien into "O?Brien".
_LOST_APOSTROPHE = re.compile(r"(?<=[^\W\d_])\?(?=[^\W\d_])")
# A nickname wrapped in curly double quotes: a "?" opening a word and a "?" closing it.
_LOST_QUOTES = re.compile(r"(?<!\S)\?(\S[^?]*?)\?(?!\S)")


def _restore_apostrophes(name: object) -> object:
    """Turns a "?" between two letters back into the curly apostrophe, and a
    "?nickname?" back into a curly-quoted nickname."""
    if not isinstance(name, str):
        return name
    name = _LOST_QUOTES.sub("\u201c\\1\u201d", name)
    return _LOST_APOSTROPHE.sub("\u2019", name)


def _normalize_names(df: pd.DataFrame) -> pd.DataFrame:
    """Normalizes client names intelligently, handling capitalization and suffixes."""
    logger.debug("Normalizing client names")

    for col in ["LASTNAME", "FIRSTNAME", "PREFERRED_NAME"]:
        if col in df.columns:
            df[col] = df[col].map(_restore_apostrophes)

    for col in ["LASTNAME", "FIRSTNAME"]:
        if col in df.columns:
            df[col] = df[col].apply(capitalize_name_with_exceptions)

    # Handle PREFERRED_NAME separately
    if "PREFERRED_NAME" in df.columns and "FIRSTNAME" in df.columns:
        # Cast to pandas' nullable string dtype: if every value in the column
        # is NaN, pandas infers a float dtype for it, and .str accessors
        # raise AttributeError on that. Casting up front keeps NaNs as NA
        # while making .str.upper() safe regardless of column contents.
        df["PREFERRED_NAME"] = df["PREFERRED_NAME"].astype("string")

        # Create a boolean mask to filter out rows where PREFERRED_NAME is NaN
        mask = df["PREFERRED_NAME"].notna()

        # Apply the function only to the rows that match the mask
        df.loc[mask, "PREFERRED_NAME"] = df.loc[mask, "PREFERRED_NAME"].apply(
            capitalize_name_with_exceptions,
        )

        # Nullify preferred name if it matches the first name, or first and last
        # name, ignoring case and punctuation: lossy "?" characters in the export
        # can make the same name differ by one character.
        preferred = df["PREFERRED_NAME"].fillna("").map(_normalize_for_match)
        first = df["FIRSTNAME"].map(_normalize_for_match)
        full = (df["FIRSTNAME"].astype(str) + " " + df["LASTNAME"].astype(str)).map(
            _normalize_for_match
        )
        df.loc[
            (preferred != "") & ((preferred == first) | (preferred == full)),
            "PREFERRED_NAME",
        ] = np.nan

    return df


def _remove_test_names(df: pd.DataFrame) -> pd.DataFrame:
    """Removes test names from a DataFrame."""
    logger.debug("Removing test names")
    return cast(
        pd.DataFrame,
        df[
            ~df.apply(
                lambda row: (
                    f"{row.FIRSTNAME} {row.LASTNAME}".lower() in TEST_NAMES_LOWER
                ),
                axis=1,
            )
        ],
    )


def _consolidate_by_id(clients: pd.DataFrame) -> pd.DataFrame:
    """Deduplicates client rows down to one per client.

    The insurance CSV has one row per policy per client. Separately, when
    several therapists' demographic exports are combined a client can appear
    once per therapist, and a client active with one therapist but discharged
    by another shows up as both "Active" and "Inactive". Such a client is still
    active, so sort the active rows first and keep the first row per client:
    a client is only treated as Inactive when every therapist's export says so.
    """
    logger.debug("Consolidating clients by ID")
    insurance_cols = [
        "POLICY_TYPE",
        "POLICY_STARTDATE",
        "POLICY_ENDDATE",
        "INSURANCE_COMPANYNAME",
        "POLICY_COMPANYNAME",
        "PRECERT_EXPIREDATE",
        "POLICY_PRIVATEPAY",
        "POLICY_INSURANCENUMBER",
    ]
    deduped = clients.drop(columns=insurance_cols, errors="ignore")
    if "STATUS" in deduped.columns:
        # Rank Active/other (0), then Inactive (1), then missing (2). A row with
        # no STATUS (e.g. an insurance row that didn't merge with its
        # demographic row) says nothing about activity, so it must not outrank a
        # real Inactive row.
        deduped = deduped.sort_values(
            "STATUS",
            key=lambda col: col.isna().astype(int) * 2 + col.eq("Inactive").astype(int),
            kind="stable",
        )
    return deduped.drop_duplicates(subset="CLIENT_ID", keep="first")


def _combine_address_info(clients: pd.DataFrame) -> pd.DataFrame:
    """Combines address information from a DataFrame of clients into a single column.

    Expects a DataFrame with columns for the client ID, address parts (USER_ADDRESS_ADDRESS1, USER_ADDRESS_ADDRESS2, USER_ADDRESS_ADDRESS3), city (USER_ADDRESS_CITY), state (USER_ADDRESS_STATE), and zip (USER_ADDRESS_ZIP).

    Returns a DataFrame with the same columns as the input, but with an additional column "ADDRESS" containing the combined address information.
    """

    def _combine_address(client) -> NAType | str:
        address_parts = []
        for a in [
            client.USER_ADDRESS_ADDRESS1,
            client.USER_ADDRESS_ADDRESS2,
            client.USER_ADDRESS_ADDRESS3,
        ]:
            if not pd.isna(a) and a != "" and a not in address_parts:
                address_parts.append(
                    string.capwords(str(a).strip().replace(",", "").replace('"', "")),
                )
        address = ", ".join(address_parts)

        city = (
            string.capwords(str(client.USER_ADDRESS_CITY).strip())
            if not pd.isna(client.USER_ADDRESS_CITY)
            else ""
        )
        state = (
            str(client.USER_ADDRESS_STATE).strip().upper()
            if not pd.isna(client.USER_ADDRESS_STATE)
            else ""
        )
        zip_code = (
            str(client.USER_ADDRESS_ZIP).strip().rstrip("-")
            if not pd.isna(client.USER_ADDRESS_ZIP)
            else ""
        )

        if address:
            address += ", "

        address += f"{city}, {state} {zip_code}"

        if not any(char.isalnum() for char in address):
            address = pd.NA

        return address

    logger.debug("Combining client address info")
    clients["ADDRESS"] = clients.apply(_combine_address, axis=1)

    return clients


def _remove_invalid_clients(clients_df: pd.DataFrame) -> pd.DataFrame:
    """Removes clients with invalid IDs."""
    logger.debug("Removing clients with invalid IDs")
    return cast(pd.DataFrame, clients_df[pd.notna(clients_df["CLIENT_ID"])])


def _normalize_for_match(s: str | float | None) -> str:
    if not s or pd.isna(s):
        return ""
    s = re.sub(r"[^a-zA-Z\s]", "", str(s))
    return re.sub(r"\s+", " ", s.strip().lower())


def _merge_referral_data(clients_df: pd.DataFrame) -> pd.DataFrame:
    """Merges referral source data using name match."""
    referral_path = Path("temp/input/client-referral-report.csv")
    if not referral_path.exists():
        logger.warning("Referral report not found, skipping referral data merge")
        clients_df["REFERRAL_SOURCE"] = None
        return clients_df
    referrals = utils.spreadsheets.open_local(referral_path)

    def normalize_name(raw_name: str) -> str:
        if not raw_name or pd.isna(raw_name):
            return ""

        phone_match = re.findall(r"\d", raw_name)
        phone_str = "".join(phone_match) if phone_match else ""

        name_part = re.split(r"\(|\d", raw_name)[0].strip().upper()

        if phone_str:
            return f"{name_part} ({phone_str})"
        return name_part

    referrals["CLEAN_SOURCE"] = referrals["Referral Name"].apply(normalize_name)
    referrals["_match_key"] = referrals["Client Name"].apply(_normalize_for_match)
    ref_lookup = dict(
        zip(referrals["_match_key"], referrals["CLEAN_SOURCE"], strict=False),
    )

    def find_source(row):
        last = _normalize_for_match(str(row.get("LASTNAME", "")))
        first = _normalize_for_match(str(row.get("FIRSTNAME", "")))
        pref = _normalize_for_match(str(row.get("PREFERRED_NAME", "")))

        legal_match = f"{first} {last}"
        if legal_match in ref_lookup:
            return ref_lookup[legal_match]

        if pref and pref != "nan":
            pref_match = f"{pref} {last}"
            return ref_lookup.get(pref_match)

        return None

    clients_df["REFERRAL_SOURCE"] = clients_df.apply(find_source, axis=1)

    return clients_df


def get_raw_insurance_data(should_download_csvs: bool | None = True) -> pd.DataFrame:
    """Returns the raw insurance CSV as a DataFrame without any consolidation."""
    if not os.getenv("DEV_TOGGLE") and should_download_csvs:
        download_csvs()
    # dtype=str keeps CSV text as-is so varchar columns diff cleanly against the
    # DB instead of pandas inferring float64 and false-positiving every sync.
    return utils.spreadsheets.open_local(
        Path("temp/input/clients-insurance.csv"), dtype=str
    )


def get_raw_contacts_data() -> pd.DataFrame:
    """Returns the client contacts CSV, which has one row per client contact."""
    return utils.spreadsheets.open_local(
        Path("temp/input/clients-contacts.csv"), dtype=str
    )


def get_clients(should_download_csvs: bool | None = True) -> pd.DataFrame:
    """Downloads CSVs from TherapyAppointment, cleans them, and returns a DataFrame of clients."""
    if not os.getenv("DEV_TOGGLE") and should_download_csvs:
        download_csvs()
    logger.debug("Getting clients from spreadsheets")
    insurance_df = utils.spreadsheets.open_local(
        Path("temp/input/clients-insurance.csv")
    )
    demo_df = utils.spreadsheets.open_local(Path("temp/input/clients-demographic.csv"))

    clients_df = demo_df.merge(insurance_df, "outer")
    clients_df = _merge_referral_data(clients_df)

    clients_df = _normalize_names(clients_df)
    if not os.getenv("DEV_TOGGLE"):
        clients_df = _remove_test_names(clients_df)
    clients_df = _consolidate_by_id(clients_df)
    clients_df = _remove_invalid_clients(clients_df)
    clients_df = _combine_address_info(clients_df)

    return clients_df  # noqa: RET504
