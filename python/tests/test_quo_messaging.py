import asyncio
from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

import pytest
import requests

from api import appointment_reminders, greeter_proxy


def _quo(send_result=None, messages=None):
    quo = MagicMock()
    quo.send_text.return_value = send_result
    quo.get_messages.return_value = messages or []
    return quo


class TestReminderSendSms:
    def test_sends_and_marks_the_thread_done(self):
        quo = _quo(send_result={"id": "msg1"})
        with patch.object(appointment_reminders, "get_quo_client", return_value=quo):
            message_id = asyncio.run(
                appointment_reminders.send_sms("+18435551234", "See you soon")
            )

        assert message_id == "msg1"
        quo.send_text.assert_called_once_with(
            "See you soon", "+18435551234", mark_done=True, allow_on_holiday=False
        )

    def test_replies_are_allowed_on_holidays(self):
        quo = _quo(send_result={"id": "msg1"})
        with patch.object(appointment_reminders, "get_quo_client", return_value=quo):
            asyncio.run(
                appointment_reminders.send_sms("+18435551234", "Thanks", is_reply=True)
            )
        assert quo.send_text.call_args.kwargs["allow_on_holiday"] is True

    def test_returns_none_when_quo_returns_no_data(self):
        quo = _quo(send_result=None)
        with patch.object(appointment_reminders, "get_quo_client", return_value=quo):
            assert asyncio.run(appointment_reminders.send_sms("+1843", "Hi")) is None

    def test_reraises_http_errors(self):
        quo = _quo()
        response = requests.Response()
        response.status_code = 400
        quo.send_text.side_effect = requests.HTTPError(response=response)
        with (
            patch.object(appointment_reminders, "get_quo_client", return_value=quo),
            pytest.raises(requests.HTTPError),
        ):
            asyncio.run(appointment_reminders.send_sms("+18435551234", "Hi"))


class TestShouldHandleReply:
    @staticmethod
    def _handle(quo, phone="8435551234"):
        with patch.object(appointment_reminders, "get_quo_client", return_value=quo):
            return asyncio.run(
                appointment_reminders.should_handle_reply(
                    "msg1", datetime(2026, 1, 15, 14, 0), phone, MagicMock()
                )
            )

    def test_looks_up_messages_since_the_reminder_in_utc(self):
        quo = _quo()
        assert self._handle(quo) is True
        quo.get_messages.assert_called_once_with(
            "8435551234", datetime(2026, 1, 15, 14, 0, tzinfo=UTC)
        )

    def test_no_messages_allows_handling(self):
        assert self._handle(_quo(messages=[])) is True

    def test_an_incoming_reply_since_the_reminder_blocks_handling(self):
        reply = {"id": "msg2", "direction": "incoming"}
        quo = _quo(messages=[(reply, datetime(2026, 1, 15, 15, tzinfo=UTC))])
        assert self._handle(quo) is False

    def test_the_reminder_itself_is_ignored(self):
        own = {"id": "msg1", "direction": "incoming"}
        quo = _quo(messages=[(own, datetime(2026, 1, 15, 14, tzinfo=UTC))])
        assert self._handle(quo) is True


class TestHolidays:
    def test_reminder_cycle_stops_before_touching_the_database(self):
        connection = MagicMock()
        with patch.object(
            appointment_reminders,
            "current_no_text_holiday",
            return_value="Christmas Day",
        ):
            asyncio.run(appointment_reminders.process_reminders(connection=connection))
        connection.cursor.assert_not_called()

    @pytest.mark.parametrize(
        ("is_confirmed_follow_up", "start_day", "expected_sends"),
        [
            (True, 27, 0),  # "tomorrow" came due on Thanksgiving, now it is today
            (True, 28, 1),  # "tomorrow" is still true
            (False, 27, 1),  # other reminders are still useful late
        ],
    )
    def test_day_after_holiday_skips_outdated_reminders(
        self, is_confirmed_follow_up, start_day, expected_sends
    ):
        template = {
            "id": 1,
            "name": "Day before",
            "sendOffsetHours": 24,
            "triggerDaEval": "EVAL",
            "isConfirmedFollowUp": is_confirmed_follow_up,
            "messageTemplate": "Your appointment is TOMORROW",
        }
        appointment = {
            "id": "a1",
            "clientId": 1,
            "daEval": "EVAL",
            "phoneNumber": "8435551234",
            "startTime": datetime(2026, 11, start_day, 14, 0),
        }
        connection = MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [[template], [appointment]]
        cursor.fetchone.return_value = {"count": 0}
        morning = datetime(2026, 11, 27, 8, 0)
        with (
            patch.object(
                appointment_reminders, "current_no_text_holiday", return_value=None
            ),
            patch.object(
                appointment_reminders, "is_within_quiet_window", return_value=False
            ),
            patch.object(appointment_reminders, "now_business", return_value=morning),
            patch.object(appointment_reminders, "track_task"),
            patch.object(
                appointment_reminders, "send_sms", return_value="msg1"
            ) as send_sms,
        ):
            asyncio.run(appointment_reminders.process_reminders(connection=connection))
        assert send_sms.call_count == expected_sends

    def test_confirmation_reply_is_sent_as_a_reply(self):
        context = {
            "appointment_id": "a1",
            "clientId": 1,
            "fullName": "Test Client",
            "startTime": datetime(2026, 12, 28, 14, 0),
            "confirmationReply": "Thanks!",
            "lastReminderSentAt": datetime(2026, 12, 24, 14, 0),
            "calendarEventId": None,
        }
        connection = MagicMock()
        cursor = connection.cursor.return_value.__enter__.return_value
        # The appointment, then no earlier reply on record.
        cursor.fetchone.side_effect = [context, None]
        with (
            patch.object(
                appointment_reminders, "should_handle_reply", return_value=True
            ),
            patch.object(appointment_reminders, "send_sms") as send_sms,
        ):
            asyncio.run(
                appointment_reminders.handle_incoming_reply(
                    "+18435551234", "yes", "msg2", None, connection=connection
                )
            )
        send_sms.assert_called_once_with("+18435551234", "Thanks!", is_reply=True)
        queries = [call.args[0] for call in cursor.execute.call_args_list]
        assert any("INSERT INTO" in q and "isConfirmation" in q for q in queries)
        assert any("confirmedAt" in q and "UPDATE" in q for q in queries)


class TestGreeterSendSms:
    def test_sends_through_the_greeter_line(self):
        quo = _quo()
        with patch.object(greeter_proxy, "get_quo_client", return_value=quo):
            asyncio.run(greeter_proxy.send_sms("+18435551234", "Hello"))

        quo.send_text.assert_called_once_with(
            "Hello", "+18435551234", allow_on_holiday=True
        )

    def test_reraises_send_failures(self):
        quo = _quo()
        quo.send_text.side_effect = RuntimeError("boom")
        with (
            patch.object(greeter_proxy, "get_quo_client", return_value=quo),
            pytest.raises(RuntimeError, match="boom"),
        ):
            asyncio.run(greeter_proxy.send_sms("+18435551234", "Hello"))
