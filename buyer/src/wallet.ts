/**
 * The buyer's Concordium account: a signer for x402 payments and a balance reader.
 *
 * BUYER_ADDRESS + BUYER_PRIVATE_KEY (hex, from the wallet's "Export private key"),
 * or BUYER_WALLET_FILE (the wallet's key export JSON).
 *
 * Chain reads (the payment nonce and balances) go over gRPC on port 20000 by default. Where that port
 * cannot be reached (e.g. behind an HTTPS-only proxy), set CCD_SUBMIT=wallet-proxy to read them over
 * HTTPS through the Concordium wallet-proxy instead (CCD_WALLET_PROXY_URL, default: the testnet one).
 * Signing stays local, and the buyer submits nothing either way: the seller's facilitator does.
 */
import { readFileSync } from "node:fs";
import { AccountAddress, type AccountSigner, buildAccountSigner, buildBasicAccountSigner, parseWallet, SequenceNumber, TokenId } from "@concordium/web-sdk";
import { decimalsOf, formatAmount } from "./asset.js";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { getConcordiumGrpcUrl, parseGrpcUrl } from "@x402/concordium";

export function buyerAccount(): { address: string; signer: AccountSigner } {
  const file = process.env.BUYER_WALLET_FILE?.trim();
  if (file) {
    const wallet = parseWallet(readFileSync(file, "utf8"));
    return { address: wallet.value.address, signer: buildAccountSigner(wallet) };
  }
  const address = process.env.BUYER_ADDRESS?.trim();
  const key = process.env.BUYER_PRIVATE_KEY?.trim();
  if (!address || !key) throw new Error("Set BUYER_ADDRESS and BUYER_PRIVATE_KEY (or BUYER_WALLET_FILE). See docs/TESTNET-SETUP.md.");
  return { address, signer: buildBasicAccountSigner(key) };
}

export const viaWalletProxy = () => process.env.CCD_SUBMIT === "wallet-proxy";

export const WALLET_PROXY_URL = (process.env.CCD_WALLET_PROXY_URL || "https://wallet-proxy.testnet.concordium.com").replace(/\/+$/, "");

async function walletProxy<T>(path: string): Promise<T> {
  const res = await fetch(`${WALLET_PROXY_URL}${path}`, { signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`wallet-proxy ${path}: HTTP ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

function grpcClient(network: string): ConcordiumGRPCNodeClient {
  const [host, port] = parseGrpcUrl(process.env.CCD_GRPC_URL || getConcordiumGrpcUrl(network as `${string}:${string}`));
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 20_000 });
}

/**
 * Reads an account's balance in the asset's smallest unit (microCCD for CCD), at the last finalized block, or null
 * if the chain cannot be reached. A PLT balance comes from the account's token list over gRPC; the wallet-proxy
 * path reads CCD only and returns null for a PLT.
 */
export function balanceReader(network: string, asset = "CCD"): (address: string) => Promise<bigint | null> {
  if (asset !== "CCD") {
    if (viaWalletProxy()) return async () => null;
    const client = grpcClient(network);
    return async (address) => {
      try {
        const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
        const token = (info.accountTokens ?? []).find((t) => t.id.value.toUpperCase() === asset.toUpperCase());
        return token ? BigInt(token.state.balance.value) : 0n;
      } catch {
        return null;
      }
    };
  }
  if (viaWalletProxy()) {
    return async (address) => {
      try {
        const { finalizedBalance } = await walletProxy<{ finalizedBalance: { accountAmount: string } }>(`/v0/accBalance/${address}`);
        return BigInt(finalizedBalance.accountAmount);
      } catch {
        return null;
      }
    };
  }
  const client = grpcClient(network);
  return async (address) => {
    try {
      const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
      return info.accountAmount.microCcdAmount;
    } catch {
      return null;
    }
  };
}

/**
 * Make an @x402/concordium ExactConcordiumScheme fetch the sender's nonce from the wallet-proxy instead
 * of gRPC. The scheme builds and signs the payment exactly as before; only the nonce lookup moves.
 * A PLT payment also needs the token's decimals: they come from the buyer's own table (asset.ts), never the seller.
 */
export function nonceViaWalletProxy<T extends object>(scheme: T): T {
  if (typeof (scheme as { createGrpcClient?: unknown }).createGrpcClient !== "function") {
    throw new Error("@x402/concordium's ExactConcordiumScheme no longer has createGrpcClient; CCD_SUBMIT=wallet-proxy needs updating in buyer/src/wallet.ts");
  }
  const client = {
    async getNextAccountNonce(address: AccountAddress.Type) {
      const { nonce } = await walletProxy<{ nonce: number }>(`/v0/accNonce/${AccountAddress.toBase58(address)}`);
      return { nonce: SequenceNumber.create(nonce) };
    },
    async getTokenInfo(tokenId: unknown) {
      const id = String(typeof tokenId === "object" && tokenId !== null ? (tokenId as TokenId.Type).value : tokenId);
      const decimals = decimalsOf(id);
      if (decimals === null) throw new Error(`Unknown token ${id}: set PLT_DECIMALS (CCD_SUBMIT=wallet-proxy reads no token info from chain)`);
      return { state: { decimals } };
    },
  };
  Object.defineProperty(scheme, "createGrpcClient", { value: () => client });
  return scheme;
}

export const ccd = (micro: bigint | null) => (micro === null ? "?" : `${(Number(micro) / 1e6).toFixed(6)} CCD`);

/** A balance in any asset, for display ("?" when unknown). */
export const amountOf = (units: bigint | null, asset: string) => (units === null ? "?" : formatAmount(units, asset));
