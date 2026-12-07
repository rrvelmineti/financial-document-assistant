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
 * (else the registry is searched for AGENT_QUERY, default "verifiedanswers"); MAX_PRICE_MICROCCD;
 * TRUSTED_REGISTRY (CIS-8004 contract as <chain>:<index>.<subindex>, default testnet <12802,0>);
 * ENGINE_URL / FACILITATOR_URL (else derived from the gateway's host name); WARMUP_SECONDS (default 90, 0 = off);
 * CCD_SUBMIT=wallet-proxy to read the nonce and balances over HTTPS instead of gRPC on port 20000.
 */
import { decodePaymentResponseHeader } from "@x402/fetch";
import { getExplorerTxUrl } from "@x402/concordium";
import { fetchOwnRecord, ownRecordVerdict } from "./audit.js";
import { faultOutcome, parseDemoArgs } from "./fault.js";
import { startFakeSeller, hijack } from "./fake-seller.js";
import { citationLines, verificationLine } from "./format.js";
import { countingSigner, knownSellers, type Limits, type Offer, offerPrice, PaymentRefused, payingFetch } from "./pay.js";
import {
  type AgentRecord, assertRegistryOn, findSellerByEndpoint, lookupAgent, type RegisteredSeller, searchAgents, TESTNET_CAIP2, tokenAddressOf, verifyAgent,
} from "./registry.js";
import { balanceReader, buyerAccount, ccd } from "./wallet.js";
import { servicesToWake, wakeServices, warmupTimeoutMs } from "./warmup.js";

// Stable under the strict verifier: four verified, one not in the documents (docs/DEMO-QUESTIONS.md).
const DEMO_QUESTIONS = [
  "What was the U.S. government's budget deficit for fiscal year 2025?",
  "What were the U.S. government's gross costs in FY 2025?",
  "What was the debt-to-GDP ratio at the end of FY 2025?",
  "How many federal consolidation entities provided financial information for the FY 2025 Financial Report?",
  "What was Apple's total revenue in fiscal year 2025?",
];

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);

const network = process.env.NETWORK || TESTNET_CAIP2;
const maxAmount = BigInt(process.env.MAX_PRICE_MICROCCD || "100000"); // 0.1 CCD budget per answer
const { negative, negativeOnly, fault, ask } = parseDemoArgs(process.argv.slice(2), process.env);
/** The impostor's account in the negative test. Never paid: the buyer refuses before signing. */
const IMPOSTOR = process.env.IMPOSTOR_ADDRESS || "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const questions = ask !== null ? [ask] : DEMO_QUESTIONS;

/** Candidate sellers from the registry alone: nothing is fetched from the seller yet. */
async function discover(): Promise<{ given: boolean; candidates: Array<{ tokenAddress: string; agent: AgentRecord }> }> {
  const given = process.env.AGENT_TOKEN_ADDRESS?.trim();
  const tokens: string[] = [];
  if (given) tokens.push(given);
  else {
    const query = process.env.AGENT_QUERY || "verifiedanswers";
    const agents = await searchAgents(query);
    console.log(`   search_agents("${query}") on testnet: ${agents.length} active match(es)`);
    for (const a of agents) tokens.push(await tokenAddressOf(a));
  }
  const candidates = [];
  for (const tokenAddress of tokens) {
    const agent = await lookupAgent(tokenAddress);
    console.log(`   candidate token ${agent.token_id} (${tokenAddress}) at ${agent.agent_uri}`);
    candidates.push({ tokenAddress, agent });
  }
  if (!candidates.length) throw new Error("No VerifiedAnswers agent found in the registry.");
  return { given: Boolean(given), candidates };
}

const warmupMs = warmupTimeoutMs();
const awake = new Set<string>();

/**
 * Call /health on the gateway, engine and facilitator behind `url` and wait until all three answer
 * (up to WARMUP_SECONDS). Free Render services sleep after 15 minutes and take ~50 s to wake, longer than
 * is safe inside an x402 payment's validity window, so this runs before the 402 is requested or anything signed.
 */
