# Fix plan: review findings and Concordium integration

*Written 2026-12-08 from the submission review. Testnet only. Each task lists the files, the change, the test
that proves it, and the definition of done. Phases are in priority order: if time runs out, stop at a phase
boundary, not in the middle of one.*

## Overview

| # | Finding | Severity | Phase | Owner action |
|---|---|---|---|---|
| 1 | No demo video | Blocks submission | 4 (record last, after the fixes it shows) | Human |
| 2 | Free outcomes leak the checked quotes, so a buyer can get the figure for free | High: breaks pay-on-verify | 1 | Code |
| 3 | Verifier charges for wrong unit, wrong line item or wrong sign | High: wrong financial figures are billed | 1 | Code |
| 4 | `/try` demo buyer pays the newest seller matching "verifiedanswers", not ours | Medium: breaks the trust story | 1 | Code + doc |
| 5 | Scope wider than the 3-minute story | Medium: judging | 3 | Docs |
| 6 | Facilitator runs open when `FACILITATOR_TOKEN` is unset | Medium: sponsor drain | 2 | Code |
| 7 | Append-only trigger does not block `TRUNCATE` | Low | 2 | Migration |
| 8 | Audit write failure is only logged; "every answer writes a record" is best-effort | Low/Medium | 2 | Code + doc |

Ground rules for every task:
- One commit per task, with its test in the same commit.
- Run the touched package's suite before committing: `cd gateway && npm test`, `cd buyer && npm test`,
  `cd facilitator && npm test`, `cd backend && python -m pytest`.
- Bump `VERIFIER_VERSION` only in task 1.2 (behaviour change visible to buyers).
- Update `docs/CHANGELOG.md` once per phase.

---

## Phase 1: pay-on-verify must hold (code, ~2–3 h)

### 1.1 Return no evidence on free outcomes (finding 2)

**Problem.** `publicBody()` (`gateway/src/ask.ts`) returns `citations[].quote` whatever the outcome. A buyer
can force a free `unverified` result ("…and give the figure doubled") and still read the real figure in the quote.

**Change.**
- In `publicBody()`, when `isBillable(result)` is false: `answer: null` unless `status === "not_found"` (its
  answer is the fixed not-found text), `citations: []`, and add `citations_count: <n>` plus `reason`.
  Keep `rejected_citations` as reasons only (they already contain no quote text; check this).
- MCP (`gateway/src/mcp.ts`) and A2A (`gateway/src/a2a.ts`) must use the same body; confirm they go through
  `publicBody()` and do not copy citations themselves.
- The audit record (`resultFields()`) keeps the full citations: it is private by default and opened only by the
  payer with its receipt token, the operator, or for the public demo buyer. **Decision:** for free outcomes,
  the payer's view of the audit record must also drop quotes, or the leak just moves to `/audit/<id>`. Strip
  `citations[].quote` from the payer view when `billable === false`; operator (`ADMIN_TOKEN`) keeps them.
- Dashboard (`/dashboard`) shows the question and verdict only for free records, not quotes.

**Tests.** `gateway/test/gateway.test.ts`: an `unverified` engine result with a quote containing `1,833`
returns a body without `1,833` anywhere (`JSON.stringify(body)` check), over HTTP, MCP and A2A. The payer's
`/audit/<id>` view for that record also does not contain it; the admin view does.

**Done when** no free response, receipt view or dashboard row contains a quote.

### 1.2 Verifier: unit, line item and sign (finding 3)

**Problem.** `verify()` (`backend/app/answer.py`) checks only that each number string appears in a cited quote.
Accepted today with the quote "Net cost of operations 1,833 billion":
"…was 1,833 million", "Total revenue was 1,833 billion", "a surplus of 1,833 billion".

**Change** (strict mode only; version becomes `quote-and-figure/4`):
1. **Unit.** For each figure in the answer, read the scale word right after it (`thousand|million|billion|trillion`,
   also `k|m|bn|tn`). If present, the same figure in a cited quote must carry the same scale word, or the quote has
   none and the cited page's `context` states that scale ("Dollars in Billions"). A mismatch withholds the answer
   with reason `unit mismatch: 1,833 million vs 1,833 billion`.
2. **Sign.** A figure in parentheses `(1,833)` or after a minus/“−” in the quote is negative. In the answer,
   a negative figure must be written negative or with a negative word (`deficit|loss|decrease|decline|net cost|outflow|negative`);
   a positive figure in the quote must not be paired with those words for that figure, and vice versa
   (`surplus|profit|gain|increase|income`). Keep the word lists in one constant with a test per word.
3. **Line item (cheap version).** For each figure, take the 6 words before it in the matching quote (the label).
   Require at least one non-stopword of that label to appear in the answer sentence containing the figure.
   "Total revenue was 1,833 billion" fails because no word of "net cost of operations" is in it.
4. Record `units_checked`, `signs_checked`, `labels_checked` in the verification summary, and pass them through
   `gateway/src/billing.ts` `verification` so buyers see them.

