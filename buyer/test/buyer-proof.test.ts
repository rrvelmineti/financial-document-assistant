/** The buyer's own identity proof (buyer-proof.ts): which file, and attached only when the seller requires it. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import { buyerProofExtension, buyerProofUse, loadBuyerProof } from "../src/buyer-proof.js";
import { BUYER_PROOF_EXTENSION } from "../src/identity.js";
import { LIVE_BUYER, realBuyerProof } from "./fixtures/identity/real.js";
import { ACCOUNT, buyerProof, NETWORK, OTHER_ACCOUNT, sellerProof } from "./fixtures/identity/synthetic.js";

const dir = mkdtempSync(join(tmpdir(), "buyer-proof-"));
const write = (name: string, body: unknown) => {
  const path = join(dir, name);
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
};

const offer = { scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: "seller", maxTimeoutSeconds: 120, extra: {} };
const declaration = { info: { version: 1, required: true, facts: ["adult"], binding: "account", network: NETWORK }, schema: { required: ["proof"] } };
const required = (extensions?: Record<string, unknown>): PaymentRequired =>
  ({ x402Version: 2, resource: { url: "https://gateway.test/ask" }, accepts: [offer], ...(extensions ? { extensions } : {}) }) as never;
const scheme = { scheme: "exact", createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { signedTransaction: { header: { sender: ACCOUNT } } } }) };
const payloadFor = (pr: PaymentRequired, proof = loadBuyerProof(ACCOUNT, { BUYER_PROOF_FILE: write("mine.json", buyerProof()) })) =>
  new x402Client().register(NETWORK, scheme as never).registerExtension(buyerProofExtension(proof)).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] }).createPaymentPayload(pr);

describe("loadBuyerProof", () => {
  it("reads BUYER_PROOF_FILE when it is a buyer proof bound to this buyer", () => {
    const r = loadBuyerProof(ACCOUNT, { BUYER_PROOF_FILE: write("ok.json", buyerProof()) });
    expect(r.reason).toBeNull();
    expect(r.file?.account).toBe(ACCOUNT);
  });

  it("never attaches a proof for another account, a seller proof or an unreadable file", () => {
    expect(loadBuyerProof(OTHER_ACCOUNT, { BUYER_PROOF_FILE: write("other.json", buyerProof()) })).toMatchObject({ file: null, reason: expect.stringMatching(/bound to .* not to this buyer/) });
    expect(loadBuyerProof(ACCOUNT, { BUYER_PROOF_FILE: write("seller.json", sellerProof()) })).toMatchObject({ file: null, reason: expect.stringMatching(/not a buyer proof/) });
    expect(loadBuyerProof(ACCOUNT, { BUYER_PROOF_FILE: write("bad.json", "{oops") })).toMatchObject({ file: null, reason: expect.stringMatching(/could not read/) });
    expect(loadBuyerProof(ACCOUNT, { BUYER_PROOF_FILE: join(dir, "absent.json") })).toMatchObject({ file: null });
  });
});

describe("the committed demo buyer proof (proofs/demo-buyer.json)", () => {
  it("is found by default for the demo buyer, and never attached for another account", () => {
    const mine = loadBuyerProof(LIVE_BUYER, {});
    expect(mine.reason).toBeNull();
    expect(mine.path).toMatch(/proofs[\\/]demo-buyer\.json$/);
    expect(mine.file).toEqual(realBuyerProof());
    expect(loadBuyerProof(ACCOUNT, {})).toMatchObject({ file: null, reason: expect.stringMatching(/not to this buyer/) });
  });
});

describe("the concordium-buyer-proof client extension", () => {
  it("echoes the seller's declaration and adds the proof when the 402 requires one", async () => {
    const payload = await payloadFor(required({ [BUYER_PROOF_EXTENSION]: declaration }));
    const ext = payload.extensions?.[BUYER_PROOF_EXTENSION] as Record<string, any>;
    expect(ext.info).toEqual(declaration.info);
    expect(ext.proof).toMatchObject({ type: "concordium-x402-buyer-proof", account: ACCOUNT });
  });

  it("attaches nothing when the seller does not ask", async () => {
    const payload = await payloadFor(required());
    expect(payload.extensions?.[BUYER_PROOF_EXTENSION]).toBeUndefined();
  });

  it("reports the requirement and whether the proof is attached", () => {
    const pr = required({ [BUYER_PROOF_EXTENSION]: declaration });
    expect(buyerProofUse(required(), { file: null, path: null, reason: "none" })).toBeNull();
    expect(buyerProofUse(pr, { file: buyerProof(), path: "p", reason: null })).toEqual({ required: true, facts: ["adult"], attached: true, account: ACCOUNT, reason: null });
    expect(buyerProofUse(pr, { file: null, path: null, reason: "none" })).toMatchObject({ attached: false, reason: "none" });
  });
});
