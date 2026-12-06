/**
 * The buyer over MCP: find VerifiedAnswers in the Concordium Agent Registry, check its badge, connect to the MCP
 * endpoint its verified Agent Card advertises, and call the paid tool `ask_verified`, paying over x402 only for
 * verified answers.
 *
 *   npm run mcp-ask -- "your question"
 *   npm run mcp-ask -- --demo      one verified question (must be charged) and one not in the documents (must be free)
 *
 * Env: BUYER_ADDRESS + BUYER_PRIVATE_KEY (or BUYER_WALLET_FILE); optional AGENT_TOKEN_ADDRESS (else the registry
 * is searched for AGENT_QUERY, default "verifiedanswers"); MAX_PRICE_MICROCCD; WARMUP_SECONDS;
 * CCD_SUBMIT=wallet-proxy to read the nonce and balances over HTTPS instead of gRPC on port 20000.
 */
import { createHash } from "node:crypto";
import { getExplorerTxUrl } from "@x402/concordium";
import { citationLines, verificationLine } from "./format.js";
import { payingMcp, toolBody } from "./mcp-pay.js";
import { knownSellers, type Limits, type Offer, offerPrice } from "./pay.js";
import { lookupAgent, mcp, type RegisteredSeller, searchAgents, TESTNET_CAIP2, verifyAgent } from "./registry.js";
import { balanceReader, buyerAccount, ccd } from "./wallet.js";
import { servicesToWake, wakeServices, warmupTimeoutMs } from "./warmup.js";

// docs/DEMO-QUESTIONS.md: stable under the strict verifier.
const VERIFIED_QUESTION = "What was the U.S. government's budget deficit for fiscal year 2025?";
const NOT_FOUND_QUESTION = "What was Apple's total revenue in fiscal year 2025?";

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);

const network = process.env.NETWORK || TESTNET_CAIP2;
const maxAmount = BigInt(process.env.MAX_PRICE_MICROCCD || "100000");
const args = process.argv.slice(2);
const demo = args.includes("--demo");
const question = args.filter((a) => a !== "--demo").join(" ").trim();
const plan: Array<{ question: string; expect: "charged" | "free" | null }> = demo
  ? [{ question: VERIFIED_QUESTION, expect: "charged" }, { question: NOT_FOUND_QUESTION, expect: "free" }]
  : [{ question: question || VERIFIED_QUESTION, expect: null }];

