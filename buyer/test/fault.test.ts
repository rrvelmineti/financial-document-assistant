import { describe, expect, it } from "vitest";
import { faultOutcome, parseDemoArgs } from "../src/fault.js";

describe("npm run demo -- --fault", () => {
  it("parses --fault alongside the other flags, and keeps it out of the question", () => {
    expect(parseDemoArgs([])).toEqual({ negative: false, negativeOnly: false, fault: false, ask: null });
    expect(parseDemoArgs(["--fault"])).toMatchObject({ fault: true, negative: false, ask: null });
    expect(parseDemoArgs(["--negative", "--fault"])).toMatchObject({ fault: true, negative: true });
    expect(parseDemoArgs(["--ask", "What", "was", "the", "deficit?", "--fault"])).toMatchObject({ fault: true, ask: "What was the deficit?" });
    expect(parseDemoArgs(["--negative-only"])).toMatchObject({ negative: true, negativeOnly: true, fault: false });
    expect(parseDemoArgs([], { NEGATIVE_TEST: "1" }).negative).toBe(true);
  });
});

describe("judging the fault-injection demo", () => {
  const withheld = {
    status: "unverified", answer: null, billable: false, charge: { amount: "0", asset: "CCD" },
    fault_injection: { applied: true, original: "1.8", injected: "1.9" },
  };
  const seen = { httpStatus: 200, body: withheld, transaction: "", balanceBefore: 10n, balanceAfter: 10n, auditFlag: true };

  it("passes when the altered answer is withheld, free, never settled and flagged in the audit record", () => {
    expect(faultOutcome(seen)).toMatchObject({ ok: true });
  });

  it("fails on a charge, a settlement, a moved balance, a missing audit flag, or a fault that was not applied", () => {
    for (const bad of [
      { body: { ...withheld, billable: true, charge: { amount: "50000" } } },
      { transaction: "tx1" },
      { balanceAfter: 9n },
      { balanceBefore: null },
      { auditFlag: false },
      { auditFlag: null },
      { body: { ...withheld, status: "answered", answer: "The deficit was $1.9 trillion." } },
      { body: { ...withheld, fault_injection: { applied: false, original: null, injected: null } } },
      { httpStatus: 400, body: { error: "Fault injection is a demo switch and is off on this gateway" } },
    ]) {
      expect(faultOutcome({ ...seen, ...bad }).ok, Object.keys(bad).join()).toBe(false);
    }
  });
});
