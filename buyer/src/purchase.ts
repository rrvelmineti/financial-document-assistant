/**
 * One purchase, step by step: the buyer code shared by `npm run demo` (narrated on the console) and the
 * gateway's public "Try it" page (buyer/src/try-run.ts, streamed to the browser). Every step reports a typed
 * event; how it is shown is up to the caller.
 *
 *   discover      search the Concordium Agent Registry (CIS-8004, hosted MCP) for candidate sellers
 *   makeWaker     wake the seller's gateway, engine and facilitator before anything is signed
 *   trustSeller   card hash against the chain, Verified by Concordium badge, agentWallet: the first that passes
 *   checkSellerIdentity   the seller's zero-knowledge identity proof, bound to its origin and agentWallet
 *   askOne        pay over x402 (payTo must be the on-chain agentWallet), read the verdict, the receipt and
 *                 the buyer's own audit record
 */
import type { AccountSigner } from "@concordium/web-sdk";
import { getExplorerTxUrl } from "@x402/concordium";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { decodePaymentResponseHeader } from "@x402/fetch";
import type { BuyerProofUse } from "./buyer-proof.js";
import { fetchOwnRecord, type OwnRecordCheck, ownRecordVerdict } from "./audit.js";
import type { CitedSource, Verification } from "./format.js";
import { type Offer, offerPrice, PaymentRefused } from "./pay.js";
import { type AgentRecord, type Check, lookupAgent, type RegisteredSeller, searchAgents, tokenAddressOf, verifyAgent } from "./registry.js";
import { type SellerIdentity, type SellerIdentityCheck, sellerIdentityRefusal } from "./seller-identity.js";
import { servicesToWake, wakeServices } from "./warmup.js";

export type PurchaseEvent =
  | { type: "search"; query: string; matches: number }
  | { type: "candidate"; agentId: string; tokenAddress: string; agentUri: string | null }
  | { type: "wake_missing"; url: string; missing: string[] }
  | { type: "wake_start"; services: string[]; seconds: number }
  | { type: "wake_ready"; service: string; url: string; seconds: number }
  | { type: "skip"; agentId: string; reason: "wake" | "trust" }
  | {
      type: "trust";
      agentId: string;
      tokenAddress: string;
      ok: boolean;
      checks: Check[];
      /** SHA-256 of the card served at agent_uri, and the metadata_hash pinned on chain. */
      cardSha256: string | null;
      onChainHash: string | null;
      badgeValid: boolean;
      badgeUrl: string;
      endpoint: string | null;
      agentWallet: string | null;
    }
  /** The seller's zero-knowledge identity proof (/.well-known/concordium-proof.json), checked before any payment. */
  | {
      type: "seller_identity";
      ok: boolean;
      proofUrl: string;
      payTo: string;
      required: string[];
      facts: string[];
      issuer: number | null;
      validTo: string | null;
      checks: Check[];
      reason: string;
    }
  | { type: "offer"; endpoint: string; amount: string; asset: string; price: string; payTo: string; network: string }
  /** The offer passed every rule (payTo is the on-chain agentWallet, network, asset, budget); signing next. */
  | { type: "vetted"; endpoint: string; payTo: string; agentWallet: string }
  /** The buyer's key signed the sponsored transfer. It is not submitted by the buyer. */
  | { type: "signed"; payer: string }
  /** The seller requires a buyer identity proof (concordium-buyer-proof): ours is attached, or why not. */
  | { type: "buyer_proof"; required: boolean; facts: string[]; attached: boolean; account: string | null; reason: string | null }
  | { type: "question"; question: string }
  | { type: "refused"; reason: string }
  | { type: "http_error"; status: number; error: string }
  | {
      type: "answer";
      endpoint: string;
      status: string;
      answer: string | null;
      reason: string | null;
      citations: CitedSource[];
      /** How many citations were checked; a free answer returns only this, not the quotes. */
      citationsCount: number;
      verification: Verification | null;
      billable: boolean;
      charge: { amount: string; asset: string } | null;
      billingReason: string;
      transaction: string | null;
      explorerUrl: string | null;
      balanceBefore: string | null;
      balanceAfter: string | null;
      auditId: string | null;
      auditUrl: string | null;
    }
  | { type: "audit"; auditUrl: string; check: OwnRecordCheck; ok: boolean; problems: string[] };

export type Emit = (event: PurchaseEvent) => void;

export type Candidate = { tokenAddress: string; agent: AgentRecord };

/**
 * A search by name finds every registered agent whose URI matches, and anyone with a Concordium identity can
 * register a look-alike with its own valid badge. The registry proves an agent is registered and badged, not that
 * it is the seller you meant. TRUSTED_SELLERS (comma-separated token addresses) keeps only the sellers you chose;
 * AGENT_TOKEN_ADDRESS pins exactly one.
 */
