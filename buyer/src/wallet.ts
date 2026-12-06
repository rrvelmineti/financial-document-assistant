/**
 * The buyer's Concordium account: a signer for x402 payments and a balance reader.
 *
 * BUYER_ADDRESS + BUYER_PRIVATE_KEY (hex, from the wallet's "Export private key"),
 * or BUYER_WALLET_FILE (the wallet's key export JSON).
 */
import { readFileSync } from "node:fs";
import { AccountAddress, type AccountSigner, buildAccountSigner, buildBasicAccountSigner, parseWallet } from "@concordium/web-sdk";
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

export function grpcClient(network: string): ConcordiumGRPCNodeClient {
  const [host, port] = parseGrpcUrl(process.env.CCD_GRPC_URL || getConcordiumGrpcUrl(network as `${string}:${string}`));
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 20_000 });
}

export const WALLET_PROXY_URL = (process.env.CCD_WALLET_PROXY_URL || "https://wallet-proxy.testnet.concordium.com").replace(/\/+$/, "");

/**
 * Balance in microCCD from the node over gRPC, or, where port 20000 cannot be reached (e.g. behind an
 * HTTPS-only proxy), from the Concordium wallet-proxy over HTTPS. Null if neither answers.
 */
export async function balance(client: ConcordiumGRPCNodeClient, address: string): Promise<bigint | null> {
  try {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(address));
    return info.accountAmount.microCcdAmount;
  } catch {
    try {
      const res = await fetch(`${WALLET_PROXY_URL}/v0/accBalance/${address}`, { signal: AbortSignal.timeout(15_000) });
      const body = (await res.json()) as { currentBalance?: { accountAmount?: string } };
      const amount = body.currentBalance?.accountAmount;
      return res.ok && amount && /^\d+$/.test(amount) ? BigInt(amount) : null;
    } catch {
      return null;
    }
  }
}

export const ccd = (micro: bigint | null) => (micro === null ? "?" : `${(Number(micro) / 1e6).toFixed(6)} CCD`);
