"""Offline tests: no test calls a live AI service. Set TEST_DATABASE_URL to run them on PostgreSQL."""
import hashlib
import io
import json
import os
import socket
import tempfile
import threading
import unittest
import urllib.error
from dataclasses import replace
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app import gemini
from app import main as main_module
from app import sources
from app.answer import LENIENT_VERIFIER_VERSION, NOT_FOUND, VERIFIER_VERSION, build_prompt, inject_fault, verify
from app.config import load_settings
from app.documents import DocumentError, Page, chunk_pages, page_context, read_pages
from app.embeddings import HashingEmbedder
from app.main import create_app
from app.store import Store
from tests.fixtures import report_pdf, fake_gemini

class RecordingEmbedder(HashingEmbedder):
    """The hashing embedder, recording every text it is given."""

    def __init__(self):
        self.documents, self.queries = [], []

    def embed_documents(self, texts):
        self.documents.append(list(texts))
        return super().embed_documents(texts)

    def embed_query(self, text):
        self.queries.append(text)
        return super().embed_query(text)


NET_INCOME = {"found": True, "answer": "Net income was 3,260 thousand dollars.",
              "citations": [{"passage": "P1", "quote": "Net income: 3,260"}]}


class AppTestCase(unittest.TestCase):
    """Each test gets a fresh database and data folder."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        # Registered first, so it runs last: after tearDown and after every cleanup a test adds (such as
        # disposing a Store's engine). Windows cannot delete a SQLite file that a connection still holds.
        self.addCleanup(self.tmp.cleanup)
        env = {"DATA_DIR": self.tmp.name, "GEMINI_API_KEY": "test-key", "GEMINI_MODEL": "test-model",
               "EMBEDDER": "hashing"}
        if os.environ.get("TEST_DATABASE_URL"):
            env["DATABASE_URL"] = os.environ["TEST_DATABASE_URL"]
            engine = create_engine(env["DATABASE_URL"])
            with engine.begin() as conn:
                conn.execute(text("DROP TABLE IF EXISTS reviews, questions, chunks, documents CASCADE"))
            engine.dispose()
        self.settings = load_settings(env)

    def tearDown(self):
        if hasattr(self, "client"):
            self.client.app.state.store.engine.dispose()

    def client_with(self, *answers):
        self.opener = fake_gemini(*answers)
        self.client = TestClient(create_app(self.settings, self.opener))
        return self.client

    def upload(self, data=None, name="harbor.pdf"):
        return self.client.post("/api/documents", files={"file": (name, data or report_pdf(), "application/pdf")})


class DocumentTests(AppTestCase):
    def test_upload_reads_pages_and_indexes_passages(self):
        self.client_with()
        r = self.upload()
        self.assertEqual(r.status_code, 201)
        doc = r.json()["document"]
        self.assertEqual((doc["pages"], doc["filename"], r.json()["created"]), (3, "harbor.pdf", True))
        self.assertNotIn("sha256", doc)
        health = self.client.get("/api/health").json()
        self.assertEqual(health["passages_indexed"], doc["chunks"])

    def test_same_file_twice_is_stored_once(self):
        self.client_with()
        self.upload()
        again = self.upload(name="copy.pdf")
        self.assertEqual((again.status_code, again.json()["created"]), (201, False))
        self.assertEqual(len(self.client.get("/api/documents").json()), 1)

    def test_bad_files_are_rejected_with_clear_messages(self):
        self.client_with()
        for name, data, message in [("x.pdf", b"not a pdf", "not a valid PDF"),
                                    ("x.docx", b"PK..", "Upload a PDF"),
                                    ("x.txt", b"\xff\xfe\x00", "UTF-8")]:
            r = self.upload(data, name)
            self.assertEqual(r.status_code, 400, name)
            self.assertIn(message, r.json()["detail"])

    def test_delete_removes_passages_from_search(self):
        self.client_with()
        doc_id = self.upload().json()["document"]["id"]
        self.assertEqual(self.client.delete(f"/api/documents/{doc_id}").status_code, 204)
        self.assertEqual(self.client.get("/api/health").json()["passages_indexed"], 0)
        self.assertEqual(self.client.delete(f"/api/documents/{doc_id}").status_code, 404)

    def test_index_is_rebuilt_from_the_database_on_restart(self):
        self.client_with()
        self.upload()
        restarted = TestClient(create_app(self.settings, fake_gemini()))
        self.assertEqual(restarted.get("/api/health").json()["passages_indexed"],
                         self.client.get("/api/health").json()["passages_indexed"])
        restarted.app.state.store.engine.dispose()

    def test_chunks_never_cross_pages_and_overlap(self):
        pages = [Page(1, "\n".join(f"Line {i} " + "x" * 90 for i in range(30))), Page(2, "Short page.")]
        chunks = chunk_pages(pages)
        self.assertEqual({c.page for c in chunks}, {1, 2})
        self.assertTrue(all(len(c.text) <= 1_100 for c in chunks))
        page1 = [c for c in chunks if c.page == 1]
        self.assertTrue(any(page1[i].text[-50:] in page1[i + 1].text for i in range(len(page1) - 1)))

    def test_units_and_year_columns_from_elsewhere_on_the_page_reach_every_passage(self):
        text = ("Statement of Income\n(Dollars in Thousands)\n"
                + "\n".join(f"Line item {i}: {i * 1000:,} {i * 900:,}" for i in range(80)) + "\n2024 2023")
        self.assertEqual(page_context(text), "(Dollars in Thousands); columns: 2024 2023")
        chunks = chunk_pages([Page(3, text)])
        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(c.context for c in chunks))
        prompt = build_prompt("q", [{"filename": "f.pdf", "page": 3, "text": chunks[1].text, "context": chunks[1].context}])
        self.assertIn("[Stated elsewhere on this page: (Dollars in Thousands); columns: 2024 2023]", prompt)

    def test_the_page_context_is_kept_out_of_the_embedded_text(self):
        """Known issue 11: the old check looked for a string the code no longer produces. This one checks what
        the embedder actually receives: each passage's own text, never the context added for the model."""
        page = ("Statement of Income\n(Dollars in Thousands)\n"
                + "\n".join(f"Line item {i}: {i * 1000:,} {i * 900:,}" for i in range(80)) + "\n2024 2023")
        embedder = RecordingEmbedder()
        store = Store(self.settings, embedder)
        self.addCleanup(store.engine.dispose)
        store.add_document("income.txt", page.encode())
        with store.engine.connect() as conn:
            stored = conn.execute(text("SELECT text, context FROM chunks ORDER BY ordinal")).all()
        self.assertEqual(embedder.documents, [[row.text for row in stored]])
        middle = [row for row in stored if row.context == "(Dollars in Thousands); columns: 2024 2023"]
        self.assertTrue(middle)                                    # passages that carry context not in their text
        for embedded in embedder.documents[0]:
            self.assertNotIn("columns:", embedded)
        for row in middle:
            self.assertNotIn("Dollars in Thousands", row.text)
        store.search("What was line item 40?", 3)
        self.assertEqual(embedder.queries, ["What was line item 40?"])

    def test_pdf_page_limit(self):
        with self.assertRaises(DocumentError):
            read_pages("a.pdf", report_pdf(), max_pages=2)

    def test_password_protected_and_textless_pdfs_are_rejected(self):
        from fpdf import FPDF
        from pypdf import PdfReader, PdfWriter
        writer = PdfWriter(clone_from=PdfReader(io.BytesIO(report_pdf())))
        writer.encrypt("secret", algorithm="RC4-128")
        locked = io.BytesIO()
        writer.write(locked)
        blank = FPDF()
        blank.add_page()                                         # a page with no text layer, as from a scanner
        self.client_with()
        for name, data, message in [("locked.pdf", locked.getvalue(), "Password-protected PDFs are not supported."),
                                    ("scan.pdf", bytes(blank.output()), "Scanned PDFs need OCR")]:
            with self.subTest(name=name):
                r = self.upload(data, name)
                self.assertEqual(r.status_code, 400)
                self.assertIn(message, r.json()["detail"])

    def test_text_and_markdown_uploads(self):
        self.client_with()
        for name in ("notes.txt", "notes.md"):
            with self.subTest(name=name):
                r = self.upload(f"# {name}\nNet income: 3,260".encode(), name)
                self.assertEqual(r.status_code, 201)
                self.assertEqual((r.json()["document"]["pages"], r.json()["document"]["chunks"]), (1, 1))

    def test_a_duplicate_stored_by_another_embedder_is_reindexed(self):
        self.client_with()
        store = self.client.app.state.store
        first = self.upload().json()["document"]
        with store.engine.begin() as conn:      # as if stored by another embedder and not re-embedded at start-up
            conn.execute(text("UPDATE documents SET embedder = 'previous-embedder'"))
        again = self.upload(name="again.pdf").json()
        self.assertTrue(again["created"])
        self.assertEqual(again["document"]["embedder"], HashingEmbedder.name)
        self.assertEqual([d["id"] for d in store.list_documents()], [again["document"]["id"]])
        self.assertEqual(store.stats()["passages_indexed"], first["chunks"])     # old vectors removed, new ones added


