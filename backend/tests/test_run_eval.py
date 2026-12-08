"""evaluation/run_eval.py: retrying a question when Gemini is briefly unavailable. Offline; no AI calls."""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "evaluation"))
import run_eval  # noqa: E402

from app.gemini import AIError  # noqa: E402

ANSWERED = {"status": "answered", "answer": "3,260", "citations": [], "passages": []}


def error(reason):
    return {"status": "error", "answer": None, "citations": [], "passages": [], "reason": reason}


def scripted(*outcomes):
    """A stand-in for answer_question returning (or raising) each outcome in turn."""
    queue, calls = list(outcomes), []

    def answer(question, store, settings):
        calls.append(question)
        outcome = queue.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome
    answer.calls = calls
    return answer


class RetryTests(unittest.TestCase):
    """Known issue 5: three HTTP 503s in the committed Gemini run were graded as wrong answers."""

    def setUp(self):
        patcher = mock.patch.object(run_eval, "sleep")
        self.sleep = patcher.start()
        self.addCleanup(patcher.stop)
        print_patch = mock.patch("builtins.print")
        print_patch.start()
        self.addCleanup(print_patch.stop)

    def run_with(self, *outcomes):
        answer = scripted(*outcomes)
        return run_eval.answer_with_retry("q?", None, None, answer=answer), answer.calls

    def test_rate_limits_and_server_errors_are_retried_with_growing_waits(self):
        result, calls = self.run_with(error("Gemini returned HTTP 503. Check the model ID, API key and quota."),
                                      error("Gemini returned HTTP 429. Check the model ID, API key and quota."),
                                      ANSWERED)
        self.assertEqual((result, len(calls)), (ANSWERED, 3))
        waits = [c.args[0] for c in self.sleep.call_args_list]
        self.assertEqual(waits, [run_eval.BACKOFF_S, run_eval.BACKOFF_S * 2])

    def test_a_timeout_is_retried(self):
        result, _ = self.run_with(error("Gemini could not be reached or answered unreadably (TimeoutError)."), ANSWERED)
        self.assertEqual(result, ANSWERED)

    def test_a_failed_question_embedding_is_retried(self):
        result, _ = self.run_with(AIError("Gemini returned HTTP 500. Check the model ID, API key and quota."), ANSWERED)
        self.assertEqual(result, ANSWERED)

    def test_retries_are_bounded_and_the_last_error_is_kept(self):
        outage = error("Gemini returned HTTP 503. Check the model ID, API key and quota.")
        result, calls = self.run_with(*[outage] * (run_eval.RETRIES + 2))
        self.assertEqual((result["status"], len(calls)), ("error", run_eval.RETRIES + 1))

    def test_other_errors_and_other_outcomes_are_not_retried(self):
        for outcome in (error("Gemini returned HTTP 400. Check the model ID, API key and quota."),
                        error("Gemini's answer was incomplete or not valid JSON."),
                        ANSWERED, {**ANSWERED, "status": "not_found"}):
            with self.subTest(outcome=outcome):
                result, calls = self.run_with(outcome, ANSWERED)
                self.assertEqual((result, len(calls)), (outcome, 1))
        with self.assertRaises(AIError):
            self.run_with(AIError("Gemini returned HTTP 403. Check the model ID, API key and quota."))
        self.sleep.assert_not_called()

    def test_errors_are_counted_in_the_summary(self):
        rows = [{"id": "A01", "status": "error", "retrieval_hit": True, "answer_correct": False,
                 "citation_correct": False},
                {"id": "U01", "status": "not_found", "not_found_correct": True, "false_answer_shown": False}]
        self.assertEqual(run_eval.summarise(rows, "hashing-v1", "m", 10)["errors"], 1)


if __name__ == "__main__":
    unittest.main()
