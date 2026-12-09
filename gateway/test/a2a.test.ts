/**
 * POST /a2a: A2A 0.3 JSON-RPC with the a2a-x402 v0.2 Standalone flow, against the real gateway with a fake
 * facilitator, engine and Concordium verifier. Same money rules as POST /ask and /mcp: the buyer proof is checked
 * before the facilitator verifies anything; only billable answers settle; every paid-for message is audited with
 * request.transport "a2a".
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { x402Client } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { A2A_PATH, activatedExtensions, RPC, X402, X402_EXTENSION_URI } from "../src/a2a.js";
import { createApp } from "../src/app.js";
import { MemoryAuditStore, verifyChain } from "../src/audit.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";
import { BUYER_PROOF_EXTENSION, type ProofFile } from "../src/identity.js";
import { ACCOUNT, buyerProof, fakeVerifier, NETWORK, OTHER_ACCOUNT, TODAY } from "./fixtures/identity/synthetic.js";

const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = ACCOUNT;

class FakeFacilitator implements FacilitatorClient {
  verified: PaymentRequirements[] = [];
  settled: PaymentRequirements[] = [];
  failSettle = false;
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "ccd:*": [FEE_PAYER] } };
  }
  async verify(_p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(r);
    return { isValid: true, payer: BUYER };
  }
  async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
    if (this.failSettle) return { success: false, errorReason: "preflight_nonce_mismatch", transaction: "", network: NETWORK };
    this.settled.push(r);
    return { success: true, transaction: `a2atx${this.settled.length}`, network: NETWORK, payer: BUYER };
  }
}

const citation = { chunk_id: 7, document_id: 1, filename: "fdic.pdf", page: 12, quote: "Net income was $3.3 billion", title: "FDIC", source_url: null };
const verification = { verifier_version: "quote-and-figure/3", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 };
const answers: Record<string, unknown> = {
  verified: { status: "answered", answer: "Net income was $3.3 billion.", citations: [citation], rejected_citations: [], model: "m", question_id: 1, verifier_version: "quote-and-figure/3", verification },
  withheld: { status: "unverified", answer: null, citations: [{ ...citation, quote: "Net cost of operations 1,833 billion" }], rejected_citations: ["x"], reason: "figures not in the cited quotes", model: "m" },
  missing: { status: "not_found", answer: "Not found in these documents.", citations: [], model: "m" },
};
const engineCalls: string[] = [];
const engineFetch = (async (_url: string, init: RequestInit) => {
  const { question } = JSON.parse(String(init.body));
  engineCalls.push(question);
  const key = Object.keys(answers).find((k) => question.includes(k));
  if (!key) return new Response("boom", { status: 500 });
  return new Response(JSON.stringify(answers[key]), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const config = {
  port: 0, publicUrl: "http://gateway.test", engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test",
  facilitatorToken: "", network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120,
  engineTimeoutMs: 90_000, facilitatorTimeoutMs: 90_000, databaseUrl: "", agentCardPath: "", agentTokenAddress: "ccd:test/cis-2:abc", agentId: "42",
  badgeCheckUrl: "https://badge.test", demoBuyerAddress: "", adminToken: "admin-secret", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
  demoFaultInjection: false, proofFacts: ["adult"], verifierUrl: "https://verifier.test/v0/verify", sellerProofPath: "", anchor: null,
  requireBuyerProof: true,
} as Config;

/** Stands in for the Concordium client scheme: a signed sponsored transaction from `sender`. */
const scheme = (sender: string) => ({
  scheme: "exact",
  createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { signedTransaction: { header: { sender }, nonce: Math.random() } } }),
});
const attach = (proof: ProofFile | null) => ({
  key: BUYER_PROOF_EXTENSION,
  enrichPaymentPayload: async (payload: PaymentPayload, required: PaymentRequired) => {
    const decl = required.extensions?.[BUYER_PROOF_EXTENSION];
    if (!decl || !proof) return payload;
    return { ...payload, extensions: { ...payload.extensions, [BUYER_PROOF_EXTENSION]: { ...(decl as object), proof } } };
  },
});
const sign = (required: PaymentRequired, proof: ProofFile | null, sender = BUYER) =>
  new x402Client().register(NETWORK, scheme(sender) as never).registerExtension(attach(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] }).createPaymentPayload(required);