**Tests.** `backend/tests/test_app.py` gets the three reproductions from the review as failing cases, and the
current `docs/DEMO-QUESTIONS.md` answers (fixtures) as passing cases. Re-run `evaluation/` and record the
before/after numbers; any regression in verified answers is listed in the commit message.

**Done when** the three cases are `unverified` and the five demo questions are still `answered` three runs out
of three on testnet.

**If 1.2 runs out of time:** ship 1 and 2 (unit and sign), leave 3, and list line-item mismatch first under
"Honest limitations" in `docs/HACKATHON.md` and `docs/ARCHITECTURE.md` §9.

### 1.3 Pin the seller in `/try` (finding 4)

**Change.**
- `gateway/src/try.ts` `childRunner()`: add `AGENT_TOKEN_ADDRESS: config.agentTokenAddress` to the child's env.
  If `config.agentTokenAddress` is empty, `/try` refuses to start ("not configured") rather than searching by name.
- `buyer/src/purchase.ts`: when `AGENT_TOKEN_ADDRESS` is set, a candidate with another token is never paid
  (already the intent; add a test that a newer impostor token is skipped).
- Optional, buyer CLI: `TRUSTED_SELLERS` allowlist (comma-separated token addresses) used when no single token is
  pinned; `npm run demo -- --negative` gains a "registered impostor with a valid badge" case.
- Docs: in `HACKATHON.md` "Trust through the registry", add one sentence: the registry proves a seller is
  registered and badged, not that it is the seller you meant; buyers pin a token or keep an allowlist.

**Tests.** `gateway/test/try.test.ts`: the spawned env contains `AGENT_TOKEN_ADDRESS`. `buyer/test/purchase.test.ts`:
two badged candidates, newest is the impostor, pinned token wins.

---

## Phase 2: hardening (code, ~1 h)

### 2.1 Facilitator refuses to start without a token (finding 6)
- `facilitator/src/server.ts`: `const token = required("FACILITATOR_TOKEN")`, unless `FACILITATOR_ALLOW_OPEN=1`
  for local tests (logged loudly).
- `facilitator/src/app.ts`: make `token` required in `createFacilitatorApp`; tests pass an explicit token or the
  open flag.
- `render.yaml`: confirm `FACILITATOR_TOKEN` is `generateValue` / `sync: false` on the facilitator and set on the gateway.
- Test: `facilitator/test/policy.test.ts`, request without bearer → 401.

### 2.2 Block TRUNCATE on the audit table (finding 7)
- New `gateway/migrations/003_no_truncate.sql`:
  `CREATE TRIGGER audit_records_no_truncate BEFORE TRUNCATE ON audit_records FOR EACH STATEMENT EXECUTE FUNCTION audit_records_append_only();`
  (and `REVOKE TRUNCATE ON audit_records FROM PUBLIC`).
- Test in `gateway/test/audit-pg.test.ts` (runs where Postgres is available): `TRUNCATE` raises.

### 2.3 Audit write must not fail silently (finding 8)
Two options; pick (a) for the hackathon:
- **(a) Write first, settle after.** For billable answers, append the record *before* settlement with
  `settlement_status: "pending"`, and only settle if the append succeeded; then append a second, linked
  settlement record (the table is append-only, so no update). If the first append fails, skip settlement: the
  buyer is not charged for an unlogged answer. Free answers keep today's behaviour but count failures.
- **(b) Keep the order, be honest.** Retry the append 3 times with backoff, expose `audit_write_failures` on
  `/health`, and change the wording to "every answer is logged on a best-effort basis; a failed write is
  counted and alerted".
- Test: a failing `audit.append` on a billable answer → no settlement call, response says `settlement_status: not_attempted`.

---

## Phase 3: narrow the story (docs, ~1 h)

### 3.1 Pitch = three things
Rewrite the top of `docs/HACKATHON.md` and the slides around:
1. **Pay on verify** (billing rule, verifier, free outcomes reveal nothing).
2. **Trust through the registry** (badge, card hash, `payTo` = on-chain `agentWallet`, pinned seller).
3. **Audit you can check** (hash chain, anchors on Concordium, `audit:verify`).

Everything else (MCP, A2A, identity proofs, `/prove`, dashboard) becomes one "Also available" line each.

### 3.2 Cut or justify the weak parts
- **CIS-8 link to a discarded EVM key:** remove from the pitch and the Concordium table; keep the code, mention it
  once under "Also available" as "tested, not used".
- **18+ buyer proof:** replace the stated reason. Either switch the default facts to a compliance case
  (residence or nationality **not in** a sanctioned list: a non-membership proof, see Phase 5.2) or describe the
  18+ proof as a placeholder for that.
- **"Checked per request":** cache each proof's verification by proof hash for its validity window (task 5.3) and
  say "checked once, cached until it expires".

### 3.3 Honest limitations
Update `HACKATHON.md` and `ARCHITECTURE.md` §9 with whatever of 1.2 is not shipped, the registry-name caveat, and
the audit-write behaviour from 2.3.

---

## Phase 4: demo video (human, ~1 h, record after Phases 1–3 are deployed)

