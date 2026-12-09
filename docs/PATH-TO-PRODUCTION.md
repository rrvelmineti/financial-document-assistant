# Path to production

VerifiedAnswers runs end to end on Concordium testnet today. This page lists what it takes to sell verified
answers on mainnet, in order. The technical switches are in [HACKATHON.md, "Path to mainnet"](HACKATHON.md#path-to-mainnet).

## 1. Mainnet with real identity

- Create the seller, sponsor (facilitator) and an operations account on mainnet, each from an identity verified by
  a Concordium identity provider. The seller's identity is what buyers trust when they pay.
- Register the agent on the mainnet CIS-8004 registry (`npm run register`), then build the card
  (`npm run make-card`), deploy it, re-pin its hash (`npm run pin`) and check the badge (`npm run check-badge`).
- Switch configuration, with no code change: `NETWORK`, `TRUSTED_REGISTRY` and `CONCORDIUM_MCP_NETWORK`.
  - `TRUSTED_REGISTRY` names the CIS-8004 contract as `<chain>:<index>.<subindex>`. It defaults to testnet
    `ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0`. For mainnet:
    `TRUSTED_REGISTRY=ccd:9dd9ca4d19e9393877d2c44b70f89acb:10082.0`.
  - Set it on both sides. The buyer trusts only cards whose badge and registration name this registry, and looks
    up token addresses in it (`buyer/src/registry.ts`). The gateway links it on the dashboard (`gateway/src/config.ts`).
  - The buyer and the gateway both refuse a `TRUSTED_REGISTRY` that is malformed or on another chain than
    `NETWORK`.

## 2. Settle in a stablecoin, not CCD

- Price each answer in a Concordium protocol-level token (PLT) such as a USD or EUR stablecoin, with `PRICE_ASSET`.
  Buyers then budget in a currency their finance team already uses.
- The x402 Concordium scheme already supports PLT transfers, and the code for PLT pricing is ready and tested (the
  facilitator caps each asset with `MAX_AMOUNTS`); it has not yet run live.

## 3. First customers

Finance and compliance teams whose agents read filings:
- analyst copilots that pull figures from annual reports;
- compliance and KYC agents that check what a filing states;
- audit-preparation tools that need a citation for every number.

They share one need: a figure they can cite, with proof of where it came from. A wrong number costs them more than
no number.

## 4. Pricing

- **Per verified answer.** Withheld and not-found answers stay free. That guarantee is the product.
- A flat price per verified answer for the first customers. **0.05 CCD is a testnet demo price**, not a proposed
  price: it is far below the cost of settling one payment (see unit economics).
- Volume tiers once we know the real cost per answer: model calls, hosting and sponsored fees.
- The price is in the Agent Card and the 402 offer, so a buyer agent can compare before it pays.

## 5. Unit economics

- **A settled payment costs the sponsor about 6.84 CCD in fees.** Example:
  [`610cb845…`](https://ccdexplorer.io/testnet/transaction/610cb845ece25ce92b60e425a44c3e97df2ebf6bbd408ea65aad5fdcf64b452b) transferred 0.05 CCD and
  cost the sponsor Ͼ6.841972. On testnet the fee is about 137 times the price; the demo works only because testnet
  CCD is free.
- **On mainnet:**
  - Price in a USD stablecoin (PLT) well above the fee, for example **$0.05–0.10 per verified answer**, and check
    the margin against the mainnet fee for a sponsored PLT transfer before launch.
  - Evaluate **prepaid credits** (one payment buys a balance of verified answers) or **batched settlement** (one
    transaction covers many answers), so the fee is paid once per batch, not once per answer. Both keep the rule
    that only verified answers are charged: free answers simply do not draw on the balance.
- The other costs per answer are a model call (also paid for free answers) and hosting.

## 6. Documents per customer

- Today the corpus is three public US government reports. Customers need their own filings.
- Each customer gets its own corpus. Either each corpus is a registered agent with its own card, or one agent takes
  a corpus id and access is limited to the paying account.
- Upload already exists in the engine (`POST /api/documents`). It is not yet exposed through the paid gateway.

## 7. Audit retention and privacy

- EU AI Act Article 19: keep the automatic logs for **at least 6 months**. We would keep them longer if a customer's
  sector requires it.
- Daily off-site backups of the append-only audit table.
- Anchor the chain head at regular intervals. On testnet the job is switched on (a dedicated anchoring account, a
  Concordium RegisterData transaction every 30 minutes when the head has moved, named at `/audit/anchoring` and in
  the Agent Card) but has not yet written an anchor on chain, and on the free plan its timer only runs while the
  service is awake; today the owner adds checkpoints with the seller key (`npm run audit:anchor`; records #45,
  #66, #86 and #98 in [audit-anchors.json](evidence/audit-anchors.json)). `npm run audit:verify` reads the anchors
  back, so the log up to the newest anchor is tamper-evident to outsiders. Records after the newest anchor are
  covered by the hash chain only until the next one. In production the anchoring key moves to a KMS-backed signer
  or an operator (see §11).
- **Privacy (done).** The public sees only each record's sequence number, time, verdict, charge, transaction,
  record hash and previous hash. The hashed record commits to a salted private part (question, answer, citations,
  payer), so the whole chain is still publicly verifiable. Full records go to the payer, which opens its own with
  the receipt token from its paid response, and to the operator (`ADMIN_TOKEN`). The demo buyer's records
  (`DEMO_BUYER_ADDRESS`) are public demo data. On mainnet, leave `DEMO_BUYER_ADDRESS` empty. A charged answer's
  transfer still shows the payer's account on chain; hiding that needs a shielded or batched payment.
- Give each customer an export of its own records.

## 8. Hosting

- Move the gateway, engine and facilitator to paid plans that do not sleep. Today the free plan adds about 50 seconds
  to the first call after 15 quiet minutes.
- Managed Postgres with backups and point-in-time recovery.
- Keep the sponsor key in a KMS-backed signer. Alert when the sponsor's balance runs low.
- A second facilitator for redundancy, and uptime monitoring with an on-call contact.

## 9. Security review

- An external review of the gateway, facilitator and buyer before mainnet.
- Facilitator: the sponsorship policy (recipient, asset, cap, caller token), rate limits per payer.
- Prompt injection hidden in uploaded documents. The verifier limits the damage, because quotes and figures must
  come from the page, but this needs testing.
- Dependency audit and pinned versions for the x402 and Concordium packages.
- Keep `DEMO_FAULT_INJECTION` off on mainnet (it is off by default). The fault-injection demo is a labelled test
  and is never charged, but a production seller should not offer it.

## 10. Funding: Concordium Grants

Concordium's [grants programme](https://www.concordium.com/grants) has a pool of **75M CCD** for teams that add
Concordium identity, agent verification or payments to a product. It funds **registered companies that already
run a live product**. So the order is: register the company, run the first paying pilot on mainnet, then apply
with the evidence from the pilot.

## 11. What is still missing

- Mainnet registration and a stablecoin price above the settlement fee.
- Periodic anchoring that actually lands on chain, on always-on hosting, with the anchoring key in a KMS or with an
  operator. On testnet the job is switched on (`AUDIT_ANCHOR_INTERVAL_MINUTES=30`, key as a Render secret) but has not
  yet written an anchor.
- Customer document upload through the paid route, and isolation between customers.
- Answers that need a calculation. The verifier withholds any figure that is not on the page.
- Monitoring, alerting and a service level for buyers.
- Legal review: terms of sale for answers, data protection for uploaded documents, and whether a customer's use
  makes the system high-risk under the EU AI Act.
- A registered company, which the grant requires.

## 12. Deeper Concordium integration (roadmap)

- **Payment ↔ audit link in the memo.** The facilitator already accepts `transferWithMemo`; the client scheme always
  builds a plain transfer. A small client scheme could put a random request id in the memo (sent in the request body
  too, recorded in the public half of the audit record), so a CCDExplorer transaction points back to its record. A
  question hash would be guessable for short questions, so the id must be random. For PLTs the token transfer
  operation has its own memo field.
- **Reputation from verified outcomes.** Publish per-agent figures derived from the anchored audit chain (answers,
  verified share, anchored head) in the Agent Card, or as registry feedback if the CIS-8004 registry adds an
  ERC-8004-style reputation entry point, so buyers can choose sellers by verified rate, not only by badge.
- **Prepaid credits or batched settlement** (see §5): one sponsored transfer funds many verified answers, so the fee
  is paid once per batch; free answers never draw on the balance.
