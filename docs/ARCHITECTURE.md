# Architecture (current state)

This describes the code as of the hackathon submission (9 December 2026), not as intended. Where
the README or other docs disagree with the code, this file follows the code and says so. Section 9
lists everything that looks broken or untested.

## 1. Overview

An analyst uploads financial reports (PDF, TXT or MD). The app splits each one into page-bounded
passages, embeds them and indexes them in FAISS. A question retrieves the top passages, and Gemini answers
from them only, returning JSON with exact quotes. Code then checks every quote and every figure
against the retrieved text before the answer is shown. Answers that fail the check are withheld, and
"not found" is reported honestly. Every question and outcome is logged for a human review queue and a usage report.
The Node services built on it for the hackathon (gateway, facilitator, buyer) are in sections 10 to 13; payment and
audit are in section 13.

```
backend/app/        FastAPI app: config, document reading, embeddings, Gemini client, store, answer + verifier
backend/tests/      unittest suite (offline; fake Gemini opener; optional PostgreSQL via TEST_DATABASE_URL)
frontend/src/       React 19 + TypeScript single-page app (Vite), served by FastAPI from frontend/dist
evaluation/         25-question evaluation, go-live gate, committed results
documents/          the three public U.S. government reports used for evaluation (410 pages)
docs/               problem statement, user stories, risk note, UAT, implementation playbook, this file
gateway/            x402 seller (Node): paid /ask, /mcp and /a2a, audit chain and anchoring, Agent Card, dashboard, /try, /prove
facilitator/        x402 facilitator (Node): verifies and settles Concordium payments, sponsors the fees
buyer/              buyer agent (Node): registry discovery, card and badge checks, identity proofs, pays only for verified answers
.github/workflows/  CI (backend on PostgreSQL and Windows, offline eval, frontend test + build)
```

## 2. Components

