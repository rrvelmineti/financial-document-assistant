/**
 * VerifiedAnswers gateway: sells verified answers over x402 on Concordium.
 *
 *   POST /mcp    the same, as the paid MCP tool `ask_verified` (x402 MCP transport; see mcp.ts).
 *   POST /ask    paid route. The x402 middleware verifies the buyer's signed (unsubmitted) payment,
 *                the engine answers, and the payment is settled only if the answer is billable.
 *                Free outcomes skip settlement, so the buyer's transaction is never submitted.
 *   GET  /.well-known/agent-card.json   the Agent Card, served byte for byte (its hash is on chain).
 *   GET  /.well-known/concordium-proof.json   the seller's zero-knowledge identity proof (made on /prove): buyers
 *                check it before they pay (bound to this origin and payTo; x402 issue #4182).
 *   GET  /audit/:id, /audit/head, /audit?after=&limit=   the hash-chained audit log, private by default: anyone
 *                sees hashes, verdict, charge and transaction; the payer opens its own record with its receipt
 *                (X-VA-Receipt), the operator every record with ADMIN_TOKEN, and the demo buyer's records are public.
 *   GET  /dashboard   a plain HTML page: the agent, its live badge status, its price and the latest audit records.
 *   GET  /try    the public "Try it" page: a server-side demo buyer (the buyer agent's own code) pays this gateway's
 *                public POST /ask while the page streams every step (POST /try/run, server-sent events). See try.ts.
 *   GET  /prove  make a Concordium zero-knowledge identity proof (seller or buyer) with the Concordium Wallet for Web,
 *                checked with Concordium's testnet verifier, offered for download. See prove.ts and identity.ts.
 */
