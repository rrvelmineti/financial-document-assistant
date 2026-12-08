"""Document metadata and passages in PostgreSQL (or SQLite locally); vectors searched with FAISS."""
import hashlib
import json
import logging
import statistics
import threading
from datetime import datetime, timezone

import faiss
import numpy as np
from sqlalchemy import (JSON, Column, DateTime, ForeignKey, Integer, LargeBinary, MetaData, String, Table, Text,
                        bindparam, create_engine, delete, event, func, insert, inspect, literal, select, update)
from sqlalchemy.exc import IntegrityError

from .documents import chunk_pages, read_pages

log = logging.getLogger(__name__)

metadata = MetaData()

documents = Table(
    "documents", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("filename", String(255), nullable=False),
    Column("sha256", String(64), nullable=False, unique=True),
    Column("size_bytes", Integer, nullable=False),
    Column("pages", Integer, nullable=False),
    Column("chunks", Integer, nullable=False),
    Column("embedder", String(100), nullable=False),
    Column("uploaded_at", DateTime(timezone=True), nullable=False),
)
chunks = Table(
    "chunks", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("document_id", Integer, ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, index=True),
    Column("page", Integer, nullable=False),
    Column("ordinal", Integer, nullable=False),
    Column("text", Text, nullable=False),
    Column("context", Text, nullable=False, default=""),
    Column("embedding", LargeBinary, nullable=False),
)
questions = Table(
    "questions", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("asked_at", DateTime(timezone=True), nullable=False),
    Column("question", Text, nullable=False),
    Column("status", String(20), nullable=False),     # answered | not_found | unverified | no_ai | error
    Column("answer", Text),
    Column("citations", JSON),
    Column("model", String(100)),
    Column("latency_ms", Integer),
)
reviews = Table(
    "reviews", metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("question_id", Integer, ForeignKey("questions.id", ondelete="CASCADE"), nullable=False, unique=True),
    Column("decision", String(20), nullable=False),   # see REVIEW_DECISIONS
    Column("reviewer", String(100), nullable=False),
    Column("note", Text, nullable=False, default=""),
    Column("reviewed_at", DateTime(timezone=True), nullable=False),
)

# Outcomes a person must look at before the business relies on them. An `error` (Gemini unreachable or
# unusable) gave the user no answer at all, so a reviewer sees it too.
NEEDS_REVIEW = ("unverified", "not_found", "error")
# What a reviewer can decide about one of them.
REVIEW_DECISIONS = ("confirmed_gap", "answer_found", "retrieval_miss", "document_missing", "other")


class NotReviewable(ValueError):
    """The question's outcome is not one that a person reviews (see NEEDS_REVIEW)."""


def now():
    return datetime.now(timezone.utc)


def add_missing_columns(engine):
    """A minimal, idempotent migration run at every start: add the columns defined here that an older database
    lacks (for example chunks.context). create_all creates missing tables but never alters existing ones.

    A NOT NULL column is added with its scalar default as the server default, which fills the existing rows.
    Columns are only ever added; nothing is renamed or dropped. Returns the "table.column" names added.
    """
    inspector = inspect(engine)
    quote = engine.dialect.identifier_preparer.quote
    statements, added = [], []
    for table in metadata.sorted_tables:
        if not inspector.has_table(table.name):
            continue
        present = {c["name"] for c in inspector.get_columns(table.name)}
        for column in table.columns:
            if column.name in present:
                continue
            ddl = f"ALTER TABLE {quote(table.name)} ADD COLUMN {quote(column.name)} {column.type.compile(engine.dialect)}"
            if not column.nullable:
                if column.default is None or not column.default.is_scalar:
                    raise RuntimeError(f"Cannot add {table.name}.{column.name} to an existing database: "
                                       "a NOT NULL column needs a scalar default.")
                value = literal(column.default.arg, column.type).compile(
                    dialect=engine.dialect, compile_kwargs={"literal_binds": True})
                ddl += f" DEFAULT {value} NOT NULL"
            statements.append(ddl)
            added.append(f"{table.name}.{column.name}")
    if statements:
        with engine.begin() as conn:
            for ddl in statements:
                conn.exec_driver_sql(ddl)
        log.info("database migrated: added %s", ", ".join(added))
    return added


