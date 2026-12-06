"""The official public source of each known document, so every citation can link to the page it quotes.

`documents/sources.json` maps a file's SHA-256 to its title, publisher and official URL. The link to a
citation is that URL with `#page=N`, where N is the PDF page position used everywhere in the app
(page 1 is the first page of the file), which is what PDF viewers expect. Documents that are not in the
manifest (anything uploaded by hand) keep their filename as the title and get no link.
"""
import json
from functools import lru_cache
from urllib.parse import quote

from .config import ROOT

MANIFEST = ROOT / "documents" / "sources.json"


@lru_cache(maxsize=1)
def manifest():
    try:
        data = json.loads(MANIFEST.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in data.items() if not k.startswith("_") and isinstance(v, dict)}


def page_url(url, page):
    """The official URL opened at a page. Characters such as ( ) are percent-encoded so the link survives
    Markdown and plain-text renderers."""
    return f"{quote(url, safe=':/?=&%#')}#page={int(page)}"


def source_for(sha256, filename, page):
    entry = manifest().get(sha256 or "")
    if not entry or not entry.get("source_url"):
        return {"title": filename, "publisher": None, "source_url": None}
    return {"title": entry.get("title") or filename, "publisher": entry.get("publisher"),
            "source_url": page_url(entry["source_url"], page)}
