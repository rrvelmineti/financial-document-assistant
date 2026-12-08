/**
 * Interop: the official A2A JS client (@a2a-js/sdk 1.3.0, which speaks A2A 1.0 natively) talks to our A2A 0.3
 * endpoint through its v0.3 compat layer: it resolves a 0.3 Agent Card, picks the JSON-RPC transport from `url` +
 * `preferredTransport`, and runs the a2a-x402 Standalone flow (payment-required → payment-submitted →
 * payment-completed) against the real gateway with a fake facilitator, engine and Concordium verifier.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClientFactory, ClientFactoryOptions, DefaultAgentCardResolver, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { x402Client } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { A2A_PATH, A2A_PROTOCOL_VERSION, EXTENSIONS_HEADER, X402, X402_EXTENSION_URI } from "../src/a2a.js";
import { createApp } from "../src/app.js";
import { MemoryAuditStore } from "../src/audit.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";
import { BUYER_PROOF_EXTENSION } from "../src/identity.js";
import { ACCOUNT, buyerProof, fakeVerifier, NETWORK, TODAY } from "./fixtures/identity/synthetic.js";

const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";

class FakeFacilitator implements FacilitatorClient {
  settled = 0;
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "ccd:*": [FEE_PAYER] } };
  }
  async verify(_p: PaymentPayload, _r: PaymentRequirements): Promise<VerifyResponse> {
    return { isValid: true, payer: ACCOUNT };
  }
  async settle(_p: PaymentPayload, _r: PaymentRequirements): Promise<SettleResponse> {
    this.settled++;
    return { success: true, transaction: `sdktx${this.settled}`, network: NETWORK, payer: ACCOUNT };
  }
}

const verified = {
  status: "answered", answer: "Net income was $3.3 billion.", rejected_citations: [], model: "m", verifier_version: "quote-and-figure/3",
  citations: [{ chunk_id: 7, document_id: 1, filename: "fdic.pdf", page: 12, quote: "Net income was $3.3 billion", title: "FDIC", source_url: null }],
};
const engineFetch = (async () => new Response(JSON.stringify(verified), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

const config = {
  port: 0, publicUrl: "http://gateway.test", engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test",
  facilitatorToken: "", network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120,
  engineTimeoutMs: 90_000, facilitatorTimeoutMs: 90_000, databaseUrl: "", agentCardPath: "", agentTokenAddress: "", agentId: "",
  badgeCheckUrl: "https://badge.test", demoBuyerAddress: "", adminToken: "", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
  demoFaultInjection: false, proofFacts: ["adult"], verifierUrl: "https://verifier.test/v0/verify", sellerProofPath: "", anchor: null,
  requireBuyerProof: true,
} as Config;

let server: Server;
let base: string;
const facilitator = new FakeFacilitator();

beforeAll(async () => {
  const verifier = fakeVerifier(() => "ok");
  const app = createApp({ config, facilitator, audit: new MemoryAuditStore(), engineFetch, agentCard: null, badgeFetch: (async () => new Response("{}")) as typeof fetch, prove: { verifierFetch: verifier.fetchImpl, now: () => TODAY } });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** The A2A 0.3 card fields our make-card writes, pointing at this test server. */
const card = () => ({
  protocolVersion: A2A_PROTOCOL_VERSION, name: "VerifiedAnswers", description: "test", url: `${base}${A2A_PATH}`, preferredTransport: "JSONRPC",
  version: "1.0.0", defaultInputModes: ["text/plain"], defaultOutputModes: ["application/json"],
  capabilities: { streaming: false, pushNotifications: false, extensions: [{ uri: X402_EXTENSION_URI, required: true }] },
  skills: [{ id: "verified-financial-answer", name: "Verified financial answer", description: "d", tags: ["finance"] }],
});

describe("@a2a-js/sdk (legacy 0.3 compat) against POST /a2a", () => {
  it("resolves the 0.3 card, gets payment-required, pays, and gets payment-completed with a receipt", async () => {
    const cardFetch = (async () => new Response(JSON.stringify(card()), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ legacyCompat: { enabled: true } })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl: cardFetch, legacyCompat: { enabled: true } }),
    }));
    const client = await factory.createFromUrl(base);
    // a2a-x402 is a 0.3 extension: activate it with the 0.3 header name.
    const options = { serviceParameters: { [EXTENSIONS_HEADER]: X402_EXTENSION_URI } };
    const message = (extra: Record<string, unknown> = {}) => ({
      messageId: randomUUID(), contextId: "", taskId: "", role: 1, extensions: [], referenceTaskIds: [], metadata: undefined,
      parts: [{ content: { $case: "text" as const, value: "What was the FDIC's net income in 2024?" }, metadata: undefined, filename: "", mediaType: "" }],
      ...extra,
    });

    const first = (await client.sendMessage({ tenant: "", message: message() as never, configuration: undefined, metadata: undefined }, options)) as any;
    expect(first.id).toBeTruthy();
    const meta = first.status.message.metadata;
    expect(meta[X402.status]).toBe("payment-required");
    const required = meta[X402.required] as PaymentRequired;
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, amount: "50000", payTo: SELLER });

    const payload = await new x402Client()
      .register(NETWORK, { scheme: "exact", createPaymentPayload: async (v: number) => ({ x402Version: v, payload: { signedTransaction: { header: { sender: ACCOUNT } } } }) } as never)
      .registerExtension({
        key: BUYER_PROOF_EXTENSION,
        enrichPaymentPayload: async (p: PaymentPayload, r: PaymentRequired) => ({ ...p, extensions: { [BUYER_PROOF_EXTENSION]: { ...(r.extensions?.[BUYER_PROOF_EXTENSION] as object), proof: buyerProof() } } }),
      } as never)
      .setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] })
      .createPaymentPayload(required);

    const paid = (await client.sendMessage({
      tenant: "",
      message: message({ taskId: first.id, contextId: first.contextId, metadata: { [X402.status]: "payment-submitted", [X402.payload]: payload } }) as never,
      configuration: undefined, metadata: undefined,
    }, options)) as any;
    expect(paid.id).toBe(first.id);
    expect(paid.status.message.metadata[X402.status]).toBe("payment-completed");
    expect(paid.status.message.metadata[X402.receipts][0]).toMatchObject({ success: true, transaction: "sdktx1" });
    expect(facilitator.settled).toBe(1);
    const text = JSON.stringify(paid.artifacts);
    expect(text).toContain("Net income was $3.3 billion.");
  });
});
