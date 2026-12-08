"""Index the public documents in documents/ so a fresh deployment can answer questions straight away.

    python backend/seed.py            (uses the same environment variables as the app)

Documents are stored once by content hash, so running this on every deploy only indexes new files.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from app.config import ROOT, load_settings  # noqa: E402
from app.embeddings import make_embedder  # noqa: E402
from app.store import Store  # noqa: E402


def main(folder=ROOT / "documents"):
    settings = load_settings()
    store = Store(settings, make_embedder(settings))
    for pdf in sorted(Path(folder).glob("*.pdf")):
        doc, created = store.add_document(pdf.name, pdf.read_bytes())
        print(f"{'indexed' if created else 'already indexed'}: {pdf.name} ({doc['pages']} pages, {doc['chunks']} passages)")
    store.engine.dispose()


if __name__ == "__main__":
    main(*sys.argv[1:])
