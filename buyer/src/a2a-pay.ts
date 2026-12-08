/**
 * The buyer as an A2A client that pays: the official A2A JS client (@a2a-js/sdk, v0.3 compat layer) for the
 * transport, and the x402 client for the a2a-x402 v0.2 Standalone flow:
 *   1. message/send with the question → Task `input-required`, x402.payment.status "payment-required".
 *   2. The buyer's rules run BEFORE the key signs anything (the same as payingFetch and payingMcp):
 *      - the A2A endpoint must be the one the registered, trusted agent's hash-pinned card advertises;
 *      - payTo must be that agent's on-chain agentWallet;
 *      - only the expected network and asset, and only up to a budget;
 *      - the seller's zero-knowledge identity proof must check out.
 *      A refusal sends "payment-rejected" (nothing signed) and throws PaymentRefused.
 *   3. message/send with the same taskId and "payment-submitted" + the signed payload (and our buyer proof).
 *
 * The client is built from the card bytes the trust checks already verified (no second fetch of the card).
 */
import { randomUUID } from "node:crypto";
import type { AccountSigner } from "@concordium/web-sdk";
import { AccountAddress } from "@concordium/web-sdk";
import { ClientFactory, ClientFactoryOptions, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import { parseLegacyAgentCard } from "@a2a-js/sdk/compat/v0_3/client";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired, SchemeNetworkClient } from "@x402/core/types";
import { type BuyerProof, buyerProofExtension, type BuyerProofUse, buyerProofUse, loadBuyerProof } from "./buyer-proof.js";
import { type Limits, type Offer, PaymentRefused, vetOffer } from "./pay.js";
import type { RegisteredSeller } from "./registry.js";
import { type SellerIdentity, type SellerIdentityCheck, sellerIdentityRefusal, sellerProofChecker } from "./seller-identity.js";
import { nonceViaWalletProxy, viaWalletProxy } from "./wallet.js";

/** a2a-x402 v0.2: "Implementations of this extension MUST use this URI for declaration and activation." */
export const X402_EXTENSION_URI = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
/** The A2A 0.3 activation header (A2A 1.0 renamed it A2A-Extensions; a2a-x402 is a 0.3 extension). */
export const EXTENSIONS_HEADER = "X-A2A-Extensions";
export const X402 = {
  status: "x402.payment.status",
  required: "x402.payment.required",
  payload: "x402.payment.payload",
  receipts: "x402.payment.receipts",
  error: "x402.payment.error",
} as const;

export interface A2aPayOptions {
  onOffer?: (offer: Offer, endpoint: string) => void;
  onSellerIdentity?: (identity: SellerIdentity, endpoint: string) => void;
  sellerIdentity?: SellerIdentityCheck;
  buyerProof?: BuyerProof;
  onBuyerProof?: (use: BuyerProofUse, endpoint: string) => void;
  /** Called with the task after payment-required, before anything is signed. */
  onPaymentRequired?: (taskId: string, required: PaymentRequired) => void;
  /** Replaces the Concordium exact scheme (tests only). */
  scheme?: SchemeNetworkClient;
  /** Replaces the transport's fetch (tests only). */
  fetchImpl?: typeof fetch;
}

export interface A2aReceipt {
  success: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  errorReason?: string;
}

export interface A2aOutcome {
  taskId: string;
  /** The final x402.payment.status: payment-completed (charged), payment-verified (free) or payment-failed. */
  paymentStatus: string;
  paymentError: string | null;
  receipts: A2aReceipt[];
  /** The answer body (the same fields as POST /ask), from the task's data artifact; {} if none. */
  body: Record<string, any>;
  /** The settlement transaction, if this answer was charged. */
  transaction: string;
}

/** The plain JSON value of a proto-shaped part (`{content: {$case, value}}`) or a 0.3 part (`{kind, data}`). */
const dataOf = (part: any): Record<string, any> | null =>
  part?.content?.$case === "data" ? part.content.value : part?.kind === "data" ? part.data : null;