| File | Responsibility |
| --- | --- |
| `backend/app/config.py` | `Settings` from environment variables: `DATABASE_URL` (default SQLite at `DATA_DIR/app.db`), `DATA_DIR` (default `./data`), `GEMINI_API_KEY`, `GEMINI_MODEL`, `EMBEDDER` (`gemini` or `hashing`; **default `gemini` if a key is set, else `hashing`**), `GEMINI_EMBEDDING_MODEL` (default `gemini-embedding-001`), `MAX_UPLOAD_MB` (default 25, 1–500), `MAX_PAGES` (default 600, 1–10,000) and `TOP_K` (default 10, 1–50); a value outside its range or not a whole number stops start-up with a `ValueError` naming the variable. `ai_enabled` needs both key and model. |
| `backend/app/documents.py` | `read_pages`: PDFs through pypdf (rejects non-`%PDF` bytes, encrypted files, more than `max_pages`, unreadable files), and `.txt`/`.md` as one UTF-8 page. Rejects files with no text at all (scanned PDFs). `clean` normalises NBSP, curly apostrophes, dashes and whitespace. `chunk_pages` splits each page on line breaks into passages of about 1,000 characters with 200 characters of overlap, **never crossing a page**. `page_context` finds a units note such as `(Dollars in Thousands)` and a year-column line such as `2024 2023` anywhere on the page and stores whichever parts a passage lacks in `Chunk.context`. That context goes to the model and the UI but is **not embedded**. |
| `backend/app/embeddings.py` | `HashingEmbedder` (`hashing-v1`, 2,048 dims): signed CRC32 hashing of lowercase words and word pairs, log-scaled and L2-normalised. Lexical and offline. `GeminiEmbedder` (`gemini:<model>:768`): batches of 100, task types `RETRIEVAL_DOCUMENT` and `RETRIEVAL_QUERY`, L2-normalised. `make_embedder` picks one from settings. |
| `backend/app/gemini.py` | Minimal REST client on `urllib` with an injectable `opener` (tests use a fake one). `generate_json`: temperature 0, `responseMimeType: application/json`, requires `finishReason == "STOP"`, drops `thought` parts, parses JSON. `embed`: `batchEmbedContents` and checks the count and size of the vectors. Every failure raises `AIError` with a user-safe message. Responses are capped at 5 MB. |
| `backend/app/store.py` | SQLAlchemy Core tables (see section 3) plus an in-memory FAISS `IndexIDMap(IndexFlatIP)` keyed by chunk id. At start-up it adds columns an older database lacks (`add_missing_columns`), re-embeds documents stored under another embedder, and rebuilds FAISS from stored vectors **made by the current embedder only**. `add_document` dedupes by SHA-256, reads and embeds outside the lock, then repeats the duplicate check under the lock before inserting (a duplicate stored by another embedder is re-indexed; a unique-constraint race returns the stored document). Vectors go into FAISS only after the rows are committed. `search` runs the FAISS search under the same lock and returns the top-k passages with filename, page, context and score. With `document_ids` the filter runs inside FAISS (`IDSelectorBatch` over those documents' chunk ids); an empty list selects nothing. It also holds `log_question`, `review_queue`, `record_review`, `usage_report` and `stats`. |
| `backend/app/answer.py` | `build_prompt`, `verify` (the verifier, section 5), `verification_summary` (verifier version, citations and figures checked) and `answer_question` (the orchestration, section 4). |
| `backend/app/sources.py` + `documents/sources.json` | The official public source of each shipped PDF, keyed by the file's SHA-256: title, publisher and URL (FDIC, SEC, Treasury). `/api/ask` adds `title`, `publisher` and `source_url` (`URL#page=N`, N = PDF page position) to every citation. Unknown (uploaded) files keep their filename as title and get `source_url: null`. |
| `backend/app/main.py` | `create_app(settings=None, opener=None)` FastAPI factory, the endpoints (section 6), and the built SPA served from `frontend/dist` (`/assets` static mount plus a catch-all GET returning `index.html`). |
| `frontend/src/App.tsx` | Layout, question form, example questions and the list of exchanges (newest first). Sends `document_ids` only when some documents are unticked. |
| `frontend/src/components/DocumentPanel.tsx` | Upload (button or drag-and-drop, several files sequentially) with the server's upload limit from `/api/health` (`uploadHint`), document list with include/exclude ticks, remove with a confirm dialog, and an engine line built from `/api/health`. |
| `frontend/src/components/AnswerView.tsx` | Verdict label per status. For `answered`: one evidence slip per passage (`groupByPassage`) with all its quotes highlighted. For `unverified`, `error` and `no_ai`: the reason and the top 3 retrieved passages. |
| `frontend/src/highlight.ts` | Finds quotes in a passage using the same normalisation as the server (case, curly quotes, NBSP, all whitespace ignored), maps the matches back to original offsets and merges overlapping ranges. |
| `frontend/src/api.ts`, `types.ts` | Fetch wrapper (turns FastAPI `detail` into an `Error`) and response types. |
| `evaluation/run_eval.py` | Indexes `documents/*.pdf` into a throwaway SQLite store, asks the 25 questions in `questions.json`, grades them and writes `results/<retrieval|answers>-<embedder>.{json,md}`. A question that fails with HTTP 429, a 5xx or a timeout is asked again up to 3 times (waits of 10, 20 and 40 s); the summary counts the ones that still end in `error`. |
| `evaluation/go_live.py` + `go_live_criteria.json` | Compares an evaluation summary with the agreed criteria and writes `results/go-live.md`. Exit codes: 0 GO, 1 NO-GO, 2 NOT READY. A missing results file is refused (error message, exit 2, nothing written). |

## 3. Data model

Created with `metadata.create_all`. At every start, `add_missing_columns` adds any column defined here that an
older database lacks (a NOT NULL one with its default, such as `chunks.context` with `''`). That is the only migration:
nothing is renamed, retyped or dropped.

| Table | Columns (key ones) |
| --- | --- |
| `documents` | `id`, `filename`, `sha256` (unique, never returned by the API), `size_bytes`, `pages`, `chunks`, `embedder`, `uploaded_at` |
| `chunks` | `id` (also the FAISS id), `document_id` (FK, cascade), `page`, `ordinal`, `text`, `context`, `embedding` (float32 bytes) |
| `questions` | `id`, `asked_at`, `question`, `status`, `answer`, `citations` (JSON), `model`, `latency_ms` |
| `reviews` | `id`, `question_id` (FK, unique: one current review per question), `decision`, `reviewer`, `note`, `reviewed_at` |

PostgreSQL (`postgresql+psycopg://…`, see `docker-compose.yml`) or SQLite (the default, with `PRAGMA foreign_keys = ON`).
FAISS lives only in memory and is rebuilt from `chunks` on every start, without re-embedding.

## 4. How an answer is made

**Upload** (`POST /api/documents`): read up to `MAX_UPLOAD_MB` (25 MB) → `read_pages` → `chunk_pages` (+ `page_context`)
→ `embed_documents(text only)` → insert `documents` + `chunks` → add vectors to FAISS.

**Ask** (`POST /api/ask` → `answer_question`):

```
question ─> embed_query ─> FAISS top_k=10 (optionally only the passages of document_ids; [] selects none)
   │
   ├─ no passages ────────────────> not_found  (reason: no documents uploaded / none selected / selection has no passages)
   ├─ no key/model (ai disabled) ─> no_ai      (the passages, no generated answer)
   └─ build_prompt: [P1..P10] (filename, page) + "[Stated elsewhere on this page: …]" + text + question
          │
          ├─ Gemini fails (AIError) ─> error   (reason + passages)
          └─ JSON {found, answer, citations:[{passage:"P3", quote:"…"}]}
                 │
                 (fault-injection demo only: inject_fault alters one figure in the answer here)
                 │
                 verify(...) ─> answered | not_found | unverified
   │
   └─ response = verify result + "passages" (all retrieved) + latency_ms; logged in `questions`
```

If embedding the *question* fails (Gemini embedder), `/api/ask` returns HTTP 502 and the question is not logged.

| Status | When | UI label |
| --- | --- | --- |
| `answered` | Passed every verifier rule | "Checked against the source" |
| `not_found` | Model returned `found: false`, or nothing was retrieved | "Not in these documents" |
| `unverified` | Model answered but the evidence failed a rule; `answer` is `null` and `reason` says why | "Answer withheld" |
| `no_ai` | No Gemini key/model configured | "Relevant passages" |
| `error` | Gemini could not be reached or returned unusable output | "Could not answer" |

`error` is logged and goes to the review queue with `unverified` and `not_found`. The outcome table in
`docs/ORIGINAL-README.md` lists all five.

## 5. Verifier rules (`backend/app/answer.py`, `verify`)

`normalise(text)` folds curly single and double quotes to straight ones, removes **all** whitespace and
lowercases. This tolerates PDF extraction artefacts like "de creased" and "b illion".

There are two rule sets, chosen with `VERIFY_MODE`:

- **`strict`** is the default, and the rule set paid answers are judged by. Its verifier version is `quote-and-figure/4`
  (`/3` was the same without the figure-meaning rule in 8 below; `/2` also lacked the date rule in 7).
- **`lenient`** is the earlier behaviour (`quote-and-figure/1`). Every API response names the version that judged it.

Applied in order:

1. If the model output is not a dict with a boolean `found`, the result is `unverified` ("not in the expected format").
2. If `found` is `false`, the result is `not_found` with the answer "Not found in these documents."
3. Each citation is checked:
   - `passage` (brackets and spaces stripped) must be one of the retrieved labels `P1…Pn`. Otherwise it is
     rejected as "a citation pointed at no retrieved passage".
   - `quote` must be a string of **at least 8 characters after normalising**. Otherwise it is rejected as
     "a quote … was missing or too short to check".
   - `normalise(quote)` must be a substring of `normalise(passage.text)`. The page `context` doesn't count.
     Otherwise it is rejected as "a quote was not found word for word on <file> page <n>".
   - A non-dict citation is rejected in strict mode and skipped in lenient mode.
   - Rejected citations are returned in `rejected_citations`.
4. If the answer is empty, the result is `unverified`.
5. If no citation is valid, the result is `unverified`.
6. **Strict only:** if any citation was rejected, the result is `unverified` ("Every citation must check out, but …").
7. Number check. The answer's numbers are matched by `\d[\d,]*(?:\.\d+)?` with commas removed. A thousands
   group split by a space after its comma ("15, 259,556") counts as one number.
   - **Strict:** every number in the answer, **single digits included**, must appear in a **cited quote**.
     The only other numbers allowed are:
     - years and units in the page `context` of a cited passage (for example "2024" from
       "(Dollars in Thousands); columns: 2024 2023");
     - **years** (19xx/20xx) named in the question;
     - **the day of a date** (`/3`): in "December 31, 2024", "Dec. 31st" or "31 December", the day is allowed
       when that month and day are written together on a **cited page** (any order, ignoring spacing and case),
       for example in the header "For the Years Ended December 31". The page is read whole with
       `Store.page_text(document_id, page)`, not just the retrieved passage. Only the day is excused: the year
       still needs the usual support, a day the cited pages don't show ("December 30") is withheld, and every
       other figure on the page still needs a quote. "May 3,500" is not read as a date.
   - **Lenient:** every number of two or more digits must appear in the whole text of the cited passages or in the question.
   - Otherwise the result is `unverified`, and the reason lists the figures. Calculated, rounded or converted
     figures are withheld by design.
8. **Strict only, figure meaning** (`/4`, `figure_context_problems`): each figure must keep its quote's meaning.
   - scale: "million" is not "billion" (word, abbreviation, or the page's "in thousands" header);
   - sign: "(1,833)" or a minus is negative;
   - direction: what the line is (a deficit or a net cost is not a surplus) and how it moved (a decrease is not
     an increase);
   - line item: the quote's words next to the figure must be named in the answer (word overlap within a few
     words of the figure).
   Otherwise the result is `unverified`, and the reason names the figure and the problem.
9. Otherwise the result is `answered`, with the trimmed answer and the valid citations (each carries chunk id,
   document, page, quote, full passage and context).

The prompt also tells the model to copy numbers exactly, not to calculate, to use the context note for units
and years but quote only the passage text, and to keep answers to 1–3 sentences. Those instructions are
requests to the model. Only rules 1–9 are enforced.

## 6. HTTP endpoints (`backend/app/main.py`)

| Method and path | Request | Response | Errors |
| --- | --- | --- | --- |
| `GET /api/health` | – | `ok`, `ai_enabled`, `documents`, `documents_not_indexed`, `passages_indexed`, `questions_logged`, `embedder`, `database`, `max_upload_mb`, `max_pages`, `top_k` | – |
| `GET /api/documents` | – | list of documents (no `sha256`) | – |
| `POST /api/documents` | multipart `file` | 201 `{document, created}` (`created: false` for a duplicate, also when two uploads of one file race) | 413 over `MAX_UPLOAD_MB`, 400 unreadable or unsupported file or over `MAX_PAGES`, 502 embedding failed |
| `DELETE /api/documents/{id}` | – | 204 | 404 |
| `POST /api/ask` | `{question: 3–1000 chars, document_ids?: int[] \| null, fault_injection?: bool}`. `document_ids` null or omitted searches every document; a list searches only those, and `[]` selects none (`not_found`, "No documents were selected.", Gemini not called). `fault_injection` is the labelled demo: honoured only with `DEMO_FAULT_INJECTION=1` on the engine; the result then carries `fault_injection {applied, original, injected, reason?}` | result from section 4 + `passages` + `latency_ms` + `verification` `{verifier_version, citations_checked, citations_verified, figures_checked, figures_verified}`; each citation also carries `document_sha256`, `title`, `publisher` and `source_url` | 422 validation, 502 question embedding failed |
| `GET /api/review-queue?limit=50` | `limit` clamped to 1–500 | unreviewed `unverified`/`not_found`/`error` questions, oldest first | – |
| `POST /api/reviews/{question_id}` | `{decision, reviewer: 1–100 chars, note?: ≤2000}`; decision ∈ `confirmed_gap`, `answer_found`, `retrieval_miss`, `document_missing`, `other` | 201 the review (a later review replaces the earlier one) | 422 bad decision or reviewer, 404 no such question, 409 the question's outcome is not one that is reviewed (`answered`, `no_ai`) |
| `GET /api/usage` | – | `questions`, first and last timestamps, `by_status`, `answered_share`, `withheld_share`, `not_found_share`, `errors`, `error_share`, `median_latency_ms` (true median), `needs_review`, `reviewed` and `review_decisions` (reviews of reviewable outcomes only), `awaiting_review` | – |
| `GET /assets/*`, `GET /{path}` | – | built frontend (only if `frontend/dist` exists) | – |

There is no authentication. The problem statement treats the app as a single-user tool.

## 7. How to run

Python 3.10+ and Node 20+ (CI uses Node 22).

```bash
python -m pip install -r backend/requirements-dev.txt
```

```bash
cd frontend && npm install && npm run build && cd ..
```

```bash
uvicorn app.main:create_app --factory --app-dir backend
```

Open http://localhost:8000. Settings come from the environment (`.env.example` lists them; the app does
not load `.env` itself). Without `GEMINI_API_KEY` + `GEMINI_MODEL` the app runs offline: hashing
search and `no_ai` results.

