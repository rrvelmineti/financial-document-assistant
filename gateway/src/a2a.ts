/**
 * POST /a2a: VerifiedAnswers as an A2A agent (protocol 0.3.0, JSON-RPC transport) with the a2a-x402 extension v0.2,
 * Standalone flow (https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2).
 *
 * Same money rules as POST /ask and the MCP tool:
 *   1. message/send with a question (no task yet) returns a Task in state `input-required` whose status message
 *      carries x402.payment.status "payment-required" and x402.payment.required: the exact scheme on Concordium, our
 *      price and payTo, and (REQUIRE_BUYER_PROOF) the concordium-buyer-proof declaration.
 *   2. The buyer signs a sponsored transfer and sends message/send again with the same taskId and metadata
 *      x402.payment.status "payment-submitted" + x402.payment.payload.
 *   3. The buyer-proof gate runs before the facilitator verifies anything; then the facilitator verifies, the engine
 *      answers and the verifier judges the answer.
 *   4. Only a billable answer (verified, no rejected citation) is settled: "payment-completed" with the receipt.
 *      Every free outcome ends "payment-verified" with a receipt {success: false, errorReason: "not_billable: ..."}
 *      and charge 0: the signed transaction is never submitted. The spec has no status for "verified, not charged";
 *      this is the closest truthful one.
 *   5. Every paid-for message writes one record to the same hash-chained audit log, with `request.transport: "a2a"`.
 *
 * Tasks live in memory (15 minutes, each paid once). A restart loses pending tasks: the buyer gets TaskNotFound and
 * starts again, and nothing was settled.
 */
import { randomUUID } from "node:crypto";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import type { AuditStore, SettlementStatus } from "./audit.js";
import { auditBase, callEngine, emptyResult, parseAsk, paymentFields, publicBody, resultFields } from "./ask.js";
import { buyerProofExtensions, type buyerProofGate } from "./buyer-proof.js";
import type { Config } from "./config.js";
import { newReceipt } from "./privacy.js";

export const A2A_PATH = "/a2a";
export const A2A_PROTOCOL_VERSION = "0.3.0";
/** a2a-x402 v0.2: "Implementations of this extension MUST use this URI for declaration and activation." */
export const X402_EXTENSION_URI = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
export const EXTENSIONS_HEADER = "X-A2A-Extensions";
export const TASK_TTL_MS = 15 * 60 * 1000;
const MAX_TASKS = 1000;

/** a2a-x402 metadata keys. */
export const X402 = {
  status: "x402.payment.status",
  required: "x402.payment.required",
  payload: "x402.payment.payload",
  receipts: "x402.payment.receipts",
  error: "x402.payment.error",
} as const;

/** JSON-RPC and A2A 0.3 error codes. */
export const RPC = {
  parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603,
  taskNotFound: -32001, taskNotCancelable: -32002, pushNotSupported: -32003, unsupported: -32004, extendedCardNotConfigured: -32007,
} as const;

type Part = { kind: "text"; text: string } | { kind: "data"; data: Record<string, unknown> };
type TaskState = "submitted" | "working" | "input-required" | "completed" | "canceled" | "failed" | "rejected";
interface Message {
  kind: "message";
  role: "user" | "agent";
  messageId: string;
  parts: Part[];
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
}
interface Task {
  kind: "task";
  id: string;
  contextId: string;
  status: { state: TaskState; message?: Message; timestamp: string };
  history: Message[];
  artifacts?: Array<{ artifactId: string; name: string; parts: Part[] }>;
}
interface Entry {
  task: Task;
  question: string;
  documentIds: number[] | null;
  paymentRequired: PaymentRequired;
  receipts: Array<Partial<SettleResponse>>;
  busy: boolean;
  expires: number;
}

const TERMINAL: TaskState[] = ["completed", "canceled", "failed", "rejected"];

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export interface A2aDeps {
  config: Config;
  facilitator: FacilitatorClient;
  audit: AuditStore;
  engineFetch: typeof fetch;
  gate: ReturnType<typeof buyerProofGate>;
  now?: () => number;
}