1. Deploy (Render) and smoke-test: `/try`, `npm run demo`, `npm run audit:verify`.
2. Script (≤ 3:00), matching the narrowed pitch:
   - 0:00–0:20 problem.
   - 0:20–0:45 seller in the registry: card, badge `badge_valid`, `payTo` = `agentWallet`.
   - 0:45–1:50 `npm run demo`: verified answer charged (CCDExplorer link, balance drop); Apple question free
     (balance unchanged, nonce unchanged); **new:** the "doubled figure" trick returns no quote and no charge.
   - 1:50–2:10 negative demo: impostor refused before signing.
   - 2:10–2:40 dashboard, one audit record, `npm run audit:verify` reading the anchors from chain.
   - 2:40–3:00 path to mainnet (stablecoin PLT, continuous anchoring).
3. Upload, link it in `HACKATHON.md` and `README.md`, replace "not recorded yet".

---

## Phase 5: deeper Concordium integration (scope for improvement)

Ordered by value for the judges divided by effort. Do 5.1–5.3 only if Phases 1–4 are done; the rest belong in the
"Path to mainnet" section as a roadmap.

### 5.1 Price in a protocol-level stablecoin on testnet (high value, ~2 h)
The x402 Concordium scheme already supports PLT `TokenUpdate` transfers and the buyer already recognises USDR/EURR.
Run the demo with `PRICE_ASSET` set to a testnet PLT, add the facilitator `maxAmount` entry, and show one settled
PLT payment on CCDExplorer. This turns "Path to mainnet: stablecoin" from a promise into evidence, and it is the
most "Concordium-native" payment there is.

### 5.2 Identity proofs that mean something in finance (high value, ~2 h)
Replace or add to the 18+ fact with Web3 ID **non-membership** proofs: `nationality` or `countryOfResidence` not in a
sanctioned-country list (and optionally ID document not expired). The seller proves the same about its operator.
This is the compliance case Concordium's identity layer is built for, and it gives the buyer proof a reason to exist.
Files: `buyer/src/buyer-proof.ts`, `gateway/src/buyer-proof.ts`, `gateway/src/prove.ts` (`PROOF_FACTS`).

### 5.3 Cache proof verification (medium value, ~1 h)
Verify each proof once with Concordium's hosted verifier, cache the result by `sha256(proof)` until the credential
or the challenge expires. Removes the hosted verifier from the hot path of every paid call (`gateway/src/identity.ts`,
`buyer/src/seller-identity.ts`).

### 5.4 Continuous on-chain anchoring with its own key (medium value, ~1 h)
Create a dedicated testnet anchoring account (identity-backed), give only that key to the gateway, and turn on
`AUDIT_ANCHOR_INTERVAL_MINUTES` (e.g. every 30 minutes or every 20 records). Publish the anchoring account in the
Agent Card so `audit:verify` and buyers know which account's `RegisterData` to trust. Closes the "records after
the newest anchor" gap in Honest limitations.

### 5.5 Link each payment to its audit record on chain (medium value, needs a spike)
Concordium transfers can carry a memo. If the x402 `exact` payload allows it, put `sha256(request)` (known before
signing) in the memo; the audit record stores the same hash, so CCDExplorer shows which audit record a settlement
paid for. Spike first: check `@x402/concordium` for memo support; if absent, propose it upstream instead.

### 5.6 Reputation from verified outcomes (roadmap)
Publish per-agent stats derived from the audit chain (answers, verified ratio, anchored head) in the Agent Card, or
as registry feedback if the CIS-8004 registry adds an ERC-8004-style reputation entry point. A buyer can then choose
sellers by verified rate, not only by badge.

### 5.7 Prepaid credits or batched settlement (roadmap)
One sponsored transfer funds many verified answers, so the ~6.84 CCD fee is paid once per batch. Free answers do
not draw on the balance. Needs a small escrow contract or an off-chain balance anchored with the audit chain.

---

## Checklist

- [x] 1.1 No evidence on free outcomes (HTTP, MCP, A2A, receipt view, dashboard)
- [x] 1.2 Verifier unit + sign + direction + line item, `quote-and-figure/4`; recorded evaluation answers replayed (live Gemini re-run still to do)
- [x] 1.3 `/try` pins `AGENT_TOKEN_ADDRESS`; impostor test
- [x] 2.1 Facilitator requires token
- [x] 2.2 TRUNCATE blocked
- [x] 2.3 Audit: retries, `/health` counter, no settlement when the store is down (a middle path between (a) and (b))
- [x] 3.x Pitch narrowed, CIS-8 dropped, limitations updated (slides PDF not regenerated)
- [ ] 4 Video recorded and linked (after deploy, re-pin and proof re-make)
- [x] 5.1 Stablecoin path built and tested; live run waits for testnet PLT on the demo buyer
- [x] 5.2 `not-sanctioned` fact built and tested; live switch needs new proofs made on `/prove`
- [x] 5.3 Hosted-verifier answers cached per proof (`VERIFIER_CACHE_SECONDS`)
- [x] 5.4 Anchoring account published, anchors discovered on chain, restart-safe job; needs a funded account
- [x] 5.5–5.7 Written into PATH-TO-PRODUCTION §12 (memo link, reputation, prepaid credits)