- PostgreSQL: run `docker compose up -d`, then `DATABASE_URL=postgresql+psycopg://fda:fda@localhost:5432/fda`.
- Frontend dev server: `npm run dev` in `frontend/` (port 5173, proxies `/api` to port 8000).
- Tests: `cd backend && python -m unittest discover -s tests -t . -v`, then `cd frontend && npm test`.
  Set `TEST_DATABASE_URL` to run the backend tests on PostgreSQL. The tests drop their tables first.
- Offline evaluation (retrieval only): `python evaluation/run_eval.py`. Full evaluation:
  `python evaluation/run_eval.py --answers` (needs a key; `--embedder hashing` keeps retrieval offline;
  `--delay` spaces out requests).
- Go-live gate: `python evaluation/go_live.py [--results <file>]`. It defaults to
  `evaluation/results/answers-gemini.json`, which is not committed, so without `--results` it refuses to run
  and writes nothing. The recorded decision comes from `--results evaluation/results/answers-hashing.json`.

## 8. What is tested

Measured on this branch (2026-12-08): **132 backend tests pass** (Python 3.13, SQLite, also with
`-X dev -W error::ResourceWarning`) and **8 frontend tests pass**. `npm run build` succeeds. The table below is the
original 27-test breakdown; the later tests are listed after it.

