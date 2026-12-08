/**
 * REQUIRE_BUYER_PROOF: the buyer's zero-knowledge identity proof (x402 extension concordium-buyer-proof), checked
 * before the facilitator verifies or settles anything, over POST /ask and the MCP tool. End to end through the real
 * x402 clients and middleware, with a fake facilitator, engine and Concordium verifier.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { wrapMCPClientWithPayment } from "@x402/mcp";
import { x402Client as x402CoreClient } from "@x402/core/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { createApp } from "../src/app.js";
import { MemoryAuditStore, verifyChain } from "../src/audit.js";
import { buyerProofExtensions } from "../src/buyer-proof.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";
import { BUYER_PROOF_EXTENSION, type ProofFile } from "../src/identity.js";
import { LIVE_BUYER, realBuyerProof, recordedVerifier } from "./fixtures/identity/real.js";
import { ACCOUNT, buyerProof, fakeVerifier, NETWORK, OTHER_ACCOUNT, OTHER_CRED_ID, TODAY } from "./fixtures/identity/synthetic.js";

const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = ACCOUNT; // the account opened by the synthetic credential

class FakeFacilitator implements FacilitatorClient {
  verified: PaymentRequirements[] = [];
  settled: PaymentRequirements[] = [];
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "ccd:*": [FEE_PAYER] } };
  }
  async verify(_p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(r);
    return { isValid: true, payer: BUYER };
  }
  async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
    this.settled.push(r);
    return { success: true, transaction: `tx${this.settled.length}`, network: NETWORK, payer: BUYER };
  }
}

const verified = {
  status: "answered", answer: "Net income was $3.3 billion.", rejected_citations: [], model: "m", question_id: 1, verifier_version: "quote-and-figure/3",
  citations: [{ chunk_id: 7, document_id: 1, filename: "fdic.pdf", page: 12, quote: "Net income was $3.3 billion", title: "FDIC", source_url: null }],
  verification: { verifier_version: "quote-and-figure/3", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 },
};
const engineCalls: string[] = [];
const engineFetch = (async (_url: string, init: RequestInit) => {
  engineCalls.push(JSON.parse(String(init.body)).question);
  return new Response(JSON.stringify(verified), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const baseConfig: Config = {
  port: 0, publicUrl: "http://gateway.test", engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test",
  facilitatorToken: "", network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120,
  engineTimeoutMs: 90_000, facilitatorTimeoutMs: 90_000, databaseUrl: "", agentCardPath: "", agentTokenAddress: "", agentId: "",
  badgeCheckUrl: "https://badge.test", demoBuyerAddress: "", adminToken: "", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
  demoFaultInjection: false, proofFacts: ["adult"], verifierUrl: "https://verifier.test/v0/verify", sellerProofPath: "", anchor: null,
  requireBuyerProof: true,
  verifierCacheSeconds: 0, // these tests count verifier calls per request; caching is tested on its own below
} as Config;

/** Stands in for the Concordium client scheme: a signed sponsored transaction from `sender`. */
const scheme = (sender: string) => ({
  scheme: "exact",
  createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { signedTransaction: { header: { sender }, nonce: Math.random() } } }),
});

/** The buyer's side of the extension: echo the declaration and add the proof (as buyer/src/buyer-proof.ts does). */
const attach = (proof: ProofFile | null) => ({
  key: BUYER_PROOF_EXTENSION,
  enrichPaymentPayload: async (payload: PaymentPayload, required: PaymentRequired) => {
    const decl = required.extensions?.[BUYER_PROOF_EXTENSION];
    if (!decl || !proof) return payload;
    return { ...payload, extensions: { ...payload.extensions, [BUYER_PROOF_EXTENSION]: { ...(decl as object), proof } } };
  },
});

let server: Server;
let base: string;
let facilitator: FakeFacilitator;
let audit: MemoryAuditStore;
let verifier: ReturnType<typeof fakeVerifier>;
let verifierMode: "ok" | "down" = "ok";

beforeAll(async () => {
  facilitator = new FakeFacilitator();
  audit = new MemoryAuditStore();
  verifier = fakeVerifier(() => verifierMode);
  const app = createApp({ config: baseConfig, facilitator, audit, engineFetch, agentCard: null, badgeFetch: (async () => new Response("{}")) as typeof fetch, prove: { verifierFetch: verifier.fetchImpl, now: () => TODAY } });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  facilitator.verified = [];
  facilitator.settled = [];
  verifier.calls.length = 0;
  verifierMode = "ok";
  engineCalls.length = 0;
});

