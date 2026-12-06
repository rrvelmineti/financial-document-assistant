/**
 * VerifiedAnswers gateway: sells verified answers over x402 on Concordium.
 *
 *   POST /ask    paid route. The x402 middleware verifies the buyer's signed (unsubmitted) payment,
 *                the engine answers, and the payment is settled only if the answer is billable.
 *                Free outcomes skip settlement, so the buyer's transaction is never submitted.
 *   GET  /.well-known/agent-card.json   the Agent Card, served byte for byte (its hash is on chain).
 *   GET  /audit/:id, /audit/head, /audit?after=&limit=   the hash-chained audit log.
 *   GET  /dashboard   a plain HTML page: the agent, its live badge status, its price and the latest audit records.
 */
import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, SettleResponse } from "@x402/core/types";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { getExplorerTxUrl } from "@x402/concordium";
import { type AuditRecord, type AuditStore, type SettlementStatus, sha256Hex } from "./audit.js";
import { billingReason, type EngineResult, isBillable } from "./billing.js";
import type { Config } from "./config.js";
import { badgeChecker, DASHBOARD_RECORDS, renderDashboard } from "./dashboard.js";

export const AUDIT_ID_HEADER = "x-va-audit-id";
export const BILLABLE_HEADER = "x-va-billable";
const PENDING_TTL_MS = 10 * 60 * 1000;

export interface AppDeps {
  config: Config;
  facilitator: FacilitatorClient;
  audit: AuditStore;
  engineFetch?: typeof fetch;
  agentCard?: Buffer | null;
  /** Fetch for Concordium's public badge check on the dashboard. */
  badgeFetch?: typeof fetch;
}

/** Everything known about a request when the handler finishes, waiting for the settlement outcome. */
type Draft = Omit<AuditRecord, "finished_at" | "payment"> & { payment: Omit<AuditRecord["payment"], "settlement_status" | "transaction" | "error"> };

function payerFromHeader(header: string | undefined): { payload: PaymentPayload | null; payer: string | null } {
  if (!header) return { payload: null, payer: null };
  try {
    const payload = decodePaymentSignatureHeader(header) as PaymentPayload;
    const p = payload.payload as Record<string, any>;
    const payer = p?.sender ?? p?.signedTransaction?.header?.sender ?? null;
    return { payload, payer: typeof payer === "string" ? payer : null };
  } catch {
    return { payload: null, payer: null };
  }
}