class RetrievalTests(AppTestCase):
    def test_offline_embedder_finds_the_right_page(self):
        self.client_with()
        self.upload()
        store = self.client.app.state.store
        for question, page in [("What was net income?", 3), ("How many members and branches?", 1),
                               ("What is the net worth ratio?", 2)]:
            self.assertEqual(store.search(question, 1)[0]["page"], page, question)

    def test_hashing_vectors_are_normalised(self):
        e = HashingEmbedder()
        v = e.embed_documents(["Net income: 3,260", "Total assets"])
        self.assertAlmostEqual(float((v[0] ** 2).sum()), 1.0, places=5)


def many_passages(n=120):
    """A text file of about n passages that all match questions about net income."""
    return "\n".join(f"Net income for branch {i} was {i * 7:,} thousand dollars this year." for i in range(n * 16)).encode()


class DocumentFilterTests(AppTestCase):
    """US-2: "I can leave documents out of the search"."""

    def setUp(self):
        super().setUp()
        self.client_with({"found": False, "answer": "", "citations": []})
        self.store = self.client.app.state.store
        self.report = self.upload().json()["document"]["id"]
        self.other = self.upload(many_passages(), "branches.txt").json()["document"]["id"]

    def test_only_the_selected_documents_are_searched(self):
        for ids in ([self.report], [self.other]):
            hits = self.store.search("What was net income?", 10, ids)
            self.assertTrue(hits)
            self.assertEqual({h["document_id"] for h in hits}, set(ids))
        both = self.store.search("What was net income?", 1000, [self.report, self.other])
        self.assertEqual({h["document_id"] for h in both}, {self.report, self.other})
        self.assertEqual(len(both), self.store.stats()["passages_indexed"])

    def test_a_selected_document_whose_passages_rank_low_is_still_searched(self):
        """Known issue 7: the filter was applied to the top k*8 = 80 hits only. The other document has more than 80
        passages that match better, so the selected report's passages were never seen and nothing came back."""
        self.assertGreater(self.store.get_document(self.other)["chunks"], 80)
        ranked = self.store.search("net income for branch thousand dollars", 100)
        self.assertTrue(all(h["document_id"] == self.other for h in ranked[:80]))
        hits = self.store.search("net income for branch thousand dollars", 10, [self.report])
        self.assertEqual(len(hits), min(10, self.store.get_document(self.report)["chunks"]))
        self.assertEqual({h["document_id"] for h in hits}, {self.report})

    def test_through_the_api(self):
        r = self.client.post("/api/ask", json={"question": "net income for branch", "document_ids": [self.report]}).json()
        self.assertTrue(r["passages"])
        self.assertEqual({p["filename"] for p in r["passages"]}, {"harbor.pdf"})

    def test_an_empty_list_selects_no_documents(self):
        self.assertEqual(self.store.search("What was net income?", 10, []), [])
        r = self.client.post("/api/ask", json={"question": "What was net income?", "document_ids": []}).json()
        self.assertEqual((r["status"], r["passages"], r["reason"]), ("not_found", [], "No documents were selected."))
        self.assertEqual(self.opener.sent, [])                     # Gemini was not asked

    def test_unknown_document_ids_find_nothing_and_say_so(self):
        r = self.client.post("/api/ask", json={"question": "What was net income?", "document_ids": [999]}).json()
        self.assertEqual((r["status"], r["passages"]), ("not_found", []))
        self.assertEqual(r["reason"], "The selected documents have no searchable passages.")


class AnswerTests(AppTestCase):
    def ask(self, question="What was net income?"):
        return self.client.post("/api/ask", json={"question": question}).json()

    def test_verified_answer_with_citation(self):
        self.client_with(NET_INCOME)
        self.upload()
        r = self.ask()
        self.assertEqual(r["status"], "answered")
        self.assertEqual(r["citations"][0]["page"], 3)
        self.assertEqual(r["citations"][0]["quote"], "Net income: 3,260")

    def test_quote_not_in_passage_is_rejected(self):
        self.client_with({**NET_INCOME, "citations": [{"passage": "P1", "quote": "Net income rose to a record high"}]})
        self.upload()
        r = self.ask()
        self.assertEqual((r["status"], r["answer"]), ("unverified", None))
        self.assertTrue(r["rejected_citations"])

    def test_quote_matches_text_where_the_pdf_split_words(self):
        passage = [{"chunk_id": 1, "document_id": 1, "filename": "t.pdf", "page": 9,
                    "text": "The budget deficit de creased by $41.4 b illion (2.3 percent) to $1.8 trillion"}]
        raw = {"found": True, "answer": "The deficit decreased by $41.4 billion to $1.8 trillion.",
               "citations": [{"passage": "P1", "quote": "The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion"}]}
        self.assertEqual(verify(raw, passage, "m")["status"], "answered")

    def test_invented_figure_is_rejected(self):
        self.client_with({**NET_INCOME, "answer": "Net income was 9,999 thousand dollars."})
        self.upload()
        r = self.ask()
        self.assertEqual(r["status"], "unverified")
        self.assertIn("9999", r["reason"])

    def test_numbers_from_the_question_are_allowed(self):
        self.client_with({**NET_INCOME, "answer": "In 2025, net income was 3,260 thousand dollars."})
        self.upload()
        self.assertEqual(self.ask("What was net income in 2025?")["status"], "answered")

    def test_not_found_is_honest(self):
        self.client_with({"found": False, "answer": "", "citations": []})
        self.upload()
        r = self.ask("Who audited the financial statements?")
        self.assertEqual((r["status"], r["answer"]), ("not_found", NOT_FOUND))

    def test_citation_to_a_passage_that_was_not_retrieved_is_rejected(self):
        self.client_with({**NET_INCOME, "citations": [{"passage": "P9", "quote": "Net income: 3,260"}]})
        self.upload()
        self.assertEqual(self.ask()["status"], "unverified")

    def test_prompt_contains_retrieved_passages_and_question_only(self):
        self.client_with(NET_INCOME)
        self.upload()
        self.ask()
        prompt = self.opener.sent[0]["contents"][0]["parts"][0]["text"]
        self.assertIn("Question: What was net income?", prompt)
        self.assertIn("(harbor.pdf, page 3)", prompt)
        self.assertEqual(prompt.count("[P"), 3)            # the fixture has 3 passages, all retrieved

    def test_without_a_key_relevant_passages_are_returned_instead(self):
        self.settings = load_settings({"DATA_DIR": self.tmp.name, "EMBEDDER": "hashing"})
        self.client_with()
        self.upload()
        r = self.ask()
        self.assertEqual(r["status"], "no_ai")
        self.assertEqual(r["passages"][0]["page"], 3)

    def test_questions_are_logged(self):
        self.client_with(NET_INCOME)
        self.upload()
        self.ask()
        self.assertEqual(self.client.get("/api/health").json()["questions_logged"], 1)

    def test_malformed_model_output_is_not_shown(self):
        for raw in (None, [], {"found": "yes"}, {"found": True, "answer": "", "citations": []}):
            with self.subTest(raw=raw):
                self.assertNotEqual(verify(raw, [], "m")["status"], "answered")

    def test_answer_carries_audit_fields(self):
        self.client_with(NET_INCOME)
        self.upload()
        r = self.ask()
        self.assertEqual(r["question_id"], 1)
        self.assertEqual(r["verifier_version"], VERIFIER_VERSION)
        sha = hashlib.sha256(report_pdf()).hexdigest()
        self.assertEqual(r["citations"][0]["document_sha256"], sha)
        self.assertEqual(r["documents"], [{"id": 1, "sha256": sha}])


