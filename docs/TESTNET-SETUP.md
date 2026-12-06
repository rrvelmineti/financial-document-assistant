# VerifiedAnswers on Concordium testnet: setup

This guide takes you from an empty wallet to a buyer agent paying for verified answers. Work through it in order. Steps marked **(you)** need your wallet or accounts; everything else is scripted.

Allow about an hour. Most of that is the identity step and the first deploy, which indexes the documents.

## What you need

- The Concordium Wallet for Web or the Browser Wallet, switched to **Testnet**.
- A Google Gemini API key (https://aistudio.google.com/apikey).
- A Render account.
- Node 22 and git on your own machine. Your network must allow outbound connections to `grpc.testnet.concordium.com:20000`, which the registry scripts and the buyer use.

## 1. Accounts (you)

1. **Create an identity.** In the wallet, choose **Concordium testnet IP** as the identity provider.
2. **Create three accounts** from that identity:

   | Account | Role |
   |---|---|
   | **seller** | Owns the agent NFT and receives payments (the agent's `agentWallet`) |
   | **buyer** | Pays for answers |
   | **facilitator** | Sponsors (pays) the transaction fees for every settled payment |

   The facilitator must be a separate account. The x402 Concordium scheme refuses a sponsor that is also the sender or the recipient.
3. **Fund each account.** Open its **Activity** tab and click **Request CCD**. The faucet gives 20,000 CCD, once per account, and only on an account that has never received anything. About 50 CCD is enough for the seller (registration and pinning), and the facilitator's fees are tiny.
4. **Export each private key.** Go to **Accounts**, then **Export private key**, then **Copy**. You get a 64-character hex string. These are testnet keys only, but still never commit them or paste them into chats or tickets.

Write down the three addresses. Keep the three keys in a password manager.

## 2. Deploy on Render (you)

1. In Render, choose **New**, then **Blueprint**. Select this repository and the `concordium-hackathon` branch. Render reads `render.yaml`, which defines the database, engine, facilitator and gateway.
2. Fill in the values Render asks for:

   | Service | Variable | Value |
   |---|---|---|
   | engine | `GEMINI_API_KEY` | your Gemini key |
   | facilitator | `CCD_FACILITATOR_ADDRESS` | facilitator address |
   | facilitator | `CCD_FACILITATOR_PRIVATE_KEY` | facilitator key |
   | facilitator | `SELLER_ADDRESS` | seller address |
   | gateway | `SELLER_ADDRESS` | seller address |
   | gateway | `PUBLIC_URL` | `https://verifiedanswers-gateway.onrender.com` (use the URL Render shows if it differs) |
   | gateway | `ENGINE_URL` | `https://verifiedanswers-engine.onrender.com` |
   | gateway | `FACILITATOR_URL` | `https://verifiedanswers-facilitator.onrender.com` |
   | gateway | `AGENT_ID`, `AGENT_TOKEN_ADDRESS` | leave empty for now |

   `INTERNAL_API_KEY` and `FACILITATOR_TOKEN` are generated and shared between the services automatically.
3. **Wait for the engine's first deploy.** `backend/seed.py` embeds the three PDFs, about 1,700 passages, so the first start takes a few minutes. Later deploys skip files that are already indexed.
4. **Check the services.** In each command below, replace `<gateway>` with your gateway's hostname.

   ```bash
   curl https://<gateway>/health
   ```

   ```bash
   curl -i -X POST https://<gateway>/ask -H 'content-type: application/json' -d '{"question":"What was the DIF net income for 2024?"}'
   ```

   The second command should return `402 Payment Required` with a `PAYMENT-REQUIRED` header. That header offers 50000 microCCD to the seller, with the facilitator as `feePayer`.

## 3. Register the agent and earn the badge (you run the scripts)

Run these from your own machine:

```bash
cd gateway && npm ci
```

```bash
export PUBLIC_URL=https://<gateway> SELLER_ADDRESS=<seller address> SELLER_PRIVATE_KEY=<seller key>
```

If gRPC to the node on port 20000 is blocked (for example in a cloud session behind an HTTPS-only proxy), also `export CCD_SUBMIT=wallet-proxy`. `register` and `pin` then send the nonce lookup, submission and status polling through the testnet wallet-proxy over HTTPS. Signing still happens locally.

1. **Mint the agent.**

   ```bash
   npm run register
   ```

   This submits `CIS-8004.register` on contract `<12802,0>` and prints `AGENT_ID` and `AGENT_TOKEN_ADDRESS`. Keep the explorer link for the submission, then export both values:

   ```bash
   export AGENT_ID=<id> AGENT_TOKEN_ADDRESS=<token address>
   ```

2. **Build the Agent Card.**

   ```bash
   npm run make-card
   ```

   This writes `gateway/agent-card.json`: the ERC-8004 registration plus A2A card, the Verified by Concordium badge, the x402 extension and the pay-on-verify extension.

3. **Deploy the card.** Commit and push it:

   ```bash
   git add gateway/agent-card.json && git commit -m "Agent card" && git push
   ```

   Also set `AGENT_ID` and `AGENT_TOKEN_ADDRESS` on the gateway in Render. Wait until `https://<gateway>/.well-known/agent-card.json` serves the new card.

4. **Pin the card's hash on chain.**

   ```bash
   npm run pin
   ```

   This hashes the served bytes and calls `setAgentURI` with that hash, so `verify_agent_card` returns `match=true`.

5. **Check the badge.**

   ```bash
   npm run check-badge
   ```

   It should print `badge_valid: true`. The public check is `https://agent-registry-mcp.concordium.com/v1/check-badge/<AGENT_TOKEN_ADDRESS>?network=testnet`.

If you later change `PUBLIC_URL`, the price or the card text, repeat steps 2 to 5. Any change to the card changes its hash.

## 4. Buy (you run the demo)

```bash
cd buyer && npm ci
```

```bash
export BUYER_ADDRESS=<buyer address> BUYER_PRIVATE_KEY=<buyer key>
```

```bash
npm run demo
```

To ask your own question instead:

```bash
npm run ask -- "What were the SEC's total assets at September 30, 2025?"
```

The demo:

- finds the seller through the hosted MCP (`search_agents "verifiedanswers"`); set `AGENT_TOKEN_ADDRESS` to skip the search
- checks the badge, the card hash and the wallet
- pays only the registry's `agentWallet`
- prints the buyer's on-chain balance before and after each question

Expect a verified answer to cost exactly 0.05 CCD (fees are sponsored) and a not-found or withheld answer to cost nothing.

## 5. Check the audit log

```bash
cd gateway && GATEWAY_URL=https://<gateway> npm run audit:verify
```

This replays every record, recomputes the hash chain and compares it with `/audit/head`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `preflight_nonce_mismatch` | Another transaction from the buyer was in flight. Ask again. |
| `preflight_insufficient_funds` | Top up the buyer, or use a fresh account with the faucet. |
| `policy_recipient_not_allowed` from the facilitator | `SELLER_ADDRESS` differs between the gateway and the facilitator. |
| Buyer says `payTo … is not the agentWallet` | The gateway's `SELLER_ADDRESS` is not the registered agent's wallet. Use the same seller account for both. |
| Badge check `hash_matches_on_chain: false` | The card changed after pinning. Run `npm run pin` again once the deploy finishes. |
| gRPC `UNAVAILABLE` from the scripts or buyer | Your network blocks port 20000. Try another network. |
