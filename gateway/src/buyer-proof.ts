/**
 * Buyer identity proofs (x402 issue #4182, extension "concordium-buyer-proof"), behind REQUIRE_BUYER_PROOF.
 *
 * 1. The 402 (HTTP) and the MCP PaymentRequired declare the requirement in PaymentRequired.extensions:
 *    the facts, the binding (the buyer's own account), the network, the identity providers and the verifier.
 * 2. The buyer echoes the declaration in PaymentPayload.extensions["concordium-buyer-proof"] and adds `proof`:
 *    its proof file from /prove, bound to sha256("concordium-x402-buyer-proof:v1|<network>|<account>").
 * 3. An onBeforeVerify hook on the resource server checks it BEFORE the facilitator's /verify, so a refused buyer's
 *    payment is never verified or settled: no proof is buyer_proof_required, a proof that fails any check
 *    (binding, issuer, facts, Concordium's verifier, credential of the paying account) is buyer_proof_invalid.
 *    Every request is checked; nothing is cached.
 * 4. The audit record says only "verified", "missing" or "invalid": no attribute, credential id or issuer.
 */
import { randomUUID, createHash } from "node:crypto";
import type { VerifyContext } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import type { AuditRecord, AuditStore, BuyerProofOutcome } from "./audit.js";
import { auditBase, emptyResult, payerOf, paymentFields, QUESTION_MAX, type Transport } from "./ask.js";
import type { Config } from "./config.js";
import { BUYER_PROOF_EXTENSION, BUYER_PROOF_TYPE, DEFAULT_SANCTIONED, type ProofFile, TESTNET_ISSUERS, verifierCache, verifyProof } from "./identity.js";

export const BUYER_PROOF_REQUIRED = "buyer_proof_required";
export const BUYER_PROOF_INVALID = "buyer_proof_invalid";

/** What the 402 declares under PaymentRequired.extensions["concordium-buyer-proof"]. */
export function buyerProofDeclaration(config: Config) {
  return {
    info: {
      version: 1,
      required: true,
      type: BUYER_PROOF_TYPE,
      facts: config.proofFacts,
      ...(config.proofFacts.includes("not-sanctioned") ? { sanctioned_countries: config.sanctionedCountries ?? DEFAULT_SANCTIONED } : {}),
      binding: "account",
      challenge: `sha256("concordium-x402-buyer-proof:v1|${config.network}|<account>")`,
      network: config.network,
      issuers: TESTNET_ISSUERS,
      verifier: config.verifierUrl,
      prove: `${config.publicUrl}/prove`,
    },
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["proof"],
      properties: {
        proof: {
          type: "object",
          description: "The buyer's proof file from /prove: a Concordium verifiable presentation bound to the paying account.",
          required: ["type", "network", "account", "presentation"],
          properties: {
            type: { const: BUYER_PROOF_TYPE },
            network: { const: config.network },
            account: { type: "string" },
            presentation: { type: "object" },
          },
        },
      },
    },
  };
}

/** The route's extensions: the declaration when buyer proofs are required, nothing otherwise. */
export function buyerProofExtensions(config: Config): Record<string, unknown> | undefined {
  return config.requireBuyerProof ? { [BUYER_PROOF_EXTENSION]: buyerProofDeclaration(config) } : undefined;
}

/** The proof file the buyer attached, if any. */
export function attachedProof(payload: PaymentPayload | null | undefined): ProofFile | null {
  const ext = payload?.extensions?.[BUYER_PROOF_EXTENSION] as { proof?: unknown } | undefined;
  const proof = ext?.proof;
  return proof && typeof proof === "object" && !Array.isArray(proof) ? (proof as ProofFile) : null;
}

/** Identifies one payment: the hook and the handler see different copies of the payload. */
const paymentKey = (payload: PaymentPayload) => createHash("sha256").update(JSON.stringify(payload.payload ?? null)).digest("hex");

export interface GateDeps {
  config: Config;
  audit: AuditStore;
  verifierFetch?: typeof fetch;
  now?: () => Date;
}

