/**
 * The paid MCP tool `ask_verified` at POST /mcp, end to end through the real MCP SDK client wrapped with the
 * x402 MCP client, against the real gateway with a fake facilitator and engine: verified answers settle;
 * withheld, not-found and failed answers never do; every paid-for call is in the same audit chain as POST /ask.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { wrapMCPClientWithPayment, type x402MCPClient } from "@x402/mcp";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment, x402Client as x402FetchClient } from "@x402/fetch";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { createApp } from "../src/app.js";
import { MemoryAuditStore, verifyChain } from "../src/audit.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";

const NETWORK = CONCORDIUM_TESTNET_CAIP2;
const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const SOURCE = "https://www.sec.gov/files/sec-2025-agency-financial-report.pdf#page=45";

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
    return { success: true, transaction: `mcptx${this.settled.length}`, network: NETWORK, payer: BUYER };
  }
}

const citation = {
  chunk_id: 3, document_id: 2, filename: "sec.pdf", page: 45, quote: "Total budgetary resources $2,968 million", document_sha256: "cd".repeat(32),
  title: "U.S. Securities and Exchange Commission FY 2025 Agency Financial Report", publisher: "SEC", source_url: SOURCE,
};
const verification = { verifier_version: "quote-and-figure/2", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 };
const answers: Record<string, unknown> = {
  verified: { status: "answered", answer: "$2,968 million.", citations: [citation], rejected_citations: [], model: "m", question_id: 9, verifier_version: "quote-and-figure/2", verification, documents: [{ id: 2, sha256: "cd".repeat(32) }], passages: [{ chunk_id: 3 }] },
  withheld: { status: "unverified", answer: null, citations: [{ ...citation, quote: "Net cost of operations 1,833 billion" }], rejected_citations: ["x"], reason: "figures not in the cited quotes", model: "m", verification: { ...verification, figures_verified: 0 } },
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

const config: Config = {
  port: 0, publicUrl: "http://gateway.test", engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test",
  facilitatorToken: "", network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120,
  engineTimeoutMs: 90_000, facilitatorTimeoutMs: 90_000,
  databaseUrl: "", agentCardPath: "", agentTokenAddress: "ccd:test/cis-2:abc", agentId: "42", badgeCheckUrl: "https://badge.test",
  demoBuyerAddress: "", adminToken: "admin-secret", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
};

/** Stands in for the Concordium client scheme: a signed sponsored transaction from the buyer. */
const fakeScheme = {
  scheme: "exact",
  createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { sender: BUYER, signedTransaction: { header: { sender: BUYER } } } }),
};

let server: Server;
let base: string;
let facilitator: FakeFacilitator;
let audit: MemoryAuditStore;
let mcp: x402MCPClient;
let offers: PaymentRequired[];

async function connect(autoPayment = true) {
  const client = new Client({ name: "test-buyer", version: "1.0.0" });
  const payments = new x402Client().register(NETWORK, fakeScheme as never).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
  const wrapped = wrapMCPClientWithPayment(client, payments, {
    autoPayment,
    onPaymentRequested: ({ paymentRequired }) => (offers.push(paymentRequired), true),
  });
  await wrapped.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return wrapped;
}

beforeAll(async () => {
  facilitator = new FakeFacilitator();
  audit = new MemoryAuditStore();
  const app = createApp({ config, facilitator, audit, engineFetch, agentCard: null, badgeFetch: (async () => new Response("{}")) as typeof fetch });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mcp = await connect();
});
afterAll(async () => {
  await mcp.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  facilitator.settled = [];
  facilitator.verified = [];
  facilitator.failSettle = false;
  engineCalls.length = 0;
  offers = [];
});

const body = (r: { structuredContent?: Record<string, unknown>; content: Array<{ type: string; text?: string }> }) =>
  (r.structuredContent ?? JSON.parse(r.content[0].text!)) as Record<string, any>;

