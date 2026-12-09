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

1. In Render, choose **New**, then **Blueprint**. Select this repository and the `concordium-hackathon` branch. Render reads `render.yaml`, which defines the database, engine, facilitator and gateway. The three web services start on the **Free** plan (see [Switching plans](#switching-plans) for the recording and judging window).

   The database is **paid**. Render allows one free Postgres per workspace, and ours is already used, so `verifiedanswers-db` runs on `0.1c-256mb`, Render's smallest paid Postgres plan, with a 1 GB disk. That is about $6 a month, prorated by the second, so a couple of weeks costs a few dollars. Delete it after judging (see [Deleting the database](#deleting-the-database-after-judging)). The engine and gateway read its `DATABASE_URL` automatically.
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
   | gateway | `DEMO_BUYER_ADDRESS` | buyer address: its audit records are shown in full as public demo data |
   | gateway | `ADMIN_TOKEN` | a long random secret for the operator's view of the audit log (optional) |
   | gateway | `TRY_BUYER_ADDRESS` | the demo buyer's address, the same as `DEMO_BUYER_ADDRESS`; turns on the "Try it" page (`/try`) |
   | gateway | `TRY_BUYER_PRIVATE_KEY` | that account's private key (secret). Leave both empty to keep `/try` off |
   | gateway | `TRUSTED_REGISTRY` | optional; defaults to the testnet CIS-8004 registry `ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0` |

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

   `AGENT_TOKEN_ADDRESS` is the short badge token as `register` prints it (for this agent `JyP9UrFVDuoLXrDcfXPYK`),
   not the long `ccd:<genesis>/cis-2:<token>` form: `npm run check-badge` passes it to the registry's `check_badge`,
   which rejects the long form. Use the short token on the gateway in Render too.

2. **Build the Agent Card.**

   ```bash
   npm run make-card
   ```

   This writes `gateway/agent-card.json`: the ERC-8004 registration plus A2A card, the Verified by Concordium badge, the x402 extension, the pay-on-verify extension and the Concordium identity extension.

   The identity extension (`<gateway>/extensions/concordium-identity/v1`) advertises the seller's zero-knowledge proof
   at `/.well-known/concordium-proof.json` and whether buyers must attach theirs (`REQUIRE_BUYER_PROOF`, with the
   `PROOF_FACTS` facts). `make-card` copies that block from the deployed gateway's
   `GET /extensions/concordium-identity/v1` (`card_extension`), so the card states what the gateway enforces. Deploy
   the gateway code first, and run `make-card` again (then deploy, pin and check the badge) whenever
   `REQUIRE_BUYER_PROOF` or `PROOF_FACTS` changes on the gateway.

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

   It should print `badge_valid: true` (with `AGENT_TOKEN_ADDRESS` set to the short token, see step 1). The public check
   is `https://agent-registry-mcp.concordium.com/v1/check-badge/<AGENT_TOKEN_ADDRESS>?network=testnet`.

If you later change `PUBLIC_URL`, the price or the card text, repeat steps 2 to 5. Any change to the card changes its hash.

6. **Optional: link an EVM key to the seller account (CIS-8) and attach it to the agent.**

   ```bash
   CCD_SUBMIT=wallet-proxy AGENT_ID=1843 npm run link-evm                                  # dry run: submits nothing
   CCD_SUBMIT=wallet-proxy AGENT_ID=1843 npm run link-evm -- --confirm-file /tmp/link.ok   # dry run, then waits
   echo "SUBMIT <payload id>" > /tmp/link.ok                                               # from another terminal
   ```

   It generates a demonstration EVM key in memory (never printed or written), checks the CIS-8 canonical bytes from
   the hosted MCP against its own build from the spec, signs them with `personal_sign`, recovers the key, and shows
   both payloads. On `SUBMIT <payload id>` it sends two transactions with the seller key: CIS-8 `registerExternalKey`
   on `<12801,0>`, then CIS-8004 `setExternalReference` for the agent. It reads both back and writes
   `docs/evidence/evm-link.json`. The key is gone when the process exits. Then repeat steps 2 to 5: `make-card` reads
   the link from chain and puts it in the card's badge block (`externalReference`).

## 3b. Make the identity proofs on `/prove` (you, in Chrome)

The gateway's `/prove` page asks your Concordium Wallet for Web for a zero-knowledge proof about the identity behind an
account. It uses range proofs only: **18 or over** (`PROOF_FACTS=adult`, the default) and, if you set
`PROOF_FACTS=adult,id-document-valid`, also **ID document valid for at least 90 more days**. Nothing is revealed.
The proof is bound to how it will be used (x402 issue #4182):
- the **seller** proof is bound to the gateway's origin and its payTo account;
- the **buyer** proof is bound to the buyer's account.

You make two proofs:
- **seller**: from the seller account; served at `/.well-known/concordium-proof.json`, and buyers check it before paying;
- **buyer**: from the demo buyer account; attached to payments when the gateway sets `REQUIRE_BUYER_PROOF=1`.

Both accounts must be in your Concordium Wallet for Web.

1. In Chrome with the Concordium Wallet for Web extension, unlock the wallet and switch it to **Testnet**.
   In the wallet, select the **seller** account.
2. Open https://verifiedanswers-gateway.onrender.com/prove. The first box should read *Concordium Wallet for Web found*.
3. Click **Connect wallet** and approve the connection in the popup. The box shows *Connected on testnet: <account>*.
4. Under *What to prove*, keep **Seller**. *Bound account* shows the payTo account. If a yellow warning says your
   connected account is a different one, select the seller account in the wallet and click **Connect wallet** again.
5. Click **Request proof**. In the wallet popup, check that the proof is for the **seller** account, then click
   **Approve** (the wallet may say *Accept* or *Prove*).
6. The page checks the proof with Concordium's testnet verifier and lists each check with a ✓. When it says
   *Proof verified*, click **Download proof JSON**. You get `concordium-proof.json`.
7. Buyer proof: in the wallet, select the **demo buyer** account. On the page, pick **Buyer**, click **Connect wallet**
   again, then **Request proof**, approve, and **Download proof JSON**. You get `buyer-proof.json`.
8. Send both files to be committed: `gateway/concordium-proof.json` and `buyer/proofs/demo-buyer.json`. They contain
   no personal data, only range proofs and a credential id that is public on chain.

The committed seller proof, `gateway/concordium-proof.json`, is adult-only (made 7 December 2026). The seller's test
identity has no ID-document expiry date, so `PROOF_FACTS` defaults to `adult` on the gateway, for the buyer and in
`render.yaml`. An adult proof does not run out (`validTo: null`). Make it again only if the gateway's origin
(`PUBLIC_URL`) or the payTo account changes: the proof is bound to both.

To also require the ID-document fact, set `PROOF_FACTS=adult,id-document-valid` on the gateway and for the buyer, and
make new proofs. If step 5 then fails with *The wallet could not make the proof*, the likely cause is that fact:
- your identity has no ID-document expiry date (it is optional at the test identity provider), or
- your document expires within 90 days.

Click **Make an adult-only proof instead** and keep `PROOF_FACTS=adult`. With the ID-document fact, the proof's
`validTo` is the date that fact runs out; make new proofs before then.

**Switching to the sanctions fact (`not-sanctioned`).** It proves, with non-membership proofs, that the identity's
nationality and country of residence are both outside a list of sanctioned countries (`SANCTIONED_COUNTRIES`, default
`BY,CU,IR,KP,RU,SY`, a demonstration list, not legal advice). Nothing is revealed. Do it in this order, so the live
demo is never refused:
1. Deploy the code. Leave `PROOF_FACTS=adult` for now.
2. Open `<gateway>/prove?facts=adult,not-sanctioned` in Chrome with the Concordium Wallet for Web. Make the **seller**
   proof with the seller account and the **buyer** proof with the demo buyer account (steps 1 to 6 above). If the wallet
   cannot make it, the test identity probably lacks a nationality or country of residence; keep `PROOF_FACTS=adult`.
3. Commit them as `gateway/concordium-proof.json` and `buyer/proofs/demo-buyer.json`, and push.
4. Set `PROOF_FACTS=adult,not-sanctioned` on the gateway (Render) and for the buyer (your shell), then redeploy. A
   proof made with a longer list than the checker's still passes; one missing a listed country does not.
5. Run `npm run make-card` and `npm run pin`: the card's identity extension now names the facts and the list, so its
   hash changes. Then `npm run check-badge`.

**Requiring the buyer's proof.** With `REQUIRE_BUYER_PROOF=1` on the gateway (the code's default is `0`; the live
gateway sets `1` in `render.yaml`):
- every 402, and the MCP tool's PaymentRequired, declares `extensions["concordium-buyer-proof"]` with the facts
  (`PROOF_FACTS`), the binding (the paying account), the identity providers and the verifier;
- the buyer attaches its proof file there: `BUYER_PROOF_FILE`, default `buyer/proofs/demo-buyer.json`. A proof bound
  to another account is never attached. `/try` passes `BUYER_PROOF_FILE` to its buyer, and uses the default file
  otherwise;
- before the facilitator verifies or settles anything, the gateway checks the proof: bound to the paying account
  (`signedTransaction.header.sender`), from a testnet identity provider, showing the facts, accepted by Concordium's
  verifier, and its credential belonging to the paying account. It refuses with `buyer_proof_required` (no proof) or
  `buyer_proof_invalid` (any check fails). A refused buyer's signed payment is never submitted.
- The audit record says only `buyer_proof: "verified"`, `"missing"` or `"invalid"`; refusals are recorded with
  `settlement_status: "not_attempted"`. `npm run audit:verify` counts them and fails if a refusal was ever charged.

The demo buyer's proof is committed as `buyer/proofs/demo-buyer.json` (adult-only, made 7 December 2026, bound to
`4LUEAFFdb8ScPkF5A8nbnWuLrrqNDgx7YMYwH7wxWV7pDKEvD4`). Make it again only if the demo buyer account changes. Turn the
flag on only while that file is committed and deployed: otherwise `/try` and `npm run demo` are refused.

## 4. Buy (you run the demo)

```bash
cd buyer && npm ci
```

```bash
export BUYER_ADDRESS=<buyer address> BUYER_PRIVATE_KEY=<buyer key>
```

If gRPC to the node on port 20000 is blocked (for example in a cloud session behind an HTTPS-only proxy), also `export CCD_SUBMIT=wallet-proxy`. The buyer then reads its nonce and balances through the testnet wallet-proxy over HTTPS. Signing still happens locally, and the seller's facilitator still submits the payment.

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

Before the buyer requests the 402 or signs anything, it calls `/health` on the gateway, engine and facilitator and waits until all three answer, for up to 90 seconds. Free Render services sleep after 15 minutes and take about 50 seconds to wake, so the first run after a quiet spell pauses at step 2. The engine and facilitator URLs are derived from the gateway's (`verifiedanswers-gateway` becomes `verifiedanswers-engine` and `verifiedanswers-facilitator`). If Render gave your services other names, set them:

```bash
export ENGINE_URL=https://<engine> FACILITATOR_URL=https://<facilitator>
```

`WARMUP_SECONDS` changes the wait (`0` turns it off).

Expect a verified answer to cost exactly 0.05 CCD (fees are sponsored) and a not-found or withheld answer to cost nothing.

### Over MCP

The same answers are sold as the paid MCP tool `ask_verified` at `https://<gateway>/mcp` (Streamable HTTP, stateless,
x402 MCP transport from `@x402/mcp`). The Agent Card lists it as the `MCP` service. To buy over MCP:

```bash
npm run mcp-ask -- --demo
```

This finds the agent in the registry, checks the badge, connects to the MCP endpoint the verified card advertises,
and calls `ask_verified` twice: a verified question (charged 0.05 CCD, with a settlement link) and a question that is
not in the documents (free: the tool returns `isError` with `charge 0`, and the signed transaction is never submitted).
It re-hashes each audit record and exits non-zero if either outcome is wrong. `npm run mcp-ask -- "your question"`
asks one question. The same `CCD_SUBMIT=wallet-proxy` and `WARMUP_SECONDS` settings apply.

### Over A2A

The same answers are sold to A2A agents at `https://<gateway>/a2a` (A2A 0.3, JSON-RPC, `message/send`) with the
a2a-x402 v0.2 extension (`https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2`, Standalone
flow). The card's `url` is that endpoint (`preferredTransport: JSONRPC`, `protocolVersion: 0.3.0`). To buy over A2A:

```bash
npm run a2a-ask -- --demo
```

This finds the agent in the registry, checks the card hash and the badge, checks the seller's cross-chain link
(CIS-8) on chain, checks the seller's identity proof, then talks to the card's `url` with the official A2A JS client
(`@a2a-js/sdk`, v0.3 compat): the first `message/send` returns a task in `input-required` with
`x402.payment.status: payment-required`; the buyer signs and sends `payment-submitted` with the same `taskId`. A
verified answer ends `payment-completed` with the settlement receipt; a free one ends `payment-verified` with a
`not_billable` receipt and the signed transaction is never submitted. Clients must send
`X-A2A-Extensions: <a2a-x402 v0.2 URI>`.

### Negative test: sellers the buyer must refuse

```bash
npm run demo -- --negative
```

runs the demo and then a step 7 with three fake sellers (and, with `REQUIRE_BUYER_PROOF=1`, one check in the other direction). Each answers with a valid-looking x402 402, and the buyer must refuse it after reading the offer and before its key signs anything:

- **a)** a local endpoint that is not in the Agent Registry. The buyer searches the registry for the endpoint's host and finds no agent whose card is at that origin and advertises that endpoint.
- **b)** the registered agent's own endpoint, answered by an impostor asking to be paid to another account. This is simulated: the buyer's request for the registered `/ask` URL is routed to a local fake, as a hijacked DNS entry or a compromised proxy would do. The registry lookup and trust checks are real. The buyer refuses because `payTo` is not the on-chain `agentWallet`.

