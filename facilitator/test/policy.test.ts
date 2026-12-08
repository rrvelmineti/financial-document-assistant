import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { createFacilitatorApp, type Facilitator, parseMaxAmounts, type Policy } from "../src/app.js";

const NETWORK = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const policy: Policy = { network: NETWORK, allowedPayTo: [SELLER], maxAmount: { CCD: 1_000_000n } };
const req: PaymentRequirements = { scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: SELLER, maxTimeoutSeconds: 120, extra: { feePayer: "F" } };
const payload = (r = req): PaymentPayload => ({ x402Version: 2, accepted: r, payload: { signedTransaction: {} } });

const calls: string[] = [];
const fake: Facilitator = {
  async verify() { calls.push("verify"); return { isValid: true, payer: "B" }; },
  async settle() { calls.push("settle"); return { success: true, transaction: "tx", network: NETWORK, payer: "B" }; },
  getSupported: () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: "F" } }], extensions: [], signers: {} }),
};

let server: Server;
let base: string;
beforeAll(async () => {
  const app = createFacilitatorApp({ facilitator: fake, policy, token: "t0ken" });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const post = (path: string, body: unknown, token = "t0ken") =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

describe("sponsorship policy", () => {
  it("verifies and settles payments to our seller", async () => {
    expect(await (await post("/verify", { paymentPayload: payload(), paymentRequirements: req })).json()).toMatchObject({ isValid: true });
    expect(await (await post("/settle", { paymentPayload: payload(), paymentRequirements: req })).json()).toMatchObject({ success: true, transaction: "tx" });
  });

  it("needs the facilitator token", async () => {
    expect((await post("/settle", { paymentPayload: payload(), paymentRequirements: req }, "wrong")).status).toBe(401);
  });

  const cases: Array<[string, Partial<PaymentRequirements>, string]> = [
    ["another recipient", { payTo: "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6" }, "policy_recipient_not_allowed"],
    ["another network", { network: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }, "policy_wrong_network"],
    ["an unknown asset", { asset: "EURR" }, "policy_asset_not_allowed"],
    ["an amount over the cap", { amount: "1000001" }, "policy_amount_out_of_range"],
  ];
  for (const [label, change, reason] of cases) {
    it(`refuses to sponsor ${label}`, async () => {
      const r = { ...req, ...change };
      calls.length = 0;
      expect(await (await post("/verify", { paymentPayload: payload(r), paymentRequirements: r })).json()).toEqual({ isValid: false, invalidReason: reason });
      expect(await (await post("/settle", { paymentPayload: payload(r), paymentRequirements: r })).json()).toMatchObject({ success: false, errorReason: reason });
      expect(calls).toEqual([]);
    });
  }

  it("refuses a payload made for different requirements", async () => {
    const r = await post("/settle", { paymentPayload: payload({ ...req, amount: "1" }), paymentRequirements: req });
    expect(await r.json()).toMatchObject({ success: false, errorReason: "policy_payload_requirements_mismatch" });
  });

  it("publishes its fee payer", async () => {
    const s = await (await fetch(`${base}/supported`)).json();
    expect(s.kinds[0].extra.feePayer).toBe("F");
  });
});

describe("startup", () => {
  it("refuses to run without a token unless explicitly allowed open", () => {
    const policy = { network: "ccd:x", allowedPayTo: [], maxAmount: {} } as unknown as Policy;
    const facilitator = {} as Facilitator;
    expect(() => createFacilitatorApp({ facilitator, policy })).toThrow(/FACILITATOR_TOKEN must be set/);
    expect(() => createFacilitatorApp({ facilitator, policy, token: "" })).toThrow(/FACILITATOR_TOKEN must be set/);
    expect(() => createFacilitatorApp({ facilitator, policy, allowOpen: true })).not.toThrow();
  });
});

describe("caps per asset (MAX_AMOUNTS)", () => {
  it("always caps CCD, adds a PLT only when listed, and rejects malformed entries", () => {
    expect(parseMaxAmounts(undefined, undefined)).toEqual({ CCD: 1000000n });
    expect(parseMaxAmounts("EURR=200000, USDR=300000", "500000")).toEqual({ CCD: 500000n, EURR: 200000n, USDR: 300000n });
    expect(parseMaxAmounts("CCD=2000000", undefined)).toEqual({ CCD: 2000000n });
    expect(() => parseMaxAmounts("EURR", undefined)).toThrow(/MAX_AMOUNTS/);
    expect(() => parseMaxAmounts("EURR=0", undefined)).toThrow(/MAX_AMOUNTS/);
  });
});