**`backend/tests/test_app.py` (117 tests now; the original 27 below, through `TestClient` with the hashing embedder and a fake Gemini opener)**

| Area | Tests cover |
| --- | --- |
| Upload and documents (8) | page/passage counts and no `sha256` in the response; the same bytes stored once; fake PDF, `.docx` and non-UTF-8 `.txt` rejected with 400 and a message; delete removes passages from the index and a second delete gives 404; FAISS rebuilt from the DB on restart; chunks never cross pages, stay ≤1,100 chars and overlap; units and year columns reach every passage's `context` and the prompt; PDF page limit (via `read_pages` directly) |
| Retrieval (2) | the hashing embedder ranks the right page first for 3 questions on the synthetic report; vectors are unit length |
| Answer and verifier (11) | verified answer with page and quote; invented quote withheld; split-word quote accepted; invented figure withheld and named; numbers from the question allowed; honest `not_found`; citation to `P9` rejected; prompt contains the question and only retrieved passages; `no_ai` without a key; question logged; malformed model output never `answered` |
| Review and usage (6) | queue lists only `not_found` and `unverified`; a reviewed question leaves the queue; the latest review wins; bad decision, missing question or empty reviewer rejected; usage counts and shares; empty usage report |

Added since (besides the verifier, retry, re-embedding and SPA tests): a review of an answered question is refused
with 409 and old reviews of such questions are not counted; `error` outcomes in the queue and the usage report;
the `error` status for HTTP and unusable replies; the 502s from `/api/ask` and `/api/documents`; `gemini.py` error
paths (non-`STOP` finish, invalid JSON, `thought` parts, unreadable and oversize bodies, bad model IDs, `embed`
reply checks), `GeminiEmbedder` batching and normalisation, `make_embedder` without a key; `document_ids`
filtering, including a selected document that ranks below 80 others and `[]`; two simultaneous uploads of one file,
the unique-constraint race and the lock around search; start-up on a database without `chunks.context`; what the
embedder receives (passage text, never the context); `MAX_UPLOAD_MB`, `MAX_PAGES`, `TOP_K` (validation, `/api/health`,
the 413, the page limit through the endpoint, passages retrieved); the true median latency; password-protected
and textless PDFs; `.txt` and `.md` uploads; re-indexing a duplicate stored by another embedder.

**`backend/tests/test_go_live.py` (9 tests):** GO on a good summary; NO-GO on one invented answer or on low
accuracy; a failing non-blocking check doesn't block; a retrieval-only run is NOT READY; an offline summary written to its own temporary file produces NOT READY
and the text "16 of 20 (80%)"; nothing in the tests reads `evaluation/results/`, so re-running the evaluation can't break them;
a missing results file, including the default one, is refused and nothing is written.

**`backend/tests/test_run_eval.py` (6 tests):** 429, 5xx and timeouts are retried with growing waits, also when
embedding the question fails; retries are bounded; other errors and other outcomes are not retried; errors are counted.

**`frontend/src/highlight.test.ts` (6 tests):** highlight a quote; ignore line breaks, extra spaces and case;
split words and spaced-out letters; curly apostrophes; several quotes with overlaps merged; no match leaves the passage unmarked.
**`frontend/src/uploadHint.test.ts` (2 tests):** the upload hint shows the server's limit, and none until it is known.

