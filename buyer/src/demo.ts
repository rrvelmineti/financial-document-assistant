/**
 * The buyer agent, narrated for the demo:
 *   1. discover the seller in the Concordium Agent Registry (hosted MCP),
 *   2. wake the seller's gateway, engine and facilitator (free Render services sleep) before anything is signed,
 *   3. check the Verified by Concordium badge and the on-chain card hash,
 *   4. ask questions, paying over x402 only for verified answers,
 *   5. prove it: on-chain balance before/after, the settlement transaction, and the audit record.
 *
 *   npm run demo                         five questions: four verified, one not in the documents
 *   npm run ask -- "your question"       one question
 *
 * Env: BUYER_ADDRESS + BUYER_PRIVATE_KEY (or BUYER_WALLET_FILE); optional AGENT_TOKEN_ADDRESS
 * (else the registry is searched for AGENT_QUERY, default "verifiedanswers"); MAX_PRICE_MICROCCD;
 * ENGINE_URL / FACILITATOR_URL (else derived from the gateway's host name); WARMUP_SECONDS (default 90, 0 = off);
 * CCD_SUBMIT=wallet-proxy to read the nonce and balances over HTTPS instead of gRPC on port 20000.
 */
import { createHash } from "node:crypto";
import { decodePaymentResponseHeader } from "@x402/fetch";
import { getExplorerTxUrl } from "@x402/concordium";
import { payingFetch, type Offer } from "./pay.js";
import { type AgentRecord, lookupAgent, mcp, searchAgents, TESTNET_CAIP2, verifyAgent, type TrustReport } from "./registry.js";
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
const argv = process.argv.slice(2);
const askIndex = argv.indexOf("--ask");
const questions = askIndex >= 0 ? [argv.slice(askIndex + 1).join(" ")].filter(Boolean) : DEMO_QUESTIONS;

/** Candidate sellers from the registry alone: nothing is fetched from the seller yet. */
async function discover(): Promise<{ given: boolean; candidates: Array<{ tokenAddress: string; agent: AgentRecord }> }> {
  const given = process.env.AGENT_TOKEN_ADDRESS?.trim();
  const tokens: string[] = [];
  if (given) tokens.push(given);
  else {
    const query = process.env.AGENT_QUERY || "verifiedanswers";
    const agents = await searchAgents(query);
    console.log(`   search_agents("${query}") on testnet: ${agents.length} active match(es)`);
    for (const a of agents) {
      tokens.push(a.token_address ?? (await mcp<{ token_address: string }>("token_address", { contract_index: 12802, token_id: String(a.token_id) })).token_address);
    }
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
async function trustSeller(given: boolean, candidates: Array<{ tokenAddress: string; agent: AgentRecord }>): Promise<{ tokenAddress: string; report: TrustReport }> {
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
    if (report.ok || given) return { tokenAddress, report };
    console.log(dim(`   token ${agent.token_id} failed the trust checks; trying the next candidate`));
  }
  throw wakeError ?? new Error("No trustworthy VerifiedAnswers agent found in the registry.");
}

async function main() {
  const account = buyerAccount();
  const balance = balanceReader(network);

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
  const { tokenAddress, report } = await trustSeller(given, candidates);
  for (const c of report.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
  if (!report.ok) {
    console.log(red("\n   Not trusted: refusing to pay this agent."));
    process.exit(1);
  }
  console.log(green(`   Trusted. Badge: https://agent-registry-mcp.concordium.com/v1/check-badge/${tokenAddress}?network=testnet`));

  const pay = payingFetch(account, { network, asset: "CCD", payTo: report.agentWallet!, maxAmount }, (offer: Offer) => {
    console.log(dim(`   x402 offer: ${offer.amount} ${offer.asset} to ${offer.payTo} on ${offer.network}; signing a sponsored transfer (not submitted by us)`));
  });

  await wake(report.endpoint!); // the paid endpoint's services, in case they differ from the card's host

  step(4, `Ask, paying only for verified answers (buyer ${account.address})`);
  const start = await balance(account.address);
  console.log(`   balance: ${ccd(start)}`);

  let paid = 0n;
  for (const question of questions) {
    console.log(`\n   ${bold("Q:")} ${question}`);
    const before = await balance(account.address);
    const res = await pay(report.endpoint!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      console.log(red(`   HTTP ${res.status}: ${body.error ?? JSON.stringify(body)}`));
      continue;
    }
    const receipt = res.headers.get("payment-response") ? decodePaymentResponseHeader(res.headers.get("payment-response")!) : null;
    const after = await balance(account.address);

    if (body.answer && body.status === "answered") console.log(`   ${bold("A:")} ${body.answer}`);
    else console.log(`   ${bold("A:")} ${body.status === "unverified" ? "(withheld)" : body.answer ?? "(none)"} ${dim(body.reason ?? "")}`);
    for (const c of body.citations ?? []) console.log(dim(`      ↳ ${c.filename} p.${c.page}: "${c.quote}"`));
    console.log(`   verdict: ${body.status}; ${body.billable ? green("CHARGED") : green("FREE")} ${dim(body.billing_reason)}`);
    if (receipt?.transaction) {
      console.log(`   settlement: ${getExplorerTxUrl(network as `${string}:${string}`, receipt.transaction) ?? receipt.transaction}`);
      paid += BigInt(body.charge?.amount ?? 0);
    } else console.log(dim("   settlement: none — our signed transaction was never submitted"));
    if (before !== null && after !== null) console.log(`   balance: ${ccd(before)} → ${ccd(after)} (${after === before ? "unchanged" : `-${ccd(before - after)}`})`);

    const audit = (await (await fetch(body.audit_url)).json().catch(() => null)) as any;
    if (audit?.record_json) {
      const intact = createHash("sha256").update(audit.prev_hash + audit.record_json).digest("hex") === audit.record_hash;
      const rec = JSON.parse(audit.record_json);
      const matches = (rec.payment.transaction ?? "") === (receipt?.transaction ?? "");
      console.log(`   audit: ${body.audit_url} #${audit.seq} ${intact && matches ? green("hash ✓") : red("MISMATCH")} ${dim(`(${rec.payment.settlement_status})`)}`);
    }
  }

  step(5, "Summary");
  const end = await balance(account.address);
  console.log(`   asked ${questions.length}, paid for verified answers: ${ccd(paid)}; balance ${ccd(start)} → ${ccd(end)}`);
  console.log(dim("   Fees were sponsored by the seller's facilitator: the buyer spends only the price of verified answers."));
}

main().catch((error) => {
  console.error(red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
