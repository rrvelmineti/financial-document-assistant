# Path to production

VerifiedAnswers runs end to end on Concordium testnet today. This page lists what it takes to sell verified
answers on mainnet, in order. The technical switches are in [HACKATHON.md, "Path to mainnet"](HACKATHON.md#path-to-mainnet).

## 1. Mainnet with real identity

- Create the seller, sponsor (facilitator) and an operations account on mainnet, each from an identity verified by
  a Concordium identity provider. The seller's identity is what buyers trust when they pay.
- Register the agent on the mainnet CIS-8004 registry (`npm run register`), then build the card
  (`npm run make-card`), deploy it, re-pin its hash (`npm run pin`) and check the badge (`npm run check-badge`).
- Switch configuration: `NETWORK`, `TRUSTED_REGISTRY` and `CONCORDIUM_MCP_NETWORK`.
- Two small code changes first, because the testnet registry contract `<12802,0>` is still hard-coded:
  the `token_address` lookups in `buyer/src/demo.ts`, `buyer/src/mcp-ask.ts` and `buyer/src/registry.ts` should take
  the contract index from `TRUSTED_REGISTRY`, and `TESTNET_REGISTRY` in `gateway/src/config.ts` (used for the
  dashboard's registry link) should come from the environment.

## 2. Settle in a stablecoin, not CCD

- Price each answer in a Concordium protocol-level token (PLT) such as a USD or EUR stablecoin, with `PRICE_ASSET`.
  Buyers then budget in a currency their finance team already uses.
- The x402 Concordium scheme already supports PLT transfers. The facilitator needs a `maxAmount` cap for the new asset.

## 3. First customers

Finance and compliance teams whose agents read filings:
- analyst copilots that pull figures from annual reports;
- compliance and KYC agents that check what a filing states;
- audit-preparation tools that need a citation for every number.

They share one need: a figure they can cite, with proof of where it came from. A wrong number costs them more than
no number.

## 4. Pricing

- **Per verified answer.** Withheld and not-found answers stay free. That guarantee is the product.
- A flat price per verified answer for the first customers (testnet: 0.05 CCD). Volume tiers after we know the
  real cost per answer: model calls, hosting and sponsored fees.
- The price is in the Agent Card and the 402 offer, so a buyer agent can compare before it pays.

## 5. Documents per customer

- Today the corpus is three public US government reports. Customers need their own filings.
- Each customer gets its own corpus. Either each corpus is a registered agent with its own card, or one agent takes
  a corpus id and access is limited to the paying account.
- Upload already exists in the engine (`POST /api/documents`). It is not yet exposed through the paid gateway.

## 6. Audit retention

- EU AI Act Article 19: keep the automatic logs for **at least 6 months**. We would keep them longer if a customer's
  sector requires it.
- Daily off-site backups of the append-only audit table.
- Anchor the chain head on chain at regular intervals (CIS-8004 `setMetadata` on the agent), so anyone can prove the
  log was not rewritten.
- Give each customer an export of its own records.

## 7. Hosting

- Move the gateway, engine and facilitator to paid plans that do not sleep. Today the free plan adds about 50 seconds
  to the first call after 15 quiet minutes.
- Managed Postgres with backups and point-in-time recovery.
- Keep the sponsor key in a KMS-backed signer. Alert when the sponsor's balance runs low.
- A second facilitator for redundancy, and uptime monitoring with an on-call contact.

## 8. Security review

- An external review of the gateway, facilitator and buyer before mainnet.
- Facilitator: the sponsorship policy (recipient, asset, cap, caller token), rate limits per payer.
- Prompt injection hidden in uploaded documents. The verifier limits the damage, because quotes and figures must
  come from the page, but this needs testing.
- Dependency audit and pinned versions for the x402 and Concordium packages.

## 9. Funding: Concordium Grants

Concordium's [grants programme](https://www.concordium.com/grants) has a pool of **75M CCD** for teams that add
Concordium identity, agent verification or payments to a product. It funds **registered companies that already
run a live product**. So the order is: register the company, run the first paying pilot on mainnet, then apply
with the evidence from the pilot.

## 10. What is still missing

- Mainnet registration and a stablecoin price.
- Customer document upload through the paid route, and isolation between customers.
- Answers that need a calculation. The verifier withholds any figure that is not on the page.
- Monitoring, alerting and a service level for buyers.
- Legal review: terms of sale for answers, data protection for uploaded documents, and whether a customer's use
  makes the system high-risk under the EU AI Act.
- A registered company, which the grant requires.