let server: Server;
let base: string;
let facilitator: FakeFacilitator;
let audit: MemoryAuditStore;
let verifier: ReturnType<typeof fakeVerifier>;

beforeAll(async () => {
  facilitator = new FakeFacilitator();
  audit = new MemoryAuditStore();
  verifier = fakeVerifier(() => "ok");
  const app = createApp({ config, facilitator, audit, engineFetch, agentCard: null, badgeFetch: (async () => new Response("{}")) as typeof fetch, prove: { verifierFetch: verifier.fetchImpl, now: () => TODAY } });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  facilitator.verified = [];
  facilitator.settled = [];
  facilitator.failSettle = false;
  engineCalls.length = 0;
});

let rpcId = 0;
async function rpc(method: string, params: unknown, headers: Record<string, string> = { "X-A2A-Extensions": X402_EXTENSION_URI }) {
  const res = await fetch(`${base}${A2A_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  expect(res.status).toBe(200);
  return { res, body: (await res.json()) as { result?: any; error?: { code: number; message: string; data?: any } } };
}
const userMessage = (text: string, extra: Record<string, unknown> = {}) => ({ kind: "message", role: "user", messageId: `m-${Math.random()}`, parts: [{ kind: "text", text }], ...extra });
const ask = async (question: string) => (await rpc("message/send", { message: userMessage(question) })).body.result;
const submit = async (task: any, payload: unknown) =>
  (await rpc("message/send", { message: userMessage("payment", { taskId: task.id, contextId: task.contextId, metadata: { [X402.status]: "payment-submitted", [X402.payload]: payload } }) })).body;
const required = (task: any) => task.status.message.metadata[X402.required] as PaymentRequired;
const lastRecord = async () => (await audit.latest(1))[0];

describe("payment required", () => {
  it("a question without payment: Task input-required, x402 payment-required with our exact Concordium offer and the buyer-proof declaration; nothing verified, no audit record", async () => {
    const before = (await audit.latest(1))[0]?.seq ?? 0;
    const { res, body } = await rpc("message/send", { message: userMessage("verified: net income?") });
    expect(res.headers.get("x-a2a-extensions")).toBe(X402_EXTENSION_URI);
    const task = body.result;
    expect(task).toMatchObject({ kind: "task", status: { state: "input-required", message: { kind: "message", role: "agent", metadata: { [X402.status]: "payment-required" } } } });
    const req = required(task);
    expect(req.x402Version).toBe(2);
    expect(req.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: SELLER });
    expect(req.resource?.url).toBe(`http://gateway.test${A2A_PATH}`);
    expect(req.extensions?.[BUYER_PROOF_EXTENSION]).toMatchObject({ info: { required: true, facts: ["adult"] } });
    expect(facilitator.verified).toHaveLength(0);
    expect(engineCalls).toHaveLength(0);
    expect((await audit.latest(1))[0]?.seq ?? 0).toBe(before);
    // tasks/get returns the same task
    const got = (await rpc("tasks/get", { id: task.id })).body.result;
    expect(got.status.state).toBe("input-required");
  });

  it("refuses a client that did not activate the a2a-x402 extension", async () => {
    const { res, body } = await rpc("message/send", { message: userMessage("verified?") }, {});
    expect(body.error).toMatchObject({ code: RPC.invalidRequest, data: { requiredExtensions: [X402_EXTENSION_URI] } });
    expect(res.headers.get("x-a2a-extensions")).toBeNull();
  });

  it("parses comma-separated activation headers", () => {
    expect(activatedExtensions(`https://a.test/x, ${X402_EXTENSION_URI}`)).toEqual(["https://a.test/x", X402_EXTENSION_URI]);
  });
});

