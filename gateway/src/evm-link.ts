/**
 * CIS-8 External Key Registry: the cross-chain link between an EVM key and the seller's Concordium account,
 * referenced by agent 1843 as its CIS-8004 external_reference (proposals.concordium.com/CIS/cis-8.html).
 *
 * Pure helpers (no keys, no network): the canonical signed message, secp256k1 key encodings and the EVM address.
 * The script that signs and submits is scripts/link-evm.ts; the dashboard and the buyer read the link from chain.
 */
import { AccountAddress } from "@concordium/web-sdk";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak256 } from "viem";

/** The EVM chain the demonstration key is linked for: Sepolia (testnet), CAIP-2. */
export const EVM_NAMESPACE = "eip155:11155111";
export const EVM_KEY_TYPE = "secp256k1-compressed";
export const EVM_PROOF_SCHEME = "ethereum-personal-sign";
/** CIS-8 testnet contract (MCP contract_info, network testnet). */
export const CIS8_TESTNET = { index: 12801, subindex: 0 };
/** Concordium testnet genesis block hash; its first 16 bytes are the CAIP-2 chain id ccd:4221332d…. */
export const TESTNET_GENESIS_HASH = "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796";
export const CANONICAL_TAG = "CIS-8/v1/canonical";

const le32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const le64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s: string) => { const v = Buffer.from(s, "utf8"); return Buffer.concat([le32(v.length), v]); };
const bytes = (b: Uint8Array) => Buffer.concat([le32(b.length), Buffer.from(b)]);

export interface ExternalKey {
  namespace: string;
  key_type: string;
  public_key_hex: string;
}

/**
 * CIS-8 CanonicalSignedMessage: tag (18 ASCII bytes) ‖ AccountAddress (32) ‖ ContractAddress (u64 LE index, u64 LE
 * subindex) ‖ BlockHash (32) ‖ String external_namespace ‖ ExternalKeyId (String, String, Bytestring) ‖ String
 * proof_scheme. Strings and bytestrings carry a 4-byte little-endian length.
 */
export function canonicalBytes(opts: {
  account: string; contract: { index: number; subindex: number }; genesisHashHex: string; externalNamespace: string; key: ExternalKey; proofScheme: string;
}): Buffer {
  const genesis = Buffer.from(opts.genesisHashHex, "hex");
  if (genesis.length !== 32) throw new Error("genesis hash must be 32 bytes");
  return Buffer.concat([
    Buffer.from(CANONICAL_TAG, "ascii"),
    Buffer.from(AccountAddress.fromBase58(opts.account).decodedAddress),
    le64(opts.contract.index), le64(opts.contract.subindex),
    genesis,
    str(opts.externalNamespace),
    str(opts.key.namespace), str(opts.key.key_type), bytes(Buffer.from(opts.key.public_key_hex, "hex")),
    str(opts.proofScheme),
  ]);
}

/** 65-byte uncompressed (0x04 ‖ x ‖ y) → 33-byte compressed (0x02|0x03 ‖ x). */
export function compressPublicKey(uncompressedHex: string): string {
  const b = Buffer.from(uncompressedHex.replace(/^0x/, ""), "hex");
  if (b.length !== 65 || b[0] !== 4) throw new Error("expected a 65-byte uncompressed secp256k1 public key");
  return Buffer.concat([Buffer.from([b[64] % 2 === 0 ? 2 : 3]), b.subarray(1, 33)]).toString("hex");
}

/** The EVM address of an uncompressed public key: the last 20 bytes of keccak256(x ‖ y), EIP-55 checksummed. */
export function evmAddressOf(uncompressedHex: string): `0x${string}` {
  const b = Buffer.from(uncompressedHex.replace(/^0x/, ""), "hex");
  if (b.length !== 65 || b[0] !== 4) throw new Error("expected a 65-byte uncompressed secp256k1 public key");
  const hash = keccak256(b.subarray(1)).slice(2);
  const lower = hash.slice(-40);
  const check = keccak256(Buffer.from(lower, "ascii")).slice(2);
  return `0x${[...lower].map((c, i) => (parseInt(check[i], 16) >= 8 ? c.toUpperCase() : c)).join("")}`;
}

/** CAIP-10 account id for an EVM address on `namespace`, e.g. eip155:11155111:0xAbC…. */
export const caip10 = (namespace: string, address: string) => `${namespace}:${address}`;

