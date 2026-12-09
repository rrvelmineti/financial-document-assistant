# VerifiedAnswers

**AI agents pay on Concordium only for financial answers that pass a source check.**

*Concordium Trusted Agents Hackathon submission. Runs on Concordium testnet.*

## The problem

Agents pay for wrong answers. x402 bills a wrong answer the same as a right one.

A buyer agent cannot tell a real figure from an invented one. Paying per call rewards confident output, not
correct output. In finance, a wrong number costs more than no number.

VerifiedAnswers flips this. The seller agent checks every answer against the source page before it is sold.
If the check fails, or the documents don't hold the answer, the buyer pays nothing.

## How it works

1. **Find.** The buyer agent searches the Concordium Agent Registry (CIS-8004) through Concordium's hosted
   registry MCP and finds the seller, agent `1843`.
2. **Trust.** The buyer fetches the seller's Agent Card. It checks that the card's SHA-256 matches the hash
   pinned on chain, that the Verified by Concordium badge is valid, and that the agent is active. It will only
   pay the `agentWallet` registered on chain, and only a seller it pinned (`AGENT_TOKEN_ADDRESS`) or listed
   (`TRUSTED_SELLERS`).
3. **Prove identity, both ways, in zero knowledge.** The buyer fetches the seller's Concordium Web3 ID proof
   (`/.well-known/concordium-proof.json`) and has Concordium's testnet verifier check it: the owner of the payTo
   account is 18 or over, the proof is bound to this gateway and this payTo, and its credential is the payTo
   account's. No proof, no payment. In the other direction, the gateway's 402 asks for the buyer's proof (x402
   extension `concordium-buyer-proof`), and checks it the same way before anything is verified or settled. No
   personal attribute is revealed on either side: only range proofs.
4. **Sign.** The gateway answers `402 Payment Required` (x402, Concordium `exact` scheme, 0.05 CCD). The buyer
   signs a sponsored transfer, so it needs no CCD for fees. The seller's facilitator verifies the signature,
   amount, recipient and balance before any work starts.
5. **Answer and check.** The engine answers from public US government financial reports. A deterministic
   verifier (`quote-and-figure/4`) checks that every quote appears word for word on the cited page, every figure
   appears in a cited quote, and each figure keeps its quote's meaning: the same scale, sign, direction and line
   item.
6. **Settle or skip.** Verified: the facilitator settles the payment on chain. Withheld or not found: settlement
   is skipped and the signed transfer is never submitted, and the buyer gets only the status and the reason, with
   no answer text or quotes. Either way, the answer gets a hash-chained audit record.

```mermaid
sequenceDiagram
    autonumber
    participant B as Buyer agent
    participant R as Concordium registry MCP
    participant G as Gateway (seller)
    participant F as Facilitator (sponsor)
    participant E as Engine and verifier
    participant C as Concordium testnet
    participant V as Concordium Web3 ID verifier

    B->>R: search_agents, agent_by_token_address, check_badge
    R-->>B: agent 1843: card URL, pinned hash, agentWallet, badge_valid
    B->>G: GET Agent Card, compare SHA-256 with the pinned hash
    B->>G: GET /.well-known/concordium-proof.json
    B->>V: verify the seller's ZK proof (adult, bound to origin and payTo)
    B->>G: POST /ask (no payment)
    G-->>B: 402: 0.05 CCD to agentWallet, buyer proof required (adult)
    B->>G: POST /ask with a signed sponsored transfer and the buyer's ZK proof
    G->>V: verify the buyer's ZK proof (bound to the paying account)
    G->>F: verify payment
    G->>E: question
    E-->>G: answer and verifier result
    alt verified answer
        G->>F: settle
        F->>C: co-sign as sponsor and submit
        G-->>B: answer, receipt with tx hash, audit_id
    else withheld or not found
        G-->>B: status and reason only (no answer text or quotes), no charge, audit_id (transfer never submitted)
    end
```

## Concordium components used

