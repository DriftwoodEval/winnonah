from unittest.mock import MagicMock, patch

import pymysql
import pytest

from utils.database import _ConnectionPool


def make_pool(size: int = 2):
    conns = []

    def connect():
        conn = MagicMock()
        conns.append(conn)
        return conn

    patcher = patch("utils.database._connect", side_effect=connect)
    patcher.start()
    return _ConnectionPool(size), conns, patcher


def test_close_returns_connection_for_reuse():
    pool, conns, patcher = make_pool()
    try:
        first = pool.get()
        first.close()
        second = pool.get()

        assert len(conns) == 1
        conns[0].rollback.assert_called_once()
        conns[0].ping.assert_called_once_with(reconnect=True)
        second.close()
    finally:
        patcher.stop()


def test_context_manager_returns_connection_and_double_close_is_safe():
    pool, conns, patcher = make_pool()
    try:
        with pool.get() as conn:
            conn.cursor()
        conn.close()

        conns[0].cursor.assert_called_once()
        conns[0].rollback.assert_called_once()
        with pytest.raises(pymysql.err.InterfaceError):
            conn.cursor()
    finally:
        patcher.stop()


def test_failed_rollback_discards_connection():
    pool, conns, patcher = make_pool()
    try:
        conn = pool.get()
        conns[0].rollback.side_effect = pymysql.err.OperationalError("gone")
        conn.close()
        pool.get().close()

        conns[0].close.assert_called_once()
        assert len(conns) == 2
    finally:
        patcher.stop()


def test_exhausted_pool_times_out():
    pool, _, patcher = make_pool(size=1)
    try:
        held = pool.get()
        with (
            patch("utils.database.POOL_WAIT_SECONDS", 0.01),
            pytest.raises(TimeoutError),
        ):
            pool.get()
        held.close()
    finally:
        patcher.stop()