- **c)** the registered agent's own endpoint and payTo, answered by an impostor without a zero-knowledge identity proof. The buyer refuses with `seller_identity_not_verified`.
- **d)** only when the gateway sets `REQUIRE_BUYER_PROOF=1`: the buyer pays the real gateway without its own proof. The gateway refuses with `buyer_proof_required` before the facilitator verifies or settles, so the signed payment is never submitted.

The step prints the signatures made with the buyer's key for a) to c) (0), the signed payments the fakes received (0), and the buyer's balance before and after (unchanged), and exits non-zero if any of these fail. `npm run negative` runs only this step. With `CCD_SUBMIT=wallet-proxy`, balances are read over HTTPS.

### Fault-injection demo (labelled test)

This shows the verifier withholding an invented figure. It is off by default. To run it, set
`DEMO_FAULT_INJECTION=1` on **both** the gateway and the engine in Render. The gateway forwards the request; the
engine alters the figure only if it allows it too. Then run:

```bash
npm run demo -- --fault
```

After the demo questions, the buyer asks the first one again with `fault_injection: true`. The engine changes one
figure in the model's answer (the step prints the original and altered figure) before the verifier runs. Expect:

- verdict `unverified`, no answer, and the reason names the altered figure;
- free (`billable: false`, charge 0), no settlement transaction, balance unchanged;
- the audit record's public half carries `fault_injection: true`, and the dashboard labels the row
  "fault-injection demo".

