/**
 * Paying over x402 with the buyer's own rules on top of the protocol. Every rule is checked after the
 * seller's 402 arrives and BEFORE the buyer's key signs anything:
 *   - the URL being paid must be the x402 endpoint of an agent in the Concordium Agent Registry,
 *     and that agent must pass every trust check (card hash pinned on chain, valid badge, ...);
 *   - payTo must be that agent's on-chain agentWallet;
 *   - only the expected network and asset, and only up to a budget;
 *   - the seller's zero-knowledge identity proof (/.well-known/concordium-proof.json) must be bound to this origin
 *     and payTo, checked by Concordium's testnet verifier, and prove the required facts (seller-identity.ts).
 * When the seller requires a buyer identity proof (x402 extension concordium-buyer-proof), the buyer attaches its
 * own proof file from /prove (buyer-proof.ts); the seller checks it before verifying or settling the payment.
 * A refusal aborts payment creation inside the x402 client, so no transaction is signed and nothing can be
 * submitted: the buyer's balance cannot change.
 */
import type { AccountSigner } from "@concordium/web-sdk";
import { AccountAddress } from "@concordium/web-sdk";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import type { SchemeNetworkClient } from "@x402/core/types";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { type RegisteredSeller, sameEndpoint } from "./registry.js";
import { type BuyerProof, buyerProofExtension, type BuyerProofUse, buyerProofUse, loadBuyerProof } from "./buyer-proof.js";
import { type SellerIdentity, type SellerIdentityCheck, sellerIdentityRefusal, sellerProofChecker } from "./seller-identity.js";
import { nonceViaWalletProxy, viaWalletProxy } from "./wallet.js";

export interface Rules {
  network: string;
  asset: string;
  payTo: string;
  /** Largest payment we accept, in the asset's smallest unit. */
  maxAmount: bigint;
}

/** The rules that do not depend on the seller: payTo comes from the registry, per seller. */
export type Limits = Omit<Rules, "payTo">;

export interface Offer {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
}

/**
 * An offer's price for display: a CCD amount in microCCD shows as CCD ("50000" → "0.05 CCD").
 * Display only; the offer itself, and what is signed, keep the microCCD amount.
 */