async function findSeller(): Promise<RegisteredSeller> {
  const given = process.env.AGENT_TOKEN_ADDRESS?.trim();
  const tokens: string[] = [];
  if (given) tokens.push(given);
  else {
    const query = process.env.AGENT_QUERY || "verifiedanswers";
    const agents = await searchAgents(query);
    console.log(`   search_agents("${query}") on testnet: ${agents.length} active match(es)`);
    for (const a of agents) tokens.push(a.token_address ?? (await mcp<{ token_address: string }>("token_address", { contract_index: 12802, token_id: String(a.token_id) })).token_address);
  }
  const warmupMs = warmupTimeoutMs();
  for (const tokenAddress of tokens) {
    const agent = await lookupAgent(tokenAddress);
    console.log(`   candidate token ${agent.token_id} (${tokenAddress}) at ${agent.agent_uri}`);
    if (agent.agent_uri && warmupMs) {
      const { services } = servicesToWake(agent.agent_uri);
      console.log(dim(`   waking ${services.map((s) => s.name).join(", ")} (free services sleep; up to ${warmupMs / 1000} s)`));
      await wakeServices(services, { timeoutMs: warmupMs });
    }
    const { report } = await verifyAgent(tokenAddress, fetch, agent);
    for (const c of report.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
    if (report.ok && report.mcpEndpoint) return { tokenAddress, agent, report };
    console.log(dim(report.ok ? "   trusted, but its card advertises no MCP endpoint" : "   not trusted; trying the next candidate"));
  }
  throw new Error("No trusted VerifiedAnswers agent with an MCP endpoint found in the registry.");
}

async function main() {
  const account = buyerAccount();
  const balance = balanceReader(network);
  const limits: Limits = { network, asset: "CCD", maxAmount };

  step(1, "Find the seller in the Concordium Agent Registry and check its Verified by Concordium badge");
  const seller = await findSeller();
  const endpoint = seller.report.mcpEndpoint!;
  console.log(green(`   Trusted agent ${seller.agent.token_id}; its verified card advertises the MCP endpoint ${endpoint}`));

  step(2, `Connect as an MCP client that pays only for verified answers (buyer ${account.address})`);
  const client = await payingMcp(account, limits, knownSellers(seller), endpoint, {
    onOffer: (offer: Offer) => console.log(dim(`   PaymentRequired: ${offerPrice(offer)} to ${offer.payTo} on ${offer.network}; signing a sponsored transfer (not submitted by us)`)),
  });
  const { tools } = await client.client.listTools();
  console.log(`   tools: ${tools.map((t) => t.name).join(", ")}`);

  step(3, "Ask over MCP");
  const start = await balance(account.address);
  console.log(`   balance: ${ccd(start)}`);
  let failures = 0;
  let paid = 0n;
  try {
    for (const { question: q, expect } of plan) {
      console.log(`\n   ${bold("Q:")} ${q}`);
      const before = await balance(account.address);
      const result = await client.ask(q);
      const body = toolBody(result);
      if (body.status === "answered" && body.answer) console.log(`   ${bold("A:")} ${body.answer}`);
      else console.log(`   ${bold("A:")} ${body.status === "unverified" ? "(withheld)" : body.answer ?? body.error ?? "(none)"} ${dim(body.reason ?? "")}`);
      for (const c of body.citations ?? []) for (const line of citationLines(c)) console.log(dim(`      ${line}`));
      if (body.verification) console.log(dim(`   ${verificationLine(body.verification)}`));
      const tx = result.paymentResponse?.transaction || "";
      const charged = Boolean(tx);
      console.log(`   verdict: ${body.status}; ${charged ? green("CHARGED") : green("FREE")} ${dim(body.billing_reason ?? "")}${result.isError ? dim(" (isError: not billable)") : ""}`);
      if (charged) {
        console.log(`   settlement: ${getExplorerTxUrl(network as `${string}:${string}`, tx) ?? tx}`);
        paid += BigInt(body.charge?.amount ?? 0);
      } else console.log(dim("   settlement: none — our signed transaction was never submitted"));
      const after = await balance(account.address);
      if (before !== null && after !== null) console.log(`   balance: ${ccd(before)} → ${ccd(after)} (${after === before ? "unchanged" : `-${ccd(before - after)}`})`);

      let auditOk = false;
      if (body.audit_url) {
        const audit = (await (await fetch(body.audit_url)).json().catch(() => null)) as any;
        if (audit?.record_json) {
          const intact = createHash("sha256").update(audit.prev_hash + audit.record_json).digest("hex") === audit.record_hash;
          const rec = JSON.parse(audit.record_json);
          const matches = (rec.payment.transaction ?? "") === tx;
          auditOk = intact && matches && rec.request?.transport === "mcp";
          console.log(`   audit: ${body.audit_url} #${audit.seq} ${auditOk ? green("hash ✓") : red("MISMATCH")} ${dim(`(${rec.payment.settlement_status}, via ${rec.request?.transport ?? "http"})`)}`);
        }
      }
      if (expect) {
        const ok = (expect === "charged" ? charged && body.billable === true : !charged && body.billable === false) && auditOk;
        console.log(`   expected ${expect}: ${ok ? green("✓") : red("✗")}`);
        if (!ok) failures++;
      }
    }
  } finally {
    await client.close();
  }

  step(4, "Summary");
  const end = await balance(account.address);
  console.log(`   asked ${plan.length} over MCP, paid for verified answers: ${ccd(paid)}; balance ${ccd(start)} → ${ccd(end)}`);
  if (failures) {
    console.log(red(`   ${failures} expectation(s) failed`));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