The step exits non-zero if any of these fail. A fault-injected request is never charged: if the engine did not
alter anything, the gateway withholds the answer itself. With the switch off, the gateway refuses
`fault_injection` with HTTP 400, also free. Unset `DEMO_FAULT_INJECTION` (or set it to `0`) after the demo. Over MCP the flag
is not offered.

### Try it page (`/try`)

`https://<gateway>/try` lets anyone watch a real purchase in a browser. The gateway runs the buyer's own code
(`buyer/src/purchase.ts`, the same steps as `npm run demo`, compiled at build time to `buyer/dist/src/try-run.js`)
in a child process with plain `node`, and streams each step to the page: registry search, Agent Card hash against
the chain, badge, HTTP 402, `payTo` = on-chain `agentWallet`, signature, verifier result, then charged (CCDExplorer
link) or free, the answer with its official source, and the audit record. The buyer pays the card's public
`POST /ask` through the facilitator. Afterwards the gateway confirms the paid endpoint was its own public `/ask` and
that the audit record exists, was written by `/ask` and names the demo buyer as payer.

- **On:** set `TRY_BUYER_ADDRESS` (equal to `DEMO_BUYER_ADDRESS`, so these records are public demo data) and
  `TRY_BUYER_PRIVATE_KEY` on the gateway. The gateway's build command (in `render.yaml`) also builds the buyer:
  `npm ci && npm run build && npm ci --prefix ../buyer && npm run build --prefix ../buyer`. If your Blueprint does not
  sync automatically, set that build command on the gateway service by hand.