describe("buyer proof, before verify or settle", () => {
  it("no proof: failed, payment-failed buyer_proof_required; facilitator never called; audit says missing, transport a2a", async () => {
    const task = await ask("verified: net income?");
    const body = await submit(task, await sign(required(task), null));
    expect(body.result.status).toMatchObject({ state: "failed", message: { metadata: { [X402.status]: "payment-failed", [X402.error]: "buyer_proof_required" } } });
    expect(facilitator.verified).toHaveLength(0);
    expect(facilitator.settled).toHaveLength(0);
    expect(engineCalls).toHaveLength(0);
    const row = await lastRecord();
    expect(row.record).toMatchObject({ buyer_proof: "missing", request: { transport: "a2a" }, payment: { settlement_status: "not_attempted", error: "buyer_proof_required" } });
  });

  it("bad proof (made for another account): buyer_proof_invalid, never verified", async () => {
    const task = await ask("verified: net income?");
    const body = await submit(task, await sign(required(task), buyerProof({ account: OTHER_ACCOUNT })));
    expect(body.result.status.message.metadata[X402.error]).toBe("buyer_proof_invalid");
    expect(facilitator.verified).toHaveLength(0);
    expect((await lastRecord()).record).toMatchObject({ buyer_proof: "invalid", request: { transport: "a2a" } });
  });
});

describe("pay on verify", () => {
  it("billable: verified, then settled once; payment-completed with the receipt; answer artifact; audit settled, transport a2a", async () => {
    const task = await ask("verified: net income?");
    const body = await submit(task, await sign(required(task), buyerProof()));
    const done = body.result;
    expect(done.status).toMatchObject({ state: "completed", message: { metadata: { [X402.status]: "payment-completed" } } });
    expect(done.status.message.metadata[X402.receipts]).toEqual([{ success: true, transaction: "a2atx1", network: NETWORK, payer: BUYER }]);
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settled).toHaveLength(1);
    const data = done.artifacts[0].parts.find((p: any) => p.kind === "data").data;
    expect(data).toMatchObject({ billable: true, charge: { amount: "50000", asset: "CCD" }, status: "answered", answer: "Net income was $3.3 billion." });
    const row = await lastRecord();
    expect(row.record).toMatchObject({
      id: data.audit_id, buyer_proof: "verified",
      agent: { endpoint: `http://gateway.test${A2A_PATH}` },
      request: { transport: "a2a", method: "message/send", task_id: task.id },
      result: { status: "answered", billable: true },
      payment: { scheme: "exact", network: NETWORK, amount: "50000", pay_to: SELLER, payer: BUYER, settlement_status: "settled", transaction: "a2atx1" },
    });
    // the task is paid once: a replay is refused and nothing more is settled
    const again = await submit(task, await sign(required(task), buyerProof()));
    expect(again.error?.code).toBe(RPC.invalidParams);
    expect(facilitator.settled).toHaveLength(1);
  });

  for (const kind of ["missing", "withheld"] as const) {
    it(`free (${kind}): verified but never settled; payment-verified, not_billable receipt, charge 0; audit not_charged`, async () => {
      const task = await ask(`${kind}: something`);
      const done = (await submit(task, await sign(required(task), buyerProof()))).result;
      expect(done.status.state).toBe("completed");
      expect(done.status.message.metadata[X402.status]).toBe("payment-verified");
      expect(done.status.message.metadata[X402.receipts][0]).toMatchObject({ success: false, errorReason: expect.stringMatching(/^not_billable: /) });
      expect(facilitator.verified).toHaveLength(1);
      expect(facilitator.settled).toHaveLength(0);
      const data = done.artifacts[0].parts.find((p: any) => p.kind === "data").data;
      expect(data).toMatchObject({ billable: false, charge: { amount: "0" }, citations: [] });
      expect(JSON.stringify(done)).not.toContain("1,833");
      expect((await lastRecord()).record).toMatchObject({ request: { transport: "a2a" }, payment: { settlement_status: "not_charged", transaction: null } });
    });
  }

  it("settlement failure: failed, payment-failed SETTLEMENT_FAILED, no answer delivered; audit settle_failed", async () => {
    facilitator.failSettle = true;
    const task = await ask("verified: net income?");
    const done = (await submit(task, await sign(required(task), buyerProof()))).result;
    expect(done.status.state).toBe("failed");
    expect(done.status.message.metadata).toMatchObject({ [X402.status]: "payment-failed", [X402.error]: "SETTLEMENT_FAILED" });
    expect(done.artifacts).toBeUndefined();
    expect((await lastRecord()).record.payment).toMatchObject({ settlement_status: "settle_failed", error: "preflight_nonce_mismatch" });
  });

  it("audit log unavailable: failed, payment-failed SETTLEMENT_FAILED, nothing settled, no answer; audit settle_failed audit_unavailable", async () => {
    const head = audit.head;
    audit.head = () => Promise.reject(new Error("db down"));
    try {
      const task = await ask("verified: net income?");
      const done = (await submit(task, await sign(required(task), buyerProof()))).result;
      expect(done.status.state).toBe("failed");
      expect(done.status.message.metadata).toMatchObject({ [X402.status]: "payment-failed", [X402.error]: "SETTLEMENT_FAILED" });
      expect(done.artifacts).toBeUndefined();
      expect(facilitator.settled).toHaveLength(0);
      expect((await lastRecord()).record.payment).toMatchObject({ settlement_status: "settle_failed", transaction: null, error: "audit_unavailable" });
    } finally {
      audit.head = head;
    }
  });

  it("engine down: not charged, nothing settled; audit not_attempted", async () => {
    const task = await ask("boom question");
    const done = (await submit(task, await sign(required(task), buyerProof()))).result;
    expect(done.status.state).toBe("failed");
    expect(facilitator.settled).toHaveLength(0);
    expect((await lastRecord()).record).toMatchObject({ result: { status: "engine_error" }, payment: { settlement_status: "not_attempted" } });
  });

  it("a payment that does not match the offer is refused before verify", async () => {
    const task = await ask("verified: net income?");
    const payload = await sign(required(task), buyerProof());
    const done = (await submit(task, { ...payload, accepted: { ...payload.accepted, amount: "1" } })).result;
    expect(done.status.message.metadata).toMatchObject({ [X402.status]: "payment-failed", [X402.error]: "INVALID_AMOUNT" });
    expect(facilitator.verified).toHaveLength(0);
  });

  it("the client may reject the payment: canceled, nothing charged", async () => {
    const task = await ask("verified: net income?");
    const { body } = await rpc("message/send", { message: userMessage("no", { taskId: task.id, metadata: { [X402.status]: "payment-rejected" } }) });
    expect(body.result.status).toMatchObject({ state: "canceled", message: { metadata: { [X402.status]: "payment-rejected" } } });
    expect(facilitator.verified).toHaveLength(0);
  });

  it("the audit chain stays intact across transports", async () => {
    const rows = await audit.list(0, 10_000);
    expect(verifyChain(rows).ok).toBe(true);
  });
});

