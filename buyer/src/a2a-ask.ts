/**
 * The buyer over A2A: find VerifiedAnswers in the Concordium Agent Registry, check its hash-pinned card and badge,
 * check the seller's zero-knowledge identity proof, then talk to the A2A endpoint its verified card advertises with
 * the official A2A JS client, paying over the a2a-x402 v0.2 Standalone flow only for verified answers.
 *
 *   npm run a2a-ask -- "your question"
 *   npm run a2a-ask -- --demo      one verified question (must be charged) and one not in the documents (must be free)
 *
 * Env: BUYER_ADDRESS + BUYER_PRIVATE_KEY (or BUYER_WALLET_FILE); optional AGENT_TOKEN_ADDRESS (else the registry
 * is searched for AGENT_QUERY, default "verifiedanswers"); PRICE_ASSET, MAX_PRICE (MAX_PRICE_MICROCCD); WARMUP_SECONDS;
 * CCD_SUBMIT=wallet-proxy to read the nonce and balances over HTTPS instead of gRPC on port 20000.
 * A2A_URL: only while the pinned card does not advertise an A2A endpoint yet (before the re-pin), an A2A endpoint on
 * the SAME origin as the trusted card's x402 endpoint; refused otherwise, and ignored once the card advertises one.
 */
import { budget } from "./asset.js";
import { getExplorerTxUrl } from "@x402/concordium";
import { payingA2a, X402_EXTENSION_URI } from "./a2a-pay.js";
import { fetchOwnRecord, ownRecordVerdict } from "./audit.js";
import { citationLines, verificationLine } from "./format.js";
import { type Limits, type Offer, offerPrice } from "./pay.js";
import { assertRegistryOn, lookupAgent, type RegisteredSeller, searchAgents, TESTNET_CAIP2, tokenAddressOf, verifyAgent } from "./registry.js";
import { sellerProofChecker } from "./seller-identity.js";
import { verifyEvmLink } from "./evm-link.js";
import { balanceReader, buyerAccount, amountOf } from "./wallet.js";
import { servicesToWake, wakeServices, warmupTimeoutMs } from "./warmup.js";

// docs/DEMO-QUESTIONS.md: stable under the strict verifier.
const VERIFIED_QUESTION = "What was the U.S. government's budget deficit for fiscal year 2025?";
const NOT_FOUND_QUESTION = "What was Apple's total revenue in fiscal year 2025?";

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);

const network = process.env.NETWORK || TESTNET_CAIP2;
const { asset: priceAsset, maxAmount } = budget(); // PRICE_ASSET (default CCD), MAX_PRICE in its smallest units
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
    for (const a of agents) tokens.push(await tokenAddressOf(a));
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
    if (report.ok) return { tokenAddress, agent, report };
    console.log(dim("   not trusted; trying the next candidate"));
  }
  throw new Error("No trusted VerifiedAnswers agent found in the registry.");
}

/** The A2A endpoint: the one the verified card advertises, or (pre-re-pin only) A2A_URL on the same origin. */
function a2aEndpoint(seller: RegisteredSeller): string {
  const advertised = seller.report.a2aEndpoint;
  if (advertised) {
    console.log(green(`   The verified card advertises the A2A endpoint ${advertised} (protocol ${seller.report.card?.protocolVersion}, ${seller.report.card?.preferredTransport})`));
    return advertised;
  }
  const override = process.env.A2A_URL?.trim();
  const x402 = seller.report.endpoint;
  if (!override || !x402) throw new Error("The verified card advertises no A2A endpoint.");
  if (new URL(override).origin !== new URL(x402).origin) throw new Error(`A2A_URL ${override} is not on the trusted agent's origin ${new URL(x402).origin}; refusing.`);
  console.log(yellow(`   The pinned card does not advertise A2A yet; using A2A_URL ${override} on the trusted origin (pre-re-pin smoke test).`));
  seller.report.a2aEndpoint = override; // the payment rules then check this endpoint as the advertised one
  return override;
}