class SourceLinkTests(AppTestCase):
    """Each citation names its document, page and quote, links to the official public source at that page,
    and the answer says what the verifier checked."""

    def ask(self):
        return self.client.post("/api/ask", json={"question": "What was net income?"}).json()

    def test_a_known_document_links_to_its_official_source_at_the_page(self):
        sha = hashlib.sha256(report_pdf()).hexdigest()
        known = {sha: {"title": "Harbor Bank 2024 Annual Report", "publisher": "Harbor Bank",
                       "source_url": "https://www.example.gov/files/harbor (final).pdf"}}
        self.client_with(NET_INCOME)
        self.upload()
        with mock.patch.object(sources, "manifest", return_value=known):
            c = self.ask()["citations"][0]
        self.assertEqual((c["title"], c["publisher"], c["page"], c["quote"]),
                         ("Harbor Bank 2024 Annual Report", "Harbor Bank", 3, "Net income: 3,260"))
        self.assertEqual(c["source_url"], "https://www.example.gov/files/harbor%20%28final%29.pdf#page=3")

    def test_an_uploaded_document_keeps_its_filename_and_has_no_link(self):
        self.client_with(NET_INCOME)
        self.upload()
        c = self.ask()["citations"][0]
        self.assertEqual((c["title"], c["publisher"], c["source_url"]), ("harbor.pdf", None, None))

    def test_the_verification_summary_counts_citations_and_figures(self):
        self.client_with(NET_INCOME)
        self.upload()
        self.assertEqual(self.ask()["verification"], {
            "verifier_version": VERIFIER_VERSION, "citations_checked": 1, "citations_verified": 1,
            "figures_checked": 1, "figures_verified": 1})

    def test_a_withheld_answer_reports_what_failed(self):
        self.client_with({**NET_INCOME, "answer": "Net income was 9,999 thousand dollars."})
        self.upload()
        r = self.ask()
        self.assertEqual(r["status"], "unverified")
        self.assertEqual(r["verification"], {
            "verifier_version": VERIFIER_VERSION, "citations_checked": 1, "citations_verified": 1,
            "figures_checked": 1, "figures_verified": 0})
        self.assertNotIn("figures_checked", r)

    def test_not_found_checks_nothing(self):
        self.client_with({"found": False})
        self.upload()
        v = self.ask()["verification"]
        self.assertEqual((v["citations_checked"], v["figures_checked"]), (0, 0))


class SourceManifestTests(unittest.TestCase):
    """documents/sources.json covers every shipped PDF, by its real hash, with an official https link."""

    def test_every_shipped_pdf_has_an_official_source(self):
        known = sources.manifest()
        pdfs = sorted((sources.ROOT / "documents").glob("*.pdf"))
        self.assertEqual(len(pdfs), 3)
        for pdf in pdfs:
            with self.subTest(pdf=pdf.name):
                entry = known.get(hashlib.sha256(pdf.read_bytes()).hexdigest())
                self.assertIsNotNone(entry, "file changed or missing from documents/sources.json")
                self.assertRegex(entry["source_url"], r"^https://(fdic\.gov|www\.sec\.gov|fiscal\.treasury\.gov)/.+\.pdf$")
                self.assertTrue(entry["title"] and entry["publisher"])

    def test_page_links_are_safe_to_paste(self):
        self.assertEqual(sources.page_url("https://fiscal.treasury.gov/a/FY-2025-Report(Final).pdf", 12),
                         "https://fiscal.treasury.gov/a/FY-2025-Report%28Final%29.pdf#page=12")


class InternalKeyTests(AppTestCase):
    """Behind the payment gateway, the engine only answers callers that hold the internal key."""

    def setUp(self):
        super().setUp()
        self.settings = replace(self.settings, internal_api_key="s3cret")

    def test_api_needs_the_key_but_health_does_not(self):
        self.client_with(NET_INCOME)
        self.assertEqual(self.client.get("/api/health").status_code, 200)
        self.assertEqual(self.client.get("/api/documents").status_code, 401)
        self.assertEqual(self.client.post("/api/ask", json={"question": "What was net income?"},
                                          headers={"X-Internal-Key": "wrong"}).status_code, 401)
        self.assertEqual(self.client.get("/api/documents", headers={"X-Internal-Key": "s3cret"}).status_code, 200)

    def test_hosted_postgres_urls_use_psycopg(self):
        for url in ("postgres://u:p@h/db", "postgresql://u:p@h/db"):
            self.assertEqual(load_settings({"DATABASE_URL": url}).database_url, "postgresql+psycopg://u:p@h/db")
        self.assertEqual(load_settings({"DATABASE_URL": "postgresql+psycopg://h/db"}).database_url, "postgresql+psycopg://h/db")

    def test_key_is_read_from_the_environment(self):
        self.assertEqual(load_settings({"INTERNAL_API_KEY": " k "}).internal_api_key, "k")
        self.assertEqual(load_settings({}).internal_api_key, "")


class FaultInjectionTests(AppTestCase):
    """The clearly labelled demo: alter one figure in the model's answer before the verifier runs."""

    def ask(self, **body):
        return self.client.post("/api/ask", json={"question": "What was net income?", **body}).json()

    def test_an_altered_figure_is_withheld_by_the_verifier(self):
        self.settings = replace(self.settings, demo_fault_injection=True)
        self.client_with(NET_INCOME)
        self.upload()
        r = self.ask(fault_injection=True)
        self.assertEqual((r["status"], r["answer"]), ("unverified", None))
        fault = r["fault_injection"]
        self.assertEqual((fault["applied"], fault["original"]), (True, "3,260"))
        self.assertNotEqual(fault["injected"], fault["original"])
        self.assertIn(fault["injected"].replace(",", ""), r["reason"])     # the verifier names the invented figure
        self.assertEqual(r["verification"]["figures_verified"], 0)

    def test_the_same_answer_without_the_flag_is_verified(self):
        self.settings = replace(self.settings, demo_fault_injection=True)
        self.client_with(NET_INCOME)
        self.upload()
        r = self.ask()
        self.assertEqual(r["status"], "answered")
        self.assertNotIn("fault_injection", r)

    def test_the_flag_is_ignored_unless_the_engine_allows_it(self):
        self.client_with(NET_INCOME)
        self.upload()
        r = self.ask(fault_injection=True)
        self.assertEqual(r["status"], "answered")
        self.assertEqual(r["answer"], NET_INCOME["answer"])
        self.assertFalse(r["fault_injection"]["applied"])
        self.assertIn("off on the engine", r["fault_injection"]["reason"])

    def test_off_by_default_and_read_from_the_environment(self):
        self.assertFalse(load_settings({}).demo_fault_injection)
        self.assertFalse(load_settings({"DEMO_FAULT_INJECTION": "true"}).demo_fault_injection)
        self.assertTrue(load_settings({"DEMO_FAULT_INJECTION": "1"}).demo_fault_injection)

    def test_the_injected_figure_is_in_no_passage_and_years_are_left_alone(self):
        passages = [{"text": "In 2025 net income was 3,260 and costs were 3,261 and 3,262.", "context": ""}]
        raw = {"found": True, "answer": "In 2025, net income was 3,260.", "citations": []}
        altered, fault = inject_fault(raw, passages, "What was net income in 2025?")
        self.assertTrue(fault["applied"])
        self.assertEqual(fault["original"], "3,260")
        self.assertNotIn(fault["injected"].replace(",", ""), {"3260", "3261", "3262", "2025"})
        self.assertIn("2025", altered["answer"])
        self.assertEqual(raw["answer"], "In 2025, net income was 3,260.")             # the input is not changed
        self.assertFalse(inject_fault({"found": False}, passages)[1]["applied"])
        self.assertFalse(inject_fault({"found": True, "answer": "No figures here."}, passages)[1]["applied"])


