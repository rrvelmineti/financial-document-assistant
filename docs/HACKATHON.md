# VerifiedAnswers: pay-on-verify financial answers for AI agents on Concordium

*Concordium Trusted Agents Hackathon submission. Testnet only.*

**AI agents pay over x402 on Concordium only for financial answers that pass a quote-and-figure verifier.** Withheld and not-found answers cost nothing. Every answer writes a hash-chained audit record in the style of EU AI Act Article 12. The chain's head is anchored on Concordium at checkpoints by the owner (records #45, #66, #86 and #98, [list of anchors](evidence/audit-anchors.json)), which makes the log tamper-evident to outsiders up to the newest anchor. The seller is registered in the Concordium Agent Registry (CIS-8004) with a Verified by Concordium badge. A buyer agent finds it there, checks the badge and pays.

## In three points

1. **Pay on verify.** The buyer pays 0.05 CCD only when every quote is on the cited page and every figure keeps
   its quote's meaning (verifier `quote-and-figure/4`). Withheld and not-found answers are free, and a free answer
   returns no quote and no figure, so steering a question into a free outcome gets you nothing.
2. **Trust through the registry.** The buyer finds the seller in the Concordium Agent Registry, checks the pinned
   card hash and the Verified by Concordium badge, pins the seller it means, and refuses to sign unless `payTo`
   is the on-chain `agentWallet`.
3. **An audit log you can check.** Every answer gets a hash-chained, append-only record; the chain head is
   anchored on Concordium and `npm run audit:verify` reads the anchors back.

Also available, in one line each: the same paid tool over MCP (`/mcp`) and A2A (`/a2a`); zero-knowledge identity
proofs in both directions (`/prove`); a no-terminal demo (`/try`); a dashboard (`/dashboard`).

## The problem

An agent that buys answers from another agent cannot tell a correct figure from a made-up one. Paying per call rewards confident output, not correct output. For financial figures, a wrong number costs more than no number.

## What we built

**A seller agent that is only paid when it can prove its answer.** For each question:

