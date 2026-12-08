/**
 * CIS-8 cross-chain link: register an EVM key to the seller's Concordium account in the CIS-8 External Key Registry
 * and set it as agent 1843's CIS-8004 external_reference. Two contract updates, both signed with the seller key.
 *
 *   CCD_SUBMIT=wallet-proxy SELLER_ADDRESS=... SELLER_PRIVATE_KEY=... AGENT_ID=1843 npm run link-evm
 *       dry run: nothing is submitted
 *   ... npm run link-evm -- --confirm-file <path>
 *       dry run, then wait (up to 3 h) for <path> to contain "SUBMIT <payload id>" (or "ABORT"), then submit
 *       exactly the payloads shown, with the same key
 *
 * The EVM key is a DEMONSTRATION key, generated for this link in memory only and discarded when the process exits:
 * never printed, logged or written anywhere. Only its public key, address and the signature (all public) are shown
 * and recorded. Nobody can re-use it afterwards; revoking the link is the Concordium owner's call (CIS-8 revoke).
 *
 * Before signing, the canonical bytes from the hosted MCP's build_cis8_canonical_bytes are rebuilt locally from the
 * CIS-8 spec; any difference stops the script. After signing, the public key is recovered from the signature and
 * compared. Writes docs/evidence/evm-link.json after a real run.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { recoverPublicKey, hashMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  canonicalBytes, CIS8_TESTNET, caip10, compressPublicKey, EVM_KEY_TYPE, EVM_NAMESPACE, EVM_PROOF_SCHEME, evmAddressOf, type ExternalKey,
  externalReferenceOf, sameKey, TESTNET_GENESIS_HASH,
} from "../src/evm-link.js";
import { CAIP2, env, explorer, mcp, MCP_NETWORK, sellerSigner, submitUpdate } from "./lib.js";

const args = process.argv.slice(2);
const confirmAt = args.indexOf("--confirm-file");
const confirmFile = confirmAt >= 0 ? args[confirmAt + 1] : null;
const agentId = env("AGENT_ID");
const { address: seller, signer } = sellerSigner();
const json = (v: unknown) => JSON.stringify(v, null, 2);

if (MCP_NETWORK !== "testnet" || !CAIP2.startsWith(`ccd:${TESTNET_GENESIS_HASH.slice(0, 32)}`)) throw new Error("Testnet only.");

// 1. The registry contracts on testnet, as the hosted MCP knows them.
const info = await mcp<{ cis8_contract?: { index: number }; cis8004_contract?: { index: number } }>("contract_info", {});
if (info.cis8_contract?.index !== CIS8_TESTNET.index) throw new Error(`CIS-8 contract on testnet is ${json(info.cis8_contract)}, expected <${CIS8_TESTNET.index},0>.`);
const agent = await mcp<{ owner_account: string; external_reference: unknown; status: string } | null>("agent_of", { token_id: agentId });
if (!agent) throw new Error(`No agent ${agentId}.`);
if (agent.owner_account !== seller) throw new Error(`Agent ${agentId} is owned by ${agent.owner_account}, not ${seller}.`);
console.log(`Agent ${agentId}: owner ${seller}, status ${agent.status}, external_reference now ${json(agent.external_reference ?? null)}`);

// 2. The demonstration key: in memory only.
let privateKey: `0x${string}` | null = generatePrivateKey();
const evm = privateKeyToAccount(privateKey);
const uncompressed = evm.publicKey.slice(2);
const key: ExternalKey = { namespace: EVM_NAMESPACE, key_type: EVM_KEY_TYPE, public_key_hex: compressPublicKey(uncompressed) };
const address = evmAddressOf(uncompressed);
if (address.toLowerCase() !== evm.address.toLowerCase()) throw new Error("address derivation disagrees with viem");

// 3. The bytes to sign: from the MCP, checked against our own build from the spec.
const fromMcp = await mcp<{ bytes_hex: string }>("build_cis8_canonical_bytes", {
  concordium_account: seller, external_namespace: EVM_NAMESPACE, external_key_namespace: key.namespace,
  external_key_type: key.key_type, external_public_key_hex: key.public_key_hex, proof_scheme: EVM_PROOF_SCHEME,
});
const local = canonicalBytes({ account: seller, contract: CIS8_TESTNET, genesisHashHex: TESTNET_GENESIS_HASH, externalNamespace: EVM_NAMESPACE, key, proofScheme: EVM_PROOF_SCHEME });
if (fromMcp.bytes_hex.toLowerCase() !== local.toString("hex")) {
  throw new Error(`Canonical bytes differ: MCP ${fromMcp.bytes_hex} vs spec ${local.toString("hex")}. Not signing.`);
}

// 4. EIP-191 personal_sign over the raw bytes; recover and compare before anything is built.
const signature = await evm.signMessage({ message: { raw: local } });
const recovered = await recoverPublicKey({ hash: hashMessage({ raw: local }), signature });
if (recovered.slice(2).toLowerCase() !== uncompressed.toLowerCase()) throw new Error("Recovered public key does not match. Not submitting.");
const signatureHex = signature.slice(2);
if (signatureHex.length !== 130) throw new Error("expected a 65-byte signature (r || s || v)");

// 5. Nothing registered yet for this key (it was just generated), and the two payloads.
const existing = await mcp("owner_of_key", { external_key: key });
const register = await mcp<{ contract_address: { index: number; subindex: number }; receive_name: string; parameter_hex: string; parameter_json?: unknown; suggested_energy: number }>(
  "build_cis8_register", { external_key: key, proof: { scheme: EVM_PROOF_SCHEME, signature_hex: signatureHex }, metadata: [], sender: seller },
);
const reference = externalReferenceOf(key);
const setRef = await mcp<{ contract_address: { index: number; subindex: number }; receive_name: string; parameter_hex: string; parameter_json?: unknown; suggested_energy: number }>(
  "build_set_external_reference", { token_id: agentId, external_reference: reference, sender: seller },
);
if (register.contract_address.index !== CIS8_TESTNET.index) throw new Error(`build_cis8_register targets ${json(register.contract_address)}.`);
const payloadId = createHash("sha256").update(register.parameter_hex + setRef.parameter_hex).digest("hex").slice(0, 12);

console.log("\nDry run (nothing submitted). The EVM key is a demonstration key, in memory only; it is never shown.");
console.log(json({
  network: MCP_NETWORK,
  concordium_account: seller,
  evm: { namespace: EVM_NAMESPACE, address, caip10: caip10(EVM_NAMESPACE, address), key_type: key.key_type, public_key_hex: key.public_key_hex },
  canonical_bytes: { length: local.length, sha256: createHash("sha256").update(local).digest("hex"), matches_mcp: true },
  proof: { scheme: EVM_PROOF_SCHEME, signature_hex: signatureHex, recovered_public_key_matches: true },
  owner_of_key_now: existing,
  tx1: { contract: `<${register.contract_address.index},${register.contract_address.subindex}>`, receive_name: register.receive_name, energy: register.suggested_energy, parameter: register.parameter_json ?? register.parameter_hex },
  tx2: { contract: `<${setRef.contract_address.index},${setRef.contract_address.subindex}>`, receive_name: setRef.receive_name, energy: setRef.suggested_energy, parameter: setRef.parameter_json ?? setRef.parameter_hex },
  signed_by: `${seller} (seller key, ${process.env.CCD_SUBMIT === "wallet-proxy" ? "via wallet-proxy" : "via gRPC"})`,
  payload_id: payloadId,
}));
if (existing) throw new Error("This key is already registered: not submitting.");

if (!confirmFile) {
  privateKey = null;
  console.log("\nNot submitted. Run with --confirm-file <path> and write \"SUBMIT " + payloadId + "\" into it to submit these payloads.");
  process.exit(0);
}

// 6. Wait for the owner's go-ahead for exactly these payloads (the key stays in this process's memory only).
console.log(`\nWaiting for ${confirmFile} to contain "SUBMIT ${payloadId}" (or "ABORT"); up to 3 h.`);
const deadline = Date.now() + 3 * 60 * 60 * 1000;
for (;;) {
  const said = existsSync(confirmFile) ? readFileSync(confirmFile, "utf8").trim() : "";
  if (said === `SUBMIT ${payloadId}`) break;
  if (said === "ABORT" || Date.now() > deadline) {
    privateKey = null;
    console.log(said === "ABORT" ? "Aborted; nothing submitted; key discarded." : "Timed out; nothing submitted; key discarded.");
    process.exit(0);
  }
  if (said && said !== `SUBMIT ${payloadId}`) console.log(`  ignoring "${said}" (expected "SUBMIT ${payloadId}")`);
  await new Promise((r) => setTimeout(r, 5_000));
}
privateKey = null; // the signature is all that is needed from here

// 7. Transaction 1: CIS-8 registerExternalKey; then read it back.
console.log("\nSubmitting tx 1: CIS-8 registerExternalKey");
const tx1 = await submitUpdate(register, signer, seller);
const reg = await mcp<{ owner?: string; owner_account?: string; status?: string } | null>("owner_of_key", { external_key: key });
const regOwner = reg?.owner ?? reg?.owner_account;
console.log(`  owner_of_key: ${json(reg)}`);
if (regOwner !== seller) throw new Error("The CIS-8 registration is not owned by the seller: not setting the external reference.");

// 8. Transaction 2: CIS-8004 setExternalReference for the agent; then read it back.
console.log("\nSubmitting tx 2: CIS-8004 setExternalReference");
const tx2 = await submitUpdate(setRef, signer, seller);
const after = await mcp<{ external_reference?: { key?: Partial<ExternalKey> } | null }>("agent_of", { token_id: agentId });
console.log(`  agent_of(${agentId}).external_reference: ${json(after?.external_reference ?? null)}`);
const linked = sameKey(after?.external_reference?.key, key);
const byRef = await mcp<{ token_id?: number | string } | null>("agent_by_external_reference", { external_reference: reference });
console.log(`  agent_by_external_reference: token ${byRef?.token_id ?? "none"}`);

const evidence = {
  what: "CIS-8 cross-chain link: an EVM key registered to the seller's Concordium account and set as agent 1843's CIS-8004 external_reference.",
  key_note: "Demonstration key, generated for this link in memory only and discarded after signing; it holds no funds and was never stored, printed or committed.",
  network: CAIP2,
  agent_id: Number(agentId),
  concordium_account: seller,
  cis8_contract: `${CAIP2}:${CIS8_TESTNET.index}.${CIS8_TESTNET.subindex}`,
  evm: { namespace: EVM_NAMESPACE, address, caip10: caip10(EVM_NAMESPACE, address), key_type: key.key_type, public_key_hex: key.public_key_hex },
  proof: { scheme: EVM_PROOF_SCHEME, canonical_bytes_hex: local.toString("hex"), signature_hex: signatureHex },
  transactions: {
    register_external_key: { hash: tx1.hash, explorer: explorer(tx1.hash) },
    set_external_reference: { hash: tx2.hash, explorer: explorer(tx2.hash) },
  },
  read_back: { owner_of_key: regOwner, agent_external_reference_matches: linked, agent_by_external_reference: byRef?.token_id ?? null },
  linked_at: new Date().toISOString(),
};
const out = resolve("../docs/evidence/evm-link.json");
writeFileSync(out, `${json(evidence)}\n`);
console.log(`\nWrote ${out}`);
console.log(linked && String(byRef?.token_id) === String(agentId) ? "Linked and read back from chain." : "PROBLEM: the read-back does not match.");
if (!linked) process.exit(1);
