"""Settings come from environment variables, so nothing secret is ever written into the code."""
import os
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Settings:
    database_url: str
    data_dir: Path
    gemini_api_key: str
    gemini_model: str
    embedder: str           # "gemini" or "hashing"
    embedding_model: str
    internal_api_key: str = ""   # when set, /api/* (except health) needs the X-Internal-Key header
    release: str = ""            # deployed git commit, recorded in answers for the audit trail
    strict_verify: bool = True   # VERIFY_MODE=strict (default; what paid answers need) or lenient
    demo_fault_injection: bool = False  # DEMO_FAULT_INJECTION=1: honour the gateway's fault-injection demo flag
    max_upload_mb: int = 25
    max_pages: int = 600
    top_k: int = 10

    @property
    def ai_enabled(self):
        return bool(self.gemini_api_key and self.gemini_model)


def database_url(url):
    """Hosts such as Render hand out postgres:// or postgresql:// URLs; use the installed psycopg 3 driver."""
    url = (url or "").strip()
    for prefix in ("postgres://", "postgresql://"):
        if url.startswith(prefix):
            return "postgresql+psycopg://" + url[len(prefix):]
    return url


# Limits that can be set from the environment: name -> (Settings field, lowest, highest allowed).
LIMITS = {"MAX_UPLOAD_MB": ("max_upload_mb", 1, 500),
          "MAX_PAGES": ("max_pages", 1, 10_000),
          "TOP_K": ("top_k", 1, 50)}


def _limits(env):
    """{Settings field: whole number} for each limit set in env; a missing or blank one keeps its default."""
    out = {}
    for name, (field, low, high) in LIMITS.items():
        raw = env.get(name, "").strip()
        if not raw:
            continue
        try:
            value = int(raw)
        except ValueError:
            raise ValueError(f"{name} must be a whole number from {low} to {high}.") from None
        if not low <= value <= high:
            raise ValueError(f"{name} must be a whole number from {low} to {high}.")
        out[field] = value
    return out


def load_settings(env=None):
    env = os.environ if env is None else env
    data_dir = Path(env.get("DATA_DIR") or ROOT / "data")
    key = env.get("GEMINI_API_KEY", "").strip()
    embedder = env.get("EMBEDDER", "").strip().lower() or ("gemini" if key else "hashing")
    if embedder not in {"gemini", "hashing"}:
        raise ValueError("EMBEDDER must be 'gemini' or 'hashing'.")
    verify_mode = env.get("VERIFY_MODE", "").strip().lower() or "strict"
    if verify_mode not in {"strict", "lenient"}:
        raise ValueError("VERIFY_MODE must be 'strict' or 'lenient'.")
    return Settings(
        database_url=database_url(env.get("DATABASE_URL")) or f"sqlite:///{(data_dir / 'app.db').as_posix()}",
        data_dir=data_dir,
        gemini_api_key=key,
        gemini_model=env.get("GEMINI_MODEL", "").strip().removeprefix("models/"),
        embedder=embedder,
        embedding_model=env.get("GEMINI_EMBEDDING_MODEL", "gemini-embedding-001").strip().removeprefix("models/"),
        internal_api_key=env.get("INTERNAL_API_KEY", "").strip(),
        release=(env.get("RELEASE") or env.get("RENDER_GIT_COMMIT") or "").strip()[:40],
        strict_verify=verify_mode == "strict",
        demo_fault_injection=env.get("DEMO_FAULT_INJECTION", "").strip() == "1",
        **_limits(env),
    )
