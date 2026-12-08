/**
 * The buyer checks the seller's CIS-8 cross-chain link on chain: the card's link block must match the agent's
 * on-chain external_reference and an Active CIS-8 registration owned by the agent's owner; a claimed link the chain
 * does not confirm is invalid (and a2a-ask refuses to pay).
 */
import { describe, expect, it } from "vitest";
import { evmAddressOfKey, verifyEvmLink } from "../src/evm-link.js";
import { BADGE_EXTENSION } from "../src/registry.js";

const OWNER = "2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U";
const CHAIN = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
// Hardhat test account #0's public key (compressed) and address: test data only.
const PUB = "038318535b54105d4a7aae60c08fc45f9687181b4fdfc625bd1a753fa7397fed75";
const ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const key = { namespace: "eip155:11155111", key_type: "secp256k1-compressed", public_key_hex: PUB };
const block = { kind: "Cis8", namespace: key.namespace, identifier: ADDRESS, contractAddress: `${CHAIN}:12801.0`, keyType: key.key_type, publicKey: PUB };
const card = (b: unknown) => ({ capabilities: { extensions: [{ uri: BADGE_EXTENSION, params: { contracts: { cis8: `${CHAIN}:12801.0` }, ...(b ? { externalReference: b } : {}) } }] } });
const chain = (ref: unknown, reg: unknown) => (async (tool: string) => (tool === "agent_of" ? { external_reference: ref } : reg)) as never;
const ref = { kind: "Cis8", contract_address: { index: 12801, subindex: 0 }, key };

describe("verifyEvmLink", () => {
  it("derives the EIP-55 address from a compressed key", () => expect(evmAddressOfKey(PUB)).toBe(ADDRESS));
  it("linked: card, external_reference and CIS-8 registration agree", async () => {
    const l = await verifyEvmLink(card(block), 1843, OWNER, chain(ref, { owner: OWNER, status: "Active" }));
    expect(l.state).toBe("linked");
    expect(l.caip10).toBe(`eip155:11155111:${ADDRESS}`);
  });
  it("none: no link on the card or on chain", async () => {
    expect((await verifyEvmLink(card(null), 1, OWNER, chain(null, null))).state).toBe("none");
  });
  it("none: the card states no link, even if the chain has one (the card claims nothing)", async () => {
    expect((await verifyEvmLink(card(null), 1, OWNER, chain(ref, { owner: OWNER, status: "Active" }))).state).toBe("none");
  });
  it("invalid: the card claims a link the chain does not have", async () => {
    expect((await verifyEvmLink(card(block), 1, OWNER, chain(null, null))).state).toBe("invalid");
  });
  it("invalid: the card's identifier is not the on-chain key's address", async () => {
    expect((await verifyEvmLink(card({ ...block, identifier: "0x0000000000000000000000000000000000000001" }), 1, OWNER, chain(ref, { owner: OWNER, status: "Active" }))).state).toBe("invalid");
  });
  it("invalid: the CIS-8 registration belongs to someone else or was revoked", async () => {
    expect((await verifyEvmLink(card(block), 1, OWNER, chain(ref, { owner: "other", status: "Active" }))).state).toBe("invalid");
    expect((await verifyEvmLink(card(block), 1, OWNER, chain(ref, { owner: OWNER, status: "Revoked" }))).state).toBe("invalid");
  });
});