async function wake(url: string) {
  if (warmupMs === 0) return;
  const { services, missing } = servicesToWake(url);
  const todo = services.filter((s) => !awake.has(s.url));
  if (!todo.length) return;
  if (missing.length) console.log(dim(`   cannot derive ${missing.join(" and ")} from ${url}; set them to wake those services too`));
  console.log(dim(`   GET /health on ${todo.map((s) => s.name).join(", ")}; waiting up to ${warmupMs / 1000} s (free services sleep after 15 min)`));
  await wakeServices(todo, {
    timeoutMs: warmupMs,
    onReady: (s, ms) => console.log(`   ${green("✓")} ${s.name} awake ${dim(`after ${(ms / 1000).toFixed(1)} s: ${s.url}`)}`),
  });
  for (const s of todo) awake.add(s.url);
}

/** The first candidate that passes every trust check (or the one named in AGENT_TOKEN_ADDRESS). */
async function trustSeller(given: boolean, candidates: Array<{ tokenAddress: string; agent: AgentRecord }>): Promise<RegisteredSeller> {
  let wakeError: unknown = null;
  for (const { tokenAddress, agent } of candidates) {
    try {
      if (agent.agent_uri) await wake(agent.agent_uri); // a no-op for services already awake
    } catch (error) {
      if (given) throw error;
      wakeError = error;
      console.log(dim(`   token ${agent.token_id}: services did not wake; trying the next candidate`));
      continue;
    }
    const { report } = await verifyAgent(tokenAddress, fetch, agent);
    if (report.ok || given) return { tokenAddress, agent, report };
    console.log(dim(`   token ${agent.token_id} failed the trust checks; trying the next candidate`));
  }
  throw wakeError ?? new Error("No trustworthy VerifiedAnswers agent found in the registry.");
}

