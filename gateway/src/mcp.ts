/**
 * POST /mcp: VerifiedAnswers as a paid MCP tool, `ask_verified`, over Streamable HTTP (stateless, JSON responses).
 *
 * Same money rules as POST /ask, through the x402 MCP transport (@x402/mcp):
 *   1. A call without payment gets a PaymentRequired result: the exact scheme on Concordium, our price and payTo.
 *   2. The buyer signs a sponsored transfer and calls again with it in `_meta["x402/payment"]`.
 *   3. The payment is verified by the facilitator, then the engine answers and the verifier judges the answer.
 *   4. Only a billable answer (verified, no rejected citation) returns `isError: false`, which is what makes the
 *      payment wrapper settle. Every free outcome returns `isError: true` with the same body as POST /ask
 *      (charge 0), so the wrapper cancels: the signed transaction is never submitted.
 *   5. Every paid-for call writes one record to the same hash-chained audit log, with `request.transport: "mcp"`.
 *
 * This route has its own x402 resource server. The HTTP server's onBeforeSettle hook skips settlement unless a
 * response header says the answer is billable; MCP has no response headers, so sharing it would never charge.
 */
import { formatAmount } from "./dashboard.js";
import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createPaymentWrapper, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, x402ResourceServer } from "@x402/mcp";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, SettleResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { z } from "zod";
import type { AuditStore, SettlementStatus } from "./audit.js";
import { auditBase, callEngine, type Draft, emptyResult, parseAsk, paymentFields, publicBody, QUESTION_MAX, QUESTION_MIN, resultFields } from "./ask.js";
import type { Config } from "./config.js";
import { newReceipt } from "./privacy.js";
import { buyerProofExtensions, type buyerProofGate } from "./buyer-proof.js";

export const MCP_TOOL = "ask_verified";
export const MCP_PATH = "/mcp";

export const MCP_TOOL_DESCRIPTION =
  "Answer a question about public US federal financial reports (FDIC 2024 annual report financial section, SEC FY2025 " +
  "agency financial report, FY2025 Financial Report of the US Government). Each citation gives the document title, page, " +
  "exact quote and a link to the official PDF at that page. Paid over x402 on Concordium, and charged only when every " +
  "quote and figure is verified against the source; withheld and not-found answers are free (returned with isError " +
  "and charge 0, and the payment is never submitted).";

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

const asJson = (body: Record<string, unknown>, isError: boolean): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
  structuredContent: body,
  isError,
});

export interface McpDeps {
  config: Config;
  facilitator: FacilitatorClient;
  audit: AuditStore;
  engineFetch: typeof fetch;
  /** The buyer-proof gate shared with POST /ask (REQUIRE_BUYER_PROOF). */
  gate: ReturnType<typeof buyerProofGate>;
}