const askHttp = (proof: ProofFile | null, sender = BUYER, question = "verified: what was net income?") => {
  const client = new x402Client().register(NETWORK, scheme(sender) as never).registerExtension(attach(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
  return wrapFetchWithPayment(fetch, client)(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
};
const refusalOf = (res: Response) => (res.status === 402 ? decodePaymentRequiredHeader(res.headers.get("payment-required")!).error : null);
const lastRecord = async () => (await audit.latest(1))[0];

describe("the 402 declares the requirement", () => {
  it("in PaymentRequired.extensions['concordium-buyer-proof'], with the facts, binding and verifier", async () => {
    const r = await fetch(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"question":"verified?"}' });
    expect(r.status).toBe(402);
    const required = decodePaymentRequiredHeader(r.headers.get("payment-required")!);
    expect(required.extensions?.[BUYER_PROOF_EXTENSION]).toMatchObject({
      info: { version: 1, required: true, facts: ["adult"], binding: "account", network: NETWORK, issuers: [0, 2, 3, 4, 5], verifier: "https://verifier.test/v0/verify" },
      schema: { required: ["proof"] },
    });
  });

  it("names the sanctioned-country list only when not-sanctioned is required", () => {
    const info = (c: Config) => (buyerProofExtensions(c)?.[BUYER_PROOF_EXTENSION] as { info: Record<string, unknown> }).info;
    expect(info(baseConfig)).not.toHaveProperty("sanctioned_countries");
    expect(info({ ...baseConfig, proofFacts: ["adult", "not-sanctioned"], sanctionedCountries: ["IR", "KP"] })).toMatchObject({
      facts: ["adult", "not-sanctioned"], sanctioned_countries: ["IR", "KP"],
    });
  });

  it("not at all when REQUIRE_BUYER_PROOF is off", () => {
    expect(buyerProofExtensions({ ...baseConfig, requireBuyerProof: false })).toBeUndefined();
    expect(Object.keys(buyerProofExtensions(baseConfig)!)).toEqual([BUYER_PROOF_EXTENSION]);
  });
});

describe("POST /ask with REQUIRE_BUYER_PROOF=1", () => {
  it("refuses a buyer without a proof: buyer_proof_required, nothing verified or settled, balance unchanged, audit says missing", async () => {
    const res = await askHttp(null);
    expect(res.status).toBe(402);
    expect(refusalOf(res)).toBe("buyer_proof_required");
    expect([facilitator.verified.length, facilitator.settled.length, verifier.calls.length, engineCalls.length]).toEqual([0, 0, 0, 0]);
    const row = await lastRecord();
    expect(row.record).toMatchObject({
      buyer_proof: "missing",
      request: { question: "verified: what was net income?" },
      result: { status: "buyer_proof_required", billable: false },
      payment: { payer: BUYER, settlement_status: "not_attempted", transaction: null, error: "buyer_proof_required" },
    });
    expect(JSON.parse(row.record_json)).toMatchObject({ buyer_proof: "missing", settlement_status: "not_attempted" });
  });

  it("refuses a proof made for another account: buyer_proof_invalid, without asking the verifier", async () => {
    const res = await askHttp(buyerProof({ account: OTHER_ACCOUNT, credId: OTHER_CRED_ID }));
    expect(refusalOf(res)).toBe("buyer_proof_invalid");
    expect([facilitator.verified.length, facilitator.settled.length, verifier.calls.length]).toEqual([0, 0, 0]);
    expect((await lastRecord()).record.buyer_proof).toBe("invalid");
  });

  it("refuses the buyer's own proof sent by another payer (the credential is not the paying account's)", async () => {
    const res = await askHttp(buyerProof(), OTHER_ACCOUNT);
    expect(refusalOf(res)).toBe("buyer_proof_invalid");
    expect([facilitator.verified.length, facilitator.settled.length]).toEqual([0, 0]);
  });

  it("refuses when Concordium's verifier cannot be reached (never a pass)", async () => {
    verifierMode = "down";
    const res = await askHttp(buyerProof());
    expect(refusalOf(res)).toBe("buyer_proof_invalid");
    expect([facilitator.verified.length, facilitator.settled.length, verifier.calls.length]).toEqual([0, 0, 1]);
  });

  it("refuses a proof that does not show the required facts", async () => {
    const proof = buyerProof();
    proof.presentation.verifiableCredential[0].credentialSubject.statement = [{ type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: "20300101" }] as never;
    expect(refusalOf(await askHttp(proof))).toBe("buyer_proof_invalid");
    expect(facilitator.verified).toHaveLength(0);
  });

  it("accepts a valid proof from the paying account: verified, settled, and the audit record says verified (and nothing else about the buyer)", async () => {
    const res = await askHttp(buyerProof());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ billable: true, status: "answered" });
    expect([facilitator.verified.length, facilitator.settled.length, verifier.calls.length]).toEqual([1, 1, 1]);
    const row = (await audit.get(body.audit_id))!;
    expect(row.record.buyer_proof).toBe("verified");
    expect(row.record.payment).toMatchObject({ settlement_status: "settled", payer: BUYER });
    expect(JSON.parse(row.record_json)).toMatchObject({ buyer_proof: "verified", settlement_status: "settled" });
    const stored = JSON.stringify(row.record);
    expect(stored).not.toContain("did:ccd");
    expect(stored).not.toContain("dob");
    expect(verifyChain(await audit.list(0, 1000))).toMatchObject({ ok: true });
  });

  it("with VERIFIER_CACHE_SECONDS=0, asks the verifier on every request: two paid questions, two verifier calls", async () => {
    await askHttp(buyerProof());
    await askHttp(buyerProof());
    expect(verifier.calls).toHaveLength(2);
    expect(facilitator.settled).toHaveLength(2);
  });
});

describe("the MCP tool with REQUIRE_BUYER_PROOF=1", () => {
  const connect = async (proof: ProofFile | null) => {
    const payments = new x402CoreClient().register(NETWORK, scheme(BUYER) as never).registerExtension(attach(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
    const client = wrapMCPClientWithPayment(new Client({ name: "test-buyer", version: "1.0.0" }), payments, { autoPayment: true });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    return client;
  };

  it("declares the requirement and refuses a buyer without a proof before the facilitator is called", async () => {
    const client = await connect(null);
    try {
      const result = await client.callTool("ask_verified", { question: "verified: over MCP?" }).catch((e: unknown) => ({ thrown: e }));
      const text = JSON.stringify(result);
      expect(text).toContain("buyer_proof_required");
      expect([facilitator.verified.length, facilitator.settled.length, engineCalls.length]).toEqual([0, 0, 0]);
      const row = await lastRecord();
      expect(row.record).toMatchObject({ buyer_proof: "missing", request: { transport: "mcp", question: "verified: over MCP?" }, payment: { settlement_status: "not_attempted" } });
    } finally {
      await client.close();
    }
  });

  it("settles with a valid proof and records buyer_proof: verified", async () => {
    const client = await connect(buyerProof());
    try {
      const result = await client.callTool("ask_verified", { question: "verified: over MCP?" });
      expect(result.isError).toBeFalsy();
      expect([facilitator.verified.length, facilitator.settled.length, verifier.calls.length]).toEqual([1, 1, 1]);
      const row = await lastRecord();
      expect(row.record).toMatchObject({ buyer_proof: "verified", request: { transport: "mcp" }, payment: { settlement_status: "settled" } });
    } finally {
      await client.close();
    }
  });
});

describe("the real demo buyer proof (buyer/proofs/demo-buyer.json)", () => {
  it("pays a gateway that requires buyer proofs: verified, settled, recorded as verified (verifier answer recorded)", async () => {
    const fac = new FakeFacilitator();
    const store = new MemoryAuditStore();
    const v = recordedVerifier();
    const app = createApp({ config: baseConfig, facilitator: fac, audit: store, engineFetch, agentCard: null, badgeFetch: (async () => new Response("{}")) as typeof fetch, prove: { verifierFetch: v.fetchImpl, now: () => TODAY } });
    const srv = await new Promise<Server>((resolve) => { const x = app.listen(0, () => resolve(x)); });
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/ask`;
      const pay = (proof: ProofFile | null, sender: string) =>
        wrapFetchWithPayment(fetch, new x402Client().register(NETWORK, scheme(sender) as never).registerExtension(attach(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] }))(
          url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "verified: net income?" }) });
      const res = await pay(realBuyerProof(), LIVE_BUYER);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect([fac.verified.length, fac.settled.length, v.calls.length]).toEqual([1, 1, 1]);
      expect((await store.get(body.audit_id))!.record).toMatchObject({ buyer_proof: "verified", payment: { settlement_status: "settled" } }); // (the fake facilitator names its own payer)
      // the same proof from another paying account is refused, and nothing reaches the facilitator
      expect(refusalOf(await pay(realBuyerProof(), ACCOUNT))).toBe("buyer_proof_invalid");
      expect([fac.verified.length, fac.settled.length]).toEqual([1, 1]);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe("the hosted verifier's answer is cached (VERIFIER_CACHE_SECONDS)", () => {
  it("asks the verifier once per proof, still checks binding and account on every call, and asks again after expiry", async () => {
    let now = TODAY.getTime();
    const v = fakeVerifier(() => "ok");
    const fac = new FakeFacilitator();
    const store = new MemoryAuditStore();
    const app = createApp({
      config: { ...baseConfig, verifierCacheSeconds: 60 }, facilitator: fac, audit: store, engineFetch, agentCard: null,
      badgeFetch: (async () => new Response("{}")) as typeof fetch, prove: { verifierFetch: v.fetchImpl, now: () => new Date(now) },
    });
    const s = await new Promise<Server>((resolve) => { const x = app.listen(0, () => resolve(x)); });
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const ask = (proof: ProofFile, sender = BUYER) => {
      const client = new x402Client().register(NETWORK, scheme(sender) as never).registerExtension(attach(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
      return wrapFetchWithPayment(fetch, client)(`${url}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "verified: net income?" }) });
    };
    try {
      const proof = buyerProof();
      expect((await ask(proof)).status).toBe(200);
      expect((await ask(proof)).status).toBe(200);
      expect(v.calls).toHaveLength(1); // the second call reused the acceptance
      // The same, cached proof presented by another account still fails: the account check is not cached.
      const stolen = await ask(proof, OTHER_ACCOUNT);
      expect(stolen.status).toBe(402);
      expect(fac.settled).toHaveLength(2);
      now += 61_000; // past the cache's lifetime: asked again
      expect((await ask(proof)).status).toBe(200);
      expect(v.calls).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });
});