/** The extension URIs a client activated with X-A2A-Extensions (comma-separated; repeated headers are joined). */
export function activatedExtensions(header: string | string[] | undefined): string[] {
  const raw = Array.isArray(header) ? header.join(",") : header ?? "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** The question from a user message: a data part {question, document_ids} or the text parts joined. */
function askOf(message: Message): unknown {
  const data = message.parts.find((p): p is Extract<Part, { kind: "data" }> => p?.kind === "data" && typeof (p as any).data?.question === "string");
  if (data) return data.data;
  const text = message.parts.filter((p): p is Extract<Part, { kind: "text" }> => p?.kind === "text" && typeof (p as any).text === "string").map((p) => p.text).join("\n");
  return { question: text };
}

function validMessage(value: unknown): value is Message {
  const m = value as Message | undefined;
  return Boolean(m && typeof m === "object" && m.kind === "message" && m.role === "user" && typeof m.messageId === "string" && Array.isArray(m.parts));
}

export function a2aRouter({ config, facilitator, audit, engineFetch, gate, now = Date.now }: A2aDeps): Router {
  const network = config.network as `${string}:${string}`;
  const resourceServer = new x402ResourceServer(facilitator)
    .register(network, new ExactConcordiumScheme())
    .onBeforeVerify(gate.hook("a2a"));
  const extensions = buyerProofExtensions(config);
  const endpoint = `${config.publicUrl}${A2A_PATH}`;

  // The offer needs the facilitator's supported kinds (the fee payer), so build it on first use and keep it.
  let accepts: Promise<PaymentRequirements[]> | null = null;
  const offer = () =>
    (accepts ??= (async () => {
      await resourceServer.initialize();
      return resourceServer.buildPaymentRequirements({
        scheme: "exact", network, payTo: config.sellerAddress,
        price: { amount: config.priceAmount, asset: config.priceAsset }, maxTimeoutSeconds: config.maxTimeoutSeconds,
      });
    })().catch((error) => {
      accepts = null; // try again on the next call
      throw error;
    }));

  const tasks = new Map<string, Entry>();
  const sweep = () => {
    const t = now();
    for (const [id, e] of tasks) if (e.expires < t && !e.busy) tasks.delete(id);
    while (tasks.size >= MAX_TASKS) tasks.delete(tasks.keys().next().value!);
  };

  const agentMessage = (task: Task, text: string, metadata: Record<string, unknown>): Message => ({
    kind: "message", role: "agent", messageId: randomUUID(), taskId: task.id, contextId: task.contextId, parts: [{ kind: "text", text }], metadata,
  });
  const setStatus = (entry: Entry, state: TaskState, text: string, metadata: Record<string, unknown>) => {
    const message = agentMessage(entry.task, text, metadata);
    entry.task.status = { state, message, timestamp: new Date(now()).toISOString() };
    entry.task.history.push(message);
  };
  const view = (entry: Entry, historyLength?: number): Task => {
    const history = typeof historyLength === "number" && historyLength >= 0 ? entry.task.history.slice(-historyLength || entry.task.history.length) : entry.task.history;
    return { ...entry.task, history: historyLength === 0 ? [] : history };
  };

  async function newTask(message: Message): Promise<Task> {
    const parsed = parseAsk(askOf(message));
    if ("error" in parsed) throw new RpcError(RPC.invalidParams, parsed.error);
    const accepted = await offer();
    const paymentRequired = await resourceServer.createPaymentRequiredResponse(
      accepted,
      { url: endpoint, description: "Verified answer about public US financial reports; charged only if every quote and figure is verified.", mimeType: "application/json" },
      undefined,
      extensions,
    );
    sweep();
    const id = randomUUID();
    const contextId = typeof message.contextId === "string" && message.contextId ? message.contextId : randomUUID();
    const entry: Entry = {
      task: { kind: "task", id, contextId, status: { state: "submitted", timestamp: new Date(now()).toISOString() }, history: [{ ...message, taskId: id, contextId }] },
      question: parsed.question, documentIds: parsed.documentIds, paymentRequired, receipts: [], busy: false, expires: now() + TASK_TTL_MS,
    };
    tasks.set(id, entry);
    setStatus(entry, "input-required", `Payment required: ${config.priceAmount} micro${config.priceAsset} (charged only if the answer is verified; withheld and not-found answers are free).`, {
      [X402.status]: "payment-required",
      [X402.required]: paymentRequired,
    });
    return view(entry);
  }

  /** The audit record of a paid-for message, written once the settlement outcome is known. */
  async function record(
    entry: Entry, id: string, payload: PaymentPayload, buyerProof: boolean, result: ReturnType<typeof resultFields>,
    status: SettlementStatus, settle: Partial<SettleResponse> | null, error: string | null, receiptSha256: string,
  ) {
    const base = auditBase(config, { id, question: entry.question, documentIds: entry.documentIds, transport: "a2a", taskId: entry.task.id });
    const payment = paymentFields(config, payload);
    await audit
      .append({
        ...base,
        ...(buyerProof ? { buyer_proof: "verified" as const } : {}),
        finished_at: new Date().toISOString(),
        result,
        payment: { ...payment, payer: settle?.payer || payment.payer, settlement_status: status, transaction: status === "settled" ? settle!.transaction! : null, error },
      }, { receiptSha256 })
      .catch((e) => console.error(`[audit] could not write record ${id}:`, e));
  }

  async function pay(entry: Entry, message: Message): Promise<Task> {
    const metadata = message.metadata ?? {};
    entry.task.history.push(message);
    const payload = metadata[X402.payload] as PaymentPayload | undefined;
    if (!payload || typeof payload !== "object") throw new RpcError(RPC.invalidParams, `${X402.payload} is missing`);
    const requirements = resourceServer.findMatchingRequirements(entry.paymentRequired.accepts, payload);
    if (!requirements) {
      entry.receipts.push({ success: false, errorReason: "INVALID_AMOUNT", network: config.network as `${string}:${string}`, transaction: "" });
      setStatus(entry, "failed", "The payment does not match the offer (scheme, network, asset, amount or payTo). You have not been charged.", {
        [X402.status]: "payment-failed", [X402.error]: "INVALID_AMOUNT", [X402.receipts]: entry.receipts,
      });
      return view(entry);
    }
    const declared = entry.paymentRequired.extensions;
    const context = { transport: "a2a", arguments: { question: entry.question, document_ids: entry.documentIds } };
    const verify = await resourceServer.verifyPayment(payload, requirements, declared, context);
    if (!verify.isValid) {
      // Buyer-proof refusals are recorded by the gate; a facilitator refusal is not, as on POST /ask and /mcp.
      const reason = verify.invalidReason ?? "INVALID_SIGNATURE";
      entry.receipts.push({ success: false, errorReason: reason, network: requirements.network, payer: verify.payer ?? undefined, transaction: "" });
      setStatus(entry, "failed", `${verify.invalidMessage ?? reason}. You have not been charged.`, {
        [X402.status]: "payment-failed", [X402.error]: reason, [X402.receipts]: entry.receipts,
      });
      return view(entry);
    }
    const buyerProof = gate.take(payload);
    const id = randomUUID();
    const receipt = newReceipt();
    const payer = paymentFields(config, payload).payer ?? undefined;
    let result;
    try {
      result = await callEngine(config, engineFetch, entry.question, entry.documentIds);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await record(entry, id, payload, buyerProof, emptyResult("engine_error", msg), "not_attempted", null, null, receipt.sha256);
      entry.receipts.push({ success: false, errorReason: "not_billable: engine_error", network: requirements.network, payer, transaction: "" });
      setStatus(entry, "failed", "The answering engine is unavailable. You have not been charged.", {
        [X402.status]: "payment-verified", [X402.receipts]: entry.receipts,
      });
      entry.task.artifacts = [{ artifactId: randomUUID(), name: "verified-answer", parts: [{ kind: "data", data: {
        error: "The answering engine is unavailable. You have not been charged.", audit_id: id, receipt_token: receipt.token, charge: { amount: "0", asset: config.priceAsset },
      } }] }];
      return view(entry);
    }
    const body = publicBody(config, id, result, receipt.token);
    const fields = resultFields(result);
    const answerArtifact = () => [{ artifactId: randomUUID(), name: "verified-answer", parts: [
      { kind: "text" as const, text: body.answer ?? body.reason ?? body.status },
      { kind: "data" as const, data: body as unknown as Record<string, unknown> },
    ] }];

    if (!body.billable) {
      // Pay on verify: never settled. The signed transaction is never submitted.
      await record(entry, id, payload, buyerProof, fields, "not_charged", null, null, receipt.sha256);
      entry.receipts.push({ success: false, errorReason: `not_billable: ${body.status}`, network: requirements.network, payer, transaction: "" });
      entry.task.artifacts = answerArtifact();
      setStatus(entry, "completed", `${body.billing_reason} Charge: 0.`, { [X402.status]: "payment-verified", [X402.receipts]: entry.receipts });
      return view(entry);
    }

    let settle: Partial<SettleResponse>;
    try {
      // Charge only for an answer we can log: if the audit store does not answer now, do not settle; the answer is
      // withheld as for any failed settlement, as on POST /ask.
      try {
        await audit.head();
      } catch (e) {
        console.error("[audit] store unavailable before settlement, not charging:", e);
        throw new Error("audit_unavailable");
      }
      settle = await resourceServer.settlePayment(payload, requirements, declared, context);
    } catch (error) {
      settle = { success: false, errorReason: error instanceof Error ? error.message : String(error), network: requirements.network, transaction: "" };
    }
    if (settle.success && settle.transaction) {
      await record(entry, id, payload, buyerProof, fields, "settled", settle, null, receipt.sha256);
      entry.receipts.push(settle);
      entry.task.artifacts = answerArtifact();
      setStatus(entry, "completed", `Verified answer. Charged ${config.priceAmount} micro${config.priceAsset}.`, {
        [X402.status]: "payment-completed", [X402.receipts]: entry.receipts,
      });
      return view(entry);
    }
    const why = settle.errorReason || settle.errorMessage || "settlement failed";
    await record(entry, id, payload, buyerProof, fields, "settle_failed", settle, why, receipt.sha256);
    entry.receipts.push({ ...settle, success: false, errorReason: why, network: settle.network ?? requirements.network, transaction: settle.transaction ?? "" });
    setStatus(entry, "failed", `Settlement failed (${why}); the answer is not delivered.`, {
      [X402.status]: "payment-failed", [X402.error]: "SETTLEMENT_FAILED", [X402.receipts]: entry.receipts,
    });
    return view(entry);
  }

  async function messageSend(params: any, activated: string[]): Promise<Task> {
    if (!activated.includes(X402_EXTENSION_URI)) {
      throw new RpcError(RPC.invalidRequest, `This agent requires the a2a-x402 extension: send ${EXTENSIONS_HEADER}: ${X402_EXTENSION_URI}`, { requiredExtensions: [X402_EXTENSION_URI] });
    }
    const message = params?.message;
    if (!validMessage(message)) throw new RpcError(RPC.invalidParams, "params.message must be a user Message (kind, role, messageId, parts)");
    const status = message.metadata?.[X402.status];
    if (!message.taskId) {
      if (status) throw new RpcError(RPC.invalidParams, `${X402.status} "${String(status)}" needs the taskId of the payment-required task`);
      return newTask(message);
    }
    const entry = tasks.get(message.taskId);
    if (!entry || entry.expires < now()) throw new RpcError(RPC.taskNotFound, "Task not found");
    if (TERMINAL.includes(entry.task.status.state)) throw new RpcError(RPC.invalidParams, `Task is ${entry.task.status.state}; start a new task`);
    if (entry.busy) throw new RpcError(RPC.invalidParams, "A payment for this task is already being processed");
    if (status === "payment-rejected") {
      entry.task.history.push(message);
      setStatus(entry, "canceled", "Payment rejected by the client. Nothing was charged.", { [X402.status]: "payment-rejected" });
      return view(entry);
    }
    if (status !== "payment-submitted") throw new RpcError(RPC.invalidParams, `Task ${entry.task.id} is waiting for ${X402.status} "payment-submitted"`);
    entry.busy = true;
    try {
      return await pay(entry, message);
    } finally {
      entry.busy = false;
    }
  }

  async function dispatch(method: string, params: any, activated: string[]): Promise<unknown> {
    switch (method) {
      case "message/send":
        return messageSend(params, activated);
      case "tasks/get": {
        const entry = typeof params?.id === "string" ? tasks.get(params.id) : undefined;
        if (!entry) throw new RpcError(RPC.taskNotFound, "Task not found");
        return view(entry, params?.historyLength);
      }
      case "tasks/cancel": {
        const entry = typeof params?.id === "string" ? tasks.get(params.id) : undefined;
        if (!entry) throw new RpcError(RPC.taskNotFound, "Task not found");
        if (entry.task.status.state !== "input-required" || entry.busy) throw new RpcError(RPC.taskNotCancelable, "Task cannot be canceled");
        setStatus(entry, "canceled", "Canceled. Nothing was charged.", { [X402.status]: "payment-rejected" });
        return view(entry);
      }
      case "message/stream":
      case "tasks/resubscribe":
        throw new RpcError(RPC.unsupported, "Streaming is not supported (capabilities.streaming is false)");
      case "tasks/pushNotificationConfig/set":
      case "tasks/pushNotificationConfig/get":
      case "tasks/pushNotificationConfig/list":
      case "tasks/pushNotificationConfig/delete":
        throw new RpcError(RPC.pushNotSupported, "Push notifications are not supported");
      case "agent/getAuthenticatedExtendedCard":
        throw new RpcError(RPC.extendedCardNotConfigured, "No authenticated extended card");
      default:
        throw new RpcError(RPC.methodNotFound, "Method not found");
    }
  }

  const reply = (res: Response, id: unknown, body: { result: unknown } | { error: { code: number; message: string; data?: unknown } }) =>
    void res.status(200).json({ jsonrpc: "2.0", id: id ?? null, ...body });

  const router = Router();
  router.post(A2A_PATH, express.json({ limit: "32kb", type: () => true }), async (req: Request, res: Response) => {
    const rpc = req.body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const id = rpc && typeof rpc === "object" && !Array.isArray(rpc) && (typeof rpc.id === "string" || typeof rpc.id === "number") ? rpc.id : null;
    if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return reply(res, id, { error: { code: RPC.invalidRequest, message: "Invalid Request" } });
    }
    const activated = activatedExtensions(req.headers[EXTENSIONS_HEADER.toLowerCase()]);
    if (activated.includes(X402_EXTENSION_URI)) res.setHeader(EXTENSIONS_HEADER, X402_EXTENSION_URI);
    try {
      reply(res, id, { result: await dispatch(rpc.method, rpc.params, activated) });
    } catch (error) {
      if (error instanceof RpcError) return reply(res, id, { error: { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) } });
      console.error("[a2a]", error);
      reply(res, id, { error: { code: RPC.internal, message: "Internal error" } });
    }
  });
  // Malformed JSON: a JSON-RPC parse error, not an HTML 400.
  router.use(A2A_PATH, (error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if ((error as { type?: string })?.type === "entity.parse.failed") return reply(res, null, { error: { code: RPC.parse, message: "Parse error" } });
    if ((error as { type?: string })?.type === "entity.too.large") return reply(res, null, { error: { code: RPC.invalidRequest, message: "Request too large" } });
    next(error);
  });
  router.get(A2A_PATH, (_req, res) =>
    void res.status(405).set("Allow", "POST").json({ error: "Use POST (A2A JSON-RPC 0.3). The Agent Card is at /.well-known/agent-card.json." }));
  return router;
}
