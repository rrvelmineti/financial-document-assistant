# Changelog

## 2026-12-09

**Registry and Agent Card**
- The Agent Card is re-pinned with verifier `quote-and-figure/4` and the periodic anchoring account (card sha256 `06b70f9a…`, `setAgentURI` `7d216318…`).

**Audit**
- The audit head is anchored on chain again after the re-pin (record #98, `2b6a2ea7…`; no new records in between).
- Periodic anchoring from a dedicated account (every 30 minutes when the head has moved, named at `/audit/anchoring`) is switched on, but has not yet written an anchor on chain; the anchors on chain are the owner's checkpoints.
- `/mcp` and `/a2a`, like `/ask`, do not settle while the audit log is down: the answer is withheld and the record is `settle_failed` with `audit_unavailable`.

**Demo**
- Live run of the six demo questions under `/4` through `/try`: five verified and charged, Apple free (records #99 to #104).

**Buyer**
- The MCP and A2A buyers (`mcp-ask`, `a2a-ask`) apply `TRUSTED_SELLERS`, like the demo and `/try`.

**Gateway pages**
- A landing page and shared navigation on the gateway's pages, a mobile layout for the dashboard, and readable audit record pages.

**Docs**
- New slide deck.

<!-- up to: final -->

## 2026-12-08 (Concordium integration)

**Identity**
- New proof fact `not-sanctioned`: nationality and country of residence are both outside a sanctioned-country list, proved with two Web3 ID non-membership statements; nothing is revealed. The checker's list is `SANCTIONED_COUNTRIES` (default `BY,CU,IR,KP,RU,SY`, a demonstration list). `/prove?facts=adult,not-sanctioned` makes such proofs before the gateway requires them; the setup guide has the switch-over steps.
- Concordium's hosted Web3 ID verifier is asked once per proof file and its acceptance reused for `VERIFIER_CACHE_SECONDS` (default 600). The binding, facts and account checks still run on every request.

**Payments**
- Stablecoin path: the buyer pays in `PRICE_ASSET` up to `MAX_PRICE` with token decimals from its own table; the facilitator caps each asset with `MAX_AMOUNTS`; prices and balances show in the configured asset. CCD stays the live price until the demo buyer holds a testnet PLT.

**Audit**
- `GET /audit/anchoring` names the accounts that anchor the chain. `audit:verify` finds the periodic job's anchors on chain from that account and checks them with the listed ones. The job reads its last anchor from chain at start-up, so a restart does not anchor the same head twice. `make-card` pins the anchoring account and states verifier `quote-and-figure/4`.

**Demo**
- The demo CLI and `/try` say how many citations a free answer had checked and why its quotes are not returned.

## 2026-12-08 (review fixes)

**Pay on verify**
- Free outcomes (withheld, not found, answered with a rejected citation, engine errors) return only the status, the reason and `citations_count`: no answer text and no quotes. A buyer could otherwise steer a question into a free outcome and read the figure from the quote. Their audit records keep a SHA-256 of each quote instead of the text, so the receipt view, the demo buyer's public records and the dashboard cannot leak it either.
- Verifier `quote-and-figure/4`: each figure must keep its quote's scale, sign, direction and line-item words. "1,833 million", "Total revenue was 1,833 billion" and "a surplus of 1,833 billion" against "Net cost of operations 1,833 billion" are now withheld and free. The documented demo answers still pass, and replaying the 15 answered evaluation results withholds none.

**Trust**
- `/try` pins the demo buyer to the gateway's own token (`AGENT_TOKEN_ADDRESS`) and is disabled without it. It used to pay the newest registered agent whose URI matched "verifiedanswers".
- The buyer takes `TRUSTED_SELLERS`, an allowlist of token addresses, for searches by name.

**Hardening**
- The facilitator refuses to start without `FACILITATOR_TOKEN` (`FACILITATOR_ALLOW_OPEN=1` for local tests only).
- Migration `003_no_truncate.sql`: `TRUNCATE audit_records` is rejected like UPDATE and DELETE.
- Audit appends are retried three times on every transport; failures that remain are counted on `/health` as `audit_write_failures`. A verified HTTP answer is not settled when the audit store does not answer.

**Docs**
- The write-up leads with three points (pay on verify, trust through the registry, audit), drops the CIS-8 demonstration link from the pitch and updates the honest limitations.

## 2026-12-08

**Gateway**
- New A2A endpoint at `/a2a`. It follows A2A 0.3 JSON-RPC (`message/send`) with the a2a-x402 v0.2 payment extension. A question opens a task that asks for payment, and the buyer pays inside the conversation. The gateway checks the buyer's identity proof and verifies the payment before it answers. It settles only a verified answer (`payment-completed`). A free answer comes back `payment-verified` with a "not billable" receipt, and the signed transfer is never submitted. The price, payment scheme and audit record match `/ask` and `/mcp`, and each record is marked "via A2A".
- Interoperability with Google's official A2A JavaScript client (`@a2a-js/sdk`) is covered by tests, along with the cases of no payment, a bad proof, a billable answer that settles and a free one that doesn't.
- The dashboard shows the agent's cross-chain link: its EVM address, checked on chain, with a CCDExplorer link.
- `/try` offers the Deposit Insurance Fund question as a sixth button.
- The audit head is anchored on chain again after the re-pin (record #98). `audit:verify` finds all four anchors match the chain.

**Buyer**
- `npm run a2a-ask -- --demo` makes the same purchase over A2A with the official client: registry, card hash, badge, the seller's proof, then one charged and one free question.
- Before paying, the A2A buyer checks the card's cross-chain link on chain and prints the linked EVM address. It refuses a card whose link doesn't match the chain.

**Registry and Agent Card**
- A CIS-8 cross-chain link connects an EVM address to the seller's Concordium account and is set as agent 1843's external reference (two testnet transactions). The key is a demonstration key: it was generated for this link, used only to sign, and then discarded.
- The Agent Card now points its `url` at the A2A endpoint and declares the protocol version and JSON-RPC transport. It carries the cross-chain link in Concordium's format. The card is re-pinned on chain and the badge is still valid.

**Docs**
- The README, write-up, architecture and setup guide cover the A2A endpoint and the cross-chain link, with the new pin, link and anchor transactions on CCDExplorer. A new evidence file records the live runs.
- New judge-facing slide deck, linked from the README. Stale lines about anchoring and the current pin are fixed.

<!-- up to: 8c17659 -->

## 2026-12-07 (night)

**Gateway**
- The gateway publishes the spec of its Concordium identity extension at `/extensions/concordium-identity/v1`. It is built from the gateway's own settings: where the seller proof is served, whether buyer proofs are required, the facts, the verifier and the two refusal reasons.
- The audit head is anchored on chain again after the re-pin. The new anchor covers record #86. `audit:verify` finds all three anchors (#45, #66, #86) match the chain, and no refused buyer was charged.

**Registry and Agent Card**
- The Agent Card advertises zero-knowledge identity proofs. Its new identity extension states that the seller's proof is available and that buyers must attach their own, and the description says so too. The card copies the extension from the live gateway, so it can't claim more than the gateway enforces.
- The new card is re-pinned on chain. The served card matches the pin and the badge is still valid.

**Docs**
- The setup guide and the architecture explain the identity extension, and that the card must be rebuilt and re-pinned whenever the buyer-proof setting or the facts change. The README lists the re-pin and the new anchor on CCDExplorer.

<!-- up to: 663d58d -->

## 2026-12-07 (evening)

**Gateway**
- Prove page at `/prove`: make a Concordium zero-knowledge identity proof, as seller or buyer, with the Concordium Wallet for Web. It is checked with Concordium's hosted testnet verifier, and it shows that an adult with a verified identity stands behind the account without revealing who.
- The seller's proof is served at `/.well-known/concordium-proof.json`. It is bound to the gateway's address, network and payTo account.
- Buyer proofs are required on the live gateway. Each paid request's 402 asks for the buyer's proof, which must be bound to the paying account. The gateway checks it before any verify or settle. A missing proof is refused with `buyer_proof_required` and a bad one with `buyer_proof_invalid`, so nothing is charged. This works over `/ask`, the MCP tool and `/try`.
- Every audit record says whether the buyer's proof was verified, missing or invalid, without storing who the buyer is. `audit:verify` counts the proofs and fails if a refused request was ever charged. The dashboard labels the refusals.
- The gateway accepts headers up to 64 KB, so a proof fits in the payment header.
- Proofs ask for the adult fact by default. A valid ID document can be added as a second fact.

**Buyer**
- Before signing, the buyer checks the seller's zero-knowledge proof: it must be bound to the seller it found, and Concordium's verifier must accept it. A seller with no valid proof is refused.
- The demo buyer's adult-only proof is committed. The buyer attaches it whenever a seller asks, and the demo narrates both identity steps.
- Negative test d): paying without a proof is refused by the gateway with `buyer_proof_required`, and the balance does not change.
- On testnet with the requirement live: 4 verified answers were charged and 1 not-found answer was free, each with `buyer_proof: verified`. MCP and `/try` were charged the same way. `audit:verify` reports the chain intact, with no refused request charged.

**Docs**
- The README, the hackathon write-up and the architecture describe zero-knowledge identity proofs checked per request, both ways, and their limits. The testnet setup guide covers making proofs on `/prove`, requiring buyer proofs, and troubleshooting.

<!-- up to: 22dc64a -->

## 2026-12-07 (later)

**Gateway**
- The audit head is anchored on chain again after the re-pin. The new anchor covers record #66, and `audit:verify` finds both anchors (#45 and #66) match the chain.

**Registry and Agent Card**
- The Agent Card now names verifier `quote-and-figure/3` and is re-pinned on chain. The served card matches the pin and the badge is still valid.

**Docs**
- The testnet setup guide says `AGENT_TOKEN_ADDRESS` must be the short badge token (`JyP9UrFVDuoLXrDcfXPYK`). `check-badge` rejects the long `ccd:…/cis-2:…` form. The guide also lists the values needed for the card steps.

<!-- up to: 91570a6 -->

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
- Local development setup (not part of the repository): the registry MCP connection, an end-to-end demo check and a changelog helper.

**Docs**
- Judge-facing README with live links, CCDExplorer evidence and honest limitations. The original front page moved to `docs/ORIGINAL-README.md`.
- Path to production (mainnet, stablecoin, unit economics, retention) and testnet evidence for the HTTP, MCP and demo runs.
- Demo questions doc updated with the 7 December runs under `quote-and-figure/3`.

<!-- up to: 244b60b -->