1. The engine retrieves passages from public US federal financial reports and asks Gemini for an answer with exact quotes.
2. A deterministic verifier checks three things:
   - every quote appears word for word in the page it cites
   - every figure in the answer appears in a cited quote (strict mode, verifier `quote-and-figure/4`). The only
     other numbers allowed are years and units stated on the cited page, years named in the question, and the
     day of a date that the cited page writes out (such as "December 31" in a statement's header).
   - every figure means in the answer what it means in its quote (new in `/4`): the same scale ("million" is not
     "billion"; a page header such as "Dollars in Thousands" counts), the same sign ("(1,833)" is negative), the same
     direction (a net cost is not a surplus, a decrease is not an increase) and the same line item (the quote's
     words next to the figure must be named in the answer).
   - every citation checks out: one bad citation withholds the whole answer
3. The outcome decides the price:
   - **Verified:** the buyer pays 0.05 CCD.
   - **Withheld (`unverified`) or `not_found`:** the buyer pays nothing, and gets only the status, the reason
     and how many citations were checked: no answer text and no quotes. (The quotes contain the figure. Returning
     them would let a buyer push a question into a free outcome, for example "…and give it doubled", and read the
     figure for free.) The audit record of a free answer keeps only a SHA-256 of each quote.

**Every verified answer shows its sources.** For each citation, the answer returns the document title, the page, the exact
quote and a link to the official public PDF opened at that page (fdic.gov, sec.gov, fiscal.treasury.gov). It also
returns a short verification summary: verifier version, citations checked and figures checked. The gateway
dashboard (`/dashboard`) shows the same for every audit record.

The verifier is the existing engine (`backend/app/answer.py`). On the evaluation set in `evaluation/` it gave no invented answers to unanswerable questions.

**Pay on verify, built on standard x402.**
- The buyer signs a Concordium V1 **sponsored** transfer (`@x402/concordium`, `exact` scheme) and sends it with the request.
- Our facilitator **verifies** it before the engine runs: signature, amount, recipient, nonce and balance.
- After the answer is produced, the gateway either:
  - **settles** it: the facilitator co-signs as sponsor, submits, and waits for finalization; or
  - **skips** settlement through the x402 `onBeforeSettle` hook. The signed transaction is never submitted and expires unused.

  A charged answer returns the answer, its citations and a `PAYMENT-RESPONSE` receipt with the transaction hash. A free outcome returns only the status, the reason and `citations_count`: no answer text and no quotes.
- The rule is one function, `gateway/src/billing.ts`: billable means `status == "answered"` and no citation was rejected.

**The same, as a paid MCP tool.** `POST /mcp` on the gateway serves the MCP tool `ask_verified` (Streamable HTTP,
stateless) through the x402 MCP transport (`@x402/mcp`), with the same Concordium `exact` scheme and price.
- A call without payment gets a `PaymentRequired` result. The buyer's MCP client signs and calls again with the payment in `_meta`.
- The payment is verified, the engine answers, and the same billing rule decides. Only a billable answer returns a
  normal tool result, which is what makes the payment wrapper settle. Every free outcome returns `isError` with
  `charge 0`, so the wrapper cancels and the signed transaction is never submitted.
- Each call writes the same hash-chained audit record, marked `request.transport: "mcp"`.
- The Agent Card lists the endpoint as its `MCP` service. `npm run mcp-ask -- --demo` is a buyer that finds it through
  the registry, checks the badge and pays over MCP.

**Trust through the registry, not the seller's word.** The buyer (`buyer/`):
1. Finds the seller with the hosted Concordium MCP (`search_agents`).
2. Fetches the Agent Card from the on-chain `agent_uri`.
3. Requires all of the following:
   - its SHA-256 equals the on-chain `metadata_hash`
   - the card carries the Verified by Concordium badge for this token and this registry contract
   - Concordium's checker returns `badge_valid`
   - the agent is `Active`
4. **Refuses to sign any payment whose `payTo` is not the on-chain `agentWallet`.**
5. **Pays only the seller it meant.** The registry proves an agent is registered and badged, not that it is the
   seller you meant: anyone with a Concordium identity can register a look-alike with its own badge. So the buyer
   pins a seller (`AGENT_TOKEN_ADDRESS`) or keeps an allowlist (`TRUSTED_SELLERS`, applied by every buyer: the
   demo, `/try`, `mcp-ask` and `a2a-ask`). The public `/try` demo buyer is always pinned to the gateway's own token.

**Zero-knowledge identity proofs, both ways.** The local checks run on every request; Concordium's hosted verifier is asked once per proof file and its acceptance reused for 10 minutes (`VERIFIER_CACHE_SECONDS`), so it is not on the path of every paid call. Every Concordium account comes from an identity verified by an identity provider; Concordium Web3 ID lets the account's owner prove facts about that identity without revealing it.
- The seller publishes a proof at `/.well-known/concordium-proof.json`: the owner of the payTo account is 18 or over. It is bound to this gateway's origin and payTo (`sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>")`, the binding proposed in x402 issue #4182). Before signing, the buyer has Concordium's hosted testnet verifier check it, and checks the binding, the identity provider, the facts and that the credential belongs to the payTo account. Missing or invalid: `seller_identity_not_verified`, nothing signed.
- The gateway asks the same of the buyer. Its 402 declares the `concordium-buyer-proof` extension, and the buyer attaches its proof, bound to its own account. An `onBeforeVerify` hook checks it before the facilitator verifies or settles: no proof is `buyer_proof_required`, any failed check is `buyer_proof_invalid`, and the buyer pays nothing. Live with `REQUIRE_BUYER_PROOF=1`.
- Proofs are made on the gateway's `/prove` page with the Concordium Wallet for Web. Only range proofs are used: no name, date of birth or nationality is revealed, and the audit record stores only `buyer_proof: verified`, `missing` or `invalid`.

**An audit log you can check.**
- Every request to the paid route appends one record to a Postgres table that is append-only (a trigger rejects UPDATE and DELETE) and hash-chained (`record_hash = sha256(prev_hash + record_json)`).
- Records are private by default. The hashed `record_json` holds only the public fields (time, verdict, billable, settlement status, transaction) and `private_commitment = sha256(private_json)`. `private_json` is the full record (question, answer, citations, payer) with a random salt, so a short question or a known address cannot be guessed against the commitment.
- Anyone sees each record's sequence number, time, verdict, charge, transaction, record hash and previous hash. The demo buyer's records are public demo data. A payer opens its own record with the `receipt_token` from its paid response (header `X-VA-Receipt`), and the operator opens every record with `ADMIN_TOKEN`.
- The response carries the `audit_id` and the `receipt_token`. The buyer opens its record, re-hashes it, checks the commitment, and confirms that the record's transaction matches its receipt.
- `npm run audit:verify` replays the whole chain publicly and checks every commitment it can open.

## Related work and how we differ

- **x402 per-call financial data APIs** (findata-mcp, Toolstem SEC MCP, Mercury402) charge for every call, whether
  or not the answer is right.
- **Cited SEC answer services** (Cite-Finance, Tributary Data, stocks.team) give citations but sell subscriptions, and
  the seller has no agent identity a buyer can check.
- **Pay-on-correctness** exists as research and demos (x402r, x402resolve).

Our difference:
- every answer is checked against its source before it is sold;
- there is no charge when the check fails;
- the seller is a Concordium-verified agent (registry entry, pinned card, badge);
- both sides prove facts about their identity in zero knowledge, checked with Concordium's verifier;
- every answer has a hash-chained audit record, and the chain head is anchored on Concordium at checkpoints by the
  owner (`npm run audit:anchor`), checked by `npm run audit:verify`. A periodic anchoring job from a dedicated account
  is switched on but has not yet written an anchor on chain.

## Concordium integration

| Concordium piece | How we use it |
|---|---|
| Agent Registry, CIS-8004 `<12802,0>` | Seller minted with `register`. Card hash pinned with `setAgentURI`. `agentWallet` is the x402 `payTo`. Buyer discovers and resolves through the registry. |
| Agent Card (ERC-8004 + A2A 0.3) | Built with the MCP `build_agent_card` and `build_agent_badge`. Served byte for byte from `/.well-known/agent-card.json`. Adds x402 and pay-on-verify extensions. |
| Verified by Concordium badge | The card carries it. The buyer checks it locally (token, registry, wallet, hash) and through the hosted `check_badge`. |
| Hosted Agent Registry MCP | All registry transactions are built with `build_*` tools and signed headlessly with `@concordium/web-sdk`. The buyer uses `search_agents`, `agent_by_token_address` and `check_badge`. |
| x402, Concordium `exact` scheme | `@x402/express` paywall on the gateway. `@x402/fetch` plus the Concordium client scheme on the buyer. Our own facilitator built on `@x402/concordium/exact/facilitator`. |
| Sponsored transactions (Protocol 10) | Every payment is a V1 sponsored transaction. The buyer needs no CCD for fees; the facilitator account sponsors them. The facilitator sponsors only payments to our seller, in CCD, under a cap, and only for callers with its token. |
| Identity layer | ZK identity proofs: 18 or over (range proof) and, for the compliance case a finance seller has, `not-sanctioned` (built and tested; live proofs are adult-only): nationality and country of residence both outside a sanctioned-country list (two Web3 ID non-membership proofs, `SANCTIONED_COUNTRIES`). Concordium Web3 ID proofs from the Concordium Wallet for Web (`@concordium/browser-wallet-api-helpers`, on our `/prove` page), verified by Concordium's hosted testnet verifier (`web3id-verifier.testnet.concordium.com/v0/verify`). The buyer checks the seller's proof before signing; the gateway checks the buyer's (x402 extension `concordium-buyer-proof`, issue #4182) before verify or settle. Range proofs only: 18 or over, optionally an ID document valid for 90 more days. |

## EU AI Act Article 12 mapping

Article 12 requires automatic logging for high-risk AI systems. This system is probably not high-risk, so we apply it voluntarily.

| Art. 12(3) item | Field in each audit record |
|---|---|
| (a) Period of each use | `started_at`, `finished_at` |
| (b) Reference database checked | `documents_checked[]` (document id and SHA-256 of the exact PDF), `passages_retrieved[]` |
| (c) Input data that led to a match | `request.question` and its SHA-256; `result.citations[]` (title, file, page, quote, document SHA-256, official source link); `result.verification` (verifier version, citations and figures checked) |
| (d) Natural persons involved in verification | The paying account (`payment.payer`), which is identity-backed, and `buyer_proof`: whether the payer's zero-knowledge proof (an adult behind the account, checked by Concordium's verifier) was verified, without storing who they are; human reviews stay in the engine's review queue (`/api/review-queue`) |
| Traceability | Model, `verifier_version`, engine release (git commit), engine `question_id`, verdict, billing decision and reason, settlement status and transaction hash |

