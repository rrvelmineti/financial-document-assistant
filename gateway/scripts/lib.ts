/**
 * Shared helpers for the registry scripts: the hosted Concordium Agent Registry MCP (JSON-RPC),
 * the seller's signer, and submitting the contract updates the MCP builds.
 *
 * The MCP service holds no keys: its build_* tools return a sign-ready CIS-8004 update
 * (contract address, receive name, parameter hex, suggested energy). We sign it with the seller
 * key and submit it over gRPC, then wait for finalization.
 *
 * Where gRPC on port 20000 cannot be reached (e.g. behind an HTTPS-only proxy), set
 * CCD_SUBMIT=wallet-proxy to fetch the nonce, submit and poll over HTTPS through the Concordium
 * wallet-proxy instead (CCD_WALLET_PROXY_URL, default: the testnet one). Signing stays local.
 */
import { readFileSync } from "node:fs";
import {
  AccountAddress,
  type AccountSigner,
  type AccountTransaction,
  AccountTransactionType,
  buildAccountSigner,
  buildBasicAccountSigner,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  parseWallet,
  SequenceNumber,
  serializeAccountTransaction,
  ReceiveName,
  signTransaction,
  TransactionExpiry,
  TransactionHash,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { CONCORDIUM_TESTNET_CAIP2, getConcordiumGrpcUrl, getExplorerTxUrl, parseGrpcUrl } from "@x402/concordium";

export const MCP_URL = process.env.CONCORDIUM_MCP_URL || "https://agent-registry-mcp.concordium.com/mcp";
export const MCP_NETWORK = (process.env.CONCORDIUM_MCP_NETWORK || "testnet") as "testnet" | "mainnet" | "devnet";
export const CAIP2 = (process.env.NETWORK || CONCORDIUM_TESTNET_CAIP2) as `${string}:${string}`;

export function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Set ${name} (see docs/TESTNET-SETUP.md).`);
    process.exit(1);
  }
  return value;
}

let rpcId = 0;
/** Call a tool on the hosted Agent Registry MCP and return its JSON result. */
export async function mcp<T = any>(tool: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: { network: MCP_NETWORK, ...args } } }),
  });
  if (!res.ok) throw new Error(`MCP ${tool}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
  if (body.error) throw new Error(`MCP ${tool}: ${body.error.message}`);
  const text = body.result?.content?.[0]?.text ?? "null";
  if (body.result?.isError) throw new Error(`MCP ${tool}: ${text}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as T;
  }
}

/** The seller's signer: SELLER_PRIVATE_KEY (hex, from "Export private key") or SELLER_WALLET_FILE (wallet export JSON). */
export function sellerSigner(): { address: string; signer: AccountSigner } {
  const file = process.env.SELLER_WALLET_FILE?.trim();
  if (file) {
    const wallet = parseWallet(readFileSync(file, "utf8"));
    return { address: wallet.value.address, signer: buildAccountSigner(wallet) };
  }
  return { address: env("SELLER_ADDRESS"), signer: buildBasicAccountSigner(env("SELLER_PRIVATE_KEY")) };
}

export function grpcClient(): ConcordiumGRPCNodeClient {
  const [host, port] = parseGrpcUrl(process.env.CCD_GRPC_URL || getConcordiumGrpcUrl(CAIP2));
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 20_000 });
}

export interface BuiltUpdate {
  contract_address: { index: number; subindex: number };
  receive_name: string;
  parameter_hex: string;
  suggested_energy: number;
}

function updateTx(built: BuiltUpdate, address: AccountAddress.Type, nonce: SequenceNumber.Type): AccountTransaction {
  return {
    type: AccountTransactionType.Update,
    header: { sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) },
    payload: {
      amount: CcdAmount.zero(),
      address: ContractAddress.create(built.contract_address.index, built.contract_address.subindex),
      receiveName: ReceiveName.fromString(built.receive_name),
      message: Parameter.fromHexString(built.parameter_hex),
      maxContractExecutionEnergy: Energy.create(Math.ceil(built.suggested_energy * 1.5)),
    },
  };
}

/** Sign and submit a CIS-8004 update built by the MCP; wait for finalization and return the outcome. */
export async function submitUpdate(built: BuiltUpdate, signer: AccountSigner, sender: string) {
  if (process.env.CCD_SUBMIT === "wallet-proxy") return submitUpdateViaWalletProxy(built, signer, sender);
  const client = grpcClient();
  const address = AccountAddress.fromBase58(sender);
  const { nonce } = await client.getNextAccountNonce(address);
  const tx = updateTx(built, address, nonce);
  const hash = await client.sendAccountTransaction(tx, await signTransaction(tx, signer));
  const hex = TransactionHash.toHexString(hash);
  console.log(`  submitted ${built.receive_name}: ${hex}`);
  const outcome = await client.waitForTransactionFinalization(hash, 120_000);
  const summary = outcome.summary as any;
  if (summary.transactionType === "failed" || summary.rejectReason) {
    throw new Error(`${built.receive_name} was rejected on chain: ${JSON.stringify(summary.rejectReason ?? summary, jsonBig)}`);
  }
  console.log(`  finalized in block ${outcome.blockHash.toString?.() ?? ""}`);
  console.log(`  explorer: ${explorer(hex)}`);
  return { hash: hex, outcome };
}

export const WALLET_PROXY_URL = (process.env.CCD_WALLET_PROXY_URL || "https://wallet-proxy.testnet.concordium.com").replace(/\/+$/, "");

async function walletProxy<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${WALLET_PROXY_URL}${path}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`wallet-proxy ${path}: HTTP ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

/** The same update as submitUpdate, but nonce, submission and status go over HTTPS via the wallet-proxy. */
async function submitUpdateViaWalletProxy(built: BuiltUpdate, signer: AccountSigner, sender: string) {
  const address = AccountAddress.fromBase58(sender);
  const { nonce } = await walletProxy<{ nonce: number }>(`/v0/accNonce/${sender}`);
  const tx = updateTx(built, address, SequenceNumber.create(nonce));
  const raw = serializeAccountTransaction(tx, await signTransaction(tx, signer));
  const { submissionId: hex } = await walletProxy<{ submissionId: string }>("/v0/submitRawTransaction", {
    method: "PUT",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(raw),
  });
  console.log(`  submitted ${built.receive_name} via wallet-proxy: ${hex}`);
  type Status = { status: string; outcome?: string; rejectReason?: unknown; blockHashes?: string[] };
  const deadline = Date.now() + 180_000;
  let outcome: Status;
  for (;;) {
    outcome = await walletProxy<Status>(`/v0/submissionStatus/${hex}`);
    if (outcome.status === "finalized") break;
    if (Date.now() > deadline) throw new Error(`${built.receive_name} not finalized after 180 s (last status: ${outcome.status}). Check ${explorer(hex)}`);
    await new Promise((r) => setTimeout(r, 3_000));
  }
  if (outcome.outcome !== "success") {
    throw new Error(`${built.receive_name} was rejected on chain: ${JSON.stringify(outcome.rejectReason ?? outcome, jsonBig)}`);
  }
  console.log(`  finalized in block ${outcome.blockHashes?.[0] ?? ""}`);
  console.log(`  explorer: ${explorer(hex)}`);
  return { hash: hex, outcome };
}

export function explorer(txHash: string): string {
  return getExplorerTxUrl(CAIP2, txHash) ?? txHash;
}

export const jsonBig = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

/** Contract events (hex) logged by a transaction outcome, in order. */
export function contractEvents(outcome: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, inEvents = false) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, inEvents));
    if (typeof v === "string" && inEvents && /^[0-9a-f]+$/i.test(v)) out.push(v.toLowerCase());
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k === "events");
  };
  walk(JSON.parse(JSON.stringify(outcome, jsonBig)));
  return out;
}

/** Candidate token ids from CIS-2 Mint events (tag 0xfe, then a length-prefixed token id). */
export function mintedTokenIds(outcome: unknown): bigint[] {
  const ids: bigint[] = [];
  for (const ev of contractEvents(outcome)) {
    if (!ev.startsWith("fe")) continue;
    const len = parseInt(ev.slice(2, 4), 16);
    const bytes = ev.slice(4, 4 + len * 2);
    if (bytes.length !== len * 2) continue;
    const be = len ? BigInt(`0x${bytes}`) : 0n;
    const le = len ? BigInt(`0x${bytes.match(/../g)!.reverse().join("")}`) : 0n;
    ids.push(le, be);
  }
  return [...new Set(ids)];
}

export function cardUrl(publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, "")}/.well-known/agent-card.json`;
}
