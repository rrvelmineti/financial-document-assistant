/**
 * The parts of a paid question that POST /ask and the MCP tool `ask_verified` share: input checks, the engine
 * call, the audit record's fields and the buyer's response body. Keeping them in one place means both
 * transports apply the same pay-on-verify rule and write the same audit record.
 */
import type { PaymentPayload } from "@x402/core/types";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { type AuditRecord, sha256Hex } from "./audit.js";
import { billingReason, type EngineResult, FAULT_NOTICE, isBillable } from "./billing.js";
import type { Config } from "./config.js";

/** Everything known about a request when the answer is ready, waiting for the settlement outcome. */
export type Draft = Omit<AuditRecord, "finished_at" | "payment"> & {
  payment: Omit<AuditRecord["payment"], "settlement_status" | "transaction" | "error">;
};

export type Transport = "http" | "mcp" | "a2a";

export const QUESTION_MIN = 3;
export const QUESTION_MAX = 1000;

export function parseAsk(body: unknown): { question: string; documentIds: number[] | null; faultInjection: boolean } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const question = typeof b.question === "string" ? b.question.trim() : "";
  const documentIds = Array.isArray(b.document_ids) ? b.document_ids.filter(Number.isInteger) : null;
  if (question.length < QUESTION_MIN || question.length > QUESTION_MAX) return { error: `question must be ${QUESTION_MIN} to ${QUESTION_MAX} characters.` };
  return { question, documentIds, faultInjection: b.fault_injection === true };
}

/** The buyer's account, from a Concordium x402 payment payload. */
export function payerOf(payload: PaymentPayload | null | undefined): string | null {
  const p = payload?.payload as Record<string, any> | undefined;
  const payer = p?.sender ?? p?.signedTransaction?.header?.sender ?? null;
  return typeof payer === "string" ? payer : null;
}

export function payerFromHeader(header: string | undefined): { payload: PaymentPayload | null; payer: string | null } {
  if (!header) return { payload: null, payer: null };
  try {
    const payload = decodePaymentSignatureHeader(header) as PaymentPayload;
    return { payload, payer: payerOf(payload) };
  } catch {
    return { payload: null, payer: null };
  }
}

/** The request half of the audit record. MCP and A2A records name their transport; HTTP records stay as they were. */
export function auditBase(config: Config, opts: { id: string; question: string; documentIds: number[] | null; transport: Transport; taskId?: string }) {
  const endpoint = `${config.publicUrl}${opts.transport === "mcp" ? "/mcp" : opts.transport === "a2a" ? "/a2a" : "/ask"}`;
  return {
    v: 2 as const,
    id: opts.id,
    started_at: new Date().toISOString(),
    agent: {
      name: "VerifiedAnswers",
      network: config.network,
      token_address: config.agentTokenAddress || null,
      agent_id: config.agentId || null,
      endpoint,
    },
    request: {
      question: opts.question,
      question_sha256: sha256Hex(opts.question),
      document_ids: opts.documentIds,
      ...(opts.transport === "mcp" ? { transport: "mcp" as const, tool: "ask_verified" } : {}),
      ...(opts.transport === "a2a" ? { transport: "a2a" as const, method: "message/send", ...(opts.taskId ? { task_id: opts.taskId } : {}) } : {}),
    },
  };
}

/** The offer the buyer accepted, falling back to our own price where the payload does not say. */
export function paymentFields(config: Config, payload: PaymentPayload | null | undefined) {
  const accepted = payload?.accepted;
  return {
    scheme: accepted?.scheme ?? "exact",
    network: accepted?.network ?? config.network,
    asset: accepted?.asset ?? config.priceAsset,
    amount: accepted?.amount ?? config.priceAmount,
    pay_to: accepted?.payTo ?? config.sellerAddress,
    payer: payerOf(payload),
  };
}