import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { buyerProofExtensions, buyerProofGate } from "./buyer-proof.js";
import type { FacilitatorClient } from "@x402/core/server";
import type { SettleResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { getExplorerTxUrl } from "@x402/concordium";
import { type AuditRecord, type AuditStore, type SettlementStatus, withAppendRetries } from "./audit.js";
import { accessFrom, newReceipt, RECEIPT_HEADER, viewOf } from "./privacy.js";
import { auditBase, callEngine, type Draft, emptyResult, faultFields, parseAsk, payerFromHeader, paymentFields, publicBody, resultFields } from "./ask.js";
import { type EngineResult, guardFaultInjection } from "./billing.js";
import type { Config } from "./config.js";
import { badgeChecker, DASHBOARD_RECORDS, renderDashboard } from "./dashboard.js";
import { renderHome } from "./home.js";
import { renderRecordPage } from "./record-page.js";
import { A2A_PATH, a2aRouter } from "./a2a.js";
import { linkChecker } from "./evm-link.js";
import { MCP_PATH, MCP_TOOL, mcpRouter } from "./mcp.js";
import { SELLER_PROOF_PATH } from "./identity.js";
import { IDENTITY_EXTENSION_PATH, identityExtensionDoc } from "./identity-card.js";
import { type ProveDeps, proveRouter } from "./prove.js";
import { type TryDeps, tryRouter } from "./try.js";

export const AUDIT_ID_HEADER = "x-va-audit-id";
export const BILLABLE_HEADER = "x-va-billable";
const PENDING_TTL_MS = 10 * 60 * 1000;

export interface AppDeps {
  config: Config;
  facilitator: FacilitatorClient;
  audit: AuditStore;
  engineFetch?: typeof fetch;
  agentCard?: Buffer | null;
  /** The seller's identity proof file (made on /prove), served as is. */
  sellerProof?: Buffer | null;
  /** Fetch for Concordium's public badge check on the dashboard. */
  badgeFetch?: typeof fetch;
  /** The public "Try it" page (GET /try). Omitted: the page is shown as not enabled. */
  tryIt?: Omit<TryDeps, "config" | "audit">;
  /** The /prove page (fetch for Concordium's verifier, clock); tests inject fakes. */
  prove?: Omit<ProveDeps, "config">;
  /** Base delay between audit append retries (tests use 0). */
  auditRetryDelayMs?: number;
}

export function createApp({ config, facilitator, audit: store, engineFetch = fetch, agentCard = null, sellerProof = null, badgeFetch = fetch, tryIt = { tryConfig: null }, prove = {}, auditRetryDelayMs = 200 }: AppDeps) {
  // Every transport writes through this: appends are retried, and failures that remain are counted on /health.
  const audit = withAppendRetries(store, { delayMs: auditRetryDelayMs });
  const pending = new Map<string, { draft: Draft; receiptSha256: string; timer: NodeJS.Timeout }>();
  const accessOf = (req: Request) =>
    accessFrom({ authorization: req.header("authorization"), receipt: req.header(RECEIPT_HEADER) }, config);
  /** The list and the dashboard never take a receipt: a receipt opens only its own record, at /audit/:id. */
  const listAccessOf = (req: Request) => ({ ...accessOf(req), receiptSha256: null });

  async function finalize(id: string, status: SettlementStatus, settle?: Partial<SettleResponse>, error?: string) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    const { draft, receiptSha256 } = entry;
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
      await audit.append(record, { receiptSha256 });
    } catch (e) {
      console.error(`[audit] could not write record ${id}:`, e);
    }
  }

  const auditIdOf = (ctx: { transportContext?: unknown }) =>
    (ctx.transportContext as { responseHeaders?: Record<string, string> } | undefined)?.responseHeaders?.[AUDIT_ID_HEADER];

  // REQUIRE_BUYER_PROOF: the buyer's zero-knowledge identity proof is checked before the facilitator verifies anything.
  const gate = buyerProofGate({ config, audit, verifierFetch: prove?.verifierFetch, now: prove?.now });
  const server = new x402ResourceServer(facilitator)
    .register(config.network as `${string}:${string}`, new ExactConcordiumScheme())
    .onBeforeVerify(gate.hook("http"))
    // Charge only for verified answers: for anything else, settlement is skipped, the buyer's signed
    // transaction is never submitted, and the response is still delivered.
    .onBeforeSettle(async (ctx) => {
      const headers = (ctx.transportContext as { responseHeaders?: Record<string, string> } | undefined)?.responseHeaders;
      if (headers?.[BILLABLE_HEADER] === "true") {
        // Charge only for an answer we can log: if the audit store does not answer now, do not settle. The buyer
        // is not charged and x402 withholds the answer. x402 does not call onSettleFailure for an abort, so the record
        // is written here as settle_failed (the append is retried, and counted on /health if it still fails).
        try {
          await audit.head();
        } catch (e) {
          console.error("[audit] store unavailable before settlement, not charging:", e);
          const id = auditIdOf(ctx);
          if (id) await finalize(id, "settle_failed", undefined, "audit_unavailable");
          return { abort: true, reason: "audit_unavailable", message: "The audit log is unavailable, so this answer is not charged or delivered." };
        }
        return;
      }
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
      ...(buyerProofExtensions(config) ? { extensions: buyerProofExtensions(config) } : {}),
    },
  };

  const app = express();
  app.disable("x-powered-by");
  // Before the 16 kB JSON limit: POST /prove/check takes a proof file (its own 64 kB limit).
  app.use(proveRouter({ ...prove, config }));
  // Before the 16 kB JSON limit: A2A has its own parser so malformed JSON gets a JSON-RPC parse error.
  app.use(a2aRouter({ config, facilitator, audit, engineFetch, gate }));
  app.use(express.json({ limit: "16kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, network: config.network, price, pay_to: config.sellerAddress, audit_write_failures: audit.writeStats.failures });
  });

  app.get("/", (req, res) => {
    res.vary("Accept");
    // Browsers get a landing page; agents and scripts (anything not preferring text/html) get the JSON index.
    if (req.accepts(["application/json", "text/html"]) === "text/html") {
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      res.type("html").send(renderHome(config, { mcpPath: MCP_PATH, a2aPath: A2A_PATH, mcpTool: MCP_TOOL }));
      return;
    }
    res.json({
      name: "VerifiedAnswers",
      description: routes["POST /ask"].description,
      paid_endpoint: `${config.publicUrl}/ask`,
      mcp_endpoint: `${config.publicUrl}${MCP_PATH}`,
      mcp_tool: MCP_TOOL,
      a2a_endpoint: `${config.publicUrl}${A2A_PATH}`,
      agent_card: `${config.publicUrl}/.well-known/agent-card.json`,
      network: config.network,
      price,
      billing_policy: "pay-on-verify",
      agent_token_address: config.agentTokenAddress || null,
      audit_head: `${config.publicUrl}/audit/head`,
      dashboard: `${config.publicUrl}/dashboard`,
      try_it: `${config.publicUrl}/try`,
      prove: `${config.publicUrl}/prove`,
      seller_identity_proof: `${config.publicUrl}${SELLER_PROOF_PATH}`,
      identity_extension: `${config.publicUrl}${IDENTITY_EXTENSION_PATH}`,
    });
  });

  const badge = badgeChecker({ tokenAddress: config.agentTokenAddress, network: config.network, base: config.badgeCheckUrl, fetchImpl: badgeFetch });
  const evmLink = linkChecker({ agentId: config.agentId, seller: config.sellerAddress, fetchImpl: badgeFetch });
  app.get("/dashboard", async (req, res) => {
    const access = listAccessOf(req);
    const [status, rows, head, link] = await Promise.all([badge(), audit.latest(DASHBOARD_RECORDS), audit.head(), evmLink()]);
    const records = rows.map((row) => viewOf(row, access));
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(
      renderDashboard({
        publicUrl: config.publicUrl, network: config.network, agentId: config.agentId, tokenAddress: config.agentTokenAddress,
        sellerAddress: config.sellerAddress, registry: config.trustedRegistry, price, badge: status, link, records, head,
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
      response_fields: { billable: "boolean", charge: "{amount, asset}", billing_reason: "string", audit_id: "uuid", receipt_token: "string: opens your own audit record" },
      receipt: "PAYMENT-RESPONSE header: transaction hash when charged, empty transaction when not charged",
      mcp: {
        endpoint: `${config.publicUrl}${MCP_PATH}`,
        tool: MCP_TOOL,
        transport: "x402 MCP transport: PaymentRequired in the tool result, payment in _meta['x402/payment'], receipt in _meta['x402/payment-response']",
        free: "free outcomes return isError: true with charge 0, so the payment is never settled",
      },
      audit: {
        head: `${config.publicUrl}/audit/head`,
        record: `${config.publicUrl}/audit/{audit_id}`,
        chain: "record_hash = sha256(prev_hash + record_json); record_json is the public half of the record",
        privacy:
          "Public: sequence, time, verdict, billable, settlement status, transaction, record and previous hash, and private_commitment = " +
          "sha256(private_json), where private_json = canonical_json({salt, record}). The payer opens its own record by sending the " +
          "response's receipt_token as the X-VA-Receipt header to the record URL, and can check the commitment.",
      },
    });
  });
  // The spec behind the card's Concordium identity extension URI; make-card copies its card_extension.
  app.get(IDENTITY_EXTENSION_PATH, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(identityExtensionDoc(config));
  });
  app.get("/.well-known/agent-card.json", sendCard);
  app.get(SELLER_PROOF_PATH, (_req, res) => {
    if (!sellerProof) return void res.status(404).json({ error: "No seller identity proof yet: make one on /prove." });
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.end(sellerProof);
  });
  app.get("/agent-card.json", sendCard);

  // Which accounts anchor this audit chain on Concordium, so `npm run audit:verify` (or anyone) can find every
  // anchor on chain, not only the ones listed in the repository. Before /audit/:id, which would take "anchoring".
  app.get("/audit/anchoring", (_req, res) => {
    res.json({
      app: "verifiedanswers-audit",
      gateway: config.publicUrl,
      checkpoint: { account: config.sellerAddress, by: "the owner, with npm run audit:anchor", listed_in: "docs/evidence/audit-anchors.json" },
      periodic: config.anchor ? { account: config.anchor.address, interval_minutes: config.anchor.intervalMinutes } : null,
    });
  });

  app.get("/audit/head", async (_req, res) => {
    res.json((await audit.head()) ?? { seq: 0, record_hash: null });
  });
  app.get("/audit", async (req, res) => {
    const after = Math.max(0, Number(req.query.after) || 0);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const access = listAccessOf(req);
    res.setHeader("Cache-Control", "no-store");
    res.json((await audit.list(after, limit)).map((row) => viewOf(row, access)));
  });
  app.get("/audit/:id", async (req, res) => {
    res.vary("Accept");
    const row = await audit.get(req.params.id);
    if (!row) return void res.status(404).json({ error: "No such audit record." });
    res.setHeader("Cache-Control", "no-store");
    const view = viewOf(row, accessOf(req));
    // Browsers get a readable page; scripts and ?format=json get the JSON view (the same fields, the same access).
    if (req.query.format !== "json" && req.accepts(["application/json", "text/html"]) === "text/html") {
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      return void res.type("html").send(renderRecordPage(config, view));
    }
    res.json(view);
  });

  // The "Try it" page: a server-side demo buyer pays this gateway's public POST /ask (see try.ts).
  app.use(tryRouter({ ...tryIt, config, audit }));

  // The MCP route takes its payment inside the tool call (x402 MCP transport), so it sits before the HTTP 402 middleware.
  app.use(mcpRouter({ config, facilitator, audit, engineFetch, gate }));
  app.use(paymentMiddleware(routes, server));

  app.post("/ask", async (req, res) => {
    const parsed = parseAsk(req.body);
    if ("error" in parsed) return void res.status(400).json({ error: parsed.error }); // >= 400: not settled
    const { question, documentIds, faultInjection } = parsed;
    if (faultInjection && !config.demoFaultInjection) {
      // >= 400: not settled, so nothing is charged.
      return void res.status(400).json({ error: "Fault injection is a demo switch and is off on this gateway (DEMO_FAULT_INJECTION). You have not been charged." });
    }
    const id = randomUUID();
    const { payload } = payerFromHeader(req.header("payment-signature") ?? req.header("x-payment"));
    const base = {
      ...auditBase(config, { id, question, documentIds, transport: "http" }),
      ...(faultInjection ? { fault_injection: faultFields(null) } : {}),
      ...(gate.take(payload) ? { buyer_proof: "verified" as const } : {}),
    };
    const payment = paymentFields(config, payload);
    const receipt = newReceipt();

    let result: EngineResult;
    try {
      result = await callEngine(config, engineFetch, question, documentIds, { faultInjection });
      if (faultInjection) result = guardFaultInjection(result); // never billable, whatever the engine said
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await audit.append({
        ...base,
        finished_at: new Date().toISOString(),
        result: emptyResult("engine_error", message),
        payment: { ...payment, settlement_status: "not_attempted", transaction: null, error: null },
      }, { receiptSha256: receipt.sha256 }).catch((e) => console.error("[audit]", e));
      return void res
        .status(502)
        .json({ error: "The answering engine is unavailable. You have not been charged.", audit_id: id, receipt_token: receipt.token });
    }

    const draft: Draft = { ...base, ...(faultInjection ? { fault_injection: faultFields(result) } : {}), result: resultFields(result), payment };
    // If no settle hook fires (e.g. the connection drops mid-settlement), still keep a record.
    const timer = setTimeout(() => void finalize(id, "unknown"), PENDING_TTL_MS);
    timer.unref();
    pending.set(id, { draft, receiptSha256: receipt.sha256, timer });

    res.setHeader(AUDIT_ID_HEADER, id);
    res.setHeader(BILLABLE_HEADER, String(draft.result.billable));
    res.json(publicBody(config, id, result, receipt.token));
  });

  return app;
}

export function explorerUrl(network: string, tx: string): string | undefined {
  return getExplorerTxUrl(network as `${string}:${string}`, tx);
}