class ReviewAndUsageTests(AppTestCase):
    """The human review step and the hypercare usage report."""

    def ask(self, question="What was net income?"):
        return self.client.post("/api/ask", json={"question": question}).json()

    def setUp(self):
        super().setUp()
        self.client_with(NET_INCOME, {"found": False, "answer": "", "citations": []},
                         {**NET_INCOME, "answer": "Net income was 9,999 thousand dollars."})
        self.upload()
        self.ask()                                   # answered
        self.ask("Who audited the statements?")      # not found
        self.ask("What was net income in total?")    # withheld

    def test_withheld_and_not_found_answers_wait_for_review(self):
        queue = self.client.get("/api/review-queue").json()
        self.assertEqual([q["status"] for q in queue], ["not_found", "unverified"])
        self.assertIsInstance(queue[0]["asked_at"], str)

    def test_a_reviewed_question_leaves_the_queue(self):
        first = self.client.get("/api/review-queue").json()[0]
        r = self.client.post(f"/api/reviews/{first['id']}",
                             json={"decision": "confirmed_gap", "reviewer": "analyst-1", "note": "Not in the report."})
        self.assertEqual(r.status_code, 201)
        self.assertEqual(r.json()["decision"], "confirmed_gap")
        self.assertEqual(len(self.client.get("/api/review-queue").json()), 1)

    def test_a_second_review_replaces_the_first(self):
        qid = self.client.get("/api/review-queue").json()[0]["id"]
        for decision in ("other", "retrieval_miss"):
            self.client.post(f"/api/reviews/{qid}", json={"decision": decision, "reviewer": "analyst-1"})
        self.assertEqual(self.client.get("/api/usage").json()["review_decisions"], {"retrieval_miss": 1})

    def test_bad_reviews_are_rejected(self):
        qid = self.client.get("/api/review-queue").json()[0]["id"]
        self.assertEqual(self.client.post(f"/api/reviews/{qid}", json={"decision": "looks fine", "reviewer": "a"}).status_code, 422)
        self.assertEqual(self.client.post("/api/reviews/999", json={"decision": "other", "reviewer": "a"}).status_code, 404)
        self.assertEqual(self.client.post(f"/api/reviews/{qid}", json={"decision": "other", "reviewer": ""}).status_code, 422)

    def test_an_answered_question_cannot_be_reviewed_and_the_count_stays_right(self):
        """Known issue 2: a review of an answered question was accepted and made awaiting_review -1."""
        queued = {q["id"] for q in self.client.get("/api/review-queue").json()}
        answered = next(i for i in (1, 2, 3) if i not in queued)
        r = self.client.post(f"/api/reviews/{answered}", json={"decision": "other", "reviewer": "a"})
        self.assertEqual(r.status_code, 409)
        self.assertIn("'answered'", r.json()["detail"])
        u = self.client.get("/api/usage").json()
        self.assertEqual((u["needs_review"], u["reviewed"], u["awaiting_review"]), (2, 0, 2))

    def test_reviews_of_other_outcomes_already_in_the_database_are_not_counted(self):
        from app.store import reviews, now
        from sqlalchemy import insert
        store = self.client.app.state.store
        queued = {q["id"] for q in self.client.get("/api/review-queue").json()}
        answered = next(i for i in (1, 2, 3) if i not in queued)
        with store.engine.begin() as conn:      # written before reviews of answered questions were refused
            conn.execute(insert(reviews).values(question_id=answered, decision="other", reviewer="a", reviewed_at=now()))
        u = self.client.get("/api/usage").json()
        self.assertEqual((u["reviewed"], u["awaiting_review"], u["review_decisions"]), (0, 2, {}))
        for qid in queued:
            self.client.post(f"/api/reviews/{qid}", json={"decision": "confirmed_gap", "reviewer": "a"})
        u = self.client.get("/api/usage").json()
        self.assertEqual((u["reviewed"], u["awaiting_review"]), (2, 0))

    def test_usage_report_shows_adoption_and_quality(self):
        u = self.client.get("/api/usage").json()
        self.assertEqual(u["questions"], 3)
        self.assertEqual(u["by_status"], {"answered": 1, "not_found": 1, "unverified": 1})
        self.assertEqual((u["answered_share"], u["needs_review"], u["awaiting_review"]), (0.333, 2, 2))
        self.assertIsNotNone(u["median_latency_ms"])

    def test_usage_report_on_an_empty_log(self):
        self.tearDown()
        AppTestCase.setUp(self)
        self.client_with()
        u = self.client.get("/api/usage").json()
        self.assertEqual((u["questions"], u["answered_share"], u["median_latency_ms"]), (0, None, None))


def passage(text, context="", page=3):
    return {"chunk_id": page, "document_id": 1, "filename": "r.pdf", "page": page, "text": text, "context": context}


STATEMENT = passage("Statement of Income\nInterest income: 21,870\nProvision for credit losses: 1,940\nNet income: 3,260",
                    context="(Dollars in Thousands); columns: 2024 2023")


def answer(text, *quotes):
    return {"found": True, "answer": text, "citations": [{"passage": "P1", "quote": q} for q in quotes]}


class StrictVerifierTests(unittest.TestCase):
    """Paid answers: every citation valid, and every figure in a cited quote (years and units may come from
    the cited page's context, years from the question)."""

    def test_one_bad_citation_withholds_the_answer(self):
        raw = answer("Net income was 3,260 thousand.", "Net income: 3,260", "Net income hit a record high")
        strict = verify(raw, [STATEMENT], "m")
        self.assertEqual((strict["status"], strict["answer"]), ("unverified", None))
        self.assertIn("Every citation must check out", strict["reason"])
        self.assertEqual(verify(raw, [STATEMENT], "m", strict=False)["status"], "answered")    # the old rule

    def test_a_malformed_citation_also_withholds_it(self):
        raw = {**answer("Net income was 3,260 thousand.", "Net income: 3,260")}
        raw["citations"].append("P1")
        self.assertEqual(verify(raw, [STATEMENT], "m")["status"], "unverified")

    def test_a_figure_elsewhere_in_the_passage_but_not_in_a_quote_is_withheld(self):
        raw = answer("Net income was 3,260 thousand and interest income 21,870 thousand.", "Net income: 3,260")
        strict = verify(raw, [STATEMENT], "m")
        self.assertEqual(strict["status"], "unverified")
        self.assertIn("not in the cited quotes: 21870", strict["reason"])
        self.assertEqual(verify(raw, [STATEMENT], "m", strict=False)["status"], "answered")

    def test_figures_in_the_quotes_pass(self):
        raw = answer("Net income was 3,260 thousand and interest income 21,870 thousand.",
                     "Net income: 3,260", "Interest income: 21,870")
        self.assertEqual(verify(raw, [STATEMENT], "m")["status"], "answered")

    def test_years_from_the_cited_page_context_are_allowed(self):
        raw = answer("In 2024, net income was 3,260 thousand (dollars in thousands).", "Net income: 3,260")
        self.assertEqual(verify(raw, [STATEMENT], "m")["status"], "answered")
        other = verify(answer("In 2022, net income was 3,260 thousand.", "Net income: 3,260"), [STATEMENT], "m")
        self.assertEqual(other["status"], "unverified")
        self.assertIn("2022", other["reason"])

    def test_context_of_an_uncited_passage_does_not_count(self):
        uncited = passage("Unrelated text on another page.", context="columns: 2022 2021", page=7)
        raw = answer("In 2022, net income was 3,260 thousand.", "Net income: 3,260")
        self.assertEqual(verify(raw, [STATEMENT, uncited], "m")["status"], "unverified")

    def test_only_years_may_come_from_the_question(self):
        raw = answer("Net income was 9,999 thousand.", "Net income: 3,260")
        self.assertEqual(verify(raw, [STATEMENT], "m", "Was net income 9,999 thousand?")["status"], "unverified")
        raw = answer("In 2025, net income was 3,260 thousand.", "Net income: 3,260")
        self.assertEqual(verify(raw, [STATEMENT], "m", "What was net income in 2025?")["status"], "answered")

    def test_single_digits_are_checked_too(self):
        members = passage("Membership reached 41,250 members across 9 branches.")
        self.assertEqual(verify(answer("41,250 members across 8 branches.", "Membership reached 41,250 members"),
                                [members], "m")["status"], "unverified")
        self.assertEqual(verify(answer("41,250 members across 9 branches.", "41,250 members across 9 branches"),
                                [members], "m")["status"], "answered")

    def test_a_thousands_group_split_by_the_pdf_still_matches(self):
        split = passage("Net Income (Loss) 15, 259,556 (9,378,885)")
        raw = answer("Net income was $15,259,556 thousand.", "Net Income (Loss) 15, 259,556")
        self.assertEqual(verify(raw, [split], "m")["status"], "answered")

    def test_a_too_short_quote_gets_an_accurate_reason(self):
        r = verify(answer("Net income was 3,260 thousand.", "3,260"), [STATEMENT], "m")
        self.assertEqual(r["status"], "unverified")
        self.assertEqual(r["rejected_citations"], ["a quote on r.pdf page 3 was missing or too short to check"])

    def test_verify_mode_setting(self):
        self.assertTrue(load_settings({}).strict_verify)
        self.assertFalse(load_settings({"VERIFY_MODE": "lenient"}).strict_verify)
        with self.assertRaises(ValueError):
            load_settings({"VERIFY_MODE": "loose"})


