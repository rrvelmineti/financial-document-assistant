/**
 * The buyer agent, narrated for the demo:
 *   1. discover the seller in the Concordium Agent Registry (hosted MCP),
 *   2. wake the seller's gateway, engine and facilitator (free Render services sleep) before anything is signed,
 *   3. check the Verified by Concordium badge and the on-chain card hash,
 *   4. ask questions, paying over x402 only for verified answers,
 *   5. prove it: on-chain balance before/after, the settlement transaction, and the audit record;
 *   6. optional negative test: two fake sellers the buyer must refuse before signing anything;
 *   7. optional fault-injection demo (clearly labelled): the gateway alters one figure before the verifier runs,
 *      and the answer must come back withheld and free.
 *
 *   npm run demo                         five questions: four verified, one not in the documents
 *   npm run demo -- --negative           the same, then the negative test
 *   npm run negative                     only the negative test (steps 1 to 3 run quietly to find the agent)
 *   npm run demo -- --fault              the five questions, then the fault-injection demo on the first one
 *                                        (needs DEMO_FAULT_INJECTION=1 on the gateway and the engine)
 *   npm run ask -- "your question"       one question
 *
 * Env: BUYER_ADDRESS + BUYER_PRIVATE_KEY (or BUYER_WALLET_FILE); optional AGENT_TOKEN_ADDRESS
 * (else the registry is searched for AGENT_QUERY, default "verifiedanswers"); PRICE_ASSET, MAX_PRICE (MAX_PRICE_MICROCCD);
 * TRUSTED_REGISTRY (CIS-8004 contract as <chain>:<index>.<subindex>, default testnet <12802,0>);
 * ENGINE_URL / FACILITATOR_URL (else derived from the gateway's host name); WARMUP_SECONDS (default 90, 0 = off);
 * CCD_SUBMIT=wallet-proxy to read the nonce and balances over HTTPS instead of gRPC on port 20000.
 */
import { budget } from "./asset.js";
import { decodePaymentResponseHeader } from "@x402/fetch";
import { buyerProofDeclared } from "./buyer-proof.js";
import { fetchOwnRecord } from "./audit.js";
import { faultOutcome, parseDemoArgs } from "./fault.js";
import { startFakeSeller, hijack } from "./fake-seller.js";
import { citationLines, verificationLine } from "./format.js";
import { countingSigner, knownSellers, type Limits, type Offer, offerPrice, PaymentRefused, payingFetch } from "./pay.js";
import { askOne, checkSellerIdentity, discover, type Emit, makeWaker, payEvents, paymentRequiredOf, trustEvent, trustSeller } from "./purchase.js";
import { DEMO_QUESTIONS } from "./questions.js";
import { assertRegistryOn, findSellerByEndpoint, type RegisteredSeller, TESTNET_CAIP2 } from "./registry.js";
import { sellerProofChecker, sellerProofUrl } from "./seller-identity.js";
import { balanceReader, buyerAccount, amountOf } from "./wallet.js";
import { warmupTimeoutMs } from "./warmup.js";

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);

const network = process.env.NETWORK || TESTNET_CAIP2;
const { asset: priceAsset, maxAmount } = budget(); // PRICE_ASSET (default CCD), MAX_PRICE in its smallest units
const { negative, negativeOnly, fault, ask } = parseDemoArgs(process.argv.slice(2), process.env);
/** The impostor's account in the negative test. Never paid: the buyer refuses before signing. */
const IMPOSTOR = process.env.IMPOSTOR_ADDRESS || "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const questions = ask !== null ? [ask] : DEMO_QUESTIONS;
const micro = (s: string | null) => (s === null ? null : BigInt(s));