describe("MCP tool ask_verified", () => {
  it("lists one tool that states the price rule", async () => {
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ask_verified"]);
    expect(tools[0].description).toMatch(/charged only when every quote and figure is verified/);
    expect(tools[0].inputSchema.required).toEqual(["question"]);
  });

  it("asks for payment first: the exact scheme in CCD on Concordium testnet, nothing answered unpaid", async () => {
    const unpaid = await connect(false);
    const r = (await unpaid.callTool("ask_verified", { question: "verified: budgetary resources?" }).catch((e) => e)) as any;
    await unpaid.close();
    const required: PaymentRequired = r?.paymentRequired ?? r?.data ?? r?.structuredContent ?? offers[0];
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: SELLER });
    expect(required.accepts[0].extra?.feePayer).toBe(FEE_PAYER);
    expect(required.resource?.url).toBe("http://gateway.test/mcp");
    expect(engineCalls).toHaveLength(0);
    expect(facilitator.verified).toHaveLength(0);
  });

  it("settles a verified answer, returns its sources and verification, and records the transaction", async () => {
    const r = await mcp.callTool("ask_verified", { question: "verified: what were the SEC's total budgetary resources?" });
    expect(r.isError).toBeFalsy();
    expect(r.paymentMade).toBe(true);
    expect(r.paymentResponse).toMatchObject({ success: true, transaction: "mcptx1" });
    expect(offers).toHaveLength(1);
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settled).toHaveLength(1);
    const b = body(r);
    expect(b).toMatchObject({ status: "answered", billable: true, charge: { amount: "50000", asset: "CCD" }, verification });
    expect(b.citations).toEqual([{
      title: citation.title, filename: "sec.pdf", page: 45, quote: citation.quote, source_url: SOURCE, document_sha256: "cd".repeat(32),
    }]);
    const row = (await audit.get(b.audit_id))!;
    expect(row.record.agent.endpoint).toBe("http://gateway.test/mcp");
    expect(row.record.request).toMatchObject({ transport: "mcp", tool: "ask_verified", question: "verified: what were the SEC's total budgetary resources?" });
    expect(row.record.payment).toMatchObject({ settlement_status: "settled", transaction: "mcptx1", payer: BUYER, amount: "50000", pay_to: SELLER });
    expect(row.record.result).toMatchObject({ status: "answered", billable: true, verification });
    expect(row.record.result.citations[0]).toMatchObject({ source_url: SOURCE, page: 45 });
    // the receipt in the tool result opens the payer's own record; the public sees no question
    const pub = await (await fetch(`${base}/audit/${b.audit_id}`)).json();
    expect(JSON.stringify(pub)).not.toContain("budgetary");
    const mine = await (await fetch(`${base}/audit/${b.audit_id}`, { headers: { "x-va-receipt": String(b.receipt_token) } })).json();
    expect(mine).toMatchObject({ visibility: "payer", record: { request: { transport: "mcp" } } });
  });

  for (const [question, status] of [["withheld one", "unverified"], ["missing one", "not_found"]] as const) {
    it(`does not charge for ${question} (${status}): the payment is verified but never settled`, async () => {
      const r = await mcp.callTool("ask_verified", { question });
      expect(r.isError).toBe(true);
      expect(r.paymentResponse?.transaction || null).toBeNull();
      const b = body(r);
      expect(b).toMatchObject({ status, billable: false, charge: { amount: "0", asset: "CCD" } });
      expect(facilitator.verified).toHaveLength(1);
      expect(facilitator.settled).toHaveLength(0);
      const row = (await audit.get(b.audit_id))!;
      expect(row.record.payment).toMatchObject({ settlement_status: "not_charged", transaction: null, payer: BUYER });
      expect(row.record.request.transport).toBe("mcp");
      expect(b.citations).toEqual([]);
      expect(JSON.stringify(r)).not.toContain("1,833");
    });
  }

  it("does not charge when the engine is down, and records that nothing was attempted", async () => {
    const r = await mcp.callTool("ask_verified", { question: "the engine will fail on this" });
    expect(r.isError).toBe(true);
    const b = body(r);
    expect(b.charge).toEqual({ amount: "0", asset: "CCD" });
    expect(facilitator.settled).toHaveLength(0);
    expect((await audit.get(b.audit_id))!.record.payment.settlement_status).toBe("not_attempted");
  });

  it("withholds the answer when settlement fails, and records the failure", async () => {
    facilitator.failSettle = true;
    const before = (await audit.head())?.seq ?? 0;
    const r = await mcp.callTool("ask_verified", { question: "verified: settle will fail" }).catch((e) => e);
    expect(JSON.stringify(r)).not.toContain("$2,968 million");
    const rows = await audit.list(before, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0].record.payment).toMatchObject({ settlement_status: "settle_failed", transaction: null });
    expect(rows[0].record.payment.error).toContain("preflight_nonce_mismatch");
  });

  it("does not settle or deliver a verified answer while the audit log is unavailable", async () => {
    const head = audit.head;
    const before = (await audit.head())?.seq ?? 0;
    audit.head = () => Promise.reject(new Error("db down"));
    try {
      const r = await mcp.callTool("ask_verified", { question: "verified: but no log" });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain("$2,968 million");
      expect(body(r).charge).toEqual({ amount: "0", asset: "CCD" });
      expect(facilitator.settled).toHaveLength(0);
      // No receipt for an answer that was not paid for: a receipt would open the stored answer at /audit/:id.
      expect(body(r)).not.toHaveProperty("receipt_token");
      const rows = await audit.list(before, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0].record.payment).toMatchObject({ settlement_status: "settle_failed", transaction: null, error: "audit_unavailable" });
      // No receipt was issued, so none is stored: nothing can ever open this unpaid answer.
      expect(rows[0].receipt_sha256).toBeNull();
    } finally {
      audit.head = head;
    }
  });

  it("rejects a bad question before any payment is taken", async () => {
    const r = await mcp.callTool("ask_verified", { question: "x" }).catch((e) => e);
    expect(r.isError ?? true).toBe(true);
    expect(facilitator.verified).toHaveLength(0);
    expect(engineCalls).toHaveLength(0);
  });

  it("answers GET with 405 (stateless: POST only)", async () => {
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
  });

  it("keeps MCP and HTTP records in one intact hash chain", async () => {
    const http = new x402FetchClient().register(NETWORK, fakeScheme as never).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
    const pay = wrapFetchWithPayment(fetch, http);
    const h = await pay(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "verified: over http" }) });
    expect(h.status).toBe(200);
    await mcp.callTool("ask_verified", { question: "missing after http" });
    const rows = await audit.list(0, 1000);
    expect(rows.some((r) => r.record.request.transport === "mcp")).toBe(true);
    expect(rows.some((r) => r.record.request.transport === undefined)).toBe(true);
    expect(verifyChain(rows).ok).toBe(true);
  });

  it("is listed in the service index and on the dashboard", async () => {
    expect(await (await fetch(`${base}/`)).json()).toMatchObject({ mcp_endpoint: "http://gateway.test/mcp", mcp_tool: "ask_verified" });
    const html = await (await fetch(`${base}/dashboard`, { headers: { authorization: "Bearer admin-secret" } })).text();
    expect(html).toContain("via MCP");
    expect(html).toContain("http://gateway.test/mcp");
  });
});
