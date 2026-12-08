"""Answer only from retrieved passages, and verify the evidence before showing an answer.

Statuses:
  answered    every citation checks out, and every number in the answer is in a cited quote
  not_found   the model said the passages do not contain the answer, or nothing was retrieved
  unverified  the model answered, but its evidence did not check out; the answer is withheld
  no_ai       no Gemini key is configured; the most relevant passages are returned instead
  error       Gemini could not be reached
"""
import re

from . import gemini

NOT_FOUND = "Not found in these documents."
# Bump when the rules in verify() change, so audit records say which rules judged an answer.
# /3 is the strict rule set that paid answers need: /2 plus the date rule (the day of a date may come from the
# cited page). /2 was strict without it; /1 is the earlier lenient one (VERIFY_MODE=lenient).
VERIFIER_VERSION = "quote-and-figure/3"
LENIENT_VERIFIER_VERSION = "quote-and-figure/1"
NUMBER = re.compile(r"\d[\d,]*(?:\.\d+)?")
YEAR = re.compile(r"(?:19|20)\d\d")
# PDF extraction sometimes puts a space after a thousands comma ("15, 259,556"); read that as one number.
# Only a 1-3 digit leading group joins, so "in 2024, 150 banks" stays two numbers.
SPLIT_THOUSANDS = re.compile(r"(?<![\d.])(\d{1,3}(?:,\d{3})*),\s+(?=\d{3}(?!\d))")
# Month names as they appear in reports: full, or abbreviated with an optional full stop ("Sept.", "Dec").
MONTHS = {"january": "jan", "february": "feb", "march": "mar", "april": "apr", "may": "may", "june": "jun",
          "july": "jul", "august": "aug", "september": "sep", "october": "oct", "november": "nov",
          "december": "dec"}
_MONTH = r"(?P<month>(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?)"
_DAY = r"(?P<day>0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?"
# "December 31", "Dec. 31st" and "31 December": the day of a date in an answer ("May 3,500" is not a date).
DATES_IN_ANSWER = (re.compile(rf"\b{_MONTH}\s+{_DAY}(?!\d)(?!,\d)", re.IGNORECASE),
                   re.compile(rf"(?<![\d,.]){_DAY}\s+{_MONTH}(?![a-z])", re.IGNORECASE))


def verifier_version(strict=True):
    return VERIFIER_VERSION if strict else LENIENT_VERIFIER_VERSION


def normalise(text):
    """Compare text without case, curly quotes or any whitespace.

    PDF text extraction often inserts or drops spaces ("de creased", "b illion", or every letter
    spaced out), so a faithful quote may differ from the extracted text only in spacing.
    """
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    return re.sub(r"\s+", "", text).lower()


def numbers_in(text):
    return {n.replace(",", "").rstrip(".") for n in NUMBER.findall(SPLIT_THOUSANDS.sub(r"\1,", text or ""))}


def years_in(text):
    return {n for n in numbers_in(text) if YEAR.fullmatch(n)}


def month_key(word):
    """"December", "Dec." or "dec" -> "dec"; None when the word is not a month."""
    w = word.lower().rstrip(".")
    for full, short in MONTHS.items():
        if w == full or (w.startswith(short) and full.startswith(w)) or (short == "sep" and w == "sept"):
            return short
    return None


def date_on_page(month, day, page_text):
    """Whether month and day are written together on the page, either order, ignoring spacing and case
    ("For the Years Ended December 31", "Decem ber 31", "31 Dec. 2024"). December 3 does not match December 31."""
    page = normalise(page_text)
    names = sorted({full for full, short in MONTHS.items() if short == month} | {month}
                   | ({"sept"} if month == "sep" else set()), key=len, reverse=True)
    name = "(?:" + "|".join(names) + r")\.?"
    d = rf"0?{int(day)}(?:st|nd|rd|th)?"
    # No letter boundaries: whitespace is gone, so "ended December" reads "endeddecember".
    return re.search(rf"{name}{d}(?!\d)|(?<!\d){d}{name}", page) is not None


def mask_supported_dates(answer, page_texts):
    """The answer with the day of each date blanked out when that month and day are on a cited page.

    The day of a date is a number the model may take from the page's header ("For the Years Ended December 31")
    rather than from the quoted table line. Only the day is excused: the year is still checked by the normal
    rules, a day the cited pages do not show is still withheld, and every other figure still needs a quote.
    """
    def blank(m):
        month = month_key(m.group("month"))
        day = m.group("day")
        if month and any(date_on_page(month, day, t) for t in page_texts):
            start, end = m.span("day")
            return m.group()[:start - m.start()] + "\u00a7" * (end - start) + m.group()[end - m.start():]
        return m.group()
    for pattern in DATES_IN_ANSWER:
        answer = pattern.sub(blank, answer)
    return answer