/** The CIS-8004 ExternalReference (MCP JSON shape) that points at a CIS-8 key. */
export const externalReferenceOf = (key: ExternalKey, contract = CIS8_TESTNET) => ({ contract_address: contract, kind: "Cis8" as const, key });

/** Same key? (namespace, key type and bytes; hex case-insensitive). */
export const sameKey = (a: Partial<ExternalKey> | null | undefined, b: ExternalKey) =>
  Boolean(a && a.namespace === b.namespace && a.key_type === b.key_type && a.public_key_hex?.toLowerCase() === b.public_key_hex.toLowerCase());

/** The EVM address of a compressed (33-byte) or uncompressed (65-byte) secp256k1 public key. */
export function evmAddressOfKey(publicKeyHex: string): `0x${string}` {
  const point = secp256k1.ProjectivePoint.fromHex(publicKeyHex.replace(/^0x/, ""));
  return evmAddressOf(Buffer.from(point.toRawBytes(false)).toString("hex"));
}

/** What the dashboard shows about the agent's CIS-8 link, read live from chain through the registry MCP. */
export interface LinkStatus {
  state: "linked" | "none" | "invalid" | "unavailable";
  key: ExternalKey | null;
  contract: { index: number; subindex: number } | null;
  address: string | null;
  caip10: string | null;
  owner: string | null;
  issues: string[];
  checkedAt: string;
}

export const DEFAULT_REGISTRY_MCP = "https://agent-registry-mcp.concordium.com/mcp";

/**
 * Checks agent `agentId`'s CIS-8004 external_reference and the CIS-8 registration behind it: active and owned by the
 * seller. Cached for `ttlMs`; never throws (an unreachable registry is "unavailable").
 */
export function linkChecker(opts: { agentId: string; seller: string; mcpNetwork?: string; mcpUrl?: string; fetchImpl?: typeof fetch; ttlMs?: number; timeoutMs?: number }) {
  const { agentId, seller, mcpNetwork = "testnet", mcpUrl = DEFAULT_REGISTRY_MCP, fetchImpl = fetch, ttlMs = 5 * 60_000, timeoutMs = 8_000 } = opts;
  let cached: { at: number; status: LinkStatus } | null = null;
  let id = 0;
  const call = async (tool: string, args: Record<string, unknown>) => {
    const res = await fetchImpl(mcpUrl, {
      method: "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: { network: mcpNetwork, ...args } } }),
    });
    if (!res.ok) throw new Error(`registry ${tool}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
    if (body.error || body.result?.isError || !body.result?.content) throw new Error(`registry ${tool}: ${body.error?.message ?? body.result?.content?.[0]?.text ?? "no result"}`);
    return JSON.parse(body.result.content[0].text) as any;
  };
  return async (): Promise<LinkStatus> => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.status;
    const checkedAt = new Date().toISOString();
    const empty = { key: null, contract: null, address: null, caip10: null, owner: null, checkedAt };
    let status: LinkStatus;
    if (!agentId) status = { ...empty, state: "unavailable", issues: ["No agent id is configured (AGENT_ID)."] };
    else {
      try {
        const agent = await call("agent_of", { token_id: agentId });
        const ref = agent?.external_reference;
        if (!ref) status = { ...empty, state: "none", issues: [] };
        else if (ref.kind !== "Cis8" || !ref.key?.public_key_hex) status = { ...empty, state: "invalid", issues: [`Unsupported external reference: ${JSON.stringify(ref)}`] };
        else {
          const key: ExternalKey = { namespace: ref.key.namespace, key_type: ref.key.key_type, public_key_hex: ref.key.public_key_hex };
          const address = evmAddressOfKey(key.public_key_hex);
          const reg = await call("owner_of_key", { external_key: key });
          const owner = reg?.owner ?? reg?.owner_account ?? null;
          const issues: string[] = [];
          if (!reg) issues.push("The CIS-8 registry has no active registration for this key.");
          else if (reg.status !== "Active") issues.push(`The CIS-8 registration is ${reg.status}.`);
          if (reg && owner !== seller) issues.push(`The CIS-8 registration is owned by ${owner}, not the seller.`);
          status = { state: issues.length ? "invalid" : "linked", key, contract: ref.contract_address ?? null, address, caip10: caip10(key.namespace, address), owner, issues, checkedAt };
        }
      } catch (error) {
        status = { ...empty, state: "unavailable", issues: [`The registry could not be reached: ${error instanceof Error ? error.message : error}`] };
      }
    }
    cached = { at: Date.now(), status };
    return status;
  };
}
