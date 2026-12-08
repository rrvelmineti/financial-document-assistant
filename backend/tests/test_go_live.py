"""The go-live gate in evaluation/go_live.py. Offline; no AI calls."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "evaluation"))
import go_live  # noqa: E402

CRITERIA = json.loads(go_live.CRITERIA.read_text())["checks"]
GOOD = {"run_on": "2026-11-06", "model": "m", "embedder": "gemini", "answerable": 20, "unanswerable": 5,
        "retrieval_hits": 18, "answers_correct": 17, "citations_correct": 18, "not_found_correct": 5,
        "false_answers_on_unanswerable": 0}


def decision(summary):
    return go_live.decide([go_live.check(summary, c) for c in CRITERIA])


class GoLiveTests(unittest.TestCase):
    def test_a_good_run_is_go(self):
        self.assertEqual(decision(GOOD), go_live.GO)

    def test_one_invented_answer_blocks_go_live(self):
        self.assertEqual(decision({**GOOD, "false_answers_on_unanswerable": 1}), go_live.NO_GO)

    def test_low_accuracy_blocks_go_live(self):
        self.assertEqual(decision({**GOOD, "answers_correct": 15}), go_live.NO_GO)    # 75% < 80%

    def test_a_non_blocking_miss_is_reported_but_does_not_block(self):
        checks = [go_live.check({**GOOD, "retrieval_hits": 10}, c) for c in CRITERIA]
        self.assertEqual(go_live.decide(checks), go_live.GO)
        self.assertEqual({c["id"]: c["status"] for c in checks}["retrieval"], "fail")

    def test_a_retrieval_only_run_is_not_ready(self):
        retrieval_only = {k: GOOD[k] for k in ("run_on", "embedder", "answerable", "unanswerable", "retrieval_hits")}
        self.assertEqual(decision(retrieval_only), go_live.NOT_READY)

    def test_an_offline_run_is_not_ready_and_writes_a_report(self):
        """Uses its own results file, so re-running run_eval.py (which rewrites evaluation/results) can't break it."""
        summary = {"run_on": "2026-11-05", "embedder": "hashing-v1", "model": None, "top_k": 10,
                   "answerable": 20, "unanswerable": 5, "retrieval_hits": 16}
        with tempfile.TemporaryDirectory() as tmp:
            results, out = Path(tmp) / "retrieval-hashing.json", Path(tmp) / "go-live.md"
            results.write_text(json.dumps({"summary": summary, "results": []}))
            code = go_live.main(["--results", str(results), "--out", str(out)])
            self.assertEqual(code, 2)
            text = out.read_text()
            self.assertIn("**Decision: NOT READY**", text)
            self.assertIn("| Retrieval: evidence page among retrieved passages | 16 of 20 (80%)", text)

    def test_the_tests_never_touch_the_committed_results(self):
        """Guard: re-running evaluation/run_eval.py rewrites evaluation/results/, so no test may read or write there."""
        committed = go_live.RESULTS.resolve()
        touched = []
        real_read, real_write = Path.read_text, Path.write_text

        def spy(real):
            def wrapper(path, *args, **kwargs):
                touched.append(Path(path).resolve())
                return real(path, *args, **kwargs)
            return wrapper

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(Path, "read_text", spy(real_read)), mock.patch.object(Path, "write_text", spy(real_write)):
            results, out = Path(tmp) / "run.json", Path(tmp) / "go-live.md"
            results.write_text(json.dumps({"summary": GOOD, "results": []}))
            self.assertEqual(go_live.main(["--results", str(results), "--out", str(out)]), 0)   # 0 = GO
        self.assertTrue(touched)
        self.assertFalse([p for p in touched if committed in p.parents], "a test read or wrote evaluation/results/")

    def test_a_missing_results_file_is_refused_and_nothing_is_written(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch("sys.stderr") as stderr:
            out = Path(tmp) / "go-live.md"
            self.assertEqual(go_live.main(["--results", str(Path(tmp) / "none.json"), "--out", str(out)]), 2)
            self.assertFalse(out.exists())
        self.assertIn("no evaluation results", "".join(c.args[0] for c in stderr.write.call_args_list))

    def test_the_default_run_does_not_replace_a_recorded_decision(self):
        """Known issue 5: the default answers-gemini.json does not exist, and running the gate with no arguments
        overwrote the committed NO-GO go-live.md with NOT READY."""
        with tempfile.TemporaryDirectory() as tmp, mock.patch("sys.stderr"):
            results = Path(tmp)
            recorded = results / "go-live.md"
            recorded.write_text("**Decision: NO-GO**")
            with mock.patch.object(go_live, "RESULTS", results), \
                    mock.patch.object(go_live, "DEFAULT_RUN", results / "answers-gemini.json"):
                self.assertEqual(go_live.main([]), 2)
            self.assertEqual(recorded.read_text(), "**Decision: NO-GO**")


if __name__ == "__main__":
    unittest.main()