These fields are in each record's private part. The public part commits to it, so the chain can be verified by anyone, and the full record is shown to the payer, the operator, or anyone for the demo buyer's records. Integrity comes from the append-only table and the hash chain. The operator controls both, so on its own the chain could still be rewritten together with its head. The head is therefore anchored on chain in a Concordium RegisterData transaction ([list of anchors](evidence/audit-anchors.json)); `npm run audit:verify` reads each anchor back from chain and fails if the record it names no longer hashes to the anchored head. The owner anchors checkpoints with the seller key (that key also controls the registry entry, so it is not put on the public gateway). The gateway also has a periodic anchoring job (every 30 minutes when the head has moved, from a dedicated account, `3NeXWVBaahqeE6GWk9YLFHFhNdFA4aJYzKUQ97XnswsYsA3Ncj`, pinned in the Agent Card and named at `/audit/anchoring`); it is switched on but, as of 9 December 2026, has not yet written an anchor on chain. `npm run audit:verify` checks the listed anchors and would find the job's anchors on chain too. Records after the newest anchor are covered by the hash chain only until the next one; production moves the anchoring key to a KMS or an operator. For retention of at least 6 months (Art. 19), see the go-live plan.

## Evidence

- The first full testnet run (6 December 2026): `docs/evidence/e2e-2026-12-06.md`
- Paid MCP tool, source links and the re-pinned card with `badge_valid: true` (6 December 2026): `docs/evidence/mcp-2026-12-06.md`
- A full `npm run demo` during the submission review, plus a withheld answer from the audit log (7 December 2026): `docs/evidence/judge-demo-2026-12-07.md`
- Demo questions that are stable under strict mode: `docs/DEMO-QUESTIONS.md`
- A live run of the six `/try` questions under verifier `quote-and-figure/4` (9 December 2026): five verified and charged, Apple free, audit records #99 to #104: `docs/DEMO-QUESTIONS.md`

