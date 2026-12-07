/**
 * The buyer as a paying MCP client, against local fake MCP sellers built with @x402/mcp: it pays the MCP endpoint
 * the trusted agent's card advertises, to the on-chain agentWallet, and refuses anything else before signing.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createPaymentWrapper, x402ResourceServer } from "@x402/mcp";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { z } from "zod";
import { payingMcp, toolBody } from "../src/mcp-pay.js";
import { knownSellers, type Limits, PaymentRefused, vetOffer } from "../src/pay.js";
import { type RegisteredSeller, TESTNET_CAIP2, type TrustReport } from "../src/registry.js";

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

/** A fake MCP seller with one paid tool, asking to be paid to `payTo`. */
async function fakeMcpSeller(payTo: string) {
  const facilitator = new FakeFacilitator();
  const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactConcordiumScheme());
  await resourceServer.initialize();
  const accepts = await resourceServer.buildPaymentRequirements({ scheme: "exact", network: NETWORK, payTo, price: { amount: "50000", asset: "CCD" } });
  const paid = createPaymentWrapper(resourceServer, { accepts });
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const server = new McpServer({ name: "fake", version: "1.0.0" });
    server.registerTool("ask_verified", { description: "fake", inputSchema: { question: z.string() } },
      paid(async () => {
        const body = { status: "answered", billable: true, answer: "42.", citations: [] };
        return { content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body };
      }) as never);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void transport.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  servers.push(http);
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, facilitator };
}

function countingScheme() {
  let signed = 0;
  return {
    scheme: {
      scheme: "exact",
      createPaymentPayload: async (x402Version: number) => (signed++, { x402Version, payload: { sender: BUYER, signedTransaction: { header: { sender: BUYER } } } }),
    } as never,
    signed: () => signed,
  };
}

function seller(mcpEndpoint: string, over: Partial<TrustReport> = {}): RegisteredSeller {
  const report: TrustReport = { ok: true, checks: [], card: {}, endpoint: "https://va.example/ask", mcpEndpoint, agentWallet: SELLER, ...over };
  return { tokenAddress: "Tok", agent: { token_id: 7, token_address: "Tok", owner_account: SELLER, agent_uri: null, metadata_hash_hex: "ab", agent_wallet: SELLER, status: "Active" } as never, report };
}

const account = { address: BUYER, signer: {} as never };

/** A seller-identity check that passes (or not), and records what it was asked. */
function identity(ok = true) {
  const asked: string[] = [];
  const check = async (endpoint: string, payTo: string) => {
    asked.push(`${endpoint} ${payTo}`);
    return { ok, reason: ok ? "" : "no seller proof", checks: [], facts: ok ? (["adult"] as never) : [], issuer: 0, validTo: null, account: payTo, proofUrl: "", required: ["adult"] as never };
  };
  return { check, asked };
}

describe("buyer over MCP", () => {
  it("pays the registered agent's MCP endpoint, to its on-chain agentWallet", async () => {
    const fake = await fakeMcpSeller(SELLER);
    const { scheme, signed } = countingScheme();
    const id = identity();
    const client = await payingMcp(account, limits, knownSellers(seller(fake.url)), fake.url, { scheme, sellerIdentity: id.check });
    const result = await client.ask("what?");
    await client.close();
    expect(id.asked).toEqual([`${fake.url} ${SELLER}`]);
    expect(signed()).toBe(1);
    expect(fake.facilitator.settled).toBe(1);
    expect(result.paymentResponse?.transaction).toBe("tx1");
    expect(toolBody(result)).toMatchObject({ status: "answered", answer: "42." });
  });

  it("refuses an MCP seller without a valid identity proof, before signing", async () => {
    const fake = await fakeMcpSeller(SELLER);
    const { scheme, signed } = countingScheme();
    const client = await payingMcp(account, limits, knownSellers(seller(fake.url)), fake.url, { scheme, sellerIdentity: identity(false).check });
    const error = await client.ask("what?").catch((e) => e);
    await client.close();
    expect(error).toBeInstanceOf(PaymentRefused);
    expect(error.reason).toBe("seller_identity_not_verified: no seller proof");
    expect(signed()).toBe(0);
    expect(fake.facilitator.settled).toBe(0);
  });

  it("refuses an MCP seller whose payTo is not the on-chain agentWallet, before signing", async () => {
    const fake = await fakeMcpSeller(IMPOSTOR);
    const { scheme, signed } = countingScheme();
    const client = await payingMcp(account, limits, knownSellers(seller(fake.url)), fake.url, { scheme });
    const error = await client.ask("what?").catch((e) => e);
    await client.close();
    expect(error).toBeInstanceOf(PaymentRefused);
    expect(error.reason).toContain("is not the agentWallet registered on chain");
    expect(signed()).toBe(0);
    expect(fake.facilitator.settled).toBe(0);
  });

  it("refuses an MCP endpoint that the trusted card does not advertise, before signing", async () => {
    const fake = await fakeMcpSeller(SELLER);
    const { scheme, signed } = countingScheme();
    const client = await payingMcp(account, limits, async () => seller("https://va.example/mcp"), fake.url, { scheme });
    const error = await client.ask("what?").catch((e) => e);
    await client.close();
    expect(error).toBeInstanceOf(PaymentRefused);
    expect(error.reason).toContain("advertises https://va.example/mcp");
    expect(signed()).toBe(0);
  });

  it("vets MCP offers against the card's MCP endpoint, not its HTTP one", () => {
    const offer = { scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: SELLER };
    const s = seller("https://va.example/mcp");
    expect(vetOffer(offer, "https://va.example/mcp", s, limits, "mcp")).toBeNull();
    expect(vetOffer(offer, "https://va.example/ask", s, limits, "mcp")).toContain("advertises https://va.example/mcp");
    expect(vetOffer(offer, "https://va.example/mcp", seller("x", { mcpEndpoint: null }), limits, "mcp")).toContain("no MCP endpoint");
    expect(vetOffer(offer, "https://va.example/ask", s, limits)).toBeNull();
  });
});
