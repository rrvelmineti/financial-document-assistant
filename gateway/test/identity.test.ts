/** The proof module (identity.ts): bindings, statements, and every check verifyProof makes. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getAccountAddress } from "@concordium/web-sdk";
import {
  accountOfInitialCredential, adultDobUpper, buyerBinding, buyerChallenge, DEFAULT_SANCTIONED, factsProved, identityStatements, parseCountries,
  parseFacts, sellerBinding, sellerChallenge, verifyProof,
} from "../src/identity.js";
import { LIVE_BUYER, LIVE_ORIGIN, LIVE_PAY_TO, realBuyerProof, realSellerProof, recordedVerifier } from "./fixtures/identity/real.js";
import { ACCOUNT, buyerProof, CRED_ID, fakeVerifier, NETWORK, ORIGIN, OTHER_ACCOUNT, OTHER_CRED_ID, sellerProof, TODAY } from "./fixtures/identity/synthetic.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const seller = (o: Partial<Parameters<typeof verifyProof>[1]> = {}) => ({
  role: "seller" as const, network: NETWORK, origin: ORIGIN, account: ACCOUNT, facts: ["adult", "id-document-valid"] as const, today: TODAY, ...o,
});

describe("bindings (x402 issue #4182)", () => {
  it("are the documented strings, and the challenge is their sha256", () => {
    expect(sellerBinding("ccd:4221332d34e1694168c2a0c0b3fd0f27", "https://verifiedanswers-gateway.onrender.com", "2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U"))
      .toBe("concordium-x402-seller-proof:v1|ccd:4221332d34e1694168c2a0c0b3fd0f27|https://verifiedanswers-gateway.onrender.com|2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U");
    expect(buyerBinding(NETWORK, ACCOUNT)).toBe(`concordium-x402-buyer-proof:v1|${NETWORK}|${ACCOUNT}`);
    expect(sellerChallenge(NETWORK, ORIGIN, ACCOUNT)).toBe(sha(sellerBinding(NETWORK, ORIGIN, ACCOUNT)));
    expect(buyerChallenge(NETWORK, ACCOUNT)).toMatch(/^[0-9a-f]{64}$/);
    expect(buyerChallenge(NETWORK, ACCOUNT)).not.toBe(buyerChallenge(NETWORK, OTHER_ACCOUNT));
  });

  it("derive the account from the credential id as the Concordium SDK does", () => {
    for (const id of [CRED_ID, OTHER_CRED_ID, "9549a7e0894fe888a68019e31db5a99a21c9b14cca0513934e9951057c96434a86dd54f90ff2bf18b99dad5ec64d7563"])
      expect(accountOfInitialCredential(id)).toBe(getAccountAddress(id).address);
  });
});

describe("statements", () => {
  it("are range proofs only: 18 or over today, ID document valid 90 days on", () => {
    expect(identityStatements(["adult", "id-document-valid"], TODAY)).toEqual([{
      idQualifier: { type: "cred", issuers: [0, 2, 3, 4, 5] },
      statement: [
        { type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: "20081208" },
        { type: "AttributeInRange", attributeTag: "idDocExpiresAt", lower: "20270307", upper: "99990101" },
      ],
    }]);
    expect(identityStatements(["adult"], TODAY)[0].statement).toHaveLength(1);
  });

  it("someone born exactly 18 years ago today counts as adult; a day later does not", () => {
    expect(adultDobUpper(new Date("2026-12-07T00:00:00Z"))).toBe("20081208"); // dob < 20081208, i.e. born 2008-12-07 or earlier
    expect(adultDobUpper(new Date("2024-02-29T00:00:00Z"))).toBe("20060302"); // 2006-02-29 does not exist: Mar 1 + 1 day
  });

  it("keep proving 'adult' later, and 'id-document-valid' only until the proven date", () => {
    const s = identityStatements(["adult", "id-document-valid"], TODAY)[0].statement;
    expect(factsProved(s, new Date("2030-01-01T00:00:00Z")).facts).toEqual(["adult"]);
    expect(factsProved(s, new Date("2027-03-07T00:00:00Z"))).toEqual({ facts: ["adult", "id-document-valid"], validTo: "2027-03-07" });
    expect(factsProved(s, new Date("2027-03-08T00:00:00Z")).facts).toEqual(["adult"]);
  });

  it("PROOF_FACTS parses, defaults and refuses unknown facts", () => {
    expect(parseFacts(undefined)).toEqual(["adult"]);
    expect(parseFacts("")).toEqual(["adult"]);
    expect(parseFacts(" adult ")).toEqual(["adult"]);
    expect(parseFacts("id-document-valid,adult")).toEqual(["adult", "id-document-valid"]);
    expect(() => parseFacts("adult,eu-residence")).toThrow(/PROOF_FACTS.*eu-residence/);
  });
});

describe("verifyProof", () => {
  it("accepts a seller proof bound to this origin and payTo, checked by the verifier", async () => {
    const v = fakeVerifier();
    const r = await verifyProof(sellerProof(), { ...seller(), fetchImpl: v.fetchImpl });
    expect(r).toMatchObject({ ok: true, reason: "", facts: ["adult", "id-document-valid"], issuer: 0, validTo: "2027-03-07", account: ACCOUNT });
    expect(r.checks.map((c) => c.name)).toEqual(["proof file", "one credential", "network", "bound to this use", "identity provider", "facts", "zero-knowledge proofs", "account"]);
    expect(v.calls).toHaveLength(1);
  });

  it("accepts a buyer proof for the paying account", async () => {
    const v = fakeVerifier();
    const r = await verifyProof(buyerProof(), { role: "buyer", network: NETWORK, account: ACCOUNT, facts: ["adult"], today: TODAY, fetchImpl: v.fetchImpl });
    expect(r.ok).toBe(true);
  });

  const refusals: Array<[string, () => unknown, Partial<Parameters<typeof verifyProof>[1]>, RegExp, number]> = [
    ["a missing file", () => null, {}, /not a Concordium verifiable presentation/, 0],
    ["a buyer proof used as a seller proof", () => buyerProof(), {}, /not a concordium-x402-seller-proof/, 0],
    ["a proof for another origin", () => sellerProof({ origin: "https://evil.test" }), {}, /challenge is not sha256/, 0],
    ["a proof for another payTo", () => sellerProof({ payTo: OTHER_ACCOUNT }), {}, /challenge is not sha256/, 0],
    ["an issuer outside the testnet IdPs", () => sellerProof({ idp: 9 }), {}, /identity provider 9/, 0],
    ["an adult-only proof when the ID document is required", () => sellerProof({ facts: ["adult"] }), {}, /does not prove id-document-valid/, 0],
    ["an ID-document proof past its date", () => sellerProof(), { today: new Date("2027-03-08T00:00:00Z") }, /does not prove id-document-valid as of 2027-03-08/, 0],
    ["a non-testnet network", () => sellerProof(), { network: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }, /testnet only/, 0],
    ["a credential of another account", () => sellerProof({ credId: OTHER_CRED_ID }), {}, /belongs to .* not /, 1],
  ];
  for (const [label, file, opts, reason, verifierCalls] of refusals)
    it(`refuses ${label}`, async () => {
      const v = fakeVerifier();
      const r = await verifyProof(file(), { ...seller(), ...opts, fetchImpl: v.fetchImpl });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(reason);
      expect(v.calls).toHaveLength(verifierCalls); // the verifier is not asked when our own checks already fail
    });

  it("refuses when the verifier refuses (recorded responses), answers for another challenge, or is down", async () => {
    for (const [mode, reason] of [
      ["inactive", /HTTP 400: One or more credentials are not active/],
      ["malformed", /HTTP 400: Invalid presentation format/],
      ["other-challenge", /another challenge/],
      ["down", /could not be reached/],
    ] as const) {
      const r = await verifyProof(sellerProof(), { ...seller(), fetchImpl: fakeVerifier(mode).fetchImpl });
      expect(r.ok, mode).toBe(false);
      expect(r.reason).toMatch(reason);
    }
  });

  it("refuses a proof that reveals an attribute", async () => {
    const f = sellerProof();
    f.presentation.verifiableCredential[0].credentialSubject.statement.push({ type: "RevealAttribute", attributeTag: "firstName" });
    const r = await verifyProof(f, { ...seller(), fetchImpl: fakeVerifier().fetchImpl });
    expect(r.reason).toMatch(/reveals firstName/);
  });

  it("can look up a credential that is not the account's first", async () => {
    const r = await verifyProof(sellerProof({ credId: OTHER_CRED_ID }), {
      ...seller(), fetchImpl: fakeVerifier().fetchImpl, accountOfCred: async (id) => (id === OTHER_CRED_ID ? ACCOUNT : null),
    });
    expect(r.ok).toBe(true);
  });
});

describe("the real seller proof (gateway/concordium-proof.json, made on /prove)", () => {
  const live = (o: Partial<Parameters<typeof verifyProof>[1]> = {}) => ({
    role: "seller" as const, network: NETWORK, origin: LIVE_ORIGIN, account: LIVE_PAY_TO, facts: ["adult"] as const, today: TODAY, ...o,
  });

  it("is the file the gateway serves, and passes every check against the recorded verifier answer", async () => {
    const served = JSON.parse(readFileSync(resolve(import.meta.dirname, "../concordium-proof.json"), "utf8"));
    expect(served).toEqual(realSellerProof());
    const v = recordedVerifier();
    const r = await verifyProof(realSellerProof(), { ...live(), fetchImpl: v.fetchImpl });
    expect(r).toMatchObject({ ok: true, facts: ["adult"], issuer: 0, validTo: null, account: LIVE_PAY_TO });
    expect(r.checks.map((c) => [c.name, c.ok])).toEqual([
      ["proof file", true], ["one credential", true], ["network", true], ["bound to this use", true], ["identity provider", true],
      ["facts", true], ["zero-knowledge proofs", true], ["account", true],
    ]);
    expect(v.calls).toHaveLength(1);
  });

  it("reveals nothing: one dob range statement, no revealed attributes", () => {
    const [cred] = realSellerProof().presentation.verifiableCredential;
    expect(cred.credentialSubject.statement).toEqual([{ attributeTag: "dob", lower: "18000101", type: "AttributeInRange", upper: "20081208" }]);
  });

  it("stays valid: once 18, always 18", async () => {
    const r = await verifyProof(realSellerProof(), { ...live({ today: new Date("2031-06-01T00:00:00Z") }), fetchImpl: recordedVerifier().fetchImpl });
    expect(r.ok).toBe(true);
  });

  it("is refused for another payTo, another origin, or when the ID-document fact is required", async () => {
    for (const [o, reason] of [
      [{ account: ACCOUNT }, /challenge is not sha256/],
      [{ origin: "https://evil.example" }, /challenge is not sha256/],
      [{ facts: ["adult", "id-document-valid"] as const }, /does not prove id-document-valid/],
    ] as const) {
      const v = recordedVerifier();
      const r = await verifyProof(realSellerProof(), { ...live(o), fetchImpl: v.fetchImpl });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(reason);
      expect(v.calls).toHaveLength(0);
    }
  });
});

describe("the real buyer proof (buyer/proofs/demo-buyer.json, made on /prove)", () => {
  const buyer = (o: Partial<Parameters<typeof verifyProof>[1]> = {}) => ({
    role: "buyer" as const, network: NETWORK, account: LIVE_BUYER, facts: ["adult"] as const, today: TODAY, ...o,
  });

  it("is the committed demo buyer proof, and passes every check against the recorded verifier answer", async () => {
    const committed = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../buyer/proofs/demo-buyer.json"), "utf8"));
    expect(committed).toEqual(realBuyerProof());
    const v = recordedVerifier();
    const r = await verifyProof(realBuyerProof(), { ...buyer(), fetchImpl: v.fetchImpl });
    expect(r).toMatchObject({ ok: true, facts: ["adult"], issuer: 0, validTo: null, account: LIVE_BUYER });
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(v.calls).toHaveLength(1);
  });

  it("is refused for another paying account, or when the ID-document fact is required", async () => {
    for (const [o, reason] of [
      [{ account: LIVE_PAY_TO }, /challenge is not sha256/],
      [{ facts: ["adult", "id-document-valid"] as const }, /does not prove id-document-valid/],
    ] as const) {
      const r = await verifyProof(realBuyerProof(), { ...buyer(o), fetchImpl: recordedVerifier().fetchImpl });
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(reason);
    }
  });
});

describe("not-sanctioned: nationality and residence outside a sanctioned-country list (non-membership proofs)", () => {
  it("asks for one non-membership statement per attribute, revealing nothing", () => {
    const [cred] = identityStatements(["adult", "not-sanctioned"], TODAY);
    expect(cred.statement.slice(1)).toEqual([
      { type: "AttributeNotInSet", attributeTag: "nationality", set: DEFAULT_SANCTIONED },
      { type: "AttributeNotInSet", attributeTag: "countryOfResidence", set: DEFAULT_SANCTIONED },
    ]);
    expect(parseFacts("adult,not-sanctioned")).toEqual(["adult", "not-sanctioned"]);
  });

  it("holds only when both attributes exclude every country on the checker's list (a larger list is fine)", () => {
    const statements = (set: string[], tags = ["nationality", "countryOfResidence"]) =>
      tags.map((attributeTag) => ({ type: "AttributeNotInSet", attributeTag, set }));
    expect(factsProved(statements(["KP", "IR"]), TODAY, ["IR", "KP"]).facts).toEqual(["not-sanctioned"]);
    expect(factsProved(statements(["KP", "IR", "SY"]), TODAY, ["IR", "KP"]).facts).toEqual(["not-sanctioned"]);
    expect(factsProved(statements(["KP"]), TODAY, ["IR", "KP"]).facts).toEqual([]);            // IR missing
    expect(factsProved(statements(["KP", "IR"], ["nationality"]), TODAY, ["IR", "KP"]).facts).toEqual([]); // residence not proved
    expect(factsProved(statements(["kp", "ir"]), TODAY, ["IR", "KP"]).facts).toEqual(["not-sanctioned"]);
  });

  it("verifies a buyer proof of it, and refuses a proof without it or with a shorter list", async () => {
    const v = fakeVerifier();
    const base = { role: "buyer" as const, network: NETWORK, account: ACCOUNT, facts: ["adult", "not-sanctioned"] as ("adult" | "not-sanctioned")[], today: TODAY, fetchImpl: v.fetchImpl };
    expect(await verifyProof(buyerProof({ facts: ["adult", "not-sanctioned"] }), base)).toMatchObject({ ok: true, facts: ["adult", "not-sanctioned"] });
    const without = await verifyProof(buyerProof({ facts: ["adult"] }), base);
    expect(without.ok).toBe(false);
    expect(without.reason).toMatch(/does not prove not-sanctioned .*outside BY, CU, IR, KP, RU, SY/);
    const stricter = await verifyProof(buyerProof({ facts: ["adult", "not-sanctioned"] }), { ...base, sanctioned: [...DEFAULT_SANCTIONED, "VE"] });
    expect(stricter.ok).toBe(false);
  });

  it("parses SANCTIONED_COUNTRIES", () => {
    expect(parseCountries(undefined)).toEqual(DEFAULT_SANCTIONED);
    expect(parseCountries(" kp, ir ,KP")).toEqual(["IR", "KP"]);
    expect(() => parseCountries("KPR")).toThrow(/ISO 3166-1 alpha-2/);
  });
});
