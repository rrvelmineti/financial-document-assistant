/**
 * CIS-8 helpers: the canonical signed message (built from the spec, byte for byte), secp256k1 key encodings, the EVM
 * address, and an EIP-191 personal_sign over the raw bytes that recovers to the registered key.
 */
import { describe, expect, it } from "vitest";
import { hashMessage, recoverPublicKey } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { renderDashboard } from "../src/dashboard.js";
import { CANONICAL_TAG, canonicalBytes, CIS8_TESTNET, compressPublicKey, EVM_KEY_TYPE, EVM_NAMESPACE, EVM_PROOF_SCHEME, evmAddressOf, evmAddressOfKey, linkChecker, sameKey, TESTNET_GENESIS_HASH } from "../src/evm-link.js";

const NETWORK_CAIP2 = "ccd:4221332d34e1694168c2a0c0b3fd0f27";

// A well-known test key (Hardhat account #0). Test only: never used on chain by this project.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const account = privateKeyToAccount(TEST_KEY);
const uncompressed = account.publicKey.slice(2);
const key = { namespace: EVM_NAMESPACE, key_type: EVM_KEY_TYPE, public_key_hex: compressPublicKey(uncompressed) };

describe("CIS-8 helpers", () => {
  it("compresses the key and derives the EIP-55 address viem derives", () => {
    expect(key.public_key_hex).toHaveLength(66);
    expect(["02", "03"]).toContain(key.public_key_hex.slice(0, 2));
    expect(evmAddressOf(uncompressed)).toBe(account.address);
    expect(account.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
  });

  it("builds the canonical message in the spec's field order and encodings", () => {
    const m = canonicalBytes({ account: SELLER, contract: CIS8_TESTNET, genesisHashHex: TESTNET_GENESIS_HASH, externalNamespace: EVM_NAMESPACE, key, proofScheme: EVM_PROOF_SCHEME });
    let o = 0;
    const take = (n: number) => m.subarray(o, (o += n));
    const str = () => take(take(4).readUInt32LE(0)).toString("utf8");
    expect(take(18).toString("ascii")).toBe(CANONICAL_TAG);
    expect(take(32)).toHaveLength(32); // account
    expect(take(8).readBigUInt64LE(0)).toBe(12801n);
    expect(take(8).readBigUInt64LE(0)).toBe(0n);
    expect(take(32).toString("hex")).toBe(TESTNET_GENESIS_HASH);
    expect(str()).toBe(EVM_NAMESPACE);
    expect(str()).toBe(EVM_NAMESPACE);
    expect(str()).toBe(EVM_KEY_TYPE);
    expect(take(take(4).readUInt32LE(0)).toString("hex")).toBe(key.public_key_hex);
    expect(str()).toBe(EVM_PROOF_SCHEME);
    expect(o).toBe(m.length);
  });

  it("personal_sign over the raw bytes recovers the registered key (65-byte r || s || v)", async () => {
    const m = canonicalBytes({ account: SELLER, contract: CIS8_TESTNET, genesisHashHex: TESTNET_GENESIS_HASH, externalNamespace: EVM_NAMESPACE, key, proofScheme: EVM_PROOF_SCHEME });
    const sig = await account.signMessage({ message: { raw: m } });
    expect(sig.length).toBe(2 + 130);
    const recovered = await recoverPublicKey({ hash: hashMessage({ raw: m }), signature: sig });
    expect(compressPublicKey(recovered.slice(2))).toBe(key.public_key_hex);
  });

  it("compares keys by namespace, type and bytes", () => {
    expect(sameKey({ ...key, public_key_hex: key.public_key_hex.toUpperCase() }, key)).toBe(true);
    expect(sameKey({ ...key, namespace: "eip155:1" }, key)).toBe(false);
    expect(sameKey(null, key)).toBe(false);
  });
});

describe("linkChecker (dashboard): agent_of external_reference + CIS-8 owner_of_key", () => {
  const ref = { contract_address: CIS8_TESTNET, kind: "Cis8", key };
  const fakeMcp = (agent: unknown, registration: unknown) => (async (_url: string, init: RequestInit) => {
    const { params } = JSON.parse(String(init.body));
    const result = params.name === "agent_of" ? agent : registration;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(result) }] } }), { status: 200 });
  }) as typeof fetch;

  it("linked: derives the EVM address from the compressed on-chain key", async () => {
    const check = linkChecker({ agentId: "1843", seller: SELLER, fetchImpl: fakeMcp({ external_reference: ref }, { owner: SELLER, status: "Active" }) });
    const s = await check();
    expect(s).toMatchObject({ state: "linked", address: account.address, caip10: `${EVM_NAMESPACE}:${account.address}`, issues: [] });
    expect(evmAddressOfKey(key.public_key_hex)).toBe(account.address);
  });
  it("none, wrong owner, unreachable", async () => {
    expect((await linkChecker({ agentId: "1", seller: SELLER, fetchImpl: fakeMcp({ external_reference: null }, null) })()).state).toBe("none");
    expect((await linkChecker({ agentId: "1", seller: SELLER, fetchImpl: fakeMcp({ external_reference: ref }, { owner: "someone", status: "Active" }) })()).state).toBe("invalid");
    expect((await linkChecker({ agentId: "1", seller: SELLER, fetchImpl: (async () => new Response("{}")) as typeof fetch })()).state).toBe("unavailable");
  });
  it("the dashboard shows the CAIP-10 address and the on-chain verdict", async () => {
    const link = await linkChecker({ agentId: "1843", seller: SELLER, fetchImpl: fakeMcp({ external_reference: ref }, { owner: SELLER, status: "Active" }) })();
    const html = renderDashboard({
      publicUrl: "https://g.test", network: NETWORK_CAIP2, agentId: "1843", tokenAddress: "", sellerAddress: SELLER, price: { amount: "50000", asset: "CCD" },
      badge: { state: "valid", checkUrl: null, issues: [], checkedAt: "" }, link, records: [], head: null,
    } as never);
    expect(html).toContain("Cross-chain link");
    expect(html).toContain(`eip155:11155111:${account.address}`);
    expect(html).toContain("verified on chain ✓");
  });
});