describe("JSON-RPC errors", () => {
  it("unknown task: -32001", async () => {
    const body = await submit({ id: "nope", contextId: "c" }, { x402Version: 2 });
    expect(body.error?.code).toBe(RPC.taskNotFound);
    expect((await rpc("tasks/get", { id: "nope" })).body.error?.code).toBe(RPC.taskNotFound);
  });
  it("unknown method: -32601; streaming: -32004; bad params: -32602", async () => {
    expect((await rpc("foo/bar", {})).body.error?.code).toBe(RPC.methodNotFound);
    expect((await rpc("message/stream", { message: userMessage("x") })).body.error?.code).toBe(RPC.unsupported);
    expect((await rpc("message/send", { message: { role: "user" } })).body.error?.code).toBe(RPC.invalidParams);
    expect((await rpc("message/send", { message: userMessage("x") })).body.error?.code).toBe(RPC.invalidParams); // too short
  });
  it("malformed JSON: -32700; not JSON-RPC: -32600; GET: 405", async () => {
    const bad = await fetch(`${base}${A2A_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect((await bad.json()).error.code).toBe(RPC.parse);
    const notRpc = await fetch(`${base}${A2A_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: "[]" });
    expect((await notRpc.json()).error.code).toBe(RPC.invalidRequest);
    expect((await fetch(`${base}${A2A_PATH}`)).status).toBe(405);
  });
  it("tasks/cancel cancels a task waiting for payment, and only that", async () => {
    const task = await ask("verified: net income?");
    expect((await rpc("tasks/cancel", { id: task.id })).body.result.status.state).toBe("canceled");
    expect((await rpc("tasks/cancel", { id: task.id })).body.error?.code).toBe(RPC.taskNotCancelable);
  });
});