def build_prompt(question, passages):
    blocks = "\n\n".join(
        f"[P{i}] ({p['filename']}, page {p['page']})"
        + (f"\n[Stated elsewhere on this page: {p['context']}]" if p.get("context") else "")
        + f"\n{p['text']}" for i, p in enumerate(passages, 1))
    return (
        "You answer questions about financial documents for an analyst. Use ONLY the passages below.\n"
        "Rules:\n"
        "- If the passages do not contain the answer, set found to false and leave answer empty.\n"
        "- Every fact in the answer must be supported by a citation. For each citation, copy an exact "
        "quote of one or two sentences or table lines from that passage, character for character.\n"
        "- Copy numbers exactly as written in the passage, with their units. Do not calculate, round or "
        "convert numbers. When a passage notes units or year columns stated elsewhere on the page, use them "
        "to read the figures, and say the units in the answer. Quotes must come from the passage text, not "
        "from that note.\n"
        "- Keep the answer to one to three sentences.\n"
        'Return only JSON: {"found": true|false, "answer": "...", '
        '"citations": [{"passage": "P1", "quote": "..."}]}\n\n'
        f"Passages:\n{blocks}\n\nQuestion: {question}")


def verify(raw, passages, model, question="", strict=True, page_text=None):
    """Turn the model's JSON into a result, keeping only evidence that is really in the passages.

    Strict (the default, and what paid answers are judged by):
      - every citation must be valid: it names a retrieved passage, and its quote (at least 8 characters,
        ignoring whitespace) appears word for word in that passage. One bad citation withholds the answer;
      - every number in the answer, single digits included, must appear in a cited quote. The only other
        numbers allowed are years and units the cited passage's page states elsewhere (its `context`, such
        as "(Dollars in Thousands); columns: 2024 2023"), years named in the question, and (since /3) the day
        of a date whose month and day are written on a cited page ("For the Years Ended December 31").
        `page_text(document_id, page)` gives a page's full text (Store.page_text); without it, the retrieved
        passages of that page are used.
    Lenient (VERIFY_MODE=lenient, verifier quote-and-figure/1): one valid citation is enough, the number
    check reads the whole cited passages and the question, and single digits are exempt.
    """
    if not isinstance(raw, dict) or not isinstance(raw.get("found"), bool):
        return {"status": "unverified", "reason": "The model's answer was not in the expected format.",
                "answer": None, "citations": [], "model": model}
    if not raw["found"]:
        return {"status": "not_found", "answer": NOT_FOUND, "citations": [], "model": model}
    answer = raw.get("answer") if isinstance(raw.get("answer"), str) else ""
    labels = {f"P{i}": p for i, p in enumerate(passages, 1)}
    citations, rejected = [], []
    for c in raw.get("citations") or []:
        if not isinstance(c, dict):
            if strict:
                rejected.append("a citation was not in the expected format")
            continue
        p, quote = labels.get(str(c.get("passage", "")).strip("[] ")), c.get("quote")
        if p is None:
            rejected.append("a citation pointed at no retrieved passage")
        elif not isinstance(quote, str) or len(normalise(quote)) < 8:
            rejected.append(f"a quote on {p['filename']} page {p['page']} was missing or too short to check")
        elif normalise(quote) not in normalise(p["text"]):
            rejected.append(f"a quote was not found word for word on {p['filename']} page {p['page']}")
        else:
            citations.append({"chunk_id": p["chunk_id"], "document_id": p["document_id"], "filename": p["filename"],
                              "page": p["page"], "quote": quote.strip(), "passage": p["text"],
                              "context": p.get("context", "")})
    base = {"answer": None, "citations": citations, "model": model, "rejected_citations": rejected}
    if not answer.strip():
        return {**base, "status": "unverified", "reason": "The model said it found an answer but gave none."}
    if not citations:
        return {**base, "status": "unverified", "reason": "None of the model's quotes could be found in the passages."}
    if strict and rejected:
        return {**base, "status": "unverified",
                "reason": "Every citation must check out, but " + "; ".join(sorted(set(rejected))) + "."}
    if strict:
        allowed = set().union(years_in(question), *(numbers_in(c["quote"]) | numbers_in(c["context"])
                                                     for c in citations))
        pages = {(c["document_id"], c["page"]) for c in citations}
        if page_text is None:
            def page_text(doc, page):
                return "\n".join(p["text"] for p in passages if (p["document_id"], p["page"]) == (doc, page))
        texts = (page_text(doc, page) or "" for doc, page in sorted(pages, key=str))
        checked_answer = mask_supported_dates(answer, list(texts)) if any(d.search(answer) for d in DATES_IN_ANSWER) else answer
        unsupported = sorted(n for n in numbers_in(checked_answer) if n not in allowed)
        where = "the cited quotes"
    else:
        allowed = set().union(numbers_in(question), *(numbers_in(c["passage"]) for c in citations))
        unsupported = sorted(n for n in numbers_in(answer) if n not in allowed and len(n) > 1)
        where = "the cited passages"
    checked = {"figures_checked": len(numbers_in(answer)), "figures_unsupported": len(unsupported)}
    if unsupported:
        return {**base, **checked, "status": "unverified",
                "reason": f"The answer contains figures not in {where}: " + ", ".join(unsupported) + "."}
    return {**base, **checked, "status": "answered", "answer": answer.strip()}