/** Ask the engine. Throws on a network error, a timeout or a non-2xx answer. */
export async function callEngine(
  config: Config, engineFetch: typeof fetch, question: string, documentIds: number[] | null, opts: { faultInjection?: boolean } = {},
): Promise<EngineResult> {
  const r = await engineFetch(`${config.engineUrl}/api/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(config.internalApiKey ? { "x-internal-key": config.internalApiKey } : {}) },
    body: JSON.stringify({ question, document_ids: documentIds, ...(opts.faultInjection ? { fault_injection: true } : {}) }),
    signal: AbortSignal.timeout(config.engineTimeoutMs), // a sleeping free-plan engine takes ~50 s to wake
  });
  if (!r.ok) throw new Error(`engine answered HTTP ${r.status}`);
  return (await r.json()) as EngineResult;
}

/** The result half of the audit record. */
export function resultFields(result: EngineResult): AuditRecord["result"] {
  const billable = isBillable(result);
  return {
    status: result.status,
    billable,
    billing_reason: billingReason(result),
    // A free outcome keeps only hashes of the answer and quotes: the record is shown to the payer (and, for the
    // demo buyer, to anyone), so storing the text would hand out for free what a verified answer is charged for.
    answer: billable || result.status === "not_found" ? result.answer ?? null : null,
    answer_sha256: result.answer ? sha256Hex(result.answer) : null,
    reason: result.reason ?? null,
    citations: (result.citations ?? []).map((c) => ({
      document_id: c.document_id, document_sha256: c.document_sha256 ?? null, filename: c.filename, page: c.page,
      ...(billable ? { quote: c.quote } : { quote: null, quote_sha256: typeof c.quote === "string" ? sha256Hex(c.quote) : null }),
      title: c.title ?? c.filename, source_url: c.source_url ?? null,
    })),
    rejected_citations: result.rejected_citations?.length ?? 0,
    documents_checked: result.documents ?? [],
    passages_retrieved: (result.passages ?? []).map((p) => p.chunk_id),
    model: result.model ?? null,
    verifier_version: result.verifier_version ?? null,
    engine_release: result.release ?? null,
    engine_question_id: result.question_id ?? null,
    engine_latency_ms: result.latency_ms ?? null,
    verification: result.verification ?? null,
  };
}

export function emptyResult(status: string, reason: string): AuditRecord["result"] {
  return {
    status, billable: false, billing_reason: "No answer was produced, so nothing was charged.", answer: null, answer_sha256: null,
    reason, citations: [], rejected_citations: 0, documents_checked: [], passages_retrieved: [], model: null,
    verifier_version: null, engine_release: null, engine_question_id: null, engine_latency_ms: null, verification: null,
  };
}

/**
 * What the buyer receives, the same over HTTP and MCP. `receipt_token` opens the buyer's own audit record:
 * send it as the X-VA-Receipt header to `audit_url` (the public view shows only hashes and the verdict).
 */
export function publicBody(config: Config, id: string, result: EngineResult, receiptToken: string) {
  const billable = isBillable(result);
  return {
    audit_id: id,
    audit_url: `${config.publicUrl}/audit/${id}`,
    receipt_token: receiptToken,
    billable,
    charge: billable ? { amount: config.priceAmount, asset: config.priceAsset } : { amount: "0", asset: config.priceAsset },
    billing_reason: billingReason(result),
    status: result.status,
    // Free outcomes reveal no evidence: the quotes would contain the figure, so a buyer could steer an answer into
    // a free outcome ("...and give it doubled") and read the figure from the quote. Only the count is returned.
    answer: billable || result.status === "not_found" ? result.answer ?? null : null,
    reason: result.reason ?? null,
    // Per citation (verified answers only): the document, the page, the exact quote and the official source.
    citations: billable
      ? (result.citations ?? []).map((c) => ({
          title: c.title ?? c.filename, filename: c.filename, page: c.page, quote: c.quote,
          source_url: c.source_url ?? null, document_sha256: c.document_sha256 ?? null,
        }))
      : [],
    citations_count: result.citations?.length ?? 0,
    rejected_citations: result.rejected_citations ?? [],
    model: result.model ?? null,
    verifier_version: result.verifier_version ?? null,
    verification: result.verification ?? null,
    ...(result.fault_injection ? { fault_injection: { notice: FAULT_NOTICE, ...result.fault_injection } } : {}),
  };
}

/** The audit record's fault-injection entry, for a request that asked for the demo. */
export function faultFields(result: EngineResult | null): NonNullable<AuditRecord["fault_injection"]> {
  const f = result?.fault_injection;
  return { requested: true, applied: f?.applied ?? false, original: f?.original ?? null, injected: f?.injected ?? null, reason: f?.reason ?? null };
}