- **Off:** either variable unset, `TRY_BUYER_ADDRESS` different from `DEMO_BUYER_ADDRESS`, or the buyer not built.
  The page then says it is not enabled, and `POST /try/run` answers 503.
- **Limits:** one run at a time (409 while one runs), `TRY_RUNS_PER_HOUR` runs per rolling hour across everyone
  (default 20; 429 after), and "demo paused" when the buyer's balance is below `TRY_MIN_BALANCE_CCD` (default 5).
  The counter is in memory, so it resets when the gateway restarts.
- **The key:** passed only in the child's environment (as `BUYER_PRIVATE_KEY`), never on its command line, in a log or
  on the page; the child's stderr is discarded and its output is checked for the key before it is shown.
- **Memory:** one run peaks at about 110 MB RSS (heap capped at 128 MB) next to the gateway's ~110 MB, well within a
  free 512 MB instance.
- Questions typed on the page are public demo data (shown in full on the dashboard). Each charged run costs the demo
  buyer 0.05 CCD; fees are sponsored.

## 5. Check the audit log

```bash
cd gateway && GATEWAY_URL=https://<gateway> npm run audit:verify
```

This replays every record, recomputes the hash chain and compares it with `/audit/head`.

Records are private by default. The public sees each record's sequence number, time, verdict, charge, transaction,
record hash and previous hash. Each record's hashed `record_json` also carries `private_commitment`: the SHA-256 of
its private part (the question, answer, citations, payer and so on, with a random salt). That is why anyone can
verify the whole chain without seeing the private parts. The script also checks the commitment of every private
part it can open:

