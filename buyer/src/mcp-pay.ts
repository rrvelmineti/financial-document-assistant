/**
 * The buyer as an MCP client that pays: the MCP SDK client wrapped with the x402 MCP client (@x402/mcp), with the
 * same rules as payingFetch, checked after the seller's PaymentRequired arrives and BEFORE the key signs anything:
 *   - the MCP endpoint being paid must be the one the registered, trusted agent's card advertises;
 *   - payTo must be that agent's on-chain agentWallet;
 *   - only the expected network and asset, and only up to a budget.
 * A refusal aborts payment creation inside the x402 client, so nothing is signed or submitted.
 */
import type { AccountSigner } from "@concordium/web-sdk";
import { AccountAddress } from "@concordium/web-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import { x402Client } from "@x402/core/client";
import type { SchemeNetworkClient } from "@x402/core/types";
import { wrapMCPClientWithPayment, type x402MCPClient, type x402MCPToolCallResult } from "@x402/mcp";
import { type Limits, type Offer, PaymentRefused, type SellerLookup, vetOffer } from "./pay.js";
import { type BuyerProof, buyerProofExtension, type BuyerProofUse, buyerProofUse, loadBuyerProof } from "./buyer-proof.js";
import { type SellerIdentity, type SellerIdentityCheck, sellerIdentityRefusal, sellerProofChecker } from "./seller-identity.js";
import type { RegisteredSeller } from "./registry.js";
import { nonceViaWalletProxy, viaWalletProxy } from "./wallet.js";

export const MCP_TOOL = "ask_verified";

export interface McpPayOptions {
  /** Called with every PaymentRequired offer, before it is vetted. */
  onOffer?: (offer: Offer, endpoint: string) => void;
  onSeller?: (seller: RegisteredSeller | null, endpoint: string) => void;
  onSellerIdentity?: (identity: SellerIdentity, endpoint: string) => void;
  /** Checks the seller's identity proof (default: sellerProofChecker() from the environment). */
  sellerIdentity?: SellerIdentityCheck;
  /** The buyer's own identity proof, attached when the seller requires one (default: loadBuyerProof(address)). */
  buyerProof?: BuyerProof;
  onBuyerProof?: (use: BuyerProofUse, endpoint: string) => void;
  /** Replaces the Concordium exact scheme (tests only). */
  scheme?: SchemeNetworkClient;
  /** Replaces the transport's fetch (tests only). */
  fetchImpl?: typeof fetch;
}

export interface PayingMcp {
  client: x402MCPClient;
  /** Calls ask_verified; throws PaymentRefused if the buyer's rules refused the offer (nothing was signed). */
  ask(question: string): Promise<x402MCPToolCallResult>;
  close(): Promise<void>;
}

/** Connects to `endpoint` (an MCP Streamable HTTP URL) as a buyer that pays only what passes the rules. */
export async function payingMcp(account: { address: string; signer: AccountSigner }, limits: Limits, lookup: SellerLookup, endpoint: string, options: McpPayOptions = {}): Promise<PayingMcp> {
  const { onOffer, onSeller, onSellerIdentity, onBuyerProof } = options;
  const sellerIdentity = options.sellerIdentity ?? sellerProofChecker();
  const buyerProof = options.buyerProof ?? loadBuyerProof(account.address);
  let scheme = options.scheme;
  if (!scheme) {
    const concordium = new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(account.address), signer: account.signer });
    scheme = viaWalletProxy() ? nonceViaWalletProxy(concordium) : concordium;
  }
  let refusal: PaymentRefused | null = null;
  const payments = new x402Client()
    .register("ccd:*", scheme)
    .setSpendControls({ allowedAssets: [{ network: limits.network as `${string}:${string}`, asset: limits.asset, maxAmountPerPayment: limits.maxAmount.toString() }] })
    .registerExtension(buyerProofExtension(buyerProof))
    .onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: offer }) => {
      onOffer?.(offer, endpoint);
      const seller = await lookup(endpoint);
      onSeller?.(seller, endpoint);
      let reason = vetOffer(offer, endpoint, seller, limits, "mcp");
      if (!reason) {
        const identity = await sellerIdentity(endpoint, offer.payTo, offer.network);
        onSellerIdentity?.(identity, endpoint);
        if (!identity.ok) reason = sellerIdentityRefusal(identity);
      }
      if (!reason) {
        const use = buyerProofUse(paymentRequired, buyerProof);
        if (use) onBuyerProof?.(use, endpoint);
        return undefined;
      }
      refusal = new PaymentRefused(reason, offer);
      return { abort: true, reason };
    });
  const client = wrapMCPClientWithPayment(new Client({ name: "verifiedanswers-buyer", version: "1.0.0" }), payments, { autoPayment: true });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), options.fetchImpl ? { fetch: options.fetchImpl } : undefined));
  return {
    client,
    async ask(question: string) {
      refusal = null;
      try {
        return await client.callTool(MCP_TOOL, { question }, { timeout: 180_000 });
      } catch (error) {
        throw refusal ?? error;
      }
    },
    close: () => client.close(),
  };
}

/** The tool's JSON body (the same fields as POST /ask), from structuredContent or the first text item. */
export function toolBody(result: { structuredContent?: Record<string, unknown>; content: Array<{ type: string; text?: string }> }): Record<string, any> {
  if (result.structuredContent) return result.structuredContent as Record<string, any>;
  const text = result.content.find((c) => c.type === "text")?.text;
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: text };
  }
}