export function allowedTokens(tokens: string[], env: NodeJS.ProcessEnv): string[] {
  const list = (env.TRUSTED_SELLERS ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  return list.length ? tokens.filter((t) => list.includes(t)) : tokens;
}

/**
 * The token addresses to consider, shared by every buyer (demo, /try, mcp-ask, a2a-ask): AGENT_TOKEN_ADDRESS alone
 * when it is set, otherwise a registry search by name (AGENT_QUERY) narrowed by TRUSTED_SELLERS.
 */
export async function sellerTokens(
  env: NodeJS.ProcessEnv,
  deps: { searchAgents: typeof searchAgents; tokenAddressOf: typeof tokenAddressOf } = { searchAgents, tokenAddressOf },
): Promise<{ given: boolean; query: string; found: number; tokens: string[] }> {
  const given = env.AGENT_TOKEN_ADDRESS?.trim();
  const query = env.AGENT_QUERY || "verifiedanswers";
  if (given) return { given: true, query, found: 1, tokens: [given] };
  const agents = await deps.searchAgents(query);
  const found: string[] = [];
  for (const a of agents) found.push(await deps.tokenAddressOf(a));
  return { given: false, query, found: found.length, tokens: allowedTokens(found, env) };
}

/** Candidate sellers from the registry alone: nothing is fetched from the seller yet. */
export async function discover(env: NodeJS.ProcessEnv, emit: Emit): Promise<{ given: boolean; candidates: Candidate[] }> {
  const { given, query, tokens } = await sellerTokens(env);
  if (!given) emit({ type: "search", query, matches: tokens.length });
  const candidates: Candidate[] = [];
  for (const tokenAddress of tokens) {
    const agent = await lookupAgent(tokenAddress);
    emit({ type: "candidate", agentId: String(agent.token_id), tokenAddress, agentUri: agent.agent_uri });
    candidates.push({ tokenAddress, agent });
  }
  if (!candidates.length) throw new Error("No VerifiedAnswers agent found in the registry.");
  return { given: Boolean(given), candidates };
}

/**
 * wake(url): call /health on the gateway, engine and facilitator behind `url` and wait until all three answer
 * (up to `warmupMs`). Free Render services sleep after 15 minutes and take ~50 s to wake, longer than is safe
 * inside an x402 payment's validity window, so this runs before the 402 is requested or anything signed.
 * Services already awake are not called again. warmupMs 0 turns it off.
 */
export function makeWaker(warmupMs: number, emit: Emit, env: NodeJS.ProcessEnv = process.env) {
  const awake = new Set<string>();
  return async (url: string) => {
    if (warmupMs === 0) return;
    const { services, missing } = servicesToWake(url, env);
    const todo = services.filter((s) => !awake.has(s.url));
    if (!todo.length) return;
    if (missing.length) emit({ type: "wake_missing", url, missing });
    emit({ type: "wake_start", services: todo.map((s) => s.name), seconds: warmupMs / 1000 });
    await wakeServices(todo, {
      timeoutMs: warmupMs,
      onReady: (s, ms) => emit({ type: "wake_ready", service: s.name, url: s.url, seconds: Number((ms / 1000).toFixed(1)) }),
    });
    for (const s of todo) awake.add(s.url);
  };
}

const BADGE_CHECK = "Concordium badge checker says badge_valid";

/** The trust report of a seller as an event. */
export function trustEvent(seller: RegisteredSeller): Extract<PurchaseEvent, { type: "trust" }> {
  const { tokenAddress, agent, report } = seller;
  return {
    type: "trust",
    agentId: String(agent.token_id),
    tokenAddress,
    ok: report.ok,
    checks: report.checks,
    cardSha256: report.cardSha256 ?? null,
    onChainHash: agent.metadata_hash_hex,
    badgeValid: report.checks.some((c) => c.name === BADGE_CHECK && c.ok),
    badgeUrl: `https://agent-registry-mcp.concordium.com/v1/check-badge/${tokenAddress}?network=testnet`,
    endpoint: report.endpoint,
    agentWallet: report.agentWallet,
  };
}

/** The first candidate that passes every trust check (or the one named in AGENT_TOKEN_ADDRESS). */
export async function trustSeller(given: boolean, candidates: Candidate[], wake: (url: string) => Promise<void>, emit: Emit): Promise<RegisteredSeller> {
  let wakeError: unknown = null;
  for (const { tokenAddress, agent } of candidates) {
    try {
      if (agent.agent_uri) await wake(agent.agent_uri); // a no-op for services already awake
    } catch (error) {
      if (given) throw error;
      wakeError = error;
      emit({ type: "skip", agentId: String(agent.token_id), reason: "wake" });
      continue;
    }
    const { report } = await verifyAgent(tokenAddress, fetch, agent);
    if (report.ok || given) return { tokenAddress, agent, report };
    emit({ type: "skip", agentId: String(agent.token_id), reason: "trust" });
  }
  throw wakeError ?? new Error("No trustworthy VerifiedAnswers agent found in the registry.");
}

export function sellerIdentityEvent(identity: SellerIdentity, payTo: string): Extract<PurchaseEvent, { type: "seller_identity" }> {
  const { ok, proofUrl, required, facts, issuer, validTo, checks, reason } = identity;
  return { type: "seller_identity", ok, proofUrl, payTo, required, facts, issuer, validTo, checks, reason };
}

/**
 * Check the trusted seller's zero-knowledge identity proof before asking anything (the same check, cached, runs
 * again inside the payment, before signing). Throws when it does not pass: the buyer pays nothing.
 */
export async function checkSellerIdentity(seller: RegisteredSeller, check: SellerIdentityCheck, network: string, emit: Emit): Promise<SellerIdentity> {
  const endpoint = seller.report.endpoint!;
  const payTo = seller.report.agentWallet!;
  const identity = await check(endpoint, payTo, network);
  emit(sellerIdentityEvent(identity, payTo));
  if (!identity.ok) throw new Error(`Refusing to pay agent ${seller.agent.token_id}: ${sellerIdentityRefusal(identity)}`);
  return identity;
}

/** The pay hooks that report the offer, the passed vetting, and the signature, as events. */
export function payEvents(emit: Emit) {
  return {
    onOffer: (offer: Offer, endpoint: string) =>
      emit({ type: "offer", endpoint, amount: offer.amount, asset: offer.asset, price: offerPrice(offer), payTo: offer.payTo, network: offer.network }),
    onVetted: (offer: Offer, endpoint: string, seller: RegisteredSeller) =>
      emit({ type: "vetted", endpoint, payTo: offer.payTo, agentWallet: seller.report.agentWallet ?? "" }),
    onBuyerProof: (use: BuyerProofUse) => emit({ type: "buyer_proof", ...use }),
  };
}

/** A signer that reports each signature it makes. */
export function reportingSigner(signer: AccountSigner, payer: string, emit: Emit): AccountSigner {
  return {
    sign: async (digest) => {
      const signature = await signer.sign(digest);
      emit({ type: "signed", payer });
      return signature;
    },
    getSignatureCount: () => signer.getSignatureCount(),
  };
}

export interface AskDeps {
  pay: (endpoint: string, init?: RequestInit) => Promise<Response>;
  balance: (address: string) => Promise<bigint | null>;
  address: string;
  network: string;
  endpoint: string;
}

export interface AskOutcome {
  /** microCCD charged for this answer (0 when free or not delivered). */
  paid: bigint;
  status: string | null;
  transaction: string | null;
  auditId: string | null;
}

/** The PaymentRequired in a 402's PAYMENT-REQUIRED header, or null. */
export function paymentRequiredOf(res: Response): PaymentRequired | null {
  const header = res.headers.get("payment-required");
  if (!header) return null;
  try {
    return decodePaymentRequiredHeader(header);
  } catch {
    return null;
  }
}

/** Ask one question, paying over x402 only if the seller settles (verified answers only). */
export async function askOne(question: string, deps: AskDeps, emit: Emit): Promise<AskOutcome> {
  const none: AskOutcome = { paid: 0n, status: null, transaction: null, auditId: null };
  emit({ type: "question", question });
  const before = await deps.balance(deps.address);
  let res: Response;
  try {
    res = await deps.pay(deps.endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
  } catch (error) {
    if (!(error instanceof PaymentRefused)) throw error;
    emit({ type: "refused", reason: error.message });
    return none;
  }
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    // A paid request refused with 402 (e.g. buyer_proof_required) says why in the PAYMENT-REQUIRED header.
    const required = res.status === 402 ? paymentRequiredOf(res) : null;
    emit({ type: "http_error", status: res.status, error: required?.error || body.error || JSON.stringify(body) });
    return none;
  }
  const header = res.headers.get("payment-response");
  const receipt = header ? decodePaymentResponseHeader(header) : null;
  const transaction = receipt?.transaction || null;
  const after = await deps.balance(deps.address);
  emit({
    type: "answer",
    endpoint: deps.endpoint,
    status: String(body.status ?? ""),
    answer: body.answer ?? null,
    reason: body.reason ?? null,
    citations: Array.isArray(body.citations) ? body.citations : [],
    citationsCount: Number.isInteger(body.citations_count) ? body.citations_count : Array.isArray(body.citations) ? body.citations.length : 0,
    verification: body.verification ?? null,
    billable: body.billable === true,
    charge: body.charge ?? null,
    billingReason: String(body.billing_reason ?? ""),
    transaction,
    explorerUrl: transaction ? getExplorerTxUrl(deps.network as `${string}:${string}`, transaction) ?? null : null,
    balanceBefore: before === null ? null : before.toString(),
    balanceAfter: after === null ? null : after.toString(),
    auditId: body.audit_id ?? null,
    auditUrl: body.audit_url ?? null,
  });

  // Private by default: the receipt_token opens our own record, which we check (hash, commitment, transaction).
  if (body.audit_url) {
    const own = await fetchOwnRecord(body.audit_url, body.receipt_token);
    if (own) {
      const { ok, problems } = ownRecordVerdict(own, { transaction: transaction ?? "", question });
      emit({ type: "audit", auditUrl: body.audit_url, check: own, ok, problems });
    }
  }
  return { paid: transaction ? BigInt(body.charge?.amount ?? 0) : 0n, status: body.status ?? null, transaction, auditId: body.audit_id ?? null };
}