export function offerPrice(offer: Pick<Offer, "amount" | "asset">): string {
  if (offer.asset !== "CCD" || !/^\d+$/.test(offer.amount)) return `${offer.amount} ${offer.asset}`;
  const micro = BigInt(offer.amount);
  const whole = micro / 1_000_000n;
  const fraction = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""} CCD`;
}

/** Why an offer breaks the buyer's rules, or null when it is acceptable. */
export function refuse(offer: Offer, rules: Rules): string | null {
  if (offer.scheme !== "exact") return `unexpected scheme ${offer.scheme}`;
  if (offer.network !== rules.network) return `wrong network ${offer.network}`;
  if (offer.asset !== rules.asset) return `unexpected asset ${offer.asset}`;
  if (offer.payTo !== rules.payTo) return `payTo ${offer.payTo} is not the agentWallet registered on chain (${rules.payTo})`;
  if (!/^\d+$/.test(offer.amount) || BigInt(offer.amount) > rules.maxAmount) return `price ${offer.amount} is over the budget ${rules.maxAmount}`;
  return null;
}

/** Which of the card's paid endpoints is being paid: the HTTP x402 route or the MCP tool endpoint. */
export type Via = "x402" | "mcp" | "a2a";

/** Why paying `offer` at `endpoint` is refused, given what the registry says serves that endpoint. */
export function vetOffer(offer: Offer, endpoint: string, seller: RegisteredSeller | null, limits: Limits, via: Via = "x402"): string | null {
  const kind = via === "mcp" ? "MCP" : via === "a2a" ? "A2A" : "x402";
  if (!seller) return `${endpoint} is not the ${kind} endpoint of any agent in the Concordium Agent Registry`;
  const { report, agent } = seller;
  const advertised = via === "mcp" ? report.mcpEndpoint : via === "a2a" ? report.a2aEndpoint : report.endpoint;
  if (!advertised || !sameEndpoint(advertised, endpoint)) {
    return `agent ${agent.token_id} advertises ${advertised ?? `no ${kind} endpoint`}, not ${endpoint}`;
  }
  if (!report.ok) return `agent ${agent.token_id} fails the trust checks: ${report.checks.filter((c) => !c.ok).map((c) => c.name).join("; ")}`;
  if (!report.agentWallet) return `agent ${agent.token_id} has no agentWallet on chain`;
  return refuse(offer, { ...limits, payTo: report.agentWallet });
}

/** Finds the registered agent that serves an x402 endpoint, or null. See registry.findSellerByEndpoint. */
export type SellerLookup = (endpoint: string) => Promise<RegisteredSeller | null>;

/** A lookup that knows only sellers already verified (e.g. the one found in steps 1 to 3 of the demo), by their HTTP or MCP endpoint. */
export const knownSellers =
  (...sellers: RegisteredSeller[]): SellerLookup =>
  async (endpoint) =>
    sellers.find((s) => [s.report.endpoint, s.report.mcpEndpoint, s.report.a2aEndpoint].some((e) => e && sameEndpoint(e, endpoint))) ?? null;

/** Thrown when the buyer refuses an offer. Nothing was signed. */
export class PaymentRefused extends Error {
  constructor(readonly reason: string, readonly offer: Offer) {
    super(`Refused to pay before signing: ${reason}`);
    this.name = "PaymentRefused";
  }
}

/** Wraps a signer to count the signatures it makes, so the demo and the tests can show none were made. */
export function countingSigner(signer: AccountSigner): AccountSigner & { signatures: () => number } {
  let count = 0;
  return {
    sign: (digest) => {
      count++;
      return signer.sign(digest);
    },
    getSignatureCount: () => signer.getSignatureCount(),
    signatures: () => count,
  };
}

export interface PayOptions {
  /** Called with every 402 offer, before it is vetted. */
  onOffer?: (offer: Offer, endpoint: string) => void;
  /** Called with what the registry says serves the endpoint (null: nothing registered). */
  onSeller?: (seller: RegisteredSeller | null, endpoint: string) => void;
  /** Called with the result of the seller's identity-proof check (after the offer passed the other rules). */
  onSellerIdentity?: (identity: SellerIdentity, endpoint: string) => void;
  /** Called when an offer passed every rule, just before the buyer's key signs it. */
  onVetted?: (offer: Offer, endpoint: string, seller: RegisteredSeller) => void;
  /** Checks the seller's identity proof (default: sellerProofChecker() from the environment; cached per seller). */
  sellerIdentity?: SellerIdentityCheck;
  /** The buyer's own identity proof, attached when the seller requires one (default: loadBuyerProof(address)). */
  buyerProof?: BuyerProof;
  /** Called when the seller's offer requires a buyer identity proof, with whether ours is attached. */
  onBuyerProof?: (use: BuyerProofUse, endpoint: string) => void;
  /** The fetch that carries the paid request (tests and the demo's hijack case route it elsewhere). */
  fetchImpl?: typeof fetch;
  /** Replaces the Concordium exact scheme (tests only). */
  scheme?: SchemeNetworkClient;
}

/**
 * fetch(url, init) that pays x402 offers only when every rule above holds; otherwise it throws PaymentRefused
 * before the buyer's signer is asked for anything.
 */
export function payingFetch(account: { address: string; signer: AccountSigner }, limits: Limits, lookup: SellerLookup, options: PayOptions = {}) {
  const { onOffer, onSeller, onSellerIdentity, onVetted, onBuyerProof, fetchImpl = fetch } = options;
  const sellerIdentity = options.sellerIdentity ?? sellerProofChecker();
  const buyerProof = options.buyerProof ?? loadBuyerProof(account.address);
  let scheme = options.scheme;
  if (!scheme) {
    const concordium = new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(account.address), signer: account.signer });
    scheme = viaWalletProxy() ? nonceViaWalletProxy(concordium) : concordium;
  }

  return async (endpoint: string, init?: RequestInit): Promise<Response> => {
    let refusal: PaymentRefused | null = null;
    const client = new x402Client()
      .register("ccd:*", scheme)
      .setSpendControls({ allowedAssets: [{ network: limits.network as `${string}:${string}`, asset: limits.asset, maxAmountPerPayment: limits.maxAmount.toString() }] })
      .registerExtension(buyerProofExtension(buyerProof))
      .onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: offer }) => {
        onOffer?.(offer, endpoint);
        const seller = await lookup(endpoint);
        onSeller?.(seller, endpoint);
        let reason = vetOffer(offer, endpoint, seller, limits);
        if (!reason) {
          const identity = await sellerIdentity(endpoint, offer.payTo, offer.network);
          onSellerIdentity?.(identity, endpoint);
          if (!identity.ok) reason = sellerIdentityRefusal(identity);
        }
        if (!reason) {
          onVetted?.(offer, endpoint, seller!);
          const use = buyerProofUse(paymentRequired, buyerProof);
          if (use) onBuyerProof?.(use, endpoint);
          return undefined;
        }
        refusal = new PaymentRefused(reason, offer);
        return { abort: true, reason };
      });
    try {
      return await wrapFetchWithPayment(fetchImpl, client)(endpoint, init);
    } catch (error) {
      throw refusal ?? error;
    }
  };
}