**CI (`.github/workflows/ci.yml`):** backend tests on PostgreSQL 17 with Python 3.10 and 3.12
(`-X dev -W error::ResourceWarning`), on Windows with SQLite and Python 3.12, then the offline eval (3.12 only, after the tests,
output not checked), and frontend `npm ci`, `npm test` and `npm run build`. No live Gemini call runs anywhere in CI.

**Evaluation results committed in `evaluation/results/`:**

| Run | Retrieval | Answers | Citations | Unanswerable declined | False answers | Gate |
| --- | --- | --- | --- | --- | --- | --- |
| `retrieval-hashing` (2026-12-06, top_k 10) | 17/20 | – | – | – | – | NOT READY |
| `answers-hashing` (2026-11-07, top_k 10, `gemini-3.5-flash-lite` answers, hashing retrieval) | 17/20 | 14/20 | 15/20 | 4/5 | 0 | **NO-GO** (`go-live.md`) |

Gemini-embedding retrieval has never been measured.

## 9. Known issues: broken or untested

Items marked **confirmed** were reproduced on this branch with a scratch copy of the repo. The others come from reading the code.

**Fixed after this was written:**

- **Item 1:** at start-up, `Store.reembed_stale` re-embeds documents stored under another embedder from their
  saved passage text. A failure is logged and retried at the next start. `/api/health` reports `documents_not_indexed`.
  `render.yaml` also pins `EMBEDDER=hashing`.
- **Item 3:** unknown `/api/*` paths return a JSON 404.
- **Item 4:** `test_go_live` writes its own results file.
- **Item 6:**
  - strict mode requires every citation to be valid;
  - it reads figures from the quotes, not the whole passage;
  - it allows years and units from the cited page's context;
  - it checks single digits;
  - it gives short quotes an accurate reason.

  Numbers written as words are still not checked.