def verification_summary(result, version):
    """What the verifier checked, in numbers: shown with every answer and kept in its audit record.

    Citations checked counts every citation the model gave (verified + rejected). Figures checked counts the
    distinct numbers in the answer that were looked up in the cited text; it is 0 when the verifier stopped
    earlier (a rejected citation withholds the answer before figures are read) or there was no answer to check.
    """
    verified = len(result.get("citations") or [])
    rejected = len(result.get("rejected_citations") or [])
    figures = int(result.get("figures_checked") or 0)
    return {"verifier_version": version, "citations_checked": verified + rejected, "citations_verified": verified,
            "figures_checked": figures, "figures_verified": figures - int(result.get("figures_unsupported") or 0)}


def inject_fault(raw, passages, question=""):
    """Fault-injection demo: change one figure in the model's answer, before verify() sees it.

    Picks the first figure in the answer (a non-year one if there is any) and changes its last digit to the
    nearest value that appears in no retrieved passage, no page context and not in the question, so the
    verifier must withhold the answer. Returns (raw, fault) where fault says what was changed, if anything.
    """
    answer = raw.get("answer") if isinstance(raw, dict) and raw.get("found") is True else None
    if not isinstance(answer, str):
        return raw, {"applied": False, "original": None, "injected": None,
                     "reason": "The model gave no answer to alter."}
    seen = set().union(numbers_in(question), *(numbers_in(p.get("text", "")) | numbers_in(p.get("context", ""))
                                              for p in passages))
    matches = [m for m in NUMBER.finditer(answer) if any(ch.isdigit() for ch in m.group())]
    matches.sort(key=lambda m: bool(YEAR.fullmatch(m.group().rstrip(".,"))))     # figures first, years last
    for m in matches:
        token = m.group()
        digits = [i for i, ch in enumerate(token) if ch.isdigit()]
        for pos in reversed(digits):
            for step in range(1, 10):
                changed = token[:pos] + str((int(token[pos]) + step) % 10) + token[pos + 1:]
                if changed[0] == "0" and len(digits) > 1:
                    continue
                if not numbers_in(changed) or numbers_in(changed) & seen:
                    continue
                altered = answer[:m.start()] + changed + answer[m.end():]
                return {**raw, "answer": altered}, {"applied": True, "original": token.rstrip(".,"),
                                                     "injected": changed.rstrip(".,")}
    return raw, {"applied": False, "original": None, "injected": None,
                 "reason": "The answer has no figure that could be altered."}


def answer_question(question, store, settings, opener=None, document_ids=None, fault_injection=False):
    """Retrieve, ask the model, verify. `fault_injection` (the demo flag from the gateway) is honoured only
    when the engine itself has DEMO_FAULT_INJECTION=1; the result then reports it under "fault_injection"."""
    fault = None
    if fault_injection and not settings.demo_fault_injection:
        fault = {"applied": False, "original": None, "injected": None,
                 "reason": "Fault injection is off on the engine (DEMO_FAULT_INJECTION)."}
    with_fault = (lambda r: {**r, "fault_injection": fault}) if fault_injection else (lambda r: r)
    passages = store.search(question, settings.top_k, document_ids)
    shown = [{k: p.get(k, "") for k in ("chunk_id", "document_id", "filename", "page", "text", "context", "score")}
             for p in passages]
    if fault_injection and fault is None:
        fault = {"applied": False, "original": None, "injected": None, "reason": "The model did not answer."}
    if not passages:
        return with_fault({"status": "not_found", "answer": NOT_FOUND, "citations": [], "passages": [],
                           "reason": "No documents have been uploaded yet." if not store.list_documents() else None})
    if not settings.ai_enabled:
        return with_fault({"status": "no_ai", "answer": None, "citations": [], "passages": shown,
                           "reason": "No Gemini key is set, so here are the most relevant passages instead of an answer."})
    try:
        raw = gemini.generate_json(build_prompt(question, passages), settings.gemini_api_key,
                                   settings.gemini_model, opener)
    except gemini.AIError as exc:
        return with_fault({"status": "error", "answer": None, "citations": [], "passages": shown, "reason": str(exc)})
    if fault_injection and settings.demo_fault_injection:
        raw, fault = inject_fault(raw, passages, question)
    return with_fault({**verify(raw, passages, settings.gemini_model, question, settings.strict_verify,
                              page_text=store.page_text), "passages": shown})
