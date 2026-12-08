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
# /4 is the strict rule set that paid answers need: /3 plus the figure-context rules (each figure keeps its
# quote's scale, sign, direction and line item; see figure_context_problem). /3 added the date rule (the day of a
# date may come from the cited page); /2 was strict without it; /1 is the earlier lenient one (VERIFY_MODE=lenient).
VERIFIER_VERSION = "quote-and-figure/4"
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


# --- quote-and-figure/4: a figure must mean in the answer what it means in its quote ----------------------
# Finding a figure's digits in a quote is not enough: "1,833 million" is not "1,833 billion", "(1,833)" is not
# "1,833", a surplus is not a net cost, and total revenue is not net cost of operations. For every figure in the
# answer that comes from a quote, at least one cited occurrence of it must agree on all four of these.

SCALES = {"thousand": 3, "thousands": 3, "k": 3, "million": 6, "millions": 6, "mn": 6, "m": 6,
          "billion": 9, "billions": 9, "bn": 9, "b": 9, "trillion": 12, "trillions": 12, "tn": 12, "t": 12}
_SCALE_WORD = re.compile(r"(thousand|million|billion|trillion)")        # read with spaces removed ("b illion")
_SCALE_ABBR = re.compile(r"(bn|tn|mn|[kmbt])\b", re.IGNORECASE)            # only directly attached: "$1.8T", "41bn"
_PAGE_SCALE = re.compile(r"in(thousands|millions|billions|trillions)")    # "(Dollars in Thousands)", spaces removed
# Direction words, on two separate axes. Reports state deficits and costs as positive numbers, so the sign alone
# says little: what matters is that the answer does not turn a cost into a surplus (what the line is) or a decrease
# into an increase (how it moved). "The deficit increased" uses both axes and must match the quote on each.
NATURE_WORDS = {
    "negative": ("deficit", "deficits", "loss", "losses", "cost", "costs", "expense", "expenses", "shortfall",
                 "outflow", "outflows", "negative"),
    "positive": ("surplus", "surpluses", "profit", "profits", "gain", "gains", "income", "inflow", "inflows",
                 "positive"),
}
CHANGE_WORDS = {
    "negative": ("decrease", "decreased", "decreases", "decline", "declined", "fell", "lower", "reduced"),
    "positive": ("increase", "increased", "increases", "rose", "grew", "higher"),
}
# Words that do not name a line item (or name every line item).
LABEL_STOPWORDS = frozenset("""a an the of to in on at by for from with and or as is was were are be been its it their
    this that these those than total net gross fiscal year years fy ended ending end dollars percent per amount
    reported report about approximately during which""".split()) | frozenset(SCALES)
_WORD = re.compile(r"[a-z]+")


def _occurrences(text):
    """(number, start, end, text) for every number in `text`, with split thousands groups joined first."""
    text = SPLIT_THOUSANDS.sub(r"\1,", text or "")
    return [(m.group().replace(",", "").rstrip("."), m.start(), m.end(), text) for m in NUMBER.finditer(text)]


def _scale_after(after):
    squeezed = re.sub(r"\s+", "", after).lower()
    m = _SCALE_WORD.match(squeezed)
    if m:
        return SCALES[m.group(1)]
    m = _SCALE_ABBR.match(after)
    return SCALES[m.group(1).lower()] if m else None


def _page_scale(*texts):
    found = {SCALES[w] for t in texts for w in _PAGE_SCALE.findall(re.sub(r"\s+", "", t or "").lower())}
    return found.pop() if len(found) == 1 else None


def _negative(text, start, end):
    """Written as negative: "-1,833", "−$1,833" or "(1,833)"."""
    before, after = text[:start].rstrip(" $"), text[end:]
    return before.endswith(("-", "−")) or (before.endswith("(") and after.lstrip().startswith(")"))


def _words(text):
    return _WORD.findall(text.lower())