## Links

All on Concordium testnet. The [README](../README.md#live-links-testnet) has the same list with more transactions.

- **Repository:** https://github.com/rrvelmineti/financial-document-assistant/tree/concordium-hackathon
- **Gateway:** https://verifiedanswers-gateway.onrender.com
- **Agent Card:** https://verifiedanswers-gateway.onrender.com/.well-known/agent-card.json
- **MCP endpoint:** https://verifiedanswers-gateway.onrender.com/mcp (tool `ask_verified`; MCP clients POST to it)
- **A2A endpoint:** https://verifiedanswers-gateway.onrender.com/a2a (A2A 0.3 JSON-RPC `message/send`, a2a-x402 v0.2; the card's `url`)
- **Badge check:** https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9UrFVDuoLXrDcfXPYK?network=testnet
- **CCDExplorer transactions:**
  - `register` (agent 1843): [2b9c8635…](https://ccdexplorer.io/testnet/transaction/2b9c8635d58dd031569cf5ccd93bd5e06e68af4cc9c9c404a3fef740da639d90)
  - `setAgentURI`, current card (verifier `quote-and-figure/4`, periodic anchoring account): [7d216318…](https://ccdexplorer.io/testnet/transaction/7d2163184f88744d0a62f40b9c8f361851e597dfe95a9dcda364f1c5aa6a808e); the previous pin (A2A endpoint, CIS-8 link): [242f4880…](https://ccdexplorer.io/testnet/transaction/242f4880d777beae0a7b81076d207c5f2b75e3d26f1de5d5cfaa4931c10c5546)
  - Tested but not part of the pitch: a CIS-8 link of a demonstration EVM key (generated for this link, then discarded, so it proves the mechanism, not a real cross-chain identity): `registerExternalKey` [436cacdf…](https://ccdexplorer.io/testnet/transaction/436cacdfc200a7327f812f992a2b8cd6fefb2e14ee384411cd9475df115b0afe), `setExternalReference` [d902cde6…](https://ccdexplorer.io/testnet/transaction/d902cde6f888b737c34ba52c80ae1f332ec8b7135b71fb5015485dbab426784b)
  - a settled payment over A2A: [aee09706…](https://ccdexplorer.io/testnet/transaction/aee097066b011a0119310f48370fda4de28a7577a45318fc7994f6a3e0de3c08) ([evidence](evidence/a2a-cis8-2026-12-07.md))
  - a settled payment for a verified answer under verifier `/4`: [08a0af4e…](https://ccdexplorer.io/testnet/transaction/08a0af4eba0dd34b3d5a6e437de1437f76a15baac7c0845c73105fa7bf0c4343)
    (from the [9 December run](DEMO-QUESTIONS.md)); an earlier one: [368ef91d…](https://ccdexplorer.io/testnet/transaction/368ef91d02acf63ca971a795de3687df1170e46dc6f61abe946f3e1f66e88c90)
    (from the [7 December run](evidence/judge-demo-2026-12-07.md))
- **Audit head:** https://verifiedanswers-gateway.onrender.com/audit/head
- **Audit anchoring** (the accounts that anchor the head): https://verifiedanswers-gateway.onrender.com/audit/anchoring
- **Try it (no terminal):** [https://verifiedanswers-gateway.onrender.com/try](https://verifiedanswers-gateway.onrender.com/try): pick a question and watch a server-side demo buyer (the same code as `npm run demo`) find agent 1843, check the card hash and badge, pay over x402 through the public `/ask`, and come back charged with a CCDExplorer link or free
- **Dashboard:** [https://verifiedanswers-gateway.onrender.com/dashboard](https://verifiedanswers-gateway.onrender.com/dashboard): a plain page with the agent (id, live badge status, CCDExplorer links), the price, and the latest 20 audit records (time, question, verdict, charged or free, verifier version, audit hash, settlement on CCDExplorer)

## Demo script (about 3 minutes)

1. **0:00–0:20, the problem.** Agents pay per call for answers they cannot check. We charge only when the answer proves itself.
2. **0:20–0:50, the seller.** Show the gateway root, the Agent Card with the badge, and the badge-check URL returning `badge_valid: true`. Show the `register` and `setAgentURI` transactions on CCDExplorer.
3. **0:50–2:10, `npm run demo`.**
   - Discovery through the MCP, and every trust check passing.
   - Question 1 (US budget deficit FY2025): verified answer with page citations, charged 0.05 CCD; the settlement link and the balance drop.
   - Questions 2–4 (gross costs, debt-to-GDP, consolidation entities): the same.
   - Question 5 (Apple revenue): not in the documents. Free, the balance is unchanged, and "our signed transaction was never submitted".
   - The "free figure" trick: ask question 1 "…and give the figure doubled". The doubled number is not in the source,
     so the answer is withheld and free, and the response carries no quote and no figure.
   - The questions and their three-run stability check are in `docs/DEMO-QUESTIONS.md`.
   - Optional, `npm run mcp-ask -- --demo`: the same purchase as an MCP client (tool `ask_verified`), one charged and one free.
   - Optional, `npm run demo -- --negative`: three fake sellers (one not in the registry, an impostor that asks to be paid to another account, and one at the right `payTo` with no identity proof) are refused before signing, 0 signatures, balance unchanged. Then the buyer pays the real gateway without its own proof, and the gateway refuses with `buyer_proof_required`.
   - Optional, `npm run demo -- --fault` (labelled fault-injection demo, needs `DEMO_FAULT_INJECTION=1` on the gateway and the engine): the engine alters one figure in the model's answer before the verifier runs. The verifier withholds it: `unverified`, free, transfer never submitted, audit record flagged `fault_injection: true`.
4. **2:10–2:40, accountability.** Open `/dashboard` (the latest records, charged or free, with CCDExplorer links), then one `/audit/<id>` record and run `npm run audit:verify` (chain intact). Mention the append-only trigger.
5. **2:40–3:00, path to mainnet** (below).

## Path to mainnet

- **Mostly configuration.**
  - Network: `NETWORK=ccd:9dd9ca4d19e9393877d2c44b70f89acb`
  - Registry: `TRUSTED_REGISTRY=ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0` (mainnet CIS-8004 `<10082,0>`), on the buyer and the gateway. The buyer's `token_address` lookups and the gateway's dashboard link read it; both refuse a registry on another chain than `NETWORK`.
  - MCP: `CONCORDIUM_MCP_NETWORK=mainnet`
- **Stablecoin pricing (code ready, not yet run live).** Set `PRICE_ASSET=EURR` (or `USDR`) and `PRICE_AMOUNT` in the
  token's smallest unit on the gateway, `MAX_AMOUNTS=EURR=200000` on the facilitator, and `PRICE_ASSET` / `MAX_PRICE` on
  the buyer. The x402 Concordium scheme builds PLT `TokenUpdate` transfers; the buyer takes the token's decimals from its
  own table, never from the seller, and reads its token balance from the account's token list. Fees stay sponsored in CCD.
- **Facilitator hardening.**
  - Keep the sponsor key in a KMS-backed signer (`toConcordiumFacilitatorSigner` accepts any `AccountSigner`).
  - Add rate limits per payer.
  - Alert on the sponsor's balance.
  - Run a second facilitator for redundancy.
- **Audit.**
  - Keep records for at least 6 months (Art. 19) with daily off-site backups.
  - Anchor the chain head on chain on a schedule. On testnet the job is switched on (a dedicated anchoring account, every 30 minutes when the head has moved, `AUDIT_ANCHOR_INTERVAL_MINUTES=30`) but has not yet written an anchor on chain; today the owner adds checkpoints with a Concordium `RegisterData` transaction (`npm run audit:anchor`, listed in `docs/evidence/audit-anchors.json`), so anyone can prove the log was not rewritten. In production the anchoring key moves to a KMS-backed signer or an operator.
  - Add a per-buyer export.
- **Business.** Per-answer pricing for agent builders in finance (analyst copilots, compliance bots) who need figures they can cite. The pay-on-verify guarantee is the selling point. The corpus grows by upload; each customer corpus would get its own registered agent and card.

## Honest limitations

- The verifier proves that quotes and figures are in the source and (since `/4`) that each figure keeps its scale,
  sign, direction and line-item words. It does not prove the answer interprets them correctly: the line-item check
  is word overlap near the figure, not an understanding of the table, and numbers written as words are not checked.
  Known gaps are listed in `docs/ARCHITECTURE.md` §9. Billing also requires zero rejected citations.
- The registry proves that a seller is registered and badged, not that it is the seller you meant. Anyone with a
  Concordium identity can register a look-alike. Buyers pin a seller (`AGENT_TOKEN_ADDRESS`) or keep an allowlist
  (`TRUSTED_SELLERS`); `/try` is pinned to the gateway's own token.
- Each audit write is retried three times, and a write that still fails is counted on `/health`
  (`audit_write_failures`). When the audit log does not answer before settlement, no route (`/ask`, `/mcp`, `/a2a`)
  settles: the answer is withheld and the record is `settle_failed` with error `audit_unavailable`. A lost write of
  a free answer is possible, and visible.
- The question is embedded and answered before the billing decision, so a free answer still costs us a Gemini call. Payment verification up front (signature and balance) limits abuse to funded, identified accounts.
- The answer is generated before payment settles. If settlement fails, the gateway withholds the answer (x402 discards the buffered response) and records `settle_failed`.
- "Never submitted" is a promise by the seller. Until the signed transfer expires (`MAX_TIMEOUT_SECONDS`, 120 s by default), the gateway holds a valid signature it could still settle. The buyer can confirm afterwards that it did not: its nonce and balance are unchanged (see the evidence files).
- Audit records are private by default, but a charged answer's settlement transaction on CCDExplorer still shows the payer's account, as every on-chain transfer does.
- A settled payment costs the sponsor about 6.84 CCD in fees, far above the 0.05 CCD testnet demo price. See unit economics in [PATH-TO-PRODUCTION.md](PATH-TO-PRODUCTION.md).
- Testnet only, priced in CCD. Stablecoin (PLT) pricing: code ready and tested, not yet run live.