- **Figure meaning (2026-12-08, `quote-and-figure/4`):** a figure found in a quote was enough, so a wrong scale
  ("1,833 million" for "1,833 billion"), a wrong line item ("Total revenue was 1,833 billion" from a net-cost quote)
  or a wrong direction ("a surplus of 1,833 billion") was charged. Strict mode now checks scale (word, abbreviation
  or the page's "in thousands" header), sign (parentheses, minus), direction (what the line is; how it moved) and
  line-item words per figure (`figure_context_problems` in `backend/app/answer.py`). The line-item check is word
  overlap within a few words of the figure, so a paraphrase with no shared word is withheld and a wrong line with a
  shared word is not caught.
- **Free outcomes leaked the figure (2026-12-08):** a withheld answer's response still returned the checked quotes.
  Free outcomes now return no answer text and no quotes, and their audit records keep only quote hashes.
- **Gemini outages:** `gemini._post` retries once with backoff on 429, 5xx and timeouts. Each try gets 40 s,
  inside the gateway's 90 s engine timeout.
- **Item 2 (2026-12-08):** `POST /api/reviews/{id}` refuses a question whose outcome is not in `NEEDS_REVIEW` with
  409, and `usage_report` counts only reviews of reviewable outcomes, so `awaiting_review` can't go below zero even
  on a database that already holds such reviews.
- **Item 5, partly (2026-12-08):** `go_live.py` refuses to run when its results file is missing (error, exit 2,
  nothing written), so the default `answers-gemini.json` can no longer replace the committed NO-GO. `run_eval.py`
  retries a question up to 3 times with backoff on 429, 5xx and timeouts and counts the errors left. The outcome table
  in `docs/ORIGINAL-README.md` lists `error`; the `questions.status` comment already did.
- **Item 7 (2026-12-08):** the `document_ids` filter runs inside FAISS (an `IDSelectorBatch` of the selected
  documents' chunk ids), so a selected document's passages are found however low they rank (reproduced: 0 of 3
  before). `document_ids: []` now selects no documents: `not_found` with "No documents were selected." and no Gemini
  call. We chose that over a 422 because the API already treats `null` as "all" and a list as "only these", the web
  page never sends `[]` (it disables asking when every document is unticked), and the gateway passes `[]` through,
  where a free `not_found` is better than an error. A filter that finds nothing says so.
- **Item 8 (2026-12-08):** `error` is in `NEEDS_REVIEW`, so errors reach the review queue, and `/api/usage` reports
  `errors` and `error_share`.
- **Item 9 (2026-12-08):** `add_document` repeats the duplicate check under the lock just before the insert, and an
  `IntegrityError` from another process returns the stored document (reproduced: two threads gave an
  `IntegrityError` before). FAISS changes only after the commit, and `search` runs under the same lock. Embedding
  stays outside the lock.
- **Item 10 (2026-12-08):** `add_missing_columns` runs at every start and adds columns an older database lacks
  (NOT NULL ones with their default). Tested on a database created without `chunks.context`. It only adds columns.
- **Item 11 (2026-12-08):** the test now records what the embedder receives (each passage's stored text, never
  the context) instead of looking for "Page context".
- **Item 12 (2026-12-08):** `MAX_UPLOAD_MB`, `MAX_PAGES` and `TOP_K` are read and range-checked by `load_settings`
  and reported by `/api/health`; the upload hint shows the server's limit; `index.html` no longer loads Google Fonts
  (system font stacks); `median_latency_ms` is the true median.

### Looks broken or inconsistent

1. **Switching embedder silently hides every document (confirmed).** `Store._load_index`
   (`backend/app/store.py:80-88`) loads only vectors from the current embedder. Setting `GEMINI_API_KEY` alone
   changes the default embedder from `hashing` to `gemini` (`config.py:30`). After that, existing documents
   still appear in `/api/documents`, but `passages_indexed` is 0 and every question returns `not_found` with no
   reason. The only fix is to delete and re-upload each document. Nothing tells the user.
2. **Fixed (see above): `awaiting_review` could go negative (confirmed: -1).** `POST /api/reviews/{id}` accepted
   any question, and `usage_report` subtracted every review from `needs_review`.
3. **Unknown API paths return the web page (confirmed).** When `frontend/dist` exists, the catch-all
   `GET /{path:path}` (`main.py:105-107`) answers `GET /api/does-not-exist` with 200 `text/html`
   instead of 404.
4. **Fixed: re-running the offline evaluation broke a test.** `test_go_live.py` used to assert "16 of 20" from
   the committed `retrieval-hashing.json` (produced with top_k 6). It now writes its own results file, and a guard
   test fails if the go-live tests ever read `evaluation/results/`. The committed run was redone with top_k 10: 17 of 20.
5. **Stale and contradictory docs and artifacts.**
   - Fixed: the README, UAT and risk note now say top 10 passages and 17 of 20, matching `config.py` and the committed run.
     `docs/ORIGINAL-README.md` (the old front page) now does too.
   - Fixed: the outcome table omitted the `error` status (now in `docs/ORIGINAL-README.md`; the `questions.status`
     comment already listed it).
   - Fixed: `go_live.py` with no `--results` read the missing `answers-gemini.json` and would overwrite the committed
     **NO-GO** `go-live.md` with NOT READY. It now refuses to run and writes nothing. `docs/ORIGINAL-README.md`
     states the NO-GO; the main README still doesn't mention it.
   - The commit message of `69986e0` says "14 of 18 answered correctly", but the committed summary says 14 of 20.
     (Historical; left as it is.)
   - The committed Gemini run includes 3 HTTP 503 errors (A09, A12, U04) graded as failures, so the NO-GO is partly
     caused by Gemini outages. `run_eval.py` now retries them, but the run has not been redone, so the committed
     NO-GO still includes them.
   - `docs/uat.md` case 17 still says "Not yet run". The user-stories review log is empty, although the
     README says edits are recorded there. The README screenshot's model reply is simulated (the README says so).
6. **Verifier gaps (all confirmed with direct `verify` calls).**
   - A year that appears only in the page `context` (for example "2024" from the year-column line) is not
     allowed in the answer, so a correctly read table figure *with its year* is withheld
     (`answer.py:84`), even though the prompt asks the model to use that context.
   - The number check reads the whole cited passage, not the quote. A figure from a different line of the same passage passes.
   - One valid citation is enough. Other citations can be fabricated and the answer is still `answered`.
     `rejected_citations` is returned but the UI never shows it.
   - A quote shorter than 8 characters gets the misleading reason "pointed at no retrieved passage" (`answer.py:71-72`).
   - Numbers written as words ("three billion") and single-digit numbers are not checked.
7. **Fixed (see above): the document filter could under-fetch (reproduced).** `search` filtered only the top
   `k*8` = 80 hits, and `document_ids: []` meant all documents.
8. **Fixed (see above): `error` outcomes were invisible to reviewers.**
9. **Fixed (see above): concurrency.** Simultaneous uploads of one file returned a 500 (reproduced), and FAISS
   `search` ran without the lock. FAISS is still in-process: several engine processes on one database each keep
   their own index, and one does not see another's uploads until it restarts.
10. **Fixed (see above): no schema migrations.** Only added columns are handled; a renamed, retyped or dropped
    column would still need a hand-written step.
11. **Fixed (see above): a test that checked nothing.**
12. **Fixed (see above):** the hard-coded "up to 25 MB", Google Fonts, the upper median and the fixed limits.

### Untested

Now tested (2026-12-08), all offline with fake openers: the `gemini.py` error paths (HTTP errors, non-`STOP`
finish, invalid JSON, `thought` parts, unreadable and oversize responses, `embed` reply checks), `GeminiEmbedder`
batching and normalisation, `make_embedder` with `EMBEDDER=gemini` but no key; the `error` status in
`answer_question` and the 502s from `/api/ask` and `/api/documents`; the 413 upload limit, password-protected PDFs,
PDFs with no text layer, `.txt`/`.md` uploads and the page limit through the endpoint; `document_ids` filtering;
re-indexing a duplicate after an embedder change; `load_settings` limits and their validation; `run_eval.py`'s
retry and error count. Still untested:

- `gemini._post` against a real socket (only fake openers are used), and the `TEST_DATABASE_URL` run of the new
  tests on PostgreSQL was not done locally (CI runs it).
- Frontend: `highlight.ts` and the upload hint are tested. `App`, `AnswerView` (including `groupByPassage`, UAT
  case 8), the rest of `DocumentPanel` and `api.ts` have no tests, and there is no end-to-end or browser test.
- `run_eval.py` grading and the per-question report: CI runs it but checks none of its output.
- Any live Gemini run (by design). The full evaluation has been run once, against hashing retrieval.

## 10. Identity proofs (gateway, buyer)

Sections 1 to 9 describe the answering engine. This section describes the zero-knowledge identity proofs added for
the hackathon in the Node services (`gateway/`, `buyer/`). The proof module is one file, kept byte-identical in
both packages (`gateway/src/identity.ts`, `buyer/src/identity.ts`; a buyer test asserts they match).

**Making a proof.** `GET /prove` (`gateway/src/prove.ts`) is a page that uses `@concordium/browser-wallet-api-helpers`
(served from `node_modules` at `/prove/helpers.js`) to ask the Concordium Wallet for Web for a verifiable
presentation (Web3 ID, V0). The server builds the request at `GET /prove/request`:
- the statements: `dob` in [18000101, today − 18 years + 1 day) for `adult`; with `PROOF_FACTS` including
  `id-document-valid`, also `idDocExpiresAt` in [today + 90 days, 99990101). Range statements only; nothing revealed.
- the challenge: `sha256` of the binding string (x402 issue #4182):
  - seller: `concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>`
  - buyer: `concordium-x402-buyer-proof:v1|<network>|<account>`

`POST /prove/check` runs the same check as the buyer and the gateway, then the page offers the proof file for
download. Nothing is stored on the server.

**Checking a proof** (`verifyProof` in `identity.ts`), in order, stopping before the verifier if any local check fails:
1. the file is a proof file with one account credential, on testnet;
2. `presentationContext` equals the expected challenge (bound to this use);
3. the issuer is a testnet identity provider (0, 2, 3, 4, 5);
4. the statements imply every required fact as of today, and none reveals an attribute;
5. Concordium's hosted verifier (`CONCORDIUM_VERIFIER_URL`, default
   `https://web3id-verifier.testnet.concordium.com/v0/verify`, 5 s timeout) returns 200, and its challenge and
   statements match the file's. The verifier checks the cryptography and that the credential exists and is active;
   it does not check the challenge, the statements or the issuer, which is why steps 2 to 4 exist;
6. the credential belongs to the expected account: `sha256(credId)` is the address of the account the credential
   opened (its initial credential).

A timeout or an unreachable verifier is a failure, never a pass.

**Seller proof.** The committed `gateway/concordium-proof.json` (`SELLER_PROOF_PATH`) is served byte for byte at
`/.well-known/concordium-proof.json`. In `payingFetch` and `payingMcp` (`buyer/src/pay.ts`, `mcp-pay.ts`), after the
offer passes the registry rules and before anything is signed, `sellerProofChecker` (`buyer/src/seller-identity.ts`)
fetches it from the paid endpoint's origin. It checks it with role seller, that origin and the offer's payTo, which
must already be the on-chain `agentWallet`. The result is cached per origin, payTo and network for the run. A failure
aborts payment creation with `seller_identity_not_verified: <reason>`. The demo, `/try` and the MCP demo show the
step (`seller_identity` event).

**Buyer proof** (`gateway/src/buyer-proof.ts`, `REQUIRE_BUYER_PROOF=1`, live):

```
buyer                                gateway                               verifier   facilitator
  | POST /ask ---------------------->|                                        |           |
  |<---- 402 accepts[...], extensions["concordium-buyer-proof"] = {info: facts, binding, network, issuers, verifier}
  | POST /ask, PAYMENT-SIGNATURE: payload + extensions["concordium-buyer-proof"] = {info (echo), proof}
  |                                  | onBeforeVerify: payer = signedTransaction.header.sender
  |                                  |   no proof -> abort buyer_proof_required (audit: missing)
  |                                  |   verifyProof(role buyer, account payer) -->|           |
  |                                  |   fails -> abort buyer_proof_invalid (audit: invalid)
  |                                  | verify ----------------------------------------------->|
  |                                  | answer, settle only if verified (unchanged) ---------->|
  |<---- answer, receipt, audit_id (record: buyer_proof "verified")
```

- The same hook runs on the MCP tool's own resource server, so `/mcp` declares and enforces the same requirement.
- An abort returns a fresh 402 (MCP: a PaymentRequired result) whose `error` is the reason. The facilitator is
  never called, so a refused buyer's signed transfer is never verified or submitted.
- Every request runs the local checks (binding, issuer, facts as of today, account). Concordium's hosted verifier
  is asked once per proof file and its acceptance reused for `VERIFIER_CACHE_SECONDS` (default 600; 0 asks every
  time); refusals and timeouts are never cached. The handler learns that a payment's proof passed through a one-time
  marker keyed by the payment payload's hash.
- Audit: the full and public halves of the record carry `buyer_proof: "verified" | "missing" | "invalid"` and
  nothing else about the proof. A refusal writes its own record (status `buyer_proof_required` or
  `buyer_proof_invalid`, `settlement_status: "not_attempted"`), so every paid-route request is still logged.
  `npm run audit:verify` counts these records and fails if a refusal was ever settled.
- On the buyer side, `buyerProofExtension` (`buyer/src/buyer-proof.ts`) is an x402 client extension. Only when the
  402 declares the requirement, it adds `proof` to the echoed declaration. The proof comes from `BUYER_PROOF_FILE`
  (default `buyer/proofs/demo-buyer.json`), and only if it is bound to the buyer's own address.
- The PAYMENT-SIGNATURE header grows by about 5 KB with an adult-only proof. The gateway's Node server allows
  64 KiB of headers (default 16 KiB; Render's edge passes up to that).

### In the Agent Card

- The card carries a third extension, `<gateway>/extensions/concordium-identity/v1` (`gateway/src/identity-card.ts`).
  Its params name the seller proof's URL, account, facts and binding, and the buyer requirement: `required`, the
  x402 extension key `concordium-buyer-proof`, facts, binding, and the two refusal reasons. They also give the
  network, identity providers, verifier and audit field. The extension is `required: true` when buyer proofs are.
- The gateway serves the extension's spec at that URI from its own config, including `card_extension`, the exact
  block. `npm run make-card` fetches it from the deployed gateway rather than rebuilding it, so the card cannot
  claim a requirement the gateway does not enforce. A test checks that the block states the same facts, verifier,
  issuers and network as the 402's declaration, and matches `render.yaml`.

## 11. A2A endpoint (`gateway/src/a2a.ts`, buyer `src/a2a-pay.ts`, `src/a2a-ask.ts`)

- `POST /a2a`: A2A 0.3 JSON-RPC. The a2a-x402 extension (v0.2, URI
  `https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2`) is written against A2A 0.3, so the endpoint
  speaks 0.3 (`message/send`, `kind`, `X-A2A-Extensions`). Requests that do not activate the extension are refused
  (`-32600`); the response echoes it.
- Standalone flow: `message/send` (question) → Task `input-required`, `x402.payment.status: payment-required`,
  `x402.payment.required` = the same PaymentRequired as `/ask` and `/mcp` (exact scheme, price, payTo, buyer-proof
  declaration). `message/send` with the `taskId`, `payment-submitted` and `x402.payment.payload` → buyer-proof gate
  (`onBeforeVerify`) → facilitator verify → engine → settle only if billable → `payment-completed` with the receipt.
  Free answers: task `completed`, `payment-verified`, receipt `{success: false, errorReason: "not_billable: <status>"}`,
  charge 0 (the spec has no status for "verified, not charged"). Failures: `payment-failed` with `x402.payment.error`.
- Tasks live in memory for 15 minutes; each is paid once (replays refused). Also `tasks/get`, `tasks/cancel`; streaming
  and push notifications answer `-32004` / `-32003`.
- Audit: one record per paid-for message in the same chain, `request.transport: "a2a"`, `method`, `task_id`.
- Interop: `test/a2a-sdk.test.ts` runs the official `@a2a-js/sdk` 1.3.0 client (v0.3 compat) through the whole flow;
  the buyer uses the same client live.

## 12. Cross-chain link (CIS-8)

- A demonstration EVM key (Sepolia namespace `eip155:11155111`, `secp256k1-compressed`) is registered to the seller
  account in the CIS-8 External Key Registry `<12801,0>` (`registerExternalKey`, proof `ethereum-personal-sign` over
  the CIS-8 canonical bytes) and set as agent 1843's CIS-8004 `external_reference` (`setExternalReference`).
  Script: `gateway/scripts/link-evm.ts`; evidence: `docs/evidence/evm-link.json`. The key was generated in memory for
  this link and discarded after signing.
- Card: the Concordium badge block carries `params.externalReference` as `build_agent_card` emits it (`kind`,
  `namespace`, `identifier` = EVM address, `contractAddress`) plus `keyType` and `publicKey` (Concordium docs example).
  `make-card` reads the link from chain.
- Dashboard: "Cross-chain link" row, read live (`agent_of` + `owner_of_key`), address derived from the on-chain key.
- Buyer: `src/evm-link.ts` checks the card's block against `agent_of` and `owner_of_key` (Active, owned by the agent's
  owner) and derives the address itself; a link the card claims and the chain does not confirm is refused.

## 13. Payment and audit (gateway, facilitator)

- **Payment.** x402 with Concordium's `exact` scheme. The gateway answers `402 Payment Required` (0.05 CCD to the
  on-chain `agentWallet`); the buyer signs a V1 sponsored transfer. The buyer-proof hook runs first (section 10),
  then the facilitator (`facilitator/src/app.ts`) verifies signature, amount, recipient, nonce and balance, all
  before the engine runs.
- **Settle only if billable.** `isBillable` (`gateway/src/billing.ts`): `status == "answered"` and no rejected
  citation. The `onBeforeSettle` hook (`gateway/src/app.ts`) skips settlement for anything else, so the signed
  transfer is never submitted and expires unused. A billable answer is settled: the facilitator co-signs as sponsor
  (only payments to our seller, in CCD, under a cap) and submits. Free outcomes return only status, reason and
  `citations_count`.
- **No settlement without the audit log.** Before settling, the gateway checks that the audit store answers. If it
  does not, nothing is settled, the answer is withheld, and the record is `settle_failed` with `audit_unavailable`.
- **Audit chain** (`gateway/src/audit.ts`). One record per paid-route request in an append-only Postgres table
  (UPDATE, DELETE and TRUNCATE rejected), hash-chained (`record_hash = sha256(prev_hash + record_json)`). The hashed
  public part commits to a salted private part (`private_commitment = sha256(private_json)`).
- **Anchoring** (`gateway/src/anchor.ts`). The head is published in a Concordium RegisterData transaction: by the
  owner at checkpoints (`npm run audit:anchor`, seller key, listed in `docs/evidence/audit-anchors.json`). The
  gateway also has a periodic job (every 30 minutes when the head has moved, from a dedicated account named at
  `/audit/anchoring` and pinned in the Agent Card); it is switched on but, as of 9 December 2026, has not yet
  written an anchor on chain, and on the free plan its timer only runs while the service is awake.
  `npm run audit:verify` replays the chain and checks every anchor it finds on chain.
- **Same rules on every route.** `/ask` (HTTP), `/mcp` (`gateway/src/mcp.ts`) and `/a2a` (section 11) share the
  price, scheme, buyer-proof check, billing rule, audit-before-settle check and audit chain; each record names its
  `transport`.
