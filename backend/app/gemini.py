"""Minimal Gemini REST client. Tests pass a fake `opener`, so no test calls the live API."""
import json
import random
import re
import socket
import time
import urllib.error
import urllib.request

BASE = "https://generativelanguage.googleapis.com/v1beta/models"
MODEL_ID = re.compile(r"[A-Za-z0-9._-]+")


# One retry for a transient failure: rate limit (429), server error (5xx) or timeout. The wait is
# BACKOFF_S * 2^attempt plus up to 50% jitter, or the server's Retry-After, capped at MAX_BACKOFF_S.
# Generation gets 40 s per try, so two tries plus the wait stay inside the gateway's 90 s engine timeout.
RETRIES = 1
BACKOFF_S = 1.0
MAX_BACKOFF_S = 5.0
sleep = time.sleep          # tests replace this


class AIError(RuntimeError):
    """Gemini was unavailable or returned something that could not be used."""


def _transient(exc):
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code == 429 or 500 <= exc.code < 600
    if isinstance(exc, urllib.error.URLError):
        return isinstance(exc.reason, (TimeoutError, socket.timeout))
    return isinstance(exc, (TimeoutError, socket.timeout))


def _backoff(exc, attempt):
    retry_after = exc.headers.get("Retry-After") if isinstance(exc, urllib.error.HTTPError) and exc.headers else None
    try:
        wait = float(retry_after)
    except (TypeError, ValueError):
        wait = BACKOFF_S * (2 ** attempt) * (1 + random.random() / 2)
    return min(max(wait, 0.0), MAX_BACKOFF_S)


def _post(url, body, key, opener=None, timeout=40):
    data = json.dumps(body).encode()
    for attempt in range(RETRIES + 1):
        request = urllib.request.Request(url, data=data, method="POST",
                                         headers={"Content-Type": "application/json", "x-goog-api-key": key})
        try:
            with (opener or urllib.request.urlopen)(request, timeout=timeout) as response:
                raw = response.read(5_000_001)
            if len(raw) > 5_000_000:
                raise ValueError("response too large")
            return json.loads(raw)
        except (OSError, ValueError) as exc:     # HTTPError and URLError are OSErrors too
            if attempt < RETRIES and _transient(exc):
                sleep(_backoff(exc, attempt))
                continue
            if isinstance(exc, urllib.error.HTTPError):
                raise AIError(f"Gemini returned HTTP {exc.code}. Check the model ID, API key and quota.") from None
            raise AIError(f"Gemini could not be reached or answered unreadably ({type(exc).__name__}).") from None


def _check_model(model):
    if not model or not MODEL_ID.fullmatch(model):
        raise AIError("Set GEMINI_MODEL to a model ID such as the one shown in Google AI Studio.")


def generate_json(prompt, key, model, opener=None):
    _check_model(model)
    body = {"contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0, "responseMimeType": "application/json"}}
    data = _post(f"{BASE}/{model}:generateContent", body, key, opener)
    try:
        candidate = data["candidates"][0]
        if candidate.get("finishReason") != "STOP":
            raise ValueError
        text = "".join(p.get("text", "") for p in candidate["content"]["parts"] if not p.get("thought"))
        return json.loads(text)
    except (KeyError, IndexError, TypeError, ValueError):
        raise AIError("Gemini's answer was incomplete or not valid JSON.") from None


def embed(texts, key, model, task, opener=None, dimensions=768):
    """Embed a batch of texts. task is RETRIEVAL_DOCUMENT or RETRIEVAL_QUERY."""
    _check_model(model)
    body = {"requests": [{"model": f"models/{model}", "content": {"parts": [{"text": t}]},
                          "taskType": task, "outputDimensionality": dimensions} for t in texts]}
    data = _post(f"{BASE}/{model}:batchEmbedContents", body, key, opener, timeout=120)
    try:
        vectors = [e["values"] for e in data["embeddings"]]
    except (KeyError, TypeError):
        raise AIError("Gemini returned embeddings in an unexpected format.") from None
    if len(vectors) != len(texts) or any(len(v) != dimensions for v in vectors):
        raise AIError("Gemini returned the wrong number or size of embeddings.")
    return vectors
