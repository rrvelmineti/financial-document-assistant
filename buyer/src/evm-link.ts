/**
 * The seller's CIS-8 cross-chain link, checked on chain before paying (the buyer never takes the card's word for it):
 *   - the card's Concordium badge extension states the link (params.externalReference: kind Cis8, namespace,
 *     identifier = EVM address, contractAddress, keyType, publicKey);
 *   - agent_of(token).external_reference on the CIS-8004 registry names the same CIS-8 key;
 *   - CIS-8 owner_of_key says that key is registered, Active, to the agent's owner account;
 *   - the EVM address derived here from the on-chain public key equals the card's identifier.
 * A card that claims a link the chain does not confirm is refused. No link at all is reported as "none".
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { BADGE_EXTENSION, mcp, REGISTRY, type Check } from "./registry.js";

export interface ExternalKey {
  namespace: string;
  key_type: string;
  public_key_hex: string;
}

export interface EvmLink {
  state: "linked" | "none" | "invalid";
  caip10: string | null;
  key: ExternalKey | null;
  checks: Check[];
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** EIP-55 address of a compressed or uncompressed secp256k1 public key. */
export function evmAddressOfKey(publicKeyHex: string): string {
  const raw = secp256k1.ProjectivePoint.fromHex(publicKeyHex.replace(/^0x/, "")).toRawBytes(false);
  const lower = hex(keccak_256(raw.subarray(1))).slice(-40);
  const check = hex(keccak_256(Buffer.from(lower, "ascii")));
  return `0x${[...lower].map((c, i) => (parseInt(check[i], 16) >= 8 ? c.toUpperCase() : c)).join("")}`;
}

/** The CIS-8 contract as CAIP-10 (`ccd:<chain>:<index>.<subindex>`) on the trusted registry's chain. */
const cis8Of = (contract: { index: number; subindex: number } | undefined) => (contract ? `${REGISTRY.chain}:${contract.index}.${contract.subindex}` : null);

export async function verifyEvmLink(card: any, tokenId: string | number, owner: string, call: typeof mcp = mcp): Promise<EvmLink> {
  const params = (card?.capabilities?.extensions ?? []).find((e: any) => e?.uri === BADGE_EXTENSION)?.params ?? {};
  const block = params.externalReference;
  const agent = await call<{ external_reference?: { kind?: string; contract_address?: { index: number; subindex: number }; key?: ExternalKey } | null } | null>("agent_of", { token_id: String(tokenId) });
  const ref = agent?.external_reference ?? null;
  if (!block) {
    // A card that states no link claims nothing: report what the chain has, but do not refuse.
    const note = ref ? [{ name: "card states no cross-chain link (the agent has one on chain; not used)", ok: true, detail: JSON.stringify(ref.key ?? ref) }] : [];
    return { state: "none", caip10: null, key: null, checks: note };
  }

  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  add("card states a CIS-8 link", block?.kind === "Cis8", block ? `${block.namespace}:${block.identifier}` : "no externalReference in the badge block");
  add("agent's on-chain external_reference is a CIS-8 key", ref?.kind === "Cis8" && Boolean(ref?.key?.public_key_hex), ref ? JSON.stringify(ref.key ?? ref) : "none on chain");
  const key = ref?.key ?? null;
  const cis8 = cis8Of(ref?.contract_address);
  add("it names the CIS-8 contract the badge names", Boolean(cis8) && cis8 === params?.contracts?.cis8 && cis8 === block?.contractAddress, `${cis8 ?? "-"} (badge ${params?.contracts?.cis8 ?? "-"}, card ${block?.contractAddress ?? "-"})`);
  add("card's key matches the on-chain key", Boolean(key) && block?.namespace === key!.namespace && block?.keyType === key!.key_type && String(block?.publicKey ?? "").toLowerCase() === key!.public_key_hex.toLowerCase(),
    `${block?.keyType ?? "-"} ${String(block?.publicKey ?? "-").slice(0, 10)}…`);
  let address: string | null = null;
  try {
    address = key ? evmAddressOfKey(key.public_key_hex) : null;
  } catch {
    address = null;
  }
  add("EVM address derived from the on-chain key = card's identifier", Boolean(address) && address === block?.identifier, `derived ${address ?? "-"}`);
  const reg = key ? await call<{ owner?: string; status?: string } | null>("owner_of_key", { external_key: key }) : null;
  add("CIS-8 owner_of_key: Active, owned by the agent's owner", reg?.owner === owner && reg?.status === "Active", reg ? `${reg.owner}, ${reg.status}` : "no registration");
  const ok = checks.every((c) => c.ok);
  return { state: ok ? "linked" : "invalid", caip10: address && key ? `${key.namespace}:${address}` : null, key, checks };
}