async function main() {
  assertRegistryOn(network);
  const account = buyerAccount();
  const balance = balanceReader(network, priceAsset);
  const limits: Limits = { network, asset: priceAsset, maxAmount };

  step(1, "Find the seller in the Concordium Agent Registry, check its pinned card hash and its Verified by Concordium badge");
  const seller = await findSeller();
  const endpoint = a2aEndpoint(seller);

  console.log(bold("\n   Cross-chain link (CIS-8), checked on chain"));
  const link = await verifyEvmLink(seller.report.card, seller.agent.token_id, seller.agent.owner_account);
  for (const c of link.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
  if (link.state === "invalid") throw new Error("Refusing to pay: the card claims a cross-chain link the chain does not confirm.");
  console.log(link.state === "linked"
    ? green(`   Linked EVM address: ${link.caip10} (CIS-8 key ${link.key!.key_type}, registered to ${seller.agent.owner_account})`)
    : dim("   No cross-chain link."));

  step(2, "Check the seller's zero-knowledge identity proof (Concordium Web3 ID, before paying anyone)");
  const sellerIdentity = sellerProofChecker();
  const identity = await sellerIdentity(endpoint, seller.report.agentWallet!, network);
  for (const c of identity.checks) console.log(`   ${c.ok ? green("✓") : red("✗")} ${c.name} ${dim(c.detail)}`);
  if (!identity.ok) throw new Error(`Refusing to pay: seller_identity_not_verified: ${identity.reason}`);
  console.log(green(`   Seller identity proven in zero knowledge: ${identity.facts.join(", ")}; nothing revealed.`));

  step(3, `Connect with the official A2A client (@a2a-js/sdk, A2A 0.3 JSON-RPC), activating ${X402_EXTENSION_URI}`);
  console.log(`   buyer ${account.address}`);
  const client = await payingA2a(account, limits, seller, endpoint, {
    sellerIdentity,
    onPaymentRequired: (taskId) => console.log(dim(`   task ${taskId}: input-required, x402.payment.status payment-required`)),
    onOffer: (offer: Offer) => console.log(dim(`   offer: ${offerPrice(offer)} to ${offer.payTo} on ${offer.network}; signing a sponsored transfer (not submitted by us)`)),
    onBuyerProof: (use) => console.log(use.attached
      ? dim(`   the seller requires a buyer identity proof (${use.facts.join(", ")}); attaching ours (bound to ${use.account}; nothing revealed)`)
      : `   the seller requires a buyer identity proof (${use.facts.join(", ")}), and we have none to attach: ${use.reason}`),
  });

  step(4, "Ask over A2A (message/send: payment-required → payment-submitted → completed or verified)");
  const start = await balance(account.address);
  console.log(`   balance: ${amountOf(start, priceAsset)}`);
  let failures = 0;
  let paid = 0n;
  for (const { question: q, expect } of plan) {
    console.log(`\n   ${bold("Q:")} ${q}`);
    const before = await balance(account.address);
    const out = await client.ask(q);
    const body = out.body;
    if (body.status === "answered" && body.answer) console.log(`   ${bold("A:")} ${body.answer}`);
    else console.log(`   ${bold("A:")} ${body.status === "unverified" ? "(withheld)" : body.answer ?? body.error ?? "(none)"} ${dim(body.reason ?? "")}`);
    for (const c of body.citations ?? []) for (const line of citationLines(c)) console.log(dim(`      ${line}`));
    if (body.verification) console.log(dim(`   ${verificationLine(body.verification)}`));
    const charged = Boolean(out.transaction);
    const receipt = out.receipts.at(-1);
    console.log(`   x402.payment.status: ${out.paymentStatus}${out.paymentError ? ` (${out.paymentError})` : ""}; receipt ${receipt ? `success=${receipt.success}${receipt.errorReason ? ` ${receipt.errorReason}` : ""}` : "none"}`);
    console.log(`   verdict: ${body.status}; ${charged ? green("CHARGED") : green("FREE")} ${dim(body.billing_reason ?? "")}`);
    if (charged) {
      console.log(`   settlement: ${getExplorerTxUrl(network as `${string}:${string}`, out.transaction) ?? out.transaction}`);
      paid += BigInt(body.charge?.amount ?? 0);
    } else console.log(dim("   settlement: none — our signed transaction was never submitted"));
    const after = await balance(account.address);
    if (before !== null && after !== null) console.log(`   balance: ${amountOf(before, priceAsset)} → ${amountOf(after, priceAsset)} (${after === before ? "unchanged" : `-${amountOf(before - after, priceAsset)}`})`);

    let auditOk = false;
    if (body.audit_url) {
      const own = await fetchOwnRecord(body.audit_url, body.receipt_token);
      if (own) {
        const { ok, problems } = ownRecordVerdict(own, { transaction: out.transaction, transport: "a2a" });
        auditOk = ok;
        const marks = `hash ${own.intact ? "✓" : "✗"}${own.committed === null ? "" : ` commitment ${own.committed ? "✓" : "✗"}`}`;
        console.log(
          `   audit: ${body.audit_url} #${own.seq} ${ok ? green(marks) : red(`MISMATCH: ${problems.join("; ")}`)} ` +
            dim(`(${own.settlement_status}, via ${own.transport}; opened with our receipt as ${own.visibility})`),
        );
      }
    }
    if (expect) {
      const statusOk = expect === "charged" ? out.paymentStatus === "payment-completed" : out.paymentStatus === "payment-verified";
      const ok = (expect === "charged" ? charged && body.billable === true : !charged && body.billable === false) && statusOk && auditOk;
      console.log(`   expected ${expect}: ${ok ? green("✓") : red("✗")}`);
      if (!ok) failures++;
    }
  }

  step(5, "Summary");
  const end = await balance(account.address);
  console.log(`   asked ${plan.length} over A2A, paid for verified answers: ${amountOf(paid, priceAsset)}; balance ${amountOf(start, priceAsset)} → ${amountOf(end, priceAsset)}`);
  if (failures) {
    console.log(red(`   ${failures} expectation(s) failed`));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