export function outcomeOf(task: any): A2aOutcome {
  const meta = task?.status?.message?.metadata ?? {};
  const receipts = (Array.isArray(meta[X402.receipts]) ? meta[X402.receipts] : []) as A2aReceipt[];
  const body = (task?.artifacts ?? []).flatMap((a: any) => a?.parts ?? []).map(dataOf).find(Boolean) ?? {};
  const last = receipts.at(-1);
  const transaction = meta[X402.status] === "payment-completed" && last?.success && last.transaction ? last.transaction : "";
  return { taskId: task?.id ?? "", paymentStatus: String(meta[X402.status] ?? ""), paymentError: meta[X402.error] ?? null, receipts, body, transaction };
}

export interface PayingA2a {
  /** Asks one question; throws PaymentRefused if the buyer's rules refused the offer (nothing was signed). */
  ask(question: string): Promise<A2aOutcome>;
}

/** An A2A client for `seller`'s A2A endpoint (`endpoint`) that pays only what passes the buyer's rules. */
export async function payingA2a(
  account: { address: string; signer: AccountSigner }, limits: Limits, seller: RegisteredSeller, endpoint: string, options: A2aPayOptions = {},
): Promise<PayingA2a> {
  const { onOffer, onSellerIdentity, onBuyerProof, onPaymentRequired } = options;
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
      let reason = vetOffer(offer, endpoint, seller, limits, "a2a");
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

  // The verified card, read as an A2A 0.3 card whose url is `endpoint` (the caller checked it is the advertised one).
  const card = parseLegacyAgentCard({ ...seller.report.card, url: endpoint, protocolVersion: seller.report.card?.protocolVersion ?? "0.3.0", preferredTransport: "JSONRPC" });
  const factory = new ClientFactory(ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    transports: [new JsonRpcTransportFactory({ legacyCompat: { enabled: true }, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) })],
  }));
  const client = await factory.createFromAgentCard(card);
  const requestOptions = () => ({ serviceParameters: { [EXTENSIONS_HEADER]: X402_EXTENSION_URI }, signal: AbortSignal.timeout(180_000) });
  const message = (text: string, extra: Record<string, unknown> = {}) => ({
    messageId: randomUUID(), contextId: "", taskId: "", role: 1, extensions: [], referenceTaskIds: [], metadata: undefined,
    parts: [{ content: { $case: "text" as const, value: text }, metadata: undefined, filename: "", mediaType: "" }],
    ...extra,
  });
  const send = (m: ReturnType<typeof message>) => client.sendMessage({ tenant: "", message: m as never, configuration: undefined, metadata: undefined }, requestOptions()) as Promise<any>;

  return {
    async ask(question: string) {
      refusal = null;
      const task = await send(message(question));
      const meta = task?.status?.message?.metadata ?? {};
      if (meta[X402.status] !== "payment-required" || !meta[X402.required]) {
        throw new Error(`expected payment-required, got ${JSON.stringify(meta[X402.status] ?? task?.status?.state ?? "no task")}`);
      }
      const required = meta[X402.required] as PaymentRequired;
      onPaymentRequired?.(task.id, required);
      let payload;
      try {
        payload = await payments.createPaymentPayload(required);
      } catch (error) {
        const why = refusal ?? error;
        // a2a-x402: tell the merchant we will not pay. Nothing was signed.
        await send(message("Payment rejected by the buyer's rules.", { taskId: task.id, contextId: task.contextId, metadata: { [X402.status]: "payment-rejected" } })).catch(() => undefined);
        throw why;
      }
      const paid = await send(message("Payment for the verified answer.", {
        taskId: task.id, contextId: task.contextId, metadata: { [X402.status]: "payment-submitted", [X402.payload]: payload },
      }));
      return outcomeOf(paid);
    },
  };
}