class Store:
    def __init__(self, settings, embedder):
        self.settings, self.embedder = settings, embedder
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        self.engine = create_engine(settings.database_url, future=True)
        if self.engine.dialect.name == "sqlite":
            event.listen(self.engine, "connect", lambda conn, _: conn.execute("PRAGMA foreign_keys = ON"))
        metadata.create_all(self.engine)
        add_missing_columns(self.engine)
        self.lock = threading.Lock()
        self.index = faiss.IndexIDMap(faiss.IndexFlatIP(embedder.dim))
        self.reembed_stale()
        self._load_index()

    def reembed_stale(self):
        """Re-embed every document whose stored vectors come from another embedder.

        Without this, switching EMBEDDER (or setting GEMINI_API_KEY, which changes the default) leaves those
        documents listed but unsearchable. The stored passage text is re-embedded; the file is not needed.
        A document that fails (for example, Gemini is unreachable) is logged and tried again at the next start.
        Returns the number of documents re-embedded.
        """
        with self.engine.connect() as conn:
            stale = conn.execute(select(documents.c.id, documents.c.filename, documents.c.embedder)
                                 .where(documents.c.embedder != self.embedder.name)
                                 .order_by(documents.c.id)).all()
        done = 0
        for doc in stale:
            with self.engine.connect() as conn:
                rows = conn.execute(select(chunks.c.id, chunks.c.text).where(chunks.c.document_id == doc.id)
                                    .order_by(chunks.c.id)).all()
            try:
                vectors = self.embedder.embed_documents([r.text for r in rows]) if rows else []
            except Exception as exc:                    # noqa: BLE001 - keep the service up; retry next start
                log.warning("could not re-embed document %s (%s) with %s: %s",
                            doc.id, doc.filename, self.embedder.name, exc)
                continue
            with self.lock, self.engine.begin() as conn:
                if rows:
                    conn.execute(update(chunks).where(chunks.c.id == bindparam("cid"))
                                 .values(embedding=bindparam("vec")),
                                 [{"cid": r.id, "vec": np.asarray(v, dtype=np.float32).tobytes()}
                                  for r, v in zip(rows, vectors)])
                conn.execute(update(documents).where(documents.c.id == doc.id).values(embedder=self.embedder.name))
            log.info("re-embedded document %s (%s): %s -> %s, %d passages",
                     doc.id, doc.filename, doc.embedder, self.embedder.name, len(rows))
            done += 1
        return done

    def _load_index(self):
        """Rebuild the in-memory FAISS index from stored vectors made by the current embedder."""
        with self.engine.connect() as conn:
            rows = conn.execute(select(chunks.c.id, chunks.c.embedding).join(documents)
                                .where(documents.c.embedder == self.embedder.name)).all()
        if rows:
            ids = np.array([r.id for r in rows], dtype=np.int64)
            vectors = np.vstack([np.frombuffer(r.embedding, dtype=np.float32) for r in rows])
            self.index.add_with_ids(vectors, ids)

    def _find_by_sha(self, sha):
        with self.engine.connect() as conn:
            row = conn.execute(select(documents).where(documents.c.sha256 == sha)).mappings().first()
        return dict(row) if row else None

    def add_document(self, filename, data):
        """Store a document once (by content hash). Returns (document, created).

        Reading and embedding run outside the lock, because embedding can take seconds. The duplicate check is
        repeated under the lock just before the insert, so two simultaneous uploads of one file store it once
        and both get the stored document. If another process on the same database stores it first, the unique
        constraint fires and the stored document is returned, not an error.
        """
        sha = hashlib.sha256(data).hexdigest()
        existing = self._find_by_sha(sha)
        if existing and existing["embedder"] == self.embedder.name:
            return existing, False
        pages = read_pages(filename, data, self.settings.max_pages)
        parts = chunk_pages(pages)
        vectors = self.embedder.embed_documents([c.text for c in parts])
        with self.lock:
            existing = self._find_by_sha(sha)
            if existing and existing["embedder"] == self.embedder.name:
                return existing, False                      # a simultaneous upload of the same file won
            if existing:
                self._delete(existing["id"])                # re-index with the embedder now in use
            try:
                with self.engine.begin() as conn:
                    doc_id = conn.execute(insert(documents).values(
                        filename=filename[:255], sha256=sha, size_bytes=len(data), pages=len(pages),
                        chunks=len(parts), embedder=self.embedder.name, uploaded_at=now())).inserted_primary_key[0]
                    rows = [{"document_id": doc_id, "page": c.page, "ordinal": c.ordinal, "text": c.text,
                             "context": c.context, "embedding": np.asarray(v, dtype=np.float32).tobytes()}
                            for c, v in zip(parts, vectors)]
                    ids = [r.id for r in conn.execute(
                        insert(chunks).returning(chunks.c.id, sort_by_parameter_order=True), rows)] if rows else []
            except IntegrityError:
                existing = self._find_by_sha(sha)           # another process stored the same file first
                if existing is None:
                    raise
                return existing, False
            if ids:                                         # only once the rows are committed
                self.index.add_with_ids(np.asarray(vectors, dtype=np.float32), np.array(ids, dtype=np.int64))
        return self.get_document(doc_id), True

    def get_document(self, doc_id):
        with self.engine.connect() as conn:
            row = conn.execute(select(documents).where(documents.c.id == doc_id)).mappings().first()
        return dict(row) if row else None

    def list_documents(self):
        with self.engine.connect() as conn:
            return [dict(r) for r in conn.execute(select(documents).order_by(documents.c.uploaded_at)).mappings()]

    def delete_document(self, doc_id):
        with self.lock:
            return self._delete(doc_id)

    def _delete(self, doc_id):
        """Delete one document and its vectors. The caller holds self.lock."""
        with self.engine.begin() as conn:
            ids = [r.id for r in conn.execute(select(chunks.c.id).where(chunks.c.document_id == doc_id))]
            conn.execute(delete(chunks).where(chunks.c.document_id == doc_id))
            deleted = conn.execute(delete(documents).where(documents.c.id == doc_id)).rowcount
        if ids:
            self.index.remove_ids(np.array(ids, dtype=np.int64))
        return bool(deleted)

    def search(self, query, k, document_ids=None):
        """Top-k passages with document name, page and similarity score.

        document_ids None searches every document. A list searches only those documents, inside the index (so
        a selected document's passages are found however low they rank overall); an empty list selects none.
        """
        allowed = None
        if document_ids is not None:
            wanted = {int(i) for i in document_ids}
            if not wanted:
                return []
            with self.engine.connect() as conn:
                allowed = [r.id for r in conn.execute(
                    select(chunks.c.id).join(documents)
                    .where(chunks.c.document_id.in_(wanted), documents.c.embedder == self.embedder.name))]
            if not allowed:
                return []
        if self.index.ntotal == 0:
            return []
        q = np.asarray(self.embedder.embed_query(query), dtype=np.float32)[None, :]
        with self.lock:                     # uploads, deletes and re-embedding change the index under this lock
            if self.index.ntotal == 0:
                return []
            if allowed is None:
                scores, ids = self.index.search(q, min(k, self.index.ntotal))
            else:
                selector = faiss.IDSelectorBatch(np.array(allowed, dtype=np.int64))
                scores, ids = self.index.search(q, min(k, len(allowed)), params=faiss.SearchParameters(sel=selector))
        hits = [(int(i), float(s)) for i, s in zip(ids[0], scores[0]) if i != -1]
        if not hits:
            return []
        with self.engine.connect() as conn:
            rows = {r.id: r for r in conn.execute(
                select(chunks.c.id, chunks.c.document_id, chunks.c.page, chunks.c.text, chunks.c.context, documents.c.filename)
                .join(documents).where(chunks.c.id.in_([i for i, _ in hits])))}
        out = []
        for i, score in hits:
            r = rows.get(i)
            if r is None:                               # deleted since the search
                continue
            out.append({"chunk_id": i, "document_id": r.document_id, "filename": r.filename,
                        "page": r.page, "text": r.text, "context": r.context, "score": round(score, 4)})
        return out

    def page_text(self, document_id, page):
        """The full text of one page, from its stored passages in order (overlaps between passages repeat,
        which does not matter for looking things up). Empty when the page is unknown."""
        with self.engine.connect() as conn:
            rows = conn.execute(select(chunks.c.text).where(chunks.c.document_id == document_id,
                                                            chunks.c.page == page)
                                .order_by(chunks.c.ordinal, chunks.c.id)).all()
        return "\n".join(r.text for r in rows)

    def log_question(self, question, result, latency_ms):
        """Log one question and its outcome. Returns the question's id."""
        with self.engine.begin() as conn:
            return conn.execute(insert(questions).values(
                asked_at=now(), question=question[:4000], status=result["status"], answer=result.get("answer"),
                citations=json.loads(json.dumps(result.get("citations", []))), model=result.get("model"),
                latency_ms=latency_ms)).inserted_primary_key[0]

    def document_hashes(self, doc_ids):
        """{document id: SHA-256 of the uploaded file} for the given ids."""
        ids = {int(i) for i in doc_ids}
        if not ids:
            return {}
        with self.engine.connect() as conn:
            return dict(conn.execute(select(documents.c.id, documents.c.sha256).where(documents.c.id.in_(ids))).all())

    def review_queue(self, limit=50):
        """Questions whose answer was withheld, not found or failed with an error, and that no one has reviewed
        yet (oldest first)."""
        with self.engine.connect() as conn:
            rows = conn.execute(
                select(questions.c.id, questions.c.asked_at, questions.c.question, questions.c.status, questions.c.model)
                .outerjoin(reviews, reviews.c.question_id == questions.c.id)
                .where(questions.c.status.in_(NEEDS_REVIEW), reviews.c.id.is_(None))
                .order_by(questions.c.asked_at, questions.c.id).limit(limit)).mappings()
            return [dict(r) for r in rows]

    def record_review(self, question_id, decision, reviewer, note=""):
        """Record one reviewer's decision. Returns the review, or None if there is no such question.
        Raises NotReviewable for a question whose outcome is not in NEEDS_REVIEW (an answered one, say)."""
        if decision not in REVIEW_DECISIONS:
            raise ValueError(f"decision must be one of: {', '.join(REVIEW_DECISIONS)}")
        with self.engine.begin() as conn:
            status = conn.execute(select(questions.c.status).where(questions.c.id == question_id)).scalar()
            if status is None:
                return None
            if status not in NEEDS_REVIEW:
                raise NotReviewable(f"This question's outcome is '{status}'. Only these outcomes are reviewed: "
                                    f"{', '.join(NEEDS_REVIEW)}.")
            conn.execute(delete(reviews).where(reviews.c.question_id == question_id))     # latest decision wins
            conn.execute(insert(reviews).values(question_id=question_id, decision=decision, reviewer=reviewer[:100],
                                                note=note[:2000], reviewed_at=now()))
            return dict(conn.execute(select(reviews).where(reviews.c.question_id == question_id)).mappings().one())

    def usage_report(self):
        """Adoption and quality figures from the question log, for the weeks after go-live."""
        with self.engine.connect() as conn:
            by_status = dict(conn.execute(select(questions.c.status, func.count()).group_by(questions.c.status)).all())
            latencies = [r[0] for r in conn.execute(select(questions.c.latency_ms)
                                                    .where(questions.c.latency_ms.is_not(None)))]
            # Only reviews of outcomes that need one count, so awaiting_review never goes below zero. Reviews of
            # other questions are refused, but a database from before that rule may still hold some.
            reviewed = dict(conn.execute(select(reviews.c.decision, func.count())
                                         .join(questions, questions.c.id == reviews.c.question_id)
                                         .where(questions.c.status.in_(NEEDS_REVIEW))
                                         .group_by(reviews.c.decision)).all())
            first, last = conn.execute(select(func.min(questions.c.asked_at), func.max(questions.c.asked_at))).one()
        total = sum(by_status.values())
        needs = sum(by_status.get(s, 0) for s in NEEDS_REVIEW)

        def share(n):
            return round(n / total, 3) if total else None
        return {
            "questions": total,
            "first_question_at": first.isoformat() if first else None,
            "last_question_at": last.isoformat() if last else None,
            "by_status": by_status,
            "answered_share": share(by_status.get("answered", 0)),
            "withheld_share": share(by_status.get("unverified", 0)),
            "not_found_share": share(by_status.get("not_found", 0)),
            "errors": by_status.get("error", 0),
            "error_share": share(by_status.get("error", 0)),
            # The true median: the mean of the middle two for an even count (so it can end in .5).
            "median_latency_ms": statistics.median(latencies) if latencies else None,
            "needs_review": needs,
            "reviewed": sum(reviewed.values()),
            "awaiting_review": needs - sum(reviewed.values()),
            "review_decisions": reviewed,
        }

    def stats(self):
        with self.engine.connect() as conn:
            n_docs = conn.execute(select(func.count()).select_from(documents)).scalar_one()
            n_q = conn.execute(select(func.count()).select_from(questions)).scalar_one()
            stale = conn.execute(select(func.count()).select_from(documents)
                                 .where(documents.c.embedder != self.embedder.name)).scalar_one()
        return {"documents": n_docs, "documents_not_indexed": stale,
                "passages_indexed": int(self.index.ntotal), "questions_logged": n_q,
                "embedder": self.embedder.name, "database": self.engine.dialect.name}