- the demo buyer's records (`DEMO_BUYER_ADDRESS` on the gateway) are public demo data and are opened for everyone;
- `ADMIN_TOKEN=<operator token> npm run audit:verify` opens and checks every record;
- a buyer checks its own record with the `receipt_token` from its paid response:
  `AUDIT_ID=<audit_id> AUDIT_RECEIPT=<receipt_token> npm run audit:verify`. By hand, send the token as the
  `X-VA-Receipt` header to `/audit/<audit_id>`.

Records written before private audit (v1) hashed the full record. The demo buyer's v1 records stay public. Any
other v1 record shows only its hashes and public fields, and the public check can confirm only its link to the
previous record.

### Anchor the head on chain

The hash chain alone does not stop the operator rewriting every record together with the head. Anchoring publishes
the head in a Concordium RegisterData transaction (one CBOR text string:
`{"app":"verifiedanswers-audit","gateway":…,"head":…,"seq":…,"v":1}`), so a later rewrite of anything up to that
record shows. The owner anchors at checkpoints, from their own machine:

```bash
cd gateway && GATEWAY_URL=https://<gateway> SELLER_ADDRESS=<seller> SELLER_PRIVATE_KEY=<seller key> \
  CCD_SUBMIT=wallet-proxy npm run audit:anchor -- "after re-pin"
```

It replays the chain first and refuses a broken one, skips a head that is already anchored (`FORCE=1` anchors
again), reads the transaction back from chain, and appends the anchor to `docs/evidence/audit-anchors.json`:
commit that file. Each anchor costs one RegisterData fee. `npm run audit:verify` then checks every listed anchor
(`AUDIT_SKIP_ANCHORS=1` skips that offline).