async function main() {
  assertRegistryOn(network);
  const account = buyerAccount();
  const balance = balanceReader(network);
  const limits: Limits = { network, asset: "CCD", maxAmount };

  if (negativeOnly) {
    const { given, candidates } = await discover();
    if (candidates[0].agent.agent_uri && warmupMs) await wake(candidates[0].agent.agent_uri);
    const seller = await trustSeller(given, candidates);
    if (!seller.report.ok) throw new Error(`Agent ${seller.agent.token_id} failed the trust checks; the negative test needs a trusted agent.`);
    return void (await negativeTest(account, balance, limits, seller, 6));
  }

  step(1, "Discover the seller in the Concordium Agent Registry (CIS-8004, via the hosted MCP)");
  const { given, candidates } = await discover();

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
  const seller = await trustSeller(given, candidates);
  const { tokenAddress, report } = seller;
  for (const c of report.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
  if (!report.ok) {
    console.log(red("\n   Not trusted: refusing to pay this agent."));
    process.exit(1);
  }
  console.log(green(`   Trusted. Badge: https://agent-registry-mcp.concordium.com/v1/check-badge/${tokenAddress}?network=testnet`));

  // Pays only the endpoint verified above, only to its on-chain agentWallet; anything else is refused before signing.
  const pay = payingFetch(account, limits, knownSellers(seller), {
    onOffer: (offer: Offer) =>
      console.log(dim(`   x402 offer: ${offerPrice(offer)} to ${offer.payTo} on ${offer.network}; signing a sponsored transfer (not submitted by us)`)),
  });

  await wake(report.endpoint!); // the paid endpoint's services, in case they differ from the card's host

  step(4, `Ask, paying only for verified answers (buyer ${account.address})`);
  const start = await balance(account.address);
  console.log(`   balance: ${ccd(start)}`);

  let paid = 0n;
  for (const question of questions) {
    console.log(`\n   ${bold("Q:")} ${question}`);
    const before = await balance(account.address);
    const res = await pay(report.endpoint!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) }).catch((error) => {
      if (!(error instanceof PaymentRefused)) throw error;
      console.log(red(`   ${error.message}`));
      return null;
    });
    if (!res) continue;
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      console.log(red(`   HTTP ${res.status}: ${body.error ?? JSON.stringify(body)}`));
      continue;
    }
    const receipt = res.headers.get("payment-response") ? decodePaymentResponseHeader(res.headers.get("payment-response")!) : null;
    const after = await balance(account.address);

    if (body.answer && body.status === "answered") console.log(`   ${bold("A:")} ${body.answer}`);
    else console.log(`   ${bold("A:")} ${body.status === "unverified" ? "(withheld)" : body.answer ?? "(none)"} ${dim(body.reason ?? "")}`);
    for (const c of body.citations ?? []) for (const line of citationLines(c)) console.log(dim(`      ${line}`));
    if (body.verification) console.log(dim(`   ${verificationLine(body.verification)}`));
    console.log(`   verdict: ${body.status}; ${body.billable ? green("CHARGED") : green("FREE")} ${dim(body.billing_reason)}`);
    if (receipt?.transaction) {
      console.log(`   settlement: ${getExplorerTxUrl(network as `${string}:${string}`, receipt.transaction) ?? receipt.transaction}`);
      paid += BigInt(body.charge?.amount ?? 0);
    } else console.log(dim("   settlement: none — our signed transaction was never submitted"));
    if (before !== null && after !== null) console.log(`   balance: ${ccd(before)} → ${ccd(after)} (${after === before ? "unchanged" : `-${ccd(before - after)}`})`);

    // Private by default: the receipt_token opens our own record, which we check (hash, commitment, transaction).
    const own = await fetchOwnRecord(body.audit_url, body.receipt_token);
    if (own) {
      const { ok, problems } = ownRecordVerdict(own, { transaction: receipt?.transaction ?? "", question });
      const marks = `hash ${own.intact ? "✓" : "✗"}${own.committed === null ? "" : ` commitment ${own.committed ? "✓" : "✗"}`}`;
      console.log(
        `   audit: ${body.audit_url} #${own.seq} ${ok ? green(marks) : red(`MISMATCH: ${problems.join("; ")}`)} ` +
          dim(`(${own.settlement_status}; opened with our receipt as ${own.visibility}; the public sees only hashes, verdict and charge)`),
      );
    }
  }

  step(5, "Summary");
  const end = await balance(account.address);
  console.log(`   asked ${questions.length}, paid for verified answers: ${ccd(paid)}; balance ${ccd(start)} → ${ccd(end)}`);
  console.log(dim("   Fees were sponsored by the seller's facilitator: the buyer spends only the price of verified answers."));

  let next = 6;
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
  if (before !== null && after !== null) console.log(`   balance: ${ccd(before)} → ${ccd(after)} (${after === before ? "unchanged" : `-${ccd(before - after)}`})`);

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
 * Step 6 (optional): two fake sellers that answer with a valid-looking x402 402. The buyer must refuse both
 * after reading the offer and before its key signs anything, and its balance must not move.
 *   a) an endpoint that is not in the Agent Registry at all;
 *   b) the registered agent's own endpoint answered by an impostor asking to be paid to another account
 *      (simulated: the buyer's request for that URL is routed to a local fake, as a hijacked DNS entry or a
 *      compromised proxy would do). The registry lookup and trust checks are real and live.
 */
async function negativeTest(account: ReturnType<typeof buyerAccount>, balance: ReturnType<typeof balanceReader>, limits: Limits, seller: RegisteredSeller, n: number) {
  step(n, "Negative test: two sellers the buyer must refuse before signing anything");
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
  console.log(`   buyer balance: ${ccd(start)}`);

  const fakeA = await startFakeSeller({ payTo: IMPOSTOR, network });
  const fakeB = await startFakeSeller({ payTo: IMPOSTOR, network });
  const registered = seller.report.endpoint!;
  const outcomes: boolean[] = [];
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
  } finally {
    await Promise.all([fakeA.close(), fakeB.close()]);
  }

  const end = await balance(account.address);
  const received = fakeA.payments() + fakeB.payments();
  const unchanged = start !== null && end === start;
  console.log(`\n   signatures made with the buyer's key: ${signer.signatures()}; signed payments received by the fake sellers: ${received}`);
  console.log(`   buyer balance: ${ccd(start)} → ${ccd(end)} ${unchanged ? green("(unchanged)") : red(start === null || end === null ? "(could not read)" : "(CHANGED)")}`);
  const passed = outcomes.length === 2 && outcomes.every(Boolean) && signer.signatures() === 0 && received === 0 && unchanged;
  console.log(passed ? green("   Negative test passed: both refused before signing, nothing paid.") : red("   Negative test FAILED."));
  if (!passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