/** What onBeforeVerify gives the hook (the payload as the server decoded it). */
type HookContext = { paymentPayload: PaymentPayload; transportContext?: unknown };
type Abort = { abort: true; reason: string; message: string };

/** The question of a refused request, for its audit record: from the HTTP body or the MCP tool arguments. */
function requestOf(transport: Transport, transportContext: unknown): { question: string; documentIds: number[] | null } {
  const t = transportContext as { request?: { adapter?: { getBody?: () => unknown } }; arguments?: unknown } | undefined;
  const body = (transport === "http" ? t?.request?.adapter?.getBody?.() : t?.arguments) as Record<string, unknown> | undefined;
  const question = typeof body?.question === "string" ? body.question.trim().slice(0, QUESTION_MAX) : "";
  const documentIds = Array.isArray(body?.document_ids) ? body.document_ids.filter(Number.isInteger) : null;
  return { question, documentIds };
}

/**
 * The buyer-proof gate. `hook(transport)` is an onBeforeVerify hook; `take(payload)` tells the paid handler that
 * this payment's proof was verified (once), so its audit record can say so.
 */
export function buyerProofGate({ config, audit, verifierFetch = fetch, now = () => new Date() }: GateDeps) {
  const verified = new Map<string, number>();
  const TTL_MS = 10 * 60 * 1000;
  // The buyer presents the same proof file on every call: Concordium's hosted verifier is asked once per proof and
  // its acceptance reused for VERIFIER_CACHE_SECONDS. The binding, facts-as-of-today and account checks still run per call.
  const cache = verifierCache((config.verifierCacheSeconds ?? 600) * 1000, () => now().getTime());

  async function refuse(transport: Transport, ctx: HookContext, outcome: Exclude<BuyerProofOutcome, "verified">, detail: string): Promise<Abort> {
    const reason = outcome === "missing" ? BUYER_PROOF_REQUIRED : BUYER_PROOF_INVALID;
    const { question, documentIds } = requestOf(transport, ctx.transportContext);
    const record: AuditRecord = {
      ...auditBase(config, { id: randomUUID(), question, documentIds, transport }),
      finished_at: new Date().toISOString(),
      result: emptyResult(reason, detail),
      buyer_proof: outcome,
      payment: { ...paymentFields(config, ctx.paymentPayload), settlement_status: "not_attempted", transaction: null, error: reason },
    };
    await audit.append(record).catch((e) => console.error("[audit] buyer proof refusal:", e));
    return { abort: true, reason, message: `${reason}: ${detail}. You have not been charged; make a buyer proof on ${config.publicUrl}/prove.` };
  }

  const hook = (transport: Transport) => async (verifyCtx: VerifyContext): Promise<Abort | void> => {
    if (!config.requireBuyerProof) return;
    const ctx = verifyCtx as unknown as HookContext;
    const payer = payerOf(ctx.paymentPayload);
    const proof = attachedProof(ctx.paymentPayload);
    if (!proof) return refuse(transport, ctx, "missing", `this gateway requires a zero-knowledge identity proof (${config.proofFacts.join(", ")}) in the ${BUYER_PROOF_EXTENSION} extension`);
    if (!payer) return refuse(transport, ctx, "invalid", "the payment names no paying account");
    const r = await verifyProof(proof, {
      role: "buyer", network: config.network, account: payer, facts: config.proofFacts, today: now(), verifierUrl: config.verifierUrl, fetchImpl: verifierFetch, cache, sanctioned: config.sanctionedCountries,
    });
    if (!r.ok) return refuse(transport, ctx, "invalid", r.reason);
    const t = Date.now();
    for (const [k, at] of verified) if (t - at > TTL_MS) verified.delete(k);
    verified.set(paymentKey(ctx.paymentPayload), t);
  };

  /** True once for a payment whose proof the hook verified. */
  const take = (payload: PaymentPayload | null | undefined): boolean => {
    if (!payload) return false;
    const k = paymentKey(payload);
    const ok = verified.has(k);
    verified.delete(k);
    return ok;
  };

  return { hook, take };
}