Checkpoints: after any re-pin of the Agent Card, before recording the demo video, and after submission.

The seller key also controls agent 1843's registry entry, so it is **not** set on the gateway. The gateway has a
periodic anchoring job, off by default (on the live testnet gateway it is switched on: every 30 minutes, account
`3NeXWVBaahqeE6GWk9YLFHFhNdFA4aJYzKUQ97XnswsYsA3Ncj`, but as of 9 December 2026 that account has not yet sent an
anchor; check the gateway logs for `[anchor]` lines); it starts only with `AUDIT_ANCHOR_INTERVAL_MINUTES` > 0 and
a dedicated `ANCHOR_ADDRESS` + `ANCHOR_PRIVATE_KEY`, and it refuses to start if `ANCHOR_ADDRESS` is the seller
account. The same two variables, when set, make `npm run audit:anchor` sign with that account instead.

**Turning on periodic anchoring (dedicated account).** Switched on for the live gateway on 9 December 2026 (card
re-pinned with the anchoring account, `setAgentURI` `7d216318…`). No anchor from that account is on chain yet: the
gateway logs say why (`[anchor] failed: …`). On the free plan the timer only runs while the service is awake.
1. In the Concordium Wallet, create a new testnet account (it comes from your verified identity, like the others) and
   fund it from the testnet faucet. Each anchor is one RegisterData fee, paid by this account (not sponsored).
2. Export its key. On the gateway (Render), set `ANCHOR_ADDRESS`, `ANCHOR_PRIVATE_KEY` (secret) and
   `AUDIT_ANCHOR_INTERVAL_MINUTES` (for example `30`). The job anchors only when the head has moved, and after a
   restart it reads its last anchor from chain first, so it does not pay twice for the same head.
3. `GET <gateway>/audit/anchoring` now names the account (`periodic.account`).
4. Run `ANCHOR_ADDRESS=<that account> npm run make-card` and `npm run pin`: the card's pay-on-verify extension then
   pins the anchoring account (`audit.anchorAccount`), so verifiers need not take the gateway's word for it.
5. `npm run audit:verify` finds the job's anchors on chain from that account (or from `ANCHOR_ACCOUNTS=<a,b>`) and
   checks them together with the listed checkpoints.

## Price in a stablecoin (PLT)

The demo prices in CCD. To price in a Concordium protocol-level token such as EURR or USDR (6 decimals), the demo
buyer needs a balance of that token on testnet. Fees stay sponsored in CCD by the facilitator.
1. Facilitator (Render): `MAX_AMOUNTS=EURR=200000` (the largest payment it sponsors, 0.2 EURR). CCD keeps its cap.
2. Gateway (Render): `PRICE_ASSET=EURR`, `PRICE_AMOUNT=50000` (0.05 EURR). Redeploy, then `npm run make-card` and
   `npm run pin`, because the card states the price.