export function createApp({ config, facilitator, audit, engineFetch = fetch, agentCard = null, badgeFetch = fetch }: AppDeps) {
  const pending = new Map<string, { draft: Draft; timer: NodeJS.Timeout }>();

  async function finalize(id: string, status: SettlementStatus, settle?: Partial<SettleResponse>, error?: string) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    const { draft } = entry;
    const record: AuditRecord = {
      ...draft,
      finished_at: new Date().toISOString(),
      payment: {
        ...draft.payment,
        payer: settle?.payer || draft.payment.payer,
        settlement_status: status,
        transaction: settle?.transaction || null,
        error: error ?? null,
      },
    };
    try {
      await audit.append(record);
    } catch (e) {
      console.error(`[audit] could not write record ${id}:`, e);
    }
  }

  const auditIdOf = (ctx: { transportContext?: unknown }) =>
    (ctx.transportContext as { responseHeaders?: Record<string, string> } | undefined)?.responseHeaders?.[AUDIT_ID_HEADER];

  const server = new x402ResourceServer(facilitator)
    .register(config.network as `${string}:${string}`, new ExactConcordiumScheme())
    // Charge only for verified answers: for anything else, settlement is skipped, the buyer's signed
    // transaction is never submitted, and the response is still delivered.
    .onBeforeSettle(async (ctx) => {
      const headers = (ctx.transportContext as { responseHeaders?: Record<string, string> } | undefined)?.responseHeaders;
      if (headers?.[BILLABLE_HEADER] === "true") return;
      return { skip: true, result: { success: true, transaction: "", network: ctx.requirements.network, extra: { charged: false } } };
    })
    .onAfterSettle(async (ctx) => {
      const id = auditIdOf(ctx);
      if (!id) return;
      const charged = Boolean(ctx.result.transaction);
      await finalize(id, charged ? "settled" : "not_charged", ctx.result as SettleResponse);
    })
    .onSettleFailure(async (ctx) => {
      const id = auditIdOf(ctx);
      if (id) await finalize(id, "settle_failed", undefined, ctx.error.message);
    });

  const price = { amount: config.priceAmount, asset: config.priceAsset };
  const routes = {
    "POST /ask": {
      accepts: [{ scheme: "exact", network: config.network as `${string}:${string}`, payTo: config.sellerAddress, price, maxTimeoutSeconds: config.maxTimeoutSeconds }],
      description: "Answer a question about public US financial reports (FDIC, SEC, Treasury). Charged only when every quote and figure is verified against the source; withheld and not-found answers are free.",
      mimeType: "application/json",
    },
  };

  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, network: config.network, price, pay_to: config.sellerAddress });
  });

  app.get("/", (_req, res) => {
    res.json({
      name: "VerifiedAnswers",
      description: routes["POST /ask"].description,
      paid_endpoint: `${config.publicUrl}/ask`,
      agent_card: `${config.publicUrl}/.well-known/agent-card.json`,
      network: config.network,
      price,
      billing_policy: "pay-on-verify",
      agent_token_address: config.agentTokenAddress || null,
      audit_head: `${config.publicUrl}/audit/head`,
      dashboard: `${config.publicUrl}/dashboard`,
    });
  });

  const badge = badgeChecker({ tokenAddress: config.agentTokenAddress, network: config.network, base: config.badgeCheckUrl, fetchImpl: badgeFetch });
  app.get("/dashboard", async (_req, res) => {
    const [status, records, head] = await Promise.all([badge(), audit.latest(DASHBOARD_RECORDS), audit.head()]);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(
      renderDashboard({
        publicUrl: config.publicUrl, network: config.network, agentId: config.agentId, tokenAddress: config.agentTokenAddress,
        sellerAddress: config.sellerAddress, price, badge: status, records, head,
      }),
    );
  });

  const sendCard = (_req: Request, res: Response) => {
    if (!agentCard) return void res.status(404).json({ error: "The agent card has not been generated yet." });
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "public, max-age=60");
    res.end(agentCard); // raw bytes: the on-chain metadata_hash is the SHA-256 of exactly these bytes
  };
  // The spec behind the card's pay-on-verify extension URI.
  app.get("/extensions/pay-on-verify/v1", (_req, res) => {
    res.json({
      uri: `${config.publicUrl}/extensions/pay-on-verify/v1`,
      title: "Pay on verify (x402)",
      summary:
        "The buyer signs an x402 payment up front. The seller verifies it, produces the answer, and settles the payment only if the answer " +
        "passed verification. Otherwise settlement is skipped: the signed transaction is never submitted, expires unused, and the buyer pays nothing.",
      billable: "status == 'answered' and every citation verified (quote found verbatim in the cited passage; every figure in the answer present in the cited text)",
      free: ["unverified (answer withheld)", "not_found", "no_ai", "error", "engine unavailable"],
      response_fields: { billable: "boolean", charge: "{amount, asset}", billing_reason: "string", audit_id: "uuid" },
      receipt: "PAYMENT-RESPONSE header: transaction hash when charged, empty transaction when not charged",
      audit: { head: `${config.publicUrl}/audit/head`, record: `${config.publicUrl}/audit/{audit_id}`, chain: "record_hash = sha256(prev_hash + canonical_json(record))" },
    });
  });
  app.get("/.well-known/agent-card.json", sendCard);
  app.get("/agent-card.json", sendCard);

  app.get("/audit/head", async (_req, res) => {
    res.json((await audit.head()) ?? { seq: 0, record_hash: null });
  });
  app.get("/audit", async (req, res) => {
    const after = Math.max(0, Number(req.query.after) || 0);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rows = await audit.list(after, limit);
    res.json(rows.map(({ seq, id, record_json, prev_hash, record_hash }) => ({ seq, id, record_json, prev_hash, record_hash })));
  });
  app.get("/audit/:id", async (req, res) => {
    const row = await audit.get(req.params.id);
    if (!row) return void res.status(404).json({ error: "No such audit record." });
    res.json(row);
  });

  app.use(paymentMiddleware(routes, server));

  app.post("/ask", async (req, res) => {
    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    const documentIds = Array.isArray(req.body?.document_ids) ? req.body.document_ids.filter(Number.isInteger) : null;
    if (question.length < 3 || question.length > 1000) {
      return void res.status(400).json({ error: "question must be 3 to 1000 characters." }); // >= 400: not settled
    }
    const id = randomUUID();
    const startedAt = new Date().toISOString();
    const { payload, payer } = payerFromHeader(req.header("payment-signature") ?? req.header("x-payment"));
    const accepted = payload?.accepted;
    const base = {
      v: 1 as const,
      id,
      started_at: startedAt,
      agent: {
        name: "VerifiedAnswers",
        network: config.network,
        token_address: config.agentTokenAddress || null,
        agent_id: config.agentId || null,
        endpoint: `${config.publicUrl}/ask`,
      },
      request: { question, question_sha256: sha256Hex(question), document_ids: documentIds },
    };
    const payment = {
      scheme: accepted?.scheme ?? "exact",
      network: accepted?.network ?? config.network,
      asset: accepted?.asset ?? config.priceAsset,
      amount: accepted?.amount ?? config.priceAmount,
      pay_to: accepted?.payTo ?? config.sellerAddress,
      payer,
    };

    let result: EngineResult;
    try {
      const r = await engineFetch(`${config.engineUrl}/api/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.internalApiKey ? { "x-internal-key": config.internalApiKey } : {}) },
        body: JSON.stringify({ question, document_ids: documentIds }),
        signal: AbortSignal.timeout(config.engineTimeoutMs), // a sleeping free-plan engine takes ~50 s to wake
      });
      if (!r.ok) throw new Error(`engine answered HTTP ${r.status}`);
      result = (await r.json()) as EngineResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await audit.append({
        ...base,
        finished_at: new Date().toISOString(),
        result: emptyResult("engine_error", message),
        payment: { ...payment, settlement_status: "not_attempted", transaction: null, error: null },
      }).catch((e) => console.error("[audit]", e));
      return void res.status(502).json({ error: "The answering engine is unavailable. You have not been charged.", audit_id: id });
    }

    const billable = isBillable(result);
    const reason = billingReason(result);
    const draft: Draft = {
      ...base,
      result: {
        status: result.status,
        billable,
        billing_reason: reason,
        answer: result.answer ?? null,
        answer_sha256: result.answer ? sha256Hex(result.answer) : null,
        reason: result.reason ?? null,
        citations: (result.citations ?? []).map((c) => ({
          document_id: c.document_id, document_sha256: c.document_sha256 ?? null, filename: c.filename, page: c.page, quote: c.quote,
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
      },
      payment,
    };
    // If no settle hook fires (e.g. the connection drops mid-settlement), still keep a record.
    const timer = setTimeout(() => void finalize(id, "unknown"), PENDING_TTL_MS);
    timer.unref();
    pending.set(id, { draft, timer });

    res.setHeader(AUDIT_ID_HEADER, id);
    res.setHeader(BILLABLE_HEADER, String(billable));
    res.json({
      audit_id: id,
      audit_url: `${config.publicUrl}/audit/${id}`,
      billable,
      charge: billable ? price : { amount: "0", asset: config.priceAsset },
      billing_reason: reason,
      status: result.status,
      answer: result.answer ?? null,
      reason: result.reason ?? null,
      // Per citation: the document, the page, the exact quote and the official public source at that page.
      citations: (result.citations ?? []).map((c) => ({
        title: c.title ?? c.filename, filename: c.filename, page: c.page, quote: c.quote,
        source_url: c.source_url ?? null, document_sha256: c.document_sha256 ?? null,
      })),
      rejected_citations: result.rejected_citations ?? [],
      model: result.model ?? null,
      verifier_version: result.verifier_version ?? null,
      verification: result.verification ?? null,
    });
  });

  return app;
}

function emptyResult(status: string, reason: string): AuditRecord["result"] {
  return {
    status, billable: false, billing_reason: "No answer was produced, so nothing was charged.", answer: null, answer_sha256: null,
    reason, citations: [], rejected_citations: 0, documents_checked: [], passages_retrieved: [], model: null,
    verifier_version: null, engine_release: null, engine_question_id: null, engine_latency_ms: null, verification: null,
  };
}

export function explorerUrl(network: string, tx: string): string | undefined {
  return getExplorerTxUrl(network as `${string}:${string}`, tx);
}
