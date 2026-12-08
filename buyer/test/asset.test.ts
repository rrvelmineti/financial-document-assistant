/** Paying in CCD or a protocol-level token (PLT): display, budget and decimals from the buyer's own table. */
import { describe, expect, it } from "vitest";
import { budget, decimalsOf, formatAmount } from "../src/asset.js";
import { offerPrice, refuse } from "../src/pay.js";

describe("asset", () => {
  it("formats CCD and the known stablecoins with 6 decimals, and anything unknown as given", () => {
    expect(formatAmount("50000", "CCD")).toBe("0.05 CCD");
    expect(formatAmount("50000", "EURR")).toBe("0.05 EURR");
    expect(formatAmount(1_250_000n, "USDR")).toBe("1.25 USDR");
    expect(formatAmount("7", "XYZ", {})).toBe("7 XYZ");
    expect(formatAmount("7", "XYZ", { PLT_DECIMALS: "2" })).toBe("0.07 XYZ");
    expect(offerPrice({ amount: "50000", asset: "EURR" })).toBe("0.05 EURR");
  });

  it("takes decimals from the buyer's table, never from the seller", () => {
    expect(decimalsOf("eurr")).toBe(6);
    expect(decimalsOf("XYZ", {})).toBeNull();
  });

  it("reads the budget: CCD by default (MAX_PRICE_MICROCCD still works), or a PLT with MAX_PRICE", () => {
    expect(budget({})).toEqual({ asset: "CCD", maxAmount: 100000n });
    expect(budget({ MAX_PRICE_MICROCCD: "70000" })).toEqual({ asset: "CCD", maxAmount: 70000n });
    expect(budget({ PRICE_ASSET: "EURR", MAX_PRICE: "200000" })).toEqual({ asset: "EURR", maxAmount: 200000n });
    expect(budget({ PRICE_ASSET: "EURR", MAX_PRICE_MICROCCD: "999" })).toEqual({ asset: "EURR", maxAmount: 100000n }); // the CCD name is CCD-only
    expect(() => budget({ PRICE_ASSET: "XYZ" })).toThrow(/PLT_DECIMALS/);
    expect(() => budget({ MAX_PRICE: "0" })).toThrow(/MAX_PRICE/);
  });

  it("refuses an offer in another asset than the buyer pays in", () => {
    const rules = { network: "ccd:x", asset: "EURR", maxAmount: 100000n, payTo: "acct" };
    const offer = { scheme: "exact", network: "ccd:x", asset: "CCD", amount: "50000", payTo: "acct" };
    expect(refuse(offer as never, rules)).toBe("unexpected asset CCD");
    expect(refuse({ ...offer, asset: "EURR" } as never, rules)).toBeNull();
  });
});