3. Buyer (your shell): `PRICE_ASSET=EURR MAX_PRICE=100000 npm run demo`. With `CCD_SUBMIT=wallet-proxy` the payment
   works (token decimals come from the buyer's table), but the token balance is shown as `?`: use gRPC to see it.
4. `/try`: set `PRICE_ASSET` and `MAX_PRICE` on the gateway too (they are passed to the demo buyer). The gateway's
   low-balance pause (`TRY_MIN_BALANCE_CCD`) still reads CCD.

## Switching plans

The three web services run on **Free** while we build. Move them to **Starter** for the recording and the judging, so nothing sleeps while someone is watching, then back to **Free** when judging ends. The database stays on its paid plan until you delete it after judging. Changing the plan keeps each service's URL, so the agent card, its pinned hash and the badge are unaffected.

**Wednesday 9 December, before recording and submission: Free to Starter**

1. In `render.yaml`, change `plan: free` to `plan: starter` for `verifiedanswers-engine`, `verifiedanswers-facilitator` and `verifiedanswers-gateway`. Leave `verifiedanswers-db` as it is.
2. Commit and push to `concordium-hackathon`:

   ```bash
   git commit -am "Render: Starter for recording and judging" && git push
   ```

3. In Render, open the Blueprint and check that it synced (if auto-sync is off, click **Manual Sync**). Each service restarts on its new instance type. You can also change a service in **Settings**, then **Instance Type**, but then also update `render.yaml`, or the next Blueprint sync puts the old plan back.
4. Check that each service's **Instance Type** shows Starter and that `curl https://<gateway>/health` answers. Run `npm run demo` once: step 2 should report all three services awake within a second or two.

**After judging closes on Friday 11 December: Starter to Free**

Repeat the steps with `plan: starter` back to `plan: free` for the same three services, commit (`"Render: back to Free after judging"`), push and check the sync. The services then sleep again after 15 minutes, and the buyer's warm-up covers the wake-up.

### Deleting the database after judging

The database costs money for as long as it exists, so delete it once judging closes on **Friday 11 December**.

1. **Keep a copy of the audit log** first; it is the record of every paid and free answer, and it goes with the database:

   ```bash
   curl -s "https://<gateway>/audit?limit=500" > audit-log.json && curl -s https://<gateway>/audit/head > audit-head.json
   ```

   For more than 500 records, repeat with `after=<last seq>`. In Render you can also take a logical export of the database (database page, **Recovery**) before deleting it.
2. In Render, open `verifiedanswers-db`, then **Settings**, then **Delete Database**, and confirm.
3. Don't sync the Blueprint again while `verifiedanswers-db` is still in `render.yaml`: a sync creates the database again, paid. If you keep working on the project, turn off the Blueprint's auto-sync, or remove the database and the `DATABASE_URL` entries from `render.yaml` first.

Without the database the engine and gateway can't start, so the demo stops working. Suspend or delete the three web services too if you no longer need it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `preflight_nonce_mismatch` | Another transaction from the buyer was in flight. Ask again. |
| `preflight_insufficient_funds` | Top up the buyer, or use a fresh account with the faucet. |
| `policy_recipient_not_allowed` from the facilitator | `SELLER_ADDRESS` differs between the gateway and the facilitator. |
| Buyer says `payTo … is not the agentWallet` | The gateway's `SELLER_ADDRESS` is not the registered agent's wallet. Use the same seller account for both. |
| Buyer says `seller_identity_not_verified: no seller proof at …/.well-known/concordium-proof.json (HTTP 404)` | No seller proof is deployed. Make one on `/prove` (section 3b), commit it as `gateway/concordium-proof.json`, and deploy. |
| Buyer says `seller_identity_not_verified: does not prove id-document-valid …` | `PROOF_FACTS` asks for `id-document-valid`, but the proof is adult-only (the committed one is) or its `validTo` has passed. Set `PROOF_FACTS=adult` (the default) for the buyer and on the gateway for `/try`, or make a new two-fact proof on `/prove`. |
| Buyer says `seller_identity_not_verified: the challenge is not sha256(…)` | The proof was made for another origin or payTo account. Make it again on the live gateway's `/prove`, from the seller account. |
| Buyer gets `HTTP 402: buyer_proof_required` | The gateway sets `REQUIRE_BUYER_PROOF=1` and the buyer attached no proof. Make one on `/prove` (role **Buyer**, from the paying account) and point `BUYER_PROOF_FILE` at it, or commit it as `buyer/proofs/demo-buyer.json` for the demo buyer. Nothing was charged. |
| Buyer gets `HTTP 402: buyer_proof_invalid` | The proof is for another account, shows other facts than `PROOF_FACTS`, or Concordium's verifier refused it or could not be reached. The gateway's audit record says `buyer_proof: invalid`; make the proof again on `/prove`. Nothing was charged. |
| Badge check `hash_matches_on_chain: false` | The card changed after pinning. Run `npm run pin` again once the deploy finishes. |
| gRPC `UNAVAILABLE` from the scripts or buyer | Your network blocks port 20000. Try another network. |
| Buyer stops at step 2: `Not every service answered /health within 90 s` | A free service is still waking or failed to start. Check its logs in Render and run the demo again, or raise `WARMUP_SECONDS`. If the URL it polled is wrong, set `ENGINE_URL` and `FACILITATOR_URL`. |