| Component | What it does here | Where in the code |
| --- | --- | --- |
| **Agent Registry (CIS-8004, contract `<12802,0>`)** | The seller is minted as agent `1843`; the card's hash is pinned with `setAgentURI`; the buyer discovers the seller here, and `agentWallet` is the only address it will pay. | [`gateway/scripts/register.ts`](gateway/scripts/register.ts), [`gateway/scripts/pin.ts`](gateway/scripts/pin.ts), [`buyer/src/registry.ts`](buyer/src/registry.ts), [`buyer/src/pay.ts`](buyer/src/pay.ts) |
| **Agent Card** (ERC-8004 + A2A) | Describes the service, price, x402, MCP and A2A endpoints (`url` → `/a2a`) and the CIS-8 link. Served byte for byte so its hash matches the chain. | [`gateway/agent-card.json`](gateway/agent-card.json), built by [`gateway/scripts/make-card.ts`](gateway/scripts/make-card.ts), served by [`gateway/src/app.ts`](gateway/src/app.ts) |
| **Verified by Concordium badge** | Built into the card with `build_agent_badge`. The buyer checks it locally and with the hosted `check_badge`; the dashboard shows its live status. | [`gateway/scripts/make-card.ts`](gateway/scripts/make-card.ts), [`gateway/scripts/check.ts`](gateway/scripts/check.ts), [`buyer/src/registry.ts`](buyer/src/registry.ts), [`gateway/src/dashboard.ts`](gateway/src/dashboard.ts) |
| **x402, Concordium `exact` scheme** | The gateway's paywall, with an `onBeforeSettle` hook that skips settlement unless the answer is billable. Our own facilitator verifies and settles. | [`gateway/src/app.ts`](gateway/src/app.ts), [`gateway/src/billing.ts`](gateway/src/billing.ts), [`facilitator/src/app.ts`](facilitator/src/app.ts), [`buyer/src/pay.ts`](buyer/src/pay.ts) |
| **Sponsored transactions** | Every payment is a V1 sponsored transfer. The facilitator pays the fee, but only for payments to our seller, in CCD, under a cap. | [`facilitator/src/app.ts`](facilitator/src/app.ts) (`policyViolation`), [`buyer/src/wallet.ts`](buyer/src/wallet.ts) |
| **Hosted registry MCP** | All registry transactions are built with its `build_*` tools and signed locally. The buyer uses `search_agents`, `agent_by_token_address` and `check_badge`. | [`gateway/scripts/lib.ts`](gateway/scripts/lib.ts), [`buyer/src/registry.ts`](buyer/src/registry.ts) |
| **Paid MCP tool** | The same pay-on-verify service as the MCP tool `ask_verified`, over the x402 MCP transport. | [`gateway/src/mcp.ts`](gateway/src/mcp.ts), [`buyer/src/mcp-ask.ts`](buyer/src/mcp-ask.ts) |
| **A2A endpoint (a2a-x402 v0.2)** | The same service as an A2A 0.3 JSON-RPC agent at `/a2a` (the card's `url`): `message/send` → `payment-required` → `payment-submitted` → `payment-completed`, or `payment-verified` with a `not_billable` receipt when the answer is free. Same price, scheme, buyer-proof check and audit record (`transport: a2a`). Interop is tested with the official `@a2a-js/sdk` client. | [`gateway/src/a2a.ts`](gateway/src/a2a.ts), [`buyer/src/a2a-pay.ts`](buyer/src/a2a-pay.ts), [`buyer/src/a2a-ask.ts`](buyer/src/a2a-ask.ts) |
| **CIS-8 cross-chain link (contract `<12801,0>`)** | An EVM key is registered to the seller account with an EIP-191 proof and set as agent 1843's `external_reference`. The card carries it in Concordium's format; the dashboard and the A2A buyer check it on chain (`agent_of`, `owner_of_key`) and print the linked address. | [`gateway/scripts/link-evm.ts`](gateway/scripts/link-evm.ts), [`gateway/src/evm-link.ts`](gateway/src/evm-link.ts), [`buyer/src/evm-link.ts`](buyer/src/evm-link.ts) |
| **Identity layer: zero-knowledge identity proofs (Concordium Web3 ID)** | ZK identity proofs are checked both ways with Concordium's hosted testnet verifier (asked once per proof file, its acceptance reused for 10 minutes; the binding, facts and account are checked on every request). The seller publishes a proof that the payTo account's owner is 18 or over; the buyer checks it before signing. The gateway requires the same of the buyer (`REQUIRE_BUYER_PROOF=1`, live) before the facilitator verifies or settles. Proofs are made on our `/prove` page with the Concordium Wallet for Web, bound to their use (x402 issue #4182: origin and payTo, or the paying account), and reveal nothing. The audit record stores only `buyer_proof: verified`. | [`gateway/src/identity.ts`](gateway/src/identity.ts), [`gateway/src/prove.ts`](gateway/src/prove.ts), [`gateway/src/buyer-proof.ts`](gateway/src/buyer-proof.ts), [`buyer/src/seller-identity.ts`](buyer/src/seller-identity.ts), [`buyer/src/buyer-proof.ts`](buyer/src/buyer-proof.ts) |

The billing rule is one function: [`isBillable`](gateway/src/billing.ts) charges only when the status is
`answered` and no citation was rejected. The verifier is [`backend/app/answer.py`](backend/app/answer.py).

## Live links (testnet)

The services run on Render's free plan. The first request after 15 quiet minutes takes about 50 seconds.

| What | Link |
| --- | --- |
| Gateway | https://verifiedanswers-gateway.onrender.com |
| **Try it: watch a real paid purchase in your browser, no terminal** (pick a question; every step streams live) | https://verifiedanswers-gateway.onrender.com/try |
| Dashboard: agent, live badge status, latest 20 answers with charges and CCDExplorer links | https://verifiedanswers-gateway.onrender.com/dashboard |
| MCP endpoint (tool `ask_verified`; MCP clients POST to it, so a browser shows 405) | https://verifiedanswers-gateway.onrender.com/mcp |
| A2A endpoint (A2A 0.3 JSON-RPC, a2a-x402 v0.2; the card's `url`; A2A clients POST to it, so a browser shows 405) | https://verifiedanswers-gateway.onrender.com/a2a |
| Agent Card | https://verifiedanswers-gateway.onrender.com/.well-known/agent-card.json |
| Public badge check (expect `badge_valid: true`) | https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9UrFVDuoLXrDcfXPYK?network=testnet |
| Audit chain head | https://verifiedanswers-gateway.onrender.com/audit/head |
| Audit anchoring: the accounts that anchor the chain head on chain (owner checkpoints and the periodic job) | https://verifiedanswers-gateway.onrender.com/audit/anchoring |
| Make a zero-knowledge identity proof with the Concordium Wallet for Web (seller or buyer; nothing revealed) | https://verifiedanswers-gateway.onrender.com/prove |
| The seller's zero-knowledge identity proof (18 or over; buyers check it with Concordium's testnet verifier before paying) | https://verifiedanswers-gateway.onrender.com/.well-known/concordium-proof.json |

Agent id `1843`, token address `JyP9UrFVDuoLXrDcfXPYK`, registry contract `<12802,0>`, seller and `agentWallet`
`2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U`.

### On CCDExplorer

| Step | Transaction |
| --- | --- |
| `register`: mint agent 1843 | [`2b9c8635…`](https://ccdexplorer.io/testnet/transaction/2b9c8635d58dd031569cf5ccd93bd5e06e68af4cc9c9c404a3fef740da639d90) |
| `setAgentURI`: first pin of the card hash | [`6c7aedd2…`](https://ccdexplorer.io/testnet/transaction/6c7aedd2fc27338192893717372b9be623953aee70e34b2f373f3844591ce8fd) |
| `setAgentURI`: re-pin after adding the MCP endpoint | [`ddc60281…`](https://ccdexplorer.io/testnet/transaction/ddc602816ba44ca284bbd6c7e2abe8626819f77103a62b02f1a9a5ccfff943a2) |
| `setAgentURI`: re-pin with the Concordium identity extension (seller proof, buyer proofs required; card sha256 `4ebdc8ad…`) | [`94520077…`](https://ccdexplorer.io/testnet/transaction/94520077d1bff445f153826e7cd330e62bd022d964cd776d61ba256ccdb80b2a) |
| Audit head anchored on chain after that re-pin (record #86) | [`c6c7a471…`](https://ccdexplorer.io/testnet/transaction/c6c7a4716aafbc06298058e3fbb6232b417092968c4361eb2e26827b1badac21) |
| CIS-8 `registerExternalKey` (contract `<12801,0>`): links EVM `eip155:11155111:0x886abD6e…` to the seller account (demonstration key, generated for this link and then discarded) | [`436cacdf…`](https://ccdexplorer.io/testnet/transaction/436cacdfc200a7327f812f992a2b8cd6fefb2e14ee384411cd9475df115b0afe) |
| CIS-8004 `setExternalReference`: that CIS-8 key becomes agent 1843's external reference | [`d902cde6…`](https://ccdexplorer.io/testnet/transaction/d902cde6f888b737c34ba52c80ae1f332ec8b7135b71fb5015485dbab426784b) |
| `setAgentURI`: re-pin with the A2A endpoint (card `url` → `/a2a`, a2a-x402 v0.2) and the CIS-8 link block (card sha256 `283ef4c0…`) | [`242f4880…`](https://ccdexplorer.io/testnet/transaction/242f4880d777beae0a7b81076d207c5f2b75e3d26f1de5d5cfaa4931c10c5546) |
| Audit head anchored on chain after that re-pin (record #98) | [`7ba9fb24…`](https://ccdexplorer.io/testnet/transaction/7ba9fb248c31d9f4d2f69aa3dddb3ba169ea99b4e88d69563820c319940fc48e) |
| `setAgentURI`: re-pin with verifier `quote-and-figure/4` and the periodic anchoring account (**current card**, sha256 `06b70f9a…`) | [`7d216318…`](https://ccdexplorer.io/testnet/transaction/7d2163184f88744d0a62f40b9c8f361851e597dfe95a9dcda364f1c5aa6a808e) |
| Audit head re-anchored after that re-pin (record #98, no new records in between) | [`2b6a2ea7…`](https://ccdexplorer.io/testnet/transaction/2b6a2ea747005d94057d970b546e84bbc835ccda474f47ea0b6554f369cba9d2) |
| Paid answer over HTTP: DIF net income 2024 (verifier `/1`; withheld under `/2`, verified again since `/3`, see below) | [`9f8e2e34…`](https://ccdexplorer.io/testnet/transaction/9f8e2e34db31de1eee83730ef0a8f8e0e805a76807e036304a96c60aa4e3e701) |
| Paid answer over HTTP: US budget deficit FY2025 | [`071efd75…`](https://ccdexplorer.io/testnet/transaction/071efd7573e18865035865cf3bd89faa328da11f02c74adc60245725e1876e66) |
| Paid answer over MCP: US budget deficit FY2025 | [`610cb845…`](https://ccdexplorer.io/testnet/transaction/610cb845ece25ce92b60e425a44c3e97df2ebf6bbd408ea65aad5fdcf64b452b) |
| Paid answer over A2A (`message/send`, a2a-x402 v0.2, official `@a2a-js/sdk` client): US budget deficit FY2025, against the re-pinned card ([audit #97](https://verifiedanswers-gateway.onrender.com/audit/0a8bd70f-bb2a-4988-a640-bcee67a736fd)) | [`aee09706…`](https://ccdexplorer.io/testnet/transaction/aee097066b011a0119310f48370fda4de28a7577a45318fc7994f6a3e0de3c08) |
| 9 Dec, verifier `/4`, through `/try`: US budget deficit FY2025 ([audit #99](https://verifiedanswers-gateway.onrender.com/audit/b6fbe7c5-3f82-47b1-b06e-c457aef9d998)) | [`08a0af4e…`](https://ccdexplorer.io/testnet/transaction/08a0af4eba0dd34b3d5a6e437de1437f76a15baac7c0845c73105fa7bf0c4343) |
| 9 Dec, verifier `/4`, through `/try`: DIF net income 2024 ([audit #103](https://verifiedanswers-gateway.onrender.com/audit/2e6ba35f-ccd3-46c3-bf89-2a18b1eb2641)) | [`fef21350…`](https://ccdexplorer.io/testnet/transaction/fef21350e8ae40c9dd2482f418664fddfca8db3680a1d537ec510532b4037ca5) |
| 9 Dec, verifier `/4`, through `/try`: Apple revenue, not in the documents, free ([audit #102](https://verifiedanswers-gateway.onrender.com/audit/efa48db2-fec1-4958-b7ad-db96d3b6500c)) | none: the signed transfer was never submitted |
| Paid answer with both identity proofs checked (seller proof, then the buyer's proof required by the gateway): budget deficit, 7 Dec ([audit #78](https://verifiedanswers-gateway.onrender.com/audit/89d82fca-dea0-4343-aa09-151a2c0e3ff3), `buyer_proof: verified`) | [`48a7526d…`](https://ccdexplorer.io/testnet/transaction/48a7526dedc7c4ed05fb6bbc845b7844f5de0800b85721d2d619899a2100aa38) |
| Paid answer over HTTP: debt-to-GDP FY2025 | [`d5fa6eb5…`](https://ccdexplorer.io/testnet/transaction/d5fa6eb5f15e8cc7c2cbd501e350cc0065be29aafff0fcabb6d2754918ac7f35) |

Free answers have no transaction: the signed transfer was never submitted and the buyer's balance did not change.
There are two kinds:

- **Not found:** Apple's revenue is not in these documents, for example
  [audit #43](https://verifiedanswers-gateway.onrender.com/audit/137c2efb-2268-417e-a194-f1ec15844660).
- **Withheld by the verifier:** the model answered, but the check failed, so the buyer was not charged. In
  [audit #14](https://verifiedanswers-gateway.onrender.com/audit/87a37d3e-5a9a-4fb3-8d41-8bebc91c3ea4) the answer to "What was the Deposit Insurance
  Fund's net income for 2024?" said "December 31", and the strict verifier withheld it because "31" is not in the
  quote: `unverified`, `not_charged`, no transaction. That was the verifier being over-cautious about a date, not
  catching an invented figure: the page header says "For the Years Ended December 31". Since `quote-and-figure/3`
  the verifier allows the day of a date that a cited page writes out, and the same question was verified and charged
  3 of 3 on 7 December (for example [audit #62](https://verifiedanswers-gateway.onrender.com/audit/fc4eee38-58c0-40fd-86a9-b3d5656a63bf)).
  The current verifier is `quote-and-figure/4`, and the question was verified and charged again under it on
  9 December ([audit #103](https://verifiedanswers-gateway.onrender.com/audit/2e6ba35f-ccd3-46c3-bf89-2a18b1eb2641));
  an invented day or figure is still withheld (see [DEMO-QUESTIONS.md](docs/DEMO-QUESTIONS.md)). Full runs with balances and audit hashes are in
[`docs/evidence/`](docs/evidence/).

## Run the demo

You need Node 22 and a funded testnet buyer account
([faucet and setup](docs/TESTNET-SETUP.md)). The buyer never needs CCD for fees.

```bash
cd buyer && npm ci
export BUYER_ADDRESS=<buyer address> BUYER_PRIVATE_KEY=<buyer key>
export CCD_SUBMIT=wallet-proxy   # only if outbound gRPC port 20000 is blocked
```

```bash
npm run demo
```

Finds agent 1843 in the registry, prints every trust check, checks the seller's zero-knowledge identity proof with
Concordium's verifier, then asks the five
[demo questions](docs/DEMO-QUESTIONS.md) over HTTP, attaching the demo buyer's own proof
([`buyer/proofs/demo-buyer.json`](buyer/proofs/demo-buyer.json)) because the gateway requires it. Four are verified and charged 0.05 CCD each, with a
CCDExplorer link and the balance drop. The Apple question is not in the documents and is free; the balance is
unchanged. The buyer opens each answer's audit record with the receipt token from its paid response, re-hashes it,
checks the commitment to its private part, and matches it to its receipt.

```bash
npm run mcp-ask -- --demo
```

The same purchase as an MCP client: tool `ask_verified` at `/mcp`, one charged and one free question.

```bash
npm run a2a-ask -- --demo
```

The same purchase as an A2A client (official `@a2a-js/sdk`): `message/send` at `/a2a`, one charged and one free
question. It also checks the card's CIS-8 link on chain and prints the linked EVM address.

```bash
npm run demo -- --negative
```

Adds three fake sellers: one not in the registry, an impostor that asks to be paid to another account, and one at
the right payTo with no identity proof. The buyer refuses all three before signing anything. Then the other
direction: the buyer pays the real gateway without its own proof, and the gateway refuses with
`buyer_proof_required` before verify or settle; the balance is unchanged.

```bash
npm run demo -- --fault
```

**A clearly labelled fault-injection demo**, off unless `DEMO_FAULT_INJECTION=1` is set on the gateway and the engine.
After the five questions, the buyer asks the deficit question again with `fault_injection: true`. The engine changes
one figure in the model's answer before the verifier runs. The verifier withholds the invented figure: the answer comes
back `unverified` and free, the signed transfer is never submitted, and the audit record carries
`fault_injection: true`. A fault-injected request is never charged, whatever the engine returns.

**Try it in the browser:** [`/try`](https://verifiedanswers-gateway.onrender.com/try) runs the same buyer code as
`npm run demo` on the server, paying from the public demo account: pick one of the five demo questions or the Deposit Insurance Fund
question (or type your own, up to 200 characters) and watch it find agent 1843, match the Agent Card hash to the chain, check the badge,
check the seller's identity proof, get the 402, attach the demo buyer's proof, sign, and come back verified and charged (with the CCDExplorer link) or free. The run goes through the
public `POST /ask` and the facilitator like any other buyer. It is capped at 20 runs an hour, one at a time.

**Check without running anything:** open the [dashboard](https://verifiedanswers-gateway.onrender.com/dashboard)
and the [badge check](https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9UrFVDuoLXrDcfXPYK?network=testnet),
or replay the audit chain and check its on-chain anchors:

```bash
cd gateway && npm ci && GATEWAY_URL=https://verifiedanswers-gateway.onrender.com npm run audit:verify
# behind an HTTPS-only proxy (gRPC :20000 blocked): add CCD_SUBMIT=wallet-proxy
```

The owner's checkpoint anchors are listed in [docs/evidence/audit-anchors.json](docs/evidence/audit-anchors.json);
the first one anchors record #45 ([transaction](https://ccdexplorer.io/testnet/transaction/042aa5721b81220af6fbe61471f2c69d18ad1e3f95e99e99e3f78703bf9244c6)).
The gateway also has a periodic anchoring job (every 30 minutes when the head has moved, from a dedicated account
named at [`/audit/anchoring`](https://verifiedanswers-gateway.onrender.com/audit/anchoring)). It is switched on, but
as of 9 December 2026 it has not yet written an anchor on chain, so the anchors on chain today are the owner's
checkpoints. `audit:verify` would find the job's anchors on chain too.

## Honest limitations

- **Testnet only**, priced in CCD. Stablecoin (PLT) pricing: code ready and tested, not yet run live. Mainnet is a
  configuration change that is not done yet (see [path to production](docs/PATH-TO-PRODUCTION.md)).
- **Three public reports only**: FDIC, SEC and US Treasury, 410 pages. Buyers cannot upload their own documents
  through the paid route yet.
- **Render free plan.** Services sleep after 15 minutes; the first call takes about 50 seconds. The buyer waits
  for all three services before it signs anything.
- **The verifier proves quotes and figures are in the source** and keep their scale, sign, direction and
  line-item words, not that the answer interprets them correctly. Calculated figures are withheld by design.
- **"Never submitted" is the seller's promise.** Until a free answer's signed transfer expires (120 s by default),
  the gateway holds a signature it could still settle. The buyer can check afterwards that its nonce and balance
  did not change; the demo prints the balance after every question.
- **The audit head is anchored at checkpoints, not on every record.** The owner anchors checkpoints with the
  seller key (`npm run audit:anchor`), for example after each re-pin (latest: record #98, 9 December); that key also
  controls agent 1843's registry entry, so it stays off the public gateway. A periodic anchoring job from a
  dedicated account (`3NeXWVBa…`, named in the Agent Card and at `/audit/anchoring`) is switched on but has not yet
  written an anchor on chain; on the free plan its 30-minute timer also only runs while the service is awake. Records up to the last anchor can't be rewritten unnoticed; newer ones
  rely on the hash chain until the next anchor. Production moves the anchoring key to a KMS or an operator.
- **Audit records are private by default, with one gap.** The public sees only each record's sequence number, time,
  verdict, charge, transaction, record hash and previous hash. Questions and payer addresses are shown only for the
  demo buyer's records (public demo data), to the payer with its receipt token, and to the operator. The hashed
  record commits to the private part, so anyone can still verify the whole chain. The gap: a charged answer's
  transaction on CCDExplorer shows the payer's account, as every on-chain transfer does.
- **Identity proofs trust Concordium's hosted verifier.** It checks the zero-knowledge proofs and that the
  credential exists and is active; we check the binding, the issuer, the facts and the account ourselves, on every
  request. The hosted verifier's acceptance of a proof file is reused for 600 s (`VERIFIER_CACHE_SECONDS`) before
  it is asked again. A production buyer or seller would run its own verifier. If the verifier cannot be reached, the check fails closed.
- **A proof is account-bound, not per request.** The buyer's proof is bound to its account, so it is useless for any
  other payer, but the same file is attached to every payment until it is remade. The binding is the x402 issue
  #4182 scheme; per-request challenges need the newer Verify and Access (V1) flow, which needs a self-hosted
  verifier.
- **Adult only.** Both test identities have no ID-document expiry date, so both live proofs show only "18 or over".
  `PROOF_FACTS=adult,id-document-valid` adds "ID document valid for 90 more days" for identities that have one.
- **The credential must be the account's first.** We map a credential to its account as sha256(credential id),
  which holds for an account's initial credential (the usual case); other credentials need a node lookup.
- **0.05 CCD is a testnet demo price.** Settling one payment costs the sponsor about 6.84 CCD in fees
  ([unit economics](docs/PATH-TO-PRODUCTION.md#5-unit-economics)).
- **A free answer still costs us a model call.** Verifying the payment and the buyer's identity proof first limits
  this to funded accounts whose owners proved they are adults.

## More

- [docs/VerifiedAnswers-slides.pdf](docs/VerifiedAnswers-slides.pdf): the judge-facing slide deck (15 slides)
- [docs/HACKATHON.md](docs/HACKATHON.md): the submission write-up, EU AI Act Article 12 mapping, related work
- [docs/PATH-TO-PRODUCTION.md](docs/PATH-TO-PRODUCTION.md): mainnet, stablecoin, first customers, pricing, unit economics, audit retention and privacy, what is missing
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): services, payment and audit flow
- [docs/evidence/](docs/evidence/): testnet runs with every transaction, balance and audit hash
- [docs/DEMO-QUESTIONS.md](docs/DEMO-QUESTIONS.md): the demo questions and their three-run stability check
- [docs/TESTNET-SETUP.md](docs/TESTNET-SETUP.md): accounts, deploy, register, pin, badge
- [docs/ORIGINAL-README.md](docs/ORIGINAL-README.md): the Financial Document Assistant this is built on
  (retrieval, verifier, evaluation, review queue)

| Folder | What it is |
| --- | --- |
| `backend/` | Python engine (FastAPI): retrieval, answer and strict verifier |
| `gateway/` | x402 seller: paid `/ask`, `/mcp` and `/a2a`, audit chain, Agent Card, dashboard, registry scripts |
| `facilitator/` | x402 facilitator: verifies and settles payments, sponsors fees |
| `buyer/` | Buyer agent: registry discovery, badge check, pays only for verified answers |
| `frontend/` | The original web interface for analysts |
