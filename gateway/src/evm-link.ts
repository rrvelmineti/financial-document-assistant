/**
 * CIS-8 External Key Registry: the cross-chain link between an EVM key and the seller's Concordium account,
 * referenced by agent 1843 as its CIS-8004 external_reference (proposals.concordium.com/CIS/cis-8.html).
 *
 * Pure helpers (no keys, no network): the canonical signed message, secp256k1 key encodings and the EVM address.
 * The script that signs and submits is scripts/link-evm.ts; the dashboard and the buyer read the link from chain.
 */
import { AccountAddress } from "@concordium/web-sdk";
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