export function mcpRouter({ config, facilitator, audit, engineFetch, gate }: McpDeps): Router {
  const resourceServer = new x402ResourceServer(facilitator)
    .register(config.network as `${string}:${string}`, new ExactConcordiumScheme())
    .onBeforeVerify(gate.hook("mcp"));
  const description = MCP_TOOL_DESCRIPTION;

  // The offer needs the facilitator's supported kinds (the fee payer), so build it on first use and keep it.
  let wrapper: Promise<ReturnType<typeof createPaymentWrapper>> | null = null;
  const paidWrapper = () =>
    (wrapper ??= (async () => {
      await resourceServer.initialize();
      const accepts = await resourceServer.buildPaymentRequirements({
        scheme: "exact",
        network: config.network as `${string}:${string}`,
        payTo: config.sellerAddress,
        price: { amount: config.priceAmount, asset: config.priceAsset },
        maxTimeoutSeconds: config.maxTimeoutSeconds,
      });
      return createPaymentWrapper(resourceServer, {
        accepts,
        resource: { url: `${config.publicUrl}${MCP_PATH}`, description, mimeType: "application/json", serviceName: "VerifiedAnswers" },
        ...(buyerProofExtensions(config) ? { extensions: buyerProofExtensions(config) } : {}),
      });
    })().catch((error) => {
      wrapper = null; // try again on the next call
      throw error;
    }));

  async function askVerified(args: Record<string, unknown>, extra: unknown): Promise<ToolResult> {
    const paid = await paidWrapper();
    // What the paid handler learned, for the audit record written once the settlement outcome is known.
    const call: { draft?: Draft; receiptSha256?: string; auditDown?: boolean } = {};

    const handler = async (input: Record<string, unknown>, ctx: { meta?: Record<string, unknown> }): Promise<ToolResult> => {
      const parsed = parseAsk(input);
      if ("error" in parsed) return asJson({ error: parsed.error, charge: { amount: "0", asset: config.priceAsset } }, true);
      const { question, documentIds } = parsed;
      const id = randomUUID();
      const payload = ctx.meta?.[MCP_PAYMENT_META_KEY] as PaymentPayload | undefined;
      const base = { ...auditBase(config, { id, question, documentIds, transport: "mcp" }), ...(gate.take(payload) ? { buyer_proof: "verified" as const } : {}) };
      const payment = paymentFields(config, payload);
      const receipt = newReceipt();
      let result;
      try {
        result = await callEngine(config, engineFetch, question, documentIds);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await audit
          .append({
            ...base,
            finished_at: new Date().toISOString(),
            result: emptyResult("engine_error", message),
            payment: { ...payment, settlement_status: "not_attempted", transaction: null, error: null },
          }, { receiptSha256: receipt.sha256 })
          .catch((e) => console.error("[audit]", e));
        return asJson(
          {
            error: "The answering engine is unavailable. You have not been charged.", audit_id: id, receipt_token: receipt.token,
            charge: { amount: "0", asset: config.priceAsset },
          },
          true,
        );
      }
      call.draft = { ...base, result: resultFields(result), payment };
      call.receiptSha256 = receipt.sha256;
      const body = publicBody(config, id, result, receipt.token);
      if (body.billable) {
        // Charge only for an answer we can log: if the audit store does not answer now, the wrapper must not settle,
        // so the answer is withheld and returned as a free error, as on POST /ask.
        try {
          await audit.head();
        } catch (e) {
          console.error("[audit] store unavailable before settlement, not charging:", e);
          call.auditDown = true;
          call.receiptSha256 = undefined; // no receipt is handed out, so none is stored
          return asJson(
            {
              error: "The audit log is unavailable, so this answer is not charged or delivered.", audit_id: id,
              charge: { amount: "0", asset: config.priceAsset },
            },
            true,
          );
        }
      }
      // Pay on verify: only a billable answer lets the wrapper settle.
      return asJson(body, !body.billable);
    };

    const result = (await paid(handler as never)(args, extra)) as ToolResult;

    if (call.draft) {
      const draft = call.draft;
      const receipt = result._meta?.[MCP_PAYMENT_RESPONSE_META_KEY] as Partial<SettleResponse> | undefined;
      let status: SettlementStatus = "not_charged";
      let error: string | null = null;
      if (call.auditDown) {
        status = "settle_failed";
        error = "audit_unavailable";
      } else if (draft.result.billable) {
        if (receipt?.success && receipt.transaction) status = "settled";
        else {
          status = "settle_failed";
          // The wrapper answers a failed settlement with a fresh PaymentRequired whose `error` says why.
          const required = result.structuredContent as { error?: unknown } | undefined;
          error = receipt?.errorReason || receipt?.errorMessage || (typeof required?.error === "string" ? required.error : "") || "settlement failed";
        }
      }
      await audit
        .append({
          ...draft,
          finished_at: new Date().toISOString(),
          payment: {
            ...draft.payment,
            payer: receipt?.payer || draft.payment.payer,
            settlement_status: status,
            transaction: status === "settled" ? receipt!.transaction! : null,
            error,
          },
        }, { receiptSha256: call.receiptSha256 })
        .catch((e) => console.error(`[audit] could not write record ${draft.id}:`, e));
    }
    return result;
  }

  function newServer(): McpServer {
    const server = new McpServer(
      { name: "VerifiedAnswers", version: "1.0.0" },
      {
        instructions:
          "Call ask_verified with a question about the FDIC, SEC or US Government FY2025 financial reports. " +
          `It costs ${formatAmount(config.priceAmount, config.priceAsset)} over x402 on Concordium, charged only for verified answers.`,
      },
    );
    server.registerTool(
      MCP_TOOL,
      {
        title: "Verified financial answer",
        description,
        inputSchema: {
          question: z.string().min(QUESTION_MIN).max(QUESTION_MAX).describe("The question, 3 to 1000 characters."),
          document_ids: z.array(z.number().int()).optional().describe("Limit the search to these document ids."),
        },
      },
      askVerified as never,
    );
    return server;
  }

  const router = Router();
  router.post(MCP_PATH, async (req: Request, res: Response) => {
    // Stateless: a new server and transport per request, so concurrent calls never share state.
    const server = newServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("[mcp]", error);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const notAllowed = (_req: Request, res: Response) =>
    void res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: use POST (stateless Streamable HTTP)." }, id: null });
  router.get(MCP_PATH, notAllowed);
  router.delete(MCP_PATH, notAllowed);
  return router;
}
