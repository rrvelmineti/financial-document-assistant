/**
 * VerifiedAnswers gateway: sells verified answers over x402 on Concordium.
 *
 *   POST /mcp    the same, as the paid MCP tool `ask_verified` (x402 MCP transport; see mcp.ts).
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
import type { SettleResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { getExplorerTxUrl } from "@x402/concordium";
import { type AuditRecord, type AuditStore, type SettlementStatus } from "./audit.js";
import { auditBase, callEngine, type Draft, emptyResult, parseAsk, payerFromHeader, paymentFields, publicBody, resultFields } from "./ask.js";
import type { EngineResult } from "./billing.js";
import type { Config } from "./config.js";
import { badgeChecker, DASHBOARD_RECORDS, renderDashboard } from "./dashboard.js";
import { MCP_PATH, MCP_TOOL, mcpRouter } from "./mcp.js";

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
      mcp_endpoint: `${config.publicUrl}${MCP_PATH}`,
      mcp_tool: MCP_TOOL,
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
      mcp: {
        endpoint: `${config.publicUrl}${MCP_PATH}`,
        tool: MCP_TOOL,
        transport: "x402 MCP transport: PaymentRequired in the tool result, payment in _meta['x402/payment'], receipt in _meta['x402/payment-response']",
        free: "free outcomes return isError: true with charge 0, so the payment is never settled",
      },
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

  // The MCP route takes its payment inside the tool call (x402 MCP transport), so it sits before the HTTP 402 middleware.
  app.use(mcpRouter({ config, facilitator, audit, engineFetch }));
  app.use(paymentMiddleware(routes, server));

  app.post("/ask", async (req, res) => {
    const parsed = parseAsk(req.body);
    if ("error" in parsed) return void res.status(400).json({ error: parsed.error }); // >= 400: not settled
    const { question, documentIds } = parsed;
    const id = randomUUID();
    const { payload } = payerFromHeader(req.header("payment-signature") ?? req.header("x-payment"));
    const base = auditBase(config, { id, question, documentIds, transport: "http" });
    const payment = paymentFields(config, payload);

    let result: EngineResult;
    try {
      result = await callEngine(config, engineFetch, question, documentIds);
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

    const draft: Draft = { ...base, result: resultFields(result), payment };
    // If no settle hook fires (e.g. the connection drops mid-settlement), still keep a record.
    const timer = setTimeout(() => void finalize(id, "unknown"), PENDING_TTL_MS);
    timer.unref();
    pending.set(id, { draft, timer });

    res.setHeader(AUDIT_ID_HEADER, id);
    res.setHeader(BILLABLE_HEADER, String(draft.result.billable));
    res.json(publicBody(config, id, result));
  });

  return app;
}

export function explorerUrl(network: string, tx: string): string | undefined {
  return getExplorerTxUrl(network as `${string}:${string}`, tx);
}
