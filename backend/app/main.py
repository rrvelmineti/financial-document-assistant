"""HTTP API and the built web interface.

    uvicorn app.main:create_app --factory --app-dir backend --reload
"""
import hmac
import time
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import gemini
from .answer import answer_question, verification_summary, verifier_version
from .config import ROOT, load_settings
from .documents import DocumentError
from .embeddings import make_embedder
from .sources import source_for
from .store import REVIEW_DECISIONS, NotReviewable, Store

FRONTEND = ROOT / "frontend" / "dist"


class Ask(BaseModel):
    question: str = Field(min_length=3, max_length=1000)
    # None (or omitted): search every document. A list: only those documents; an empty list selects none,
    # and the answer is not_found ("No documents were selected.") without asking Gemini.
    document_ids: list[int] | None = None
    # Demo only: alter one figure in the model's answer before verification (needs DEMO_FAULT_INJECTION=1).
    fault_injection: bool = False


class Review(BaseModel):
    decision: str = Field(description="One of: " + ", ".join(REVIEW_DECISIONS))
    reviewer: str = Field(min_length=1, max_length=100)
    note: str = Field(default="", max_length=2000)


def public(doc):
    return {k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in doc.items() if k != "sha256"}


def create_app(settings=None, opener=None):
    settings = settings or load_settings()
    store = Store(settings, make_embedder(settings, opener))
    app = FastAPI(title="Financial Document Assistant", version="1.0.0")
    app.state.store, app.state.settings = store, settings

    if settings.internal_api_key:
        @app.middleware("http")
        async def require_internal_key(request: Request, call_next):
            """Behind the payment gateway, only the gateway may call the API (health stays open)."""
            path = request.url.path
            if path.startswith("/api/") and path != "/api/health":
                given = request.headers.get("x-internal-key", "")
                if not hmac.compare_digest(given.encode(), settings.internal_api_key.encode()):
                    return JSONResponse({"detail": "Missing or wrong X-Internal-Key."}, status_code=401)
            return await call_next(request)

    @app.get("/api/health")
    def health():
        return {"ok": True, "ai_enabled": settings.ai_enabled, **store.stats(),
                "max_upload_mb": settings.max_upload_mb, "max_pages": settings.max_pages, "top_k": settings.top_k}

    @app.get("/api/documents")
    def list_documents():
        return [public(d) for d in store.list_documents()]

    @app.post("/api/documents", status_code=201)
    async def upload(file: UploadFile = File(...)):
        limit = settings.max_upload_mb * 1024 * 1024
        data = await file.read(limit + 1)
        if len(data) > limit:
            raise HTTPException(413, f"Files must be {settings.max_upload_mb} MB or smaller.")
        try:
            doc, created = store.add_document(Path(file.filename or "document").name, data)
        except DocumentError as exc:
            raise HTTPException(400, str(exc)) from None
        except gemini.AIError as exc:
            raise HTTPException(502, f"The document could not be indexed: {exc}") from None
        return {"document": public(doc), "created": created}

    @app.delete("/api/documents/{doc_id}", status_code=204)
    def remove(doc_id: int):
        if not store.delete_document(doc_id):
            raise HTTPException(404, "No such document.")

    @app.post("/api/ask")
    def ask(body: Ask):
        start = time.perf_counter()
        try:
            result = answer_question(body.question, store, settings, opener, body.document_ids, body.fault_injection)
        except gemini.AIError as exc:                     # embedding the question failed
            raise HTTPException(502, str(exc)) from None
        latency = round((time.perf_counter() - start) * 1000)
        question_id = store.log_question(body.question, result, latency)
        # Name the exact file versions the answer was checked against (for the audit trail).
        hashes = store.document_hashes({p["document_id"] for p in result.get("passages", [])}
                                       | {c["document_id"] for c in result.get("citations", [])})
        for c in result.get("citations", []):
            c["document_sha256"] = hashes.get(c["document_id"])
            c.update(source_for(c["document_sha256"], c["filename"], c["page"]))   # title, publisher, source_url#page=N
        documents = [{"id": i, "sha256": h} for i, h in sorted(hashes.items())]
        version = verifier_version(settings.strict_verify)
        verification = verification_summary(result, version)
        for key in ("figures_checked", "figures_unsupported"):
            result.pop(key, None)
        return {**result, "latency_ms": latency, "question_id": question_id, "verifier_version": version,
                "verification": verification, "release": settings.release or None, "documents": documents}

    @app.get("/api/review-queue")
    def review_queue(limit: int = 50):
        """Withheld, not-found and error outcomes that a person has not reviewed yet."""
        return [public(q) for q in store.review_queue(max(1, min(limit, 500)))]

    @app.post("/api/reviews/{question_id}", status_code=201)
    def review(question_id: int, body: Review):
        try:
            saved = store.record_review(question_id, body.decision, body.reviewer, body.note)
        except NotReviewable as exc:
            raise HTTPException(409, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        if saved is None:
            raise HTTPException(404, "No such question.")
        return public(saved)

    @app.get("/api/usage")
    def usage():
        """Adoption and quality figures for the hypercare period after go-live."""
        return store.usage_report()

    if FRONTEND.exists():
        app.mount("/assets", StaticFiles(directory=FRONTEND / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            if path == "api" or path.startswith("api/"):    # an API client wants JSON, not the web page
                raise HTTPException(404, "No such API endpoint.")
            return FileResponse(FRONTEND / "index.html")

    return app