def _direction(words, axis=NATURE_WORDS):
    neg, pos = any(w in axis["negative"] for w in words), any(w in axis["positive"] for w in words)
    return "negative" if neg and not pos else "positive" if pos and not neg else None


def _label(text, start, end):
    """The words naming the figure's line item in a quote: up to 6 words before it and 4 after it."""
    near = _words(text[:start])[-6:] + _words(text[end:])[:4]
    return [w for w in near if w not in LABEL_STOPWORDS and len(w) > 2]


def _same_word(a, b):
    return a == b or (len(a) >= 4 and len(b) >= 4 and a[:4] == b[:4])


def figure_context_problem(number, answer_occurrence, quote_occurrences, page_scales):
    """None when some quote occurrence of `number` agrees with the answer's on scale, sign, direction and line
    item; otherwise the first disagreement, in words. `page_scales[i]` is the scale the i-th occurrence's page
    states (or None)."""
    _, a_start, a_end, a_text = answer_occurrence
    a_scale = _scale_after(a_text[a_end:])
    a_negative = _negative(a_text, a_start, a_end)
    a_window = _words(a_text[:a_start])[-10:] + _words(a_text[a_end:])[:6]
    a_near = _words(a_text[:a_start])[-8:]
    a_directions = (_direction(a_near), _direction(a_near, CHANGE_WORDS))
    problems = []
    for (_, q_start, q_end, q_text), page_scale in zip(quote_occurrences, page_scales):
        q_scale = _scale_after(q_text[q_end:]) or page_scale
        if a_scale is not None and q_scale is not None and a_scale != q_scale:
            names = {3: "thousand", 6: "million", 9: "billion", 12: "trillion"}
            problems.append(f"{number} is in {names[q_scale]}s in the source, not {names[a_scale]}s")
            continue
        q_negative = _negative(q_text, q_start, q_end)
        q_words = _words(q_text)
        if q_negative != a_negative and not (q_negative and _direction(a_window) == "negative") \
                and not (a_negative and _direction(q_words) == "negative"):
            problems.append(f"{number} is {'negative' if q_negative else 'positive'} in the source")
            continue
        q_directions = (_direction(q_words), _direction(q_words, CHANGE_WORDS))
        if any(a and q and a != q for a, q in zip(a_directions, q_directions)):
            problems.append(f"{number} is described as the opposite of what the source says")
            continue
        label = _label(q_text, q_start, q_end)
        if label and not any(_same_word(w, a) for w in label for a in a_window):
            problems.append(f"{number} belongs to \"{' '.join(label)}\" in the source, which the answer does not name")
            continue
        return None
    return problems[0] if problems else None


def figure_context_problems(answer, citations, page_text):
    """Every figure of the answer that a quote supplies, checked against that quote (see figure_context_problem).
    Figures no quote contains (years from the question or page, the day of a date) are left to the other rules."""
    problems = []
    for occurrence in _occurrences(answer):
        number = occurrence[0]
        if YEAR.fullmatch(number):
            continue
        quoted, scales = [], []
        for c in citations:
            for q in _occurrences(c["quote"]):
                if q[0] == number:
                    quoted.append(q)
                    scales.append(_page_scale(c.get("context", ""), page_text(c["document_id"], c["page"])))
        if quoted:
            problem = figure_context_problem(number, occurrence, quoted, scales)
            if problem:
                problems.append(problem)
    return problems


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
    if strict:
        mismatched = figure_context_problems(checked_answer, citations, page_text)
        if mismatched:
            return {**base, **checked, "figures_unsupported": len(mismatched), "status": "unverified",
                    "reason": "A figure does not mean in the answer what it means in its quote: "
                              + "; ".join(dict.fromkeys(mismatched)) + "."}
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
        if not store.list_documents():
            reason = "No documents have been uploaded yet."
        elif document_ids is not None:
            reason = "The selected documents have no searchable passages." if document_ids else "No documents were selected."
        else:
            reason = None
        return with_fault({"status": "not_found", "answer": NOT_FOUND, "citations": [], "passages": [], "reason": reason})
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