class LimitTests(AppTestCase):
    """Known issue 12: upload limit, page limit and top_k can be set from the environment, and the web page
    reads the upload limit from /api/health instead of hard-coding it."""

    def with_env(self, **env):
        self.settings = load_settings({"DATA_DIR": self.settings.data_dir.as_posix(), "GEMINI_API_KEY": "k",
                                       "GEMINI_MODEL": "m", "EMBEDDER": "hashing",
                                       "DATABASE_URL": self.settings.database_url, **env})
        return self.client_with(*[{"found": False, "answer": "", "citations": []}] * 3)

    def test_defaults(self):
        s = load_settings({})
        self.assertEqual((s.max_upload_mb, s.max_pages, s.top_k), (25, 600, 10))
        s = load_settings({"MAX_UPLOAD_MB": " ", "TOP_K": ""})
        self.assertEqual((s.max_upload_mb, s.top_k), (25, 10))

    def test_limits_are_read_and_validated(self):
        s = load_settings({"MAX_UPLOAD_MB": "5", "MAX_PAGES": "40", "TOP_K": " 4 "})
        self.assertEqual((s.max_upload_mb, s.max_pages, s.top_k), (5, 40, 4))
        for name, bad in [("MAX_UPLOAD_MB", "0"), ("MAX_UPLOAD_MB", "2.5"), ("MAX_PAGES", "-1"),
                          ("MAX_PAGES", "lots"), ("TOP_K", "51"), ("TOP_K", "0")]:
            with self.subTest(name=name, value=bad), self.assertRaisesRegex(ValueError, name):
                load_settings({name: bad})

    def test_health_reports_the_limits(self):
        h = self.with_env(MAX_UPLOAD_MB="3", MAX_PAGES="7", TOP_K="2").get("/api/health").json()
        self.assertEqual((h["max_upload_mb"], h["max_pages"], h["top_k"]), (3, 7, 2))

    def test_the_upload_limit_is_enforced_with_a_413(self):
        self.with_env(MAX_UPLOAD_MB="1")
        r = self.upload(b"x" * (1024 * 1024 + 1), "big.txt")
        self.assertEqual(r.status_code, 413)
        self.assertEqual(r.json()["detail"], "Files must be 1 MB or smaller.")
        self.assertEqual(self.upload(b"Net income: 3,260", "small.txt").status_code, 201)

    def test_the_page_limit_applies_to_uploads(self):
        self.with_env(MAX_PAGES="2")
        r = self.upload()
        self.assertEqual(r.status_code, 400)
        self.assertIn("The PDF has 3 pages; the limit is 2.", r.json()["detail"])

    def test_top_k_sets_how_many_passages_are_retrieved(self):
        self.with_env(TOP_K="2")
        self.upload()
        r = self.client.post("/api/ask", json={"question": "What was net income?"}).json()
        self.assertEqual(len(r["passages"]), 2)


class MedianLatencyTests(AppTestCase):
    def test_median_latency_is_the_true_median(self):
        """Known issue 12: an even count gave the upper middle value."""
        self.client_with()
        store = self.client.app.state.store
        result = {"status": "not_found", "citations": []}
        for ms in (10, 20, 30, 41):
            store.log_question("q?", result, ms)
        self.assertEqual(store.usage_report()["median_latency_ms"], 25)
        store.log_question("q?", result, 50)
        self.assertEqual(store.usage_report()["median_latency_ms"], 30)


# Audit #14 (6 Dec): the FDIC Statement of Income. The day "31" is in the page header, not in the quoted row.
DIF_PAGE = ("Federal Deposit Insurance Corporation\nDeposit Insurance Fund Statement of Income and Fund Balance\n"
            "For the Years Ended December 31\n(Dollars in Thousands)\nREVENUE\n"
            "Assessments (Note 12) $ 11,643,463 $ 33,188,017\nNet Income (Loss) 15,259,556 (9,378,885)")
DIF_ROW = passage("Total Expenses and Losses 429,217 45,374,672\nNet Income (Loss) 15,259,556 (9,378,885)",
                  context="(Dollars in Thousands); columns: 2024 2023")
DIF_QUESTION = "What was the Deposit Insurance Fund's net income for 2024?"
DIF_ANSWER = ("For the year ended December 31, 2024, the Deposit Insurance Fund reported a net income of "
              "$ 15,259,556 thousand.")


def dif_page(doc, page):
    return DIF_PAGE if (doc, page) == (1, 3) else ""


class DateRuleTests(unittest.TestCase):
    """quote-and-figure/3: the day of a date may come from the cited page; nothing else may."""

    def test_audit_14_is_verified_now(self):
        raw = answer(DIF_ANSWER, "Net Income (Loss) 15,259,556 (9,378,885)")
        r = verify(raw, [DIF_ROW], "m", DIF_QUESTION, page_text=dif_page)
        self.assertEqual((r["status"], r["answer"]), ("answered", DIF_ANSWER))
        self.assertEqual((r["figures_checked"], r["figures_unsupported"]), (3, 0))    # 31, 2024, 15259556

    def test_without_the_page_header_the_day_is_still_withheld(self):
        r = verify(answer(DIF_ANSWER, "Net Income (Loss) 15,259,556 (9,378,885)"), [DIF_ROW], "m", DIF_QUESTION)
        self.assertEqual(r["status"], "unverified")
        self.assertIn("not in the cited quotes: 31.", r["reason"])

    def test_an_invented_figure_is_withheld(self):
        invented = DIF_ANSWER.replace("15,259,556", "15,259,557")
        r = verify(answer(invented, "Net Income (Loss) 15,259,556 (9,378,885)"), [DIF_ROW], "m", DIF_QUESTION,
                   page_text=dif_page)
        self.assertEqual(r["status"], "unverified")
        self.assertIn("not in the cited quotes: 15259557.", r["reason"])
        # A figure that is on the page but not in a quote is still withheld: the page excuses only a date's day.
        other = verify(answer("Assessments were $ 11,643,463 thousand.", "Net Income (Loss) 15,259,556 (9,378,885)"),
                       [DIF_ROW], "m", DIF_QUESTION, page_text=dif_page)
        self.assertEqual(other["status"], "unverified")
        self.assertIn("11643463", other["reason"])

    def test_an_invented_day_is_withheld(self):
        for day in ("December 30, 2024", "December 3, 2024", "30 December 2024", "November 31, 2024"):
            r = verify(answer(DIF_ANSWER.replace("December 31, 2024", day), "Net Income (Loss) 15,259,556 (9,378,885)"),
                       [DIF_ROW], "m", DIF_QUESTION, page_text=dif_page)
            self.assertEqual(r["status"], "unverified", day)

    def test_the_year_of_a_date_still_needs_the_usual_support(self):
        r = verify(answer(DIF_ANSWER.replace("2024", "2022"), "Net Income (Loss) 15,259,556 (9,378,885)"),
                   [DIF_ROW], "m", "What was the Deposit Insurance Fund's net income?", page_text=dif_page)
        self.assertEqual(r["status"], "unverified")
        self.assertIn("2022", r["reason"])

    def test_only_cited_pages_count_and_other_date_forms_match(self):
        uncited = {**DIF_ROW, "page": 9, "chunk_id": 9}
        r = verify({"found": True, "answer": DIF_ANSWER,
                    "citations": [{"passage": "P2", "quote": "Net Income (Loss) 15,259,556 (9,378,885)"}]},
                   [DIF_ROW, uncited], "m", DIF_QUESTION, page_text=dif_page)          # cites page 9, header is on page 3
        self.assertEqual(r["status"], "unverified")
        for page, said in (("as of Septem ber 30, 2025", "At Sept. 30, 2025 net income was $ 15,259,556."),
                           ("30 September 2025", "On September 30th, 2025, net income was $ 15,259,556.")):
            r = verify(answer(said, "Net Income (Loss) 15,259,556 (9,378,885)"), [DIF_ROW], "m", "Assets in 2025?",
                       page_text=lambda d, p, t=page: t)
            self.assertEqual(r["status"], "answered", said)

    def test_a_number_after_a_month_that_is_not_a_date_is_checked(self):
        members = passage("In May the union had 3,500 members.")
        r = verify(answer("In May 3,501 members joined.", "In May the union had 3,500 members"), [members], "m",
                   page_text=lambda d, p: "May 3,501")
        self.assertEqual(r["status"], "unverified")


class DateRuleThroughTheAppTests(AppTestCase):
    def test_the_engine_reads_the_whole_cited_page_from_the_store(self):
        from fpdf import FPDF
        pdf = FPDF()
        pdf.set_font("Helvetica", size=11)
        pdf.add_page()
        lines = ["Federal Deposit Insurance Corporation", "Statement of Income and Fund Balance",
                 "For the Years Ended December 31", "(Dollars in Thousands)"]
        lines += [f"Line item {i} on this page, without any bearing on the question asked." for i in range(20)]
        lines += ["Deposit Insurance Fund net income", "Net Income (Loss) 15,259,556 (9,378,885)"]
        for line in lines:
            pdf.multi_cell(0, 6, line)
            pdf.ln(1)
        self.settings = replace(self.settings, top_k=1)
        self.client_with(answer(DIF_ANSWER, "Net Income (Loss) 15,259,556 (9,378,885)"))
        self.assertEqual(self.upload(bytes(pdf.output()), "fdic.pdf").status_code, 201)
        store = self.client.app.state.store
        self.assertIn("For the Years Ended December 31", store.page_text(1, 1))
        self.assertIn("Net Income (Loss) 15,259,556", store.page_text(1, 1))
        self.assertEqual(store.page_text(1, 99), "")
        r = self.client.post("/api/ask", json={"question": DIF_QUESTION}).json()
        self.assertNotIn("December 31", " ".join(p["text"] for p in r["passages"]))    # not in what was retrieved
        self.assertEqual((r["status"], r["verifier_version"]), ("answered", VERIFIER_VERSION))
        self.assertEqual(VERIFIER_VERSION, "quote-and-figure/4")


