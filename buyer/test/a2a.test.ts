/**
 * The buyer as a paying A2A client (official @a2a-js/sdk client, v0.3 compat), against local fake A2A 0.3 sellers
 * running the a2a-x402 v0.2 Standalone flow: it pays the A2A endpoint the trusted agent's card advertises, to the
 * on-chain agentWallet, activates the extension with X-A2A-Extensions, and refuses anything else before signing
 * (telling the seller "payment-rejected").
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { outcomeOf, payingA2a, X402, X402_EXTENSION_URI } from "../src/a2a-pay.js";
import { type Limits, PaymentRefused } from "../src/pay.js";
import { a2aEndpointOf, type RegisteredSeller, TESTNET_CAIP2, type TrustReport } from "../src/registry.js";

const NETWORK = TESTNET_CAIP2;
const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const IMPOSTOR = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const limits: Limits = { network: NETWORK, asset: "CCD", maxAmount: 100_000n };

class FakeFacilitator implements FacilitatorClient {
  settled = 0;
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: IMPOSTOR } }], extensions: [], signers: {} };
  }
  async verify(_p: PaymentPayload, _r: PaymentRequirements): Promise<VerifyResponse> {
    return { isValid: true, payer: BUYER };
  }
  async settle(_p: PaymentPayload, _r: PaymentRequirements): Promise<SettleResponse> {
    this.settled++;
    return { success: true, transaction: `tx${this.settled}`, network: NETWORK, payer: BUYER };
  }
}

const servers: Server[] = [];
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => (s.close(() => r()), s.closeAllConnections())))));

/** A minimal A2A 0.3 seller: payment-required, then settle on payment-submitted (billable unless `free`). */
async function fakeA2aSeller(payTo: string, free = false) {
  const facilitator = new FakeFacilitator();
  const rs = new x402ResourceServer(facilitator).register(NETWORK, new ExactConcordiumScheme());
  await rs.initialize();
  const accepts = await rs.buildPaymentRequirements({ scheme: "exact", network: NETWORK, payTo, price: { amount: "50000", asset: "CCD" } });
  const seen: Array<{ header: string | undefined; status: unknown }> = [];
  const tasks = new Map<string, any>();
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    const msg = rpc.params.message;
    const status = msg.metadata?.[X402.status];
    seen.push({ header: req.headers["x-a2a-extensions"] as string | undefined, status });
    const reply = (result: unknown) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    };
    const agentMsg = (taskId: string, metadata: Record<string, unknown>) => ({ kind: "message", role: "agent", messageId: `a${seen.length}`, taskId, contextId: "c1", parts: [{ kind: "text", text: "x" }], metadata });
    if (!msg.taskId) {
      const required = await rs.createPaymentRequiredResponse(accepts, { url: "http://fake/a2a", description: "d", mimeType: "application/json" });
      const task = { kind: "task", id: `t${tasks.size + 1}`, contextId: "c1", status: { state: "input-required", message: agentMsg(`t${tasks.size + 1}`, { [X402.status]: "payment-required", [X402.required]: required }) } };
      tasks.set(task.id, task);
      return reply(task);
    }
    const task = tasks.get(msg.taskId);
    if (status === "payment-rejected") return reply({ ...task, status: { state: "canceled", message: agentMsg(task.id, { [X402.status]: "payment-rejected" }) } });
    const body = free ? { status: "not_found", billable: false, charge: { amount: "0", asset: "CCD" } } : { status: "answered", billable: true, answer: "42.", charge: { amount: "50000", asset: "CCD" } };
    let receipts;
    if (free) receipts = [{ success: false, errorReason: "not_billable: not_found", network: NETWORK, payer: BUYER }];
    else receipts = [await rs.settlePayment(msg.metadata[X402.payload], accepts[0])];
    reply({
      ...task, artifacts: [{ artifactId: "a", name: "verified-answer", parts: [{ kind: "data", data: body }] }],
      status: { state: "completed", message: agentMsg(task.id, { [X402.status]: free ? "payment-verified" : "payment-completed", [X402.receipts]: receipts }) },
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  servers.push(http);
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/a2a`, facilitator, seen };
}

function countingScheme() {
  let signed = 0;
  return {
    scheme: { scheme: "exact", createPaymentPayload: async (v: number) => (signed++, { x402Version: v, payload: { sender: BUYER, signedTransaction: { header: { sender: BUYER } } } }) } as never,
    signed: () => signed,
  };
}
function seller(a2aEndpoint: string, over: Partial<TrustReport> = {}): RegisteredSeller {
  const card = { protocolVersion: "0.3.0", name: "VA", description: "d", url: a2aEndpoint, preferredTransport: "JSONRPC", version: "1", capabilities: {}, defaultInputModes: [], defaultOutputModes: [], skills: [] };
  const report: TrustReport = { ok: true, checks: [], card, endpoint: "https://va.example/ask", a2aEndpoint, agentWallet: SELLER, ...over };
  return { tokenAddress: "Tok", agent: { token_id: 7, owner_account: SELLER, agent_uri: null, metadata_hash_hex: "ab", agent_wallet: SELLER, status: "Active" } as never, report };
}
const account = { address: BUYER, signer: {} as never };
const okIdentity = async (_e: string, payTo: string) => ({ ok: true, reason: "", checks: [], facts: ["adult"] as never, issuer: 0, validTo: null, account: payTo, proofUrl: "", required: ["adult"] as never });
const noProof = { file: null, path: "", reason: "test" } as never;

describe("buyer over A2A", () => {
  it("pays the registered agent's A2A endpoint to its agentWallet: activates a2a-x402, payment-required → payment-submitted → payment-completed", async () => {
    const fake = await fakeA2aSeller(SELLER);
    const { scheme, signed } = countingScheme();
    const client = await payingA2a(account, limits, seller(fake.url), fake.url, { scheme, sellerIdentity: okIdentity, buyerProof: noProof });
    const out = await client.ask("what?");
    expect(signed()).toBe(1);
    expect(fake.facilitator.settled).toBe(1);
    expect(fake.seen.map((s) => s.status)).toEqual([undefined, "payment-submitted"]);
    expect(fake.seen.every((s) => s.header === X402_EXTENSION_URI)).toBe(true);
    expect(out).toMatchObject({ paymentStatus: "payment-completed", transaction: "tx1", body: { status: "answered", answer: "42." } });
  });

  it("a free answer: payment-verified, no transaction", async () => {
    const fake = await fakeA2aSeller(SELLER, true);
    const client = await payingA2a(account, limits, seller(fake.url), fake.url, { scheme: countingScheme().scheme, sellerIdentity: okIdentity, buyerProof: noProof });
    const out = await client.ask("apple?");
    expect(fake.facilitator.settled).toBe(0);
    expect(out).toMatchObject({ paymentStatus: "payment-verified", transaction: "", body: { billable: false } });
  });

  it("refuses payTo other than the on-chain agentWallet before signing, and tells the seller payment-rejected", async () => {
    const fake = await fakeA2aSeller(IMPOSTOR);
    const { scheme, signed } = countingScheme();
    const client = await payingA2a(account, limits, seller(fake.url), fake.url, { scheme, sellerIdentity: okIdentity, buyerProof: noProof });
    await expect(client.ask("what?")).rejects.toBeInstanceOf(PaymentRefused);
    expect(signed()).toBe(0);
    expect(fake.seen.map((s) => s.status)).toEqual([undefined, "payment-rejected"]);
  });

  it("refuses an endpoint the trusted card does not advertise", async () => {
    const fake = await fakeA2aSeller(SELLER);
    const { scheme, signed } = countingScheme();
    const client = await payingA2a(account, limits, seller("https://va.example/a2a"), fake.url, { scheme, sellerIdentity: okIdentity, buyerProof: noProof });
    await expect(client.ask("what?")).rejects.toThrow(/advertises https:\/\/va.example\/a2a/);
    expect(signed()).toBe(0);
  });
});

describe("a2aEndpointOf", () => {
  const card = { protocolVersion: "0.3.0", preferredTransport: "JSONRPC", url: "https://va.example/a2a", services: [{ name: "agent-card", endpoint: "https://va.example/.well-known/agent-card.json" }] };
  it("reads url of an A2A 0.3 JSON-RPC card", () => expect(a2aEndpointOf(card)).toBe("https://va.example/a2a"));
  it("ignores a card whose url is the card itself (before A2A was added)", () =>
    expect(a2aEndpointOf({ ...card, url: "https://va.example/.well-known/agent-card.json" })).toBeNull());
  it("ignores cards without protocolVersion 0.3 or JSONRPC", () => {
    expect(a2aEndpointOf({ ...card, protocolVersion: undefined })).toBeNull();
    expect(a2aEndpointOf({ ...card, preferredTransport: "GRPC" })).toBeNull();
  });
  it("outcomeOf reads 0.3 tasks too", () =>
    expect(outcomeOf({ id: "t", status: { message: { metadata: { [X402.status]: "payment-verified" } } }, artifacts: [{ parts: [{ kind: "data", data: { x: 1 } }] }] })).toMatchObject({ paymentStatus: "payment-verified", body: { x: 1 } }));
});
