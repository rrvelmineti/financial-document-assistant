# Changelog

## 2026-12-07 (later)

**Gateway**
- The audit head is anchored on chain again after the re-pin. The new anchor covers record #66, and `audit:verify` finds both anchors (#45 and #66) match the chain.

**Registry and Agent Card**
- The Agent Card now names verifier `quote-and-figure/3` and is re-pinned on chain. The served card matches the pin and the badge is still valid.

**Docs**
- CLAUDE.md and the testnet setup guide say `AGENT_TOKEN_ADDRESS` must be the short badge token (`JyP9UrFVDuoLXrDcfXPYK`). `check-badge` rejects the long `ccd:…/cis-2:…` form. CLAUDE.md also lists the values needed for the card steps.

<!-- up to: 589768e -->

## 2026-12-07

Covers the last 30 commits (6 and 7 December).

**Engine**
- Paid answers are judged by a strict verifier: every citation must check out, and every figure in the answer must be in a cited quote. Withheld answers are free.
- Verifier `quote-and-figure/3`: the day of a date ("December 31") is allowed when a cited page writes that month and day, for example in a statement's header. Invented days and figures are still withheld. The Deposit Insurance Fund question, which `/2` withheld for "31", is now verified and charged 3 of 3.
- Every citation names its document, page, quote and the official source at that page.
- Gemini calls are retried, documents are re-embedded at startup when the embedder changes, and unknown API paths return 404.
- Fault-injection demo: on request, the engine alters one figure before verification. The answer comes back withheld, free and labelled.
- Evaluation re-run at top 10: retrieval finds the source for 17 of 20 answerable questions.

**Gateway**
- Paid MCP tool `ask_verified` at `/mcp`, with the same pay-on-verify rule as `/ask`.
- Live dashboard with the agent's badge status, price and latest audit records.
- Private audit by default: the public sees hashes, verdicts and charges. The payer opens its own record with a receipt, the operator opens every record, and the demo buyer's records are public.
- On-chain anchoring of the audit head: `npm run audit:anchor` records it in a Concordium transaction at checkpoints, and `npm run audit:verify` checks every anchor against the chain. The first anchor covers record #45. The seller key stays off the gateway; the periodic anchoring job is in the code but off.
- "Try it" page at `/try`: watch a real paid purchase in the browser, no terminal needed. Its buttons send exactly the buyer's demo questions. Stray wrapping quotes are stripped from a posted question, and only the questions table in the demo-questions doc becomes buttons.
- The trusted registry is configurable (`TRUSTED_REGISTRY`) instead of hard-coded.

**Buyer**
- Negative test: the buyer refuses two fake sellers before signing anything.
- Chain reads over HTTPS via the wallet-proxy where gRPC is blocked, and the demo shows offers in CCD.
- Five demo questions with stable results under strict verify: four verified and charged, one not found and free. Re-checked 3 of 3 under `/3` on 7 December.

**Registry and Agent Card**
- The Agent Card lists the MCP endpoint, source links and the verifier version. It was re-pinned, and the badge is valid.
- Registry scripts can submit transactions over HTTPS via the wallet-proxy.
- `make-card` now names verifier `quote-and-figure/3`. The card is not regenerated or re-pinned yet.

**Deploy and CI**
- Render uses a paid Postgres plan, because the workspace's free database was already taken.
- Claude Code project setup: CLAUDE.md, `/e2e` and `/status-update` commands, and a SessionStart hook that pulls `concordium-hackathon`.

**Docs**
- Judge-facing README with live links, CCDExplorer evidence and honest limitations. The original front page moved to `docs/ORIGINAL-README.md`.
- Path to production (mainnet, stablecoin, unit economics, retention), a 3-minute video script, and testnet evidence for the HTTP, MCP and demo runs.
- Demo questions doc updated with the 7 December runs under `quote-and-figure/3`.

<!-- up to: ff65ed5 -->