class VerifierVersionTests(AppTestCase):
    def test_lenient_mode_reports_the_old_verifier(self):
        self.settings = replace(self.settings, strict_verify=False)
        self.client_with(NET_INCOME)
        self.upload()
        r = self.client.post("/api/ask", json={"question": "What was net income?"}).json()
        self.assertEqual((r["status"], r["verifier_version"]), ("answered", LENIENT_VERIFIER_VERSION))


def http_error(code, retry_after=None):
    headers = {"Retry-After": retry_after} if retry_after else {}
    return urllib.error.HTTPError("https://gemini", code, "error", headers, io.BytesIO(b"{}"))


def scripted_opener(*steps):
    """Each step is an exception to raise or a dict to return as Gemini's generateContent JSON body."""
    queue, calls = list(steps), []

    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def opener(request, timeout):
        calls.append(timeout)
        step = queue.pop(0)
        if isinstance(step, BaseException):
            raise step
        body = {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": json.dumps(step)}]}}]}
        return Response(json.dumps(body).encode())
    opener.calls = calls
    return opener


class GeminiRetryTests(unittest.TestCase):
    """One retry with backoff on 429, 5xx and timeouts; nothing else is retried."""

    def setUp(self):
        patcher = mock.patch.object(gemini, "sleep")
        self.sleep = patcher.start()
        self.addCleanup(patcher.stop)

    def generate(self, opener):
        return gemini.generate_json("prompt", "key", "model", opener)

    def test_a_transient_failure_is_retried_once(self):
        for failure in (http_error(429), http_error(500), http_error(503),
                        urllib.error.URLError(socket.timeout("timed out")), TimeoutError("read timed out")):
            with self.subTest(failure=failure):
                self.sleep.reset_mock()
                opener = scripted_opener(failure, {"found": False})
                self.assertEqual(self.generate(opener), {"found": False})
                self.assertEqual(len(opener.calls), 2)
                self.sleep.assert_called_once()
                self.assertGreater(self.sleep.call_args.args[0], 0)

    def test_only_one_retry(self):
        opener = scripted_opener(http_error(503), http_error(503), {"found": False})
        with self.assertRaisesRegex(gemini.AIError, "HTTP 503"):
            self.generate(opener)
        self.assertEqual(len(opener.calls), 2)

    def test_client_errors_are_not_retried(self):
        for failure in (http_error(400), http_error(403), http_error(404),
                        urllib.error.URLError(ConnectionRefusedError())):
            with self.subTest(failure=failure):
                opener = scripted_opener(failure, {"found": False})
                with self.assertRaises(gemini.AIError):
                    self.generate(opener)
                self.assertEqual(len(opener.calls), 1)
        self.sleep.assert_not_called()

    def test_retry_after_is_followed_up_to_a_cap(self):
        self.generate(scripted_opener(http_error(429, "2"), {"found": False}))
        self.assertEqual(self.sleep.call_args.args[0], 2.0)
        self.generate(scripted_opener(http_error(429, "120"), {"found": False}))
        self.assertEqual(self.sleep.call_args.args[0], gemini.MAX_BACKOFF_S)

    def test_two_tries_fit_inside_the_gateway_timeout(self):
        opener = scripted_opener(http_error(503), {"found": False})
        self.generate(opener)
        self.assertLess(sum(opener.calls) + gemini.MAX_BACKOFF_S, 90)

    def test_a_503_from_gemini_still_reaches_the_answer(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings = load_settings({"DATA_DIR": tmp, "GEMINI_API_KEY": "k", "GEMINI_MODEL": "m", "EMBEDDER": "hashing"})
            client = TestClient(create_app(settings, scripted_opener(http_error(503), NET_INCOME)))
            client.post("/api/documents", files={"file": ("harbor.pdf", report_pdf(), "application/pdf")})
            r = client.post("/api/ask", json={"question": "What was net income?"}).json()
            client.app.state.store.engine.dispose()
        self.assertEqual(r["status"], "answered")


class ErrorOutcomeTests(AppTestCase):
    """When Gemini fails, the question gets the `error` status, is logged, and reaches a reviewer."""

    def setUp(self):
        super().setUp()
        patcher = mock.patch.object(gemini, "sleep")
        patcher.start()
        self.addCleanup(patcher.stop)

    def ask_with(self, *steps, question="What was net income?"):
        self.client = TestClient(create_app(self.settings, scripted_opener(*steps)))
        self.upload()
        return self.client.post("/api/ask", json={"question": question})

    def test_an_error_is_returned_with_its_reason_and_the_passages(self):
        r = self.ask_with(http_error(403))
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual((body["status"], body["answer"], body["citations"]), ("error", None, []))
        self.assertIn("HTTP 403", body["reason"])
        self.assertTrue(body["passages"])

    def test_errors_wait_for_review_and_are_counted_in_the_usage_report(self):
        """Known issue 8: error outcomes were logged but not in the review queue or the usage report."""
        self.ask_with(http_error(503), http_error(503))
        queue = self.client.get("/api/review-queue").json()
        self.assertEqual([q["status"] for q in queue], ["error"])
        u = self.client.get("/api/usage").json()
        self.assertEqual((u["errors"], u["error_share"], u["needs_review"], u["awaiting_review"]), (1, 1.0, 1, 1))
        r = self.client.post(f"/api/reviews/{queue[0]['id']}", json={"decision": "other", "reviewer": "a"})
        self.assertEqual(r.status_code, 201)
        self.assertEqual(self.client.get("/api/usage").json()["awaiting_review"], 0)

    def test_unusable_model_output_is_an_error_too(self):
        self.client = TestClient(create_app(self.settings, raw_opener(candidate('{"found": true', finish="MAX_TOKENS"))))
        self.upload()
        r = self.client.post("/api/ask", json={"question": "What was net income?"}).json()
        self.assertEqual((r["status"], r["reason"]), ("error", "Gemini's answer was incomplete or not valid JSON."))

    def test_a_failed_question_embedding_is_a_502_and_is_not_logged(self):
        self.client = TestClient(create_app(self.settings, scripted_opener()))
        self.upload()
        store = self.client.app.state.store
        with mock.patch.object(store.embedder, "embed_query", side_effect=gemini.AIError("Gemini returned HTTP 503.")):
            r = self.client.post("/api/ask", json={"question": "What was net income?"})
        self.assertEqual((r.status_code, r.json()["detail"]), (502, "Gemini returned HTTP 503."))
        self.assertEqual(store.usage_report()["questions"], 0)

    def test_a_failed_document_embedding_is_a_502_and_stores_nothing(self):
        self.client = TestClient(create_app(self.settings, scripted_opener()))
        store = self.client.app.state.store
        with mock.patch.object(store.embedder, "embed_documents", side_effect=gemini.AIError("Gemini returned HTTP 500.")):
            r = self.upload()
        self.assertEqual(r.status_code, 502)
        self.assertEqual(r.json()["detail"], "The document could not be indexed: Gemini returned HTTP 500.")
        self.assertEqual((store.list_documents(), store.stats()["passages_indexed"]), ([], 0))


def raw_opener(*bodies):
    """An opener returning each body (bytes, or a dict sent as JSON) as Gemini's raw response; records requests."""
    queue, sent = list(bodies), []

    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def opener(request, timeout):
        sent.append((request.full_url, json.loads(request.data)))
        body = queue.pop(0)
        return Response(body if isinstance(body, bytes) else json.dumps(body).encode())
    opener.sent = sent
    return opener


def candidate(text, finish="STOP", thought=None):
    """A generateContent body; `thought` adds a thinking part before the answer."""
    parts = ([{"text": thought, "thought": True}] if thought else []) + [{"text": text}]
    return {"candidates": [{"finishReason": finish, "content": {"parts": parts}}]}


class GeminiClientTests(unittest.TestCase):
    """gemini.py error paths, with a fake opener (no network)."""

    def generate(self, body):
        return gemini.generate_json("prompt", "key", "model", raw_opener(body))

    def test_a_good_answer_is_parsed(self):
        self.assertEqual(self.generate(candidate('{"found": false}')), {"found": False})

    def test_thought_parts_are_left_out(self):
        self.assertEqual(self.generate(candidate('{"found": true}', thought="Let me think {")), {"found": True})

    def test_unusable_answers_raise(self):
        for body in (candidate('{"found": true', finish="MAX_TOKENS"),     # cut off
                     candidate('{"found": true}', finish="SAFETY"),
                     candidate("not json"),
                     {"candidates": []}, {"promptFeedback": {"blockReason": "SAFETY"}},
                     {"candidates": [{"finishReason": "STOP"}]}):
            with self.subTest(body=body), self.assertRaisesRegex(gemini.AIError, "incomplete or not valid JSON"):
                self.generate(body)

    def test_an_unreadable_or_oversize_response_raises(self):
        for body in (b"<html>Bad gateway</html>", b"x" * 5_000_001):
            with self.subTest(size=len(body)), self.assertRaisesRegex(gemini.AIError, "answered unreadably"):
                self.generate(body)

    def test_an_http_error_names_the_status(self):
        with self.assertRaisesRegex(gemini.AIError, r"HTTP 404\. Check the model ID"):
            gemini.generate_json("p", "key", "model", scripted_opener(http_error(404)))

    def test_a_bad_model_id_is_refused_before_any_request(self):
        opener = raw_opener()
        for model in ("", "models/../x", "a b"):
            with self.subTest(model=model), self.assertRaisesRegex(gemini.AIError, "GEMINI_MODEL"):
                gemini.generate_json("p", "key", model, opener)
        self.assertEqual(opener.sent, [])

    def test_embed_checks_the_shape_of_the_reply(self):
        good = {"embeddings": [{"values": [0.1] * 4}, {"values": [0.2] * 4}]}
        opener = raw_opener(good)
        self.assertEqual(len(gemini.embed(["a", "b"], "key", "m", "RETRIEVAL_DOCUMENT", opener, dimensions=4)), 2)
        url, body = opener.sent[0]
        self.assertTrue(url.endswith("/m:batchEmbedContents"))
        self.assertEqual({r["taskType"] for r in body["requests"]}, {"RETRIEVAL_DOCUMENT"})
        for bad, message in [({"embeddings": [{"values": [0.1] * 4}]}, "wrong number or size"),
                             ({"embeddings": [{"values": [0.1] * 3}] * 2}, "wrong number or size"),
                             ({"embedding": []}, "unexpected format"), ({"embeddings": [{}] * 2}, "unexpected format")]:
            with self.subTest(bad=bad), self.assertRaisesRegex(gemini.AIError, message):
                gemini.embed(["a", "b"], "key", "m", "RETRIEVAL_DOCUMENT", raw_opener(bad), dimensions=4)

    def test_the_gemini_embedder_batches_and_normalises(self):
        from app.embeddings import GeminiEmbedder
        replies = [{"embeddings": [{"values": [3.0, 4.0] + [0.0] * 766}] * n} for n in (100, 100, 50)]
        replies[2]["embeddings"] = [{"values": [0.0] * 768}] + replies[2]["embeddings"][1:]     # a zero vector
        opener = raw_opener(*replies)
        vectors = GeminiEmbedder("key", "m", opener).embed_documents([f"t{i}" for i in range(250)])
        self.assertEqual([len(body["requests"]) for _, body in opener.sent], [100, 100, 50])
        self.assertEqual(vectors.shape, (250, 768))
        self.assertAlmostEqual(float(vectors[0][0]), 0.6, places=5)
        self.assertAlmostEqual(float((vectors[1] ** 2).sum()), 1.0, places=5)
        self.assertEqual(float(abs(vectors[200]).sum()), 0.0)                   # left as zero, not NaN
        query = raw_opener({"embeddings": [{"values": [0.0, 2.0] + [0.0] * 766}]})
        self.assertEqual(float(GeminiEmbedder("key", "m", query).embed_query("q")[1]), 1.0)
        self.assertEqual(query.sent[0][1]["requests"][0]["taskType"], "RETRIEVAL_QUERY")

    def test_the_gemini_embedder_needs_a_key(self):
        from app.embeddings import make_embedder
        settings = load_settings({"EMBEDDER": "gemini"})
        with self.assertRaisesRegex(gemini.AIError, "needs GEMINI_API_KEY"):
            make_embedder(settings)


class RenamedEmbedder(HashingEmbedder):
    """Same vectors as the hashing embedder under another name, as if the document came from another embedder."""
    name = "previous-embedder"


class BrokenEmbedder(HashingEmbedder):
    def embed_documents(self, texts):
        raise gemini.AIError("Gemini is down.")


class ReembedTests(AppTestCase):
    """At start-up, documents with no vectors for the current embedder are re-embedded from their stored text."""

    def store_with(self, embedder):
        store = Store(self.settings, embedder)
        self.addCleanup(store.engine.dispose)
        return store

    def test_documents_from_another_embedder_are_reembedded_at_startup(self):
        old = self.store_with(RenamedEmbedder())
        doc, _ = old.add_document("harbor.pdf", report_pdf())
        old.engine.dispose()
        self.client_with(NET_INCOME)
        health = self.client.get("/api/health").json()
        self.assertEqual((health["passages_indexed"], health["documents_not_indexed"]), (doc["chunks"], 0))
        self.assertEqual(self.client.get("/api/documents").json()[0]["embedder"], HashingEmbedder.name)
        r = self.client.post("/api/ask", json={"question": "What was net income?"}).json()
        self.assertEqual(r["status"], "answered")
        again = TestClient(create_app(self.settings, fake_gemini()))           # nothing left to re-embed
        self.assertEqual(again.app.state.store.reembed_stale(), 0)
        again.app.state.store.engine.dispose()

    def test_a_failed_reembedding_does_not_stop_the_service(self):
        old = self.store_with(RenamedEmbedder())
        old.add_document("harbor.pdf", report_pdf())
        old.engine.dispose()
        with self.assertLogs("app.store", "WARNING"):
            store = self.store_with(BrokenEmbedder())
        self.assertEqual((store.stats()["passages_indexed"], store.stats()["documents_not_indexed"]), (0, 1))


class MeetingEmbedder(HashingEmbedder):
    """Holds each upload until `parties` uploads are embedding at once, so they race to store the same file."""

    def __init__(self, parties=2):
        self.barrier = threading.Barrier(parties, timeout=10)

    def embed_documents(self, texts):
        if len(texts) > 1:                  # an upload, not a start-up re-embedding of nothing
            self.barrier.wait()
        return super().embed_documents(texts)


class LockCheckingIndex:
    """Wraps the FAISS index and records whether the store's lock was held during each search."""

    def __init__(self, index, lock):
        self.index, self.lock, self.searches = index, lock, []

    def __getattr__(self, name):
        return getattr(self.index, name)

    def search(self, *args, **kwargs):
        self.searches.append(self.lock.locked())
        return self.index.search(*args, **kwargs)


class ConcurrencyTests(AppTestCase):
    """Known issue 9: simultaneous uploads of one file hit the unique constraint (a 500); search ran unlocked."""

    def store_with(self, embedder):
        store = Store(self.settings, embedder)
        self.addCleanup(store.engine.dispose)
        return store

    def test_two_simultaneous_uploads_of_one_file_store_it_once(self):
        store = self.store_with(MeetingEmbedder())
        data, results, errors = report_pdf(), [], []

        def upload(name):
            try:
                results.append(store.add_document(name, data))
            except Exception as exc:        # noqa: BLE001 - the test reports it
                errors.append(exc)
        threads = [threading.Thread(target=upload, args=(n,)) for n in ("a.pdf", "b.pdf")]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(sorted(created for _, created in results), [False, True])
        self.assertEqual(results[0][0]["id"], results[1][0]["id"])
        self.assertEqual(len(store.list_documents()), 1)
        self.assertEqual(store.stats()["passages_indexed"], results[0][0]["chunks"])

    def test_another_process_storing_the_file_first_is_not_an_error(self):
        """The unique constraint can still fire when another engine process wins the race; the stored
        document is returned instead of a 500."""
        store = self.store_with(HashingEmbedder())
        first, _ = store.add_document("a.pdf", report_pdf())
        real = store._find_by_sha
        with mock.patch.object(store, "_find_by_sha", side_effect=[None, None, real(first["sha256"])]):
            doc, created = store.add_document("b.pdf", report_pdf())
        self.assertEqual((doc["id"], created), (first["id"], False))
        self.assertEqual(store.stats()["passages_indexed"], first["chunks"])

    def test_search_holds_the_lock(self):
        store = self.store_with(HashingEmbedder())
        doc, _ = store.add_document("a.pdf", report_pdf())
        store.index = LockCheckingIndex(store.index, store.lock)
        store.search("What was net income?", 5)
        store.search("What was net income?", 5, [doc["id"]])
        self.assertEqual(store.index.searches, [True, True])


class MigrationTests(AppTestCase):
    """Known issue 10: a database created before a column was added (chunks.context) failed at runtime."""

    def create_old_database(self):
        """The schema before chunks.context existed, with one document and one passage in it."""
        from sqlalchemy import Column, DateTime, ForeignKey, Integer, LargeBinary, MetaData, String, Table, Text
        from app.store import now
        old = MetaData()
        docs = Table("documents", old,
                     Column("id", Integer, primary_key=True, autoincrement=True),
                     Column("filename", String(255), nullable=False),
                     Column("sha256", String(64), nullable=False, unique=True),
                     Column("size_bytes", Integer, nullable=False), Column("pages", Integer, nullable=False),
                     Column("chunks", Integer, nullable=False), Column("embedder", String(100), nullable=False),
                     Column("uploaded_at", DateTime(timezone=True), nullable=False))
        passages = Table("chunks", old,
                         Column("id", Integer, primary_key=True, autoincrement=True),
                         Column("document_id", Integer, ForeignKey("documents.id", ondelete="CASCADE"), nullable=False),
                         Column("page", Integer, nullable=False), Column("ordinal", Integer, nullable=False),
                         Column("text", Text, nullable=False), Column("embedding", LargeBinary, nullable=False))
        self.settings.data_dir.mkdir(parents=True, exist_ok=True)
        engine = create_engine(self.settings.database_url)
        old.create_all(engine)
        text_ = "Net income: 3,260"
        with engine.begin() as conn:
            self.old_id = conn.execute(docs.insert().values(
                filename="old.txt", sha256="0" * 64, size_bytes=17, pages=1, chunks=1, embedder=HashingEmbedder.name,
                uploaded_at=now())).inserted_primary_key[0]
            conn.execute(passages.insert().values(document_id=self.old_id, page=1, ordinal=0, text=text_,
                                                  embedding=HashingEmbedder().embed_documents([text_])[0].tobytes()))
        engine.dispose()

    def test_an_older_database_gains_the_missing_columns_at_start_up(self):
        self.create_old_database()
        store = Store(self.settings, HashingEmbedder())
        self.addCleanup(store.engine.dispose)
        hits = store.search("What was net income?", 5)
        self.assertEqual([(h["text"], h["context"]) for h in hits], [("Net income: 3,260", "")])
        self.assertEqual(store.page_text(self.old_id, 1), "Net income: 3,260")
        doc, created = store.add_document("new.txt", b"Statement of Income\n(in thousands)\nInterest income: 21,870")
        self.assertTrue(created)

    def test_the_migration_is_idempotent(self):
        from app.store import add_missing_columns
        self.create_old_database()
        first = Store(self.settings, HashingEmbedder())
        self.addCleanup(first.engine.dispose)
        self.assertEqual(add_missing_columns(first.engine), [])
        second = Store(self.settings, HashingEmbedder())          # a restart on the migrated database
        self.addCleanup(second.engine.dispose)
        self.assertEqual(second.stats()["passages_indexed"], 1)

    def test_a_current_database_needs_nothing(self):
        store = Store(self.settings, HashingEmbedder())
        self.addCleanup(store.engine.dispose)
        from app.store import add_missing_columns
        self.assertEqual(add_missing_columns(store.engine), [])


class SpaRoutingTests(AppTestCase):
    """With the web page built, an unknown /api/* path is a JSON 404, not the page."""

    def setUp(self):
        super().setUp()
        dist = Path(self.tmp.name) / "dist"
        (dist / "assets").mkdir(parents=True)
        (dist / "index.html").write_text("<!doctype html><title>app</title>")
        patcher = mock.patch.object(main_module, "FRONTEND", dist)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_unknown_api_path_is_a_json_404(self):
        self.client_with()
        for path in ("/api/does-not-exist", "/api/documents/1/extra", "/api"):
            with self.subTest(path=path):
                r = self.client.get(path)
                self.assertEqual(r.status_code, 404)
                self.assertTrue(r.headers["content-type"].startswith("application/json"))
                self.assertEqual(r.json(), {"detail": "No such API endpoint."})

    def test_other_paths_still_get_the_web_page(self):
        self.client_with()
        r = self.client.get("/review/queue")
        self.assertEqual(r.status_code, 200)
        self.assertIn("text/html", r.headers["content-type"])
        self.assertEqual(self.client.get("/api/health").status_code, 200)
        self.assertEqual(self.client.get("/apiary").status_code, 200)        # only the api/ prefix is reserved


NET_COST = passage("Statement of Net Cost\nNet cost of operations 1,833 billion\nTotal revenue 5,235 billion")


class FigureContextTests(unittest.TestCase):
    """quote-and-figure/4: each figure keeps its quote's scale, sign, direction and line item."""

    QUOTE = "Net cost of operations 1,833 billion"

    def check(self, text, *quotes, p=NET_COST, question="", page_text=None):
        return verify(answer(text, *(quotes or (self.QUOTE,))), [p], "m", question, page_text=page_text)

    def test_the_right_figure_passes(self):
        r = self.check("The net cost of operations was 1,833 billion.")
        self.assertEqual(r["status"], "answered", r.get("reason"))

    def test_review_findings_are_withheld(self):
        for text, why in (("The net cost of operations was 1,833 million.", "billions in the source"),
                          ("Total revenue was 1,833 billion.", "cost operations"),
                          ("The government ran a surplus of 1,833 billion.", "opposite")):
            r = self.check(text)
            self.assertEqual(r["status"], "unverified", text)
            self.assertIn(why, r["reason"], text)
            self.assertIsNone(r["answer"])

    def test_scale_from_the_page_header(self):
        self.assertEqual(verify(answer("Net income was 3,260 thousand.", "Net income: 3,260"), [STATEMENT], "m")["status"],
                         "answered")
        r = verify(answer("Net income was 3,260 million.", "Net income: 3,260"), [STATEMENT], "m")
        self.assertEqual(r["status"], "unverified")
        self.assertIn("thousands in the source, not millions", r["reason"])
        self.assertEqual(verify(answer("Net income was $3.3bn.", "Net income was $3.3 billion"),
                                [passage("Net income was $3.3 billion")], "m")["status"], "answered")
        self.assertEqual(verify(answer("Net income was $3.3m.", "Net income was $3.3 billion"),
                                [passage("Net income was $3.3 billion")], "m")["status"], "unverified")

    def test_a_figure_in_parentheses_is_negative(self):
        page = passage("Net Income (Loss) 15,259,556 (9,378,885)")
        quote = "Net Income (Loss) 15,259,556 (9,378,885)"
        self.assertEqual(verify(answer("In 2023 the fund had a net loss of $9,378,885 thousand.", quote), [page], "m",
                                "Net income in 2023?")["status"], "answered")
        self.assertEqual(verify(answer("In 2023 net income (loss) was (9,378,885) thousand.", quote), [page], "m",
                                "Net income in 2023?")["status"], "answered")
        r = verify(answer("In 2023 net income was 9,378,885 thousand.", quote), [page], "m", "Net income in 2023?")
        self.assertEqual(r["status"], "unverified")
        self.assertIn("negative in the source", r["reason"])

    def test_a_decrease_is_not_an_increase(self):
        q = "The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion and net operating cost"
        p = passage(q)
        r = verify(answer("The budget deficit increased by $41.4 billion (2.3 percent) to $1.8 trillion.", q), [p], "m")
        self.assertEqual(r["status"], "unverified")
        self.assertIn("opposite", r["reason"])

    def test_the_documented_demo_answers_still_pass(self):
        """The answers and quotes recorded in docs/DEMO-QUESTIONS.md (3 of 3 runs each under /3)."""
        cases = [
            ("For fiscal year 2025, the budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion.",
             "• The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion and net operating cost"),
            ("During FY 2025, the government's gross costs were $8.1 trillion.",
             "• The government's gross costs of $8.1 trillion, less $752.2 billion in revenues earned for goods and"),
            ("The government's gross costs were $8.1 trillion in FY 2025.",
             "• The government's gross costs of $8.1 trillion, less $752.2 billion in revenues earned for goods and"),
            ("The debt-to-GDP ratio was 99 percent at the end of FY 2025.",
             "The debt was 99 percent of GDP at the end of FY 2025."),
            ("The Financial Report is prepared from the financial information provided by 167 federal consolidation "
             "entities, and there are a total of 167 entities that meet the consolidation criteria.",
             "The Financial Report is prepared from the financial information provided by 167 federal consolidation"),
            ("A total of 167 federal consolidation entities provided financial information for the Financial Report.",
             "The Financial Report is prepared from the financial information provided by 167 federal consolidation"),
            ("The Financial Report is prepared from financial information provided by 167 federal consolidation entities.",
             "The Financial Report is prepared from the financial information provided by 167 federal consolidation"),
        ]
        for text, quote in cases:
            r = verify(answer(text, quote), [passage(quote + " entities.")], "m", "FY 2025?")
            self.assertEqual(r["status"], "answered", f"{text}: {r.get('reason')}")
        for text in (DIF_ANSWER, DIF_ANSWER.replace("net income", "Net Income")):
            r = verify(answer(text, "Net Income (Loss) 15,259,556 (9,378,885)"), [DIF_ROW], "m", DIF_QUESTION,
                       page_text=dif_page)
            self.assertEqual(r["status"], "answered", f"{text}: {r.get('reason')}")


if __name__ == "__main__":
    unittest.main()
