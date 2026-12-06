/**
 * Paying over x402 with the buyer's own rules on top of the protocol:
 * pay only the registry's agentWallet, only on the expected network and asset, only up to a budget.
 */
import type { AccountSigner } from "@concordium/web-sdk";
import { AccountAddress } from "@concordium/web-sdk";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { nonceViaWalletProxy, viaWalletProxy } from "./wallet.js";

export interface Rules {
  network: string;
  asset: string;
  payTo: string;
  /** Largest payment we accept, in the asset's smallest unit. */
  maxAmount: bigint;
}

export interface Offer {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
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

export function payingFetch(account: { address: string; signer: AccountSigner }, rules: Rules, onOffer?: (offer: Offer) => void) {
  const scheme = new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(account.address), signer: account.signer });
  if (viaWalletProxy()) nonceViaWalletProxy(scheme);
  const client = new x402Client()
    .register("ccd:*", scheme)
    .setSpendControls({ allowedAssets: [{ network: rules.network as `${string}:${string}`, asset: rules.asset, maxAmountPerPayment: rules.maxAmount.toString() }] })
    .onBeforePaymentCreation(async ({ selectedRequirements }) => {
      onOffer?.(selectedRequirements);
      const reason = refuse(selectedRequirements, rules);
      return reason ? { abort: true, reason } : undefined;
    });
  return wrapFetchWithPayment(fetch, client);
}