/** The console narration of the shared purchase steps (buyer/src/purchase.ts). */
const narrate: Emit = (e) => {
  switch (e.type) {
    case "search":
      return console.log(`   search_agents("${e.query}") on testnet: ${e.matches} active match(es)`);
    case "candidate":
      return console.log(`   candidate token ${e.agentId} (${e.tokenAddress}) at ${e.agentUri}`);
    case "wake_missing":
      return console.log(dim(`   cannot derive ${e.missing.join(" and ")} from ${e.url}; set them to wake those services too`));
    case "wake_start":
      return console.log(dim(`   GET /health on ${e.services.join(", ")}; waiting up to ${e.seconds} s (free services sleep after 15 min)`));
    case "wake_ready":
      return console.log(`   ${green("✓")} ${e.service} awake ${dim(`after ${e.seconds.toFixed(1)} s: ${e.url}`)}`);
    case "skip":
      return console.log(dim(e.reason === "wake" ? `   token ${e.agentId}: services did not wake; trying the next candidate` : `   token ${e.agentId} failed the trust checks; trying the next candidate`));
    case "trust":
      for (const c of e.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
      return;
    case "seller_identity":
      console.log(dim(`   GET ${e.proofUrl}; required: ${e.required.join(", ")}`));
      for (const c of e.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
      return console.log(e.ok
        ? green(`   Seller identity proven in zero knowledge: ${e.facts.join(", ")}${e.validTo ? ` (ID document valid until at least ${e.validTo})` : ""}; nothing revealed.`)
        : red(`   seller_identity_not_verified: ${e.reason}. Refusing to pay this seller.`));
    case "offer":
      return console.log(dim(`   x402 offer: ${e.price} to ${e.payTo} on ${e.network}; signing a sponsored transfer (not submitted by us)`));
    case "buyer_proof":
      return console.log(e.attached
        ? `   ${green("✓")} the seller requires a buyer identity proof (${e.facts.join(", ")}); attaching ours ${dim(`(bound to ${e.account}; nothing revealed)`)}`
        : red(`   the seller requires a buyer identity proof (${e.facts.join(", ")}), and we have none to attach: ${e.reason}`));
    case "vetted":
    case "signed":
      return;
    case "question":
      return console.log(`\n   ${bold("Q:")} ${e.question}`);
    case "refused":
      return console.log(red(`   ${e.reason}`));
    case "http_error":
      return console.log(red(`   HTTP ${e.status}: ${e.error}`));
    case "answer": {
      if (e.answer && e.status === "answered") console.log(`   ${bold("A:")} ${e.answer}`);
      else console.log(`   ${bold("A:")} ${e.status === "unverified" ? "(withheld)" : e.answer ?? "(none)"} ${dim(e.reason ?? "")}`);
      for (const c of e.citations) for (const line of citationLines(c)) console.log(dim(`      ${line}`));
      if (!e.billable && e.citationsCount > 0 && e.citations.length === 0)
        console.log(dim(`      ${e.citationsCount} citation${e.citationsCount === 1 ? "" : "s"} checked; a free answer returns no quotes (they would hand out the figure)`));
      if (e.verification) console.log(dim(`   ${verificationLine(e.verification)}`));
      console.log(`   verdict: ${e.status}; ${e.billable ? green("CHARGED") : green("FREE")} ${dim(e.billingReason)}`);
      if (e.transaction) console.log(`   settlement: ${e.explorerUrl ?? e.transaction}`);
      else console.log(dim("   settlement: none — our signed transaction was never submitted"));
      const [before, after] = [micro(e.balanceBefore), micro(e.balanceAfter)];
      if (before !== null && after !== null) console.log(`   balance: ${amountOf(before, priceAsset)} → ${amountOf(after, priceAsset)} (${after === before ? "unchanged" : `-${amountOf(before - after, priceAsset)}`})`);
      return;
    }
    case "audit": {
      const own = e.check;
      const marks = `hash ${own.intact ? "✓" : "✗"}${own.committed === null ? "" : ` commitment ${own.committed ? "✓" : "✗"}`}`;
      return console.log(
        `   audit: ${e.auditUrl} #${own.seq} ${e.ok ? green(marks) : red(`MISMATCH: ${e.problems.join("; ")}`)} ` +
          dim(`(${own.settlement_status}; opened with our receipt as ${own.visibility}; the public sees only hashes, verdict and charge)`),
      );
    }
  }
};

const warmupMs = warmupTimeoutMs();
const wake = makeWaker(warmupMs, narrate);

async function main() {
  assertRegistryOn(network);
  const account = buyerAccount();
  const balance = balanceReader(network, priceAsset);
  const limits: Limits = { network, asset: priceAsset, maxAmount };

  if (negativeOnly) {
    const { given, candidates } = await discover(process.env, narrate);
    if (candidates[0].agent.agent_uri && warmupMs) await wake(candidates[0].agent.agent_uri);
    const seller = await trustSeller(given, candidates, wake, narrate);
    if (!seller.report.ok) throw new Error(`Agent ${seller.agent.token_id} failed the trust checks; the negative test needs a trusted agent.`);
    return void (await negativeTest(account, balance, limits, seller, 6));
  }

  step(1, "Discover the seller in the Concordium Agent Registry (CIS-8004, via the hosted MCP)");
  const { given, candidates } = await discover(process.env, narrate);

  step(2, "Wake the seller's gateway, engine and facilitator before anything is signed");
  const first = candidates[0].agent.agent_uri;
  if (warmupMs === 0) console.log(dim("   skipped (WARMUP_SECONDS=0)"));
  else if (!first) console.log(dim("   no agent_uri on chain; nothing to wake"));
  else {
    try {
      await wake(first);
    } catch (error) {
      if (given || candidates.length === 1) throw error;
      console.log(dim(`   ${error instanceof Error ? error.message : error}\n   trying the other candidates in step 3`));
    }
  }

  step(3, `Check the "Verified by Concordium" badge before paying anyone`);
  const seller = await trustSeller(given, candidates, wake, narrate);
  const { tokenAddress, report } = seller;
  narrate(trustEvent(seller));
  if (!report.ok) {
    console.log(red("\n   Not trusted: refusing to pay this agent."));
    process.exit(1);
  }
  console.log(green(`   Trusted. Badge: https://agent-registry-mcp.concordium.com/v1/check-badge/${tokenAddress}?network=testnet`));

  step(4, "Check the seller's zero-knowledge identity proof (Concordium Web3 ID, before paying anyone)");
  const sellerIdentity = sellerProofChecker();
  await checkSellerIdentity(seller, sellerIdentity, network, narrate).catch(() => process.exit(1));

  // Pays only the endpoint verified above, only to its on-chain agentWallet, only with a valid seller proof;
  // anything else is refused before signing.
  const pay = payingFetch(account, limits, knownSellers(seller), { ...payEvents(narrate), sellerIdentity });

  await wake(report.endpoint!); // the paid endpoint's services, in case they differ from the card's host

  step(5, `Ask, paying only for verified answers (buyer ${account.address})`);
  const start = await balance(account.address);
  console.log(`   balance: ${amountOf(start, priceAsset)}`);

  let paid = 0n;
  for (const question of questions) {
    paid += (await askOne(question, { pay, balance, address: account.address, network, endpoint: report.endpoint! }, narrate)).paid;
  }

  step(6, "Summary");
  const end = await balance(account.address);
  console.log(`   asked ${questions.length}, paid for verified answers: ${amountOf(paid, priceAsset)}; balance ${amountOf(start, priceAsset)} → ${amountOf(end, priceAsset)}`);
  console.log(dim("   Fees were sponsored by the seller's facilitator: the buyer spends only the price of verified answers."));

  let next = 7;
  if (negative) await negativeTest(account, balance, limits, seller, next++);
  if (fault) await faultDemo(account, balance, pay, report.endpoint!, next++);
}

/**
 * Optional step: the fault-injection demo. Clearly labelled, off unless the gateway (and its engine) run with
 * DEMO_FAULT_INJECTION=1. The buyer pays as usual (signs a transfer), asks the first demo question with
 * fault_injection: true, and checks that the answer is withheld, nothing is charged, and the audit record says so.
 */
async function faultDemo(account: ReturnType<typeof buyerAccount>, balance: ReturnType<typeof balanceReader>, pay: ReturnType<typeof payingFetch>, endpoint: string, n: number) {
  const question = questions[0] ?? DEMO_QUESTIONS[0];
  step(n, "FAULT-INJECTION DEMO (labelled test, not a real answer): one figure is altered on purpose before the verifier runs");
  console.log(dim("   The gateway (DEMO_FAULT_INJECTION=1) asks the engine to change one figure in the model's answer, then the"));
  console.log(dim("   verifier checks it as usual. Expected: withheld (unverified), free, transfer never submitted, audit flag set."));
  console.log(`\n   ${bold("Q:")} ${question} ${dim("(fault_injection: true)")}`);
  const before = await balance(account.address);
  const res = await pay(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question, fault_injection: true }) });
  const body = (await res.json().catch(() => ({}))) as any;
  if (res.status === 400) console.log(red(`   HTTP 400: ${body.error ?? ""}`));
  const receipt = res.headers.get("payment-response") ? decodePaymentResponseHeader(res.headers.get("payment-response")!) : null;
  const after = await balance(account.address);
  const f = body.fault_injection;
  if (f) console.log(`   altered figure: ${f.applied ? `${bold(String(f.original))} → ${bold(String(f.injected))}` : dim(`none (${f.reason ?? "not applied"})`)}`);
  console.log(`   ${bold("A:")} ${body.status === "unverified" ? "(withheld)" : body.answer ?? "(none)"} ${dim(body.reason ?? "")}`);
  console.log(`   verdict: ${body.status}; ${body.billable ? red("CHARGED") : green("FREE")} ${dim(body.billing_reason ?? "")}`);
  if (before !== null && after !== null) console.log(`   balance: ${amountOf(before, priceAsset)} → ${amountOf(after, priceAsset)} (${after === before ? "unchanged" : `-${amountOf(before - after, priceAsset)}`})`);

  let auditFlag: boolean | null = null;
  if (body.audit_url) {
    const own = await fetchOwnRecord(body.audit_url, body.receipt_token);
    const view = (await (await fetch(body.audit_url)).json().catch(() => null)) as any; // the public view
    auditFlag = view?.public?.fault_injection === true;
    if (own) console.log(`   audit: ${body.audit_url} #${own.seq} ${dim(`(${own.settlement_status}; public record shows fault_injection: ${auditFlag})`)}`);
  }
  const { ok, checks } = faultOutcome({ httpStatus: res.status, body, transaction: receipt?.transaction, balanceBefore: before, balanceAfter: after, auditFlag });
  for (const c of checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name}`);
  console.log(ok ? green("   Fault-injection demo passed: the verifier withheld the invented figure and nothing was charged.") : red("   Fault-injection demo FAILED."));
  if (!ok) process.exitCode = 1;
}

/**
 * Optional step: three fake sellers that answer with a valid-looking x402 402. The buyer must refuse all three
 * after reading the offer and before its key signs anything, and its balance must not move.
 *   a) an endpoint that is not in the Agent Registry at all;
 *   b) the registered agent's own endpoint answered by an impostor asking to be paid to another account
 *      (simulated: the buyer's request for that URL is routed to a local fake, as a hijacked DNS entry or a
 *      compromised proxy would do). The registry lookup and trust checks are real and live;
 *   c) the registered agent's own endpoint and payTo, but without a zero-knowledge identity proof (its
 *      /.well-known/concordium-proof.json routed to the same impostor, which has none).
 * And, only when the real gateway requires buyer identity proofs (REQUIRE_BUYER_PROOF=1), the other direction:
 *   d) the buyer pays the real gateway without its own proof: the gateway refuses with buyer_proof_required before
 *      the facilitator verifies or settles anything, so the balance stays the same.
 */
async function negativeTest(account: ReturnType<typeof buyerAccount>, balance: ReturnType<typeof balanceReader>, limits: Limits, seller: RegisteredSeller, n: number) {
  step(n, "Negative test: three sellers the buyer must refuse before signing anything");
  const signer = countingSigner(account.signer);
  const buyer = { address: account.address, signer };
  const request = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: questions[0] ?? DEMO_QUESTIONS[0] }) };
  const onOffer = (o: Offer, url: string) => console.log(`   HTTP 402 from ${url}: pay ${offerPrice(o)} to ${o.payTo}`);
  const onSeller = (s: RegisteredSeller | null) =>
    console.log(dim(s ? `   registry: agent ${s.agent.token_id} serves this endpoint; trust checks ${s.report.ok ? "pass" : "FAIL"}; on-chain agentWallet ${s.report.agentWallet}` : "   registry: no registered agent serves this endpoint"));
  const lookup = (url: string) =>
    findSellerByEndpoint(url, {
      onSearch: (u, found, sameOrigin) => console.log(dim(`   registry: search_agents("${new URL(u).hostname}") → ${found} active agent(s), ${sameOrigin} with a card at ${new URL(u).origin}`)),
    });

  const start = await balance(account.address);
  console.log(`   buyer balance: ${amountOf(start, priceAsset)}`);

  const fakeA = await startFakeSeller({ payTo: IMPOSTOR, network });
  const fakeB = await startFakeSeller({ payTo: IMPOSTOR, network });
  const fakeC = await startFakeSeller({ payTo: seller.report.agentWallet!, network });
  const registered = seller.report.endpoint!;
  const outcomes: boolean[] = [];
  let buyerSide: boolean | null = null;
  const expectRefusal = async (attempt: Promise<Response>) => {
    try {
      const res = await attempt;
      console.log(red(`   ✗ NOT refused: HTTP ${res.status}`));
      outcomes.push(false);
    } catch (error) {
      if (!(error instanceof PaymentRefused)) throw error;
      console.log(`   ${green("✓ refused before signing:")} ${error.reason}`);
      outcomes.push(true);
    }
  };
  try {
    console.log(`\n   ${bold("a)")} A fake seller that is not in the Agent Registry`);
    await expectRefusal(payingFetch(buyer, limits, lookup, { onOffer, onSeller })(fakeA.url, request));

    console.log(`\n   ${bold("b)")} Registered agent ${seller.agent.token_id}, but its 402 asks to pay ${IMPOSTOR} instead of its agentWallet`);
    console.log(dim(`   simulated: requests for ${registered} are routed to an impostor at ${fakeB.url} (a hijacked DNS entry or proxy)`));
    await expectRefusal(payingFetch(buyer, limits, lookup, { onOffer, onSeller, fetchImpl: hijack(registered, fakeB.url) })(registered, request));

    console.log(`\n   ${bold("c)")} Registered agent ${seller.agent.token_id}, right payTo, but no zero-knowledge identity proof`);
    console.log(dim(`   simulated: ${registered} and ${sellerProofUrl(registered)} are routed to an impostor at ${fakeC.url} that has no proof`));
    const noProof = sellerProofChecker({ fetchImpl: hijack(sellerProofUrl(registered), sellerProofUrl(fakeC.url)) });
    await expectRefusal(payingFetch(buyer, limits, lookup, { onOffer, onSeller, fetchImpl: hijack(registered, fakeC.url), sellerIdentity: noProof })(registered, request));

    console.log(`\n   ${bold("d)")} The real gateway, paid by a buyer without its own zero-knowledge identity proof`);
    const declared = buyerProofDeclared(paymentRequiredOf(await fetch(registered, request)));
    if (!declared) console.log(dim("   skipped: this gateway does not require buyer identity proofs (REQUIRE_BUYER_PROOF is off)"));
    else {
      const signerD = countingSigner(account.signer);
      const noBuyerProof = { file: null, path: null, reason: "none, on purpose (negative test)" };
      const res = await payingFetch({ address: account.address, signer: signerD }, limits, lookup, { onOffer, buyerProof: noBuyerProof })(registered, request);
      const error = res.status === 402 ? paymentRequiredOf(res)?.error ?? "" : "";
      const ok = error === "buyer_proof_required";
      console.log(ok
        ? `   ${green("✓ refused by the gateway before verify or settle:")} ${error} ${dim(`(our ${signerD.signatures()} signed payment was never submitted)`)}`
        : red(`   ✗ NOT refused as expected: HTTP ${res.status} ${error}`));
      buyerSide = ok;
    }
  } finally {
    await Promise.all([fakeA.close(), fakeB.close(), fakeC.close()]);
  }

  const end = await balance(account.address);
  const received = fakeA.payments() + fakeB.payments() + fakeC.payments();
  const unchanged = start !== null && end === start;
  console.log(`\n   signatures made with the buyer's key: ${signer.signatures()}; signed payments received by the fake sellers: ${received}`);
  console.log(`   buyer balance: ${amountOf(start, priceAsset)} → ${amountOf(end, priceAsset)} ${unchanged ? green("(unchanged)") : red(start === null || end === null ? "(could not read)" : "(CHANGED)")}`);
  const passed = outcomes.length === 3 && outcomes.every(Boolean) && signer.signatures() === 0 && received === 0 && unchanged && buyerSide !== false;
  console.log(passed
    ? green(`   Negative test passed: all three refused before signing${buyerSide ? ", the buyer without a proof refused by the gateway" : ""}, nothing paid.`)
    : red("   Negative test FAILED."));
  if (!passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
