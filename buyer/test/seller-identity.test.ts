/** The buyer's check of the seller's zero-knowledge identity proof (seller-identity.ts), and the purchase step. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSellerIdentity, type PurchaseEvent } from "../src/purchase.js";
import type { RegisteredSeller } from "../src/registry.js";
import { sellerProofChecker, sellerProofUrl } from "../src/seller-identity.js";
import { LIVE_ORIGIN, LIVE_PAY_TO, realSellerProof, recordedVerifier } from "./fixtures/identity/real.js";
import { ACCOUNT, fakeVerifier, NETWORK, ORIGIN, sellerProof, TODAY } from "./fixtures/identity/synthetic.js";

const ENDPOINT = `${ORIGIN}/ask`;

/** A fetch that serves the seller's proof file (or a status). */
function proofHost(body: unknown, status = 200) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

describe("the seller proof check", () => {
  it("reads <origin>/.well-known/concordium-proof.json and passes a valid proof", async () => {
    expect(sellerProofUrl("https://va.example/ask?x=1")).toBe("https://va.example/.well-known/concordium-proof.json");
    const host = proofHost(sellerProof());
    const v = fakeVerifier();
    const r = await sellerProofChecker({ fetchImpl: host.fetchImpl, verifierFetch: v.fetchImpl, now: () => TODAY }, {})(ENDPOINT, ACCOUNT, NETWORK);
    expect(r).toMatchObject({ ok: true, proofUrl: `${ORIGIN}/.well-known/concordium-proof.json`, facts: ["adult", "id-document-valid"], required: ["adult"] });
    expect(host.asked).toEqual([`${ORIGIN}/.well-known/concordium-proof.json`]);
  });

  it("checks once per seller per run (the purchase step and the payment share the result)", async () => {
    const host = proofHost(sellerProof());
    const v = fakeVerifier();
    const check = sellerProofChecker({ fetchImpl: host.fetchImpl, verifierFetch: v.fetchImpl, now: () => TODAY }, {});
    await Promise.all([check(ENDPOINT, ACCOUNT, NETWORK), check(`${ORIGIN}/mcp`, ACCOUNT, NETWORK), check(ENDPOINT, ACCOUNT, NETWORK)]);
    expect([host.asked.length, v.calls.length]).toEqual([1, 1]);
  });

  it("takes PROOF_FACTS from the environment: an adult-only proof passes by default, not with PROOF_FACTS=adult,id-document-valid", async () => {
    const adultOnly = proofHost(sellerProof({ facts: ["adult"] }));
    const opts = { fetchImpl: adultOnly.fetchImpl, verifierFetch: fakeVerifier().fetchImpl, now: () => TODAY };
    expect(await sellerProofChecker(opts, {})(ENDPOINT, ACCOUNT, NETWORK)).toMatchObject({ ok: true, required: ["adult"] });
    expect((await sellerProofChecker(opts, { PROOF_FACTS: "adult,id-document-valid" })(ENDPOINT, ACCOUNT, NETWORK)).reason).toMatch(/does not prove id-document-valid/);
  });

  it("accepts the real seller proof served by the live gateway (verifier answer recorded)", async () => {
    const host = proofHost(realSellerProof());
    const v = recordedVerifier();
    const r = await sellerProofChecker({ fetchImpl: host.fetchImpl, verifierFetch: v.fetchImpl, now: () => TODAY }, {})(`${LIVE_ORIGIN}/ask`, LIVE_PAY_TO, NETWORK);
    expect(r).toMatchObject({ ok: true, facts: ["adult"], issuer: 0, validTo: null, account: LIVE_PAY_TO, proofUrl: `${LIVE_ORIGIN}/.well-known/concordium-proof.json` });
    expect(host.asked).toEqual([`${LIVE_ORIGIN}/.well-known/concordium-proof.json`]);
    // the same proof does not vouch for another payTo
    const other = await sellerProofChecker({ fetchImpl: proofHost(realSellerProof()).fetchImpl, verifierFetch: v.fetchImpl, now: () => TODAY }, {})(`${LIVE_ORIGIN}/ask`, ACCOUNT, NETWORK);
    expect(other.ok).toBe(false);
  });

  it("fails on a missing or unreadable proof, without asking the verifier", async () => {
    for (const [host, reason] of [
      [proofHost({ error: "nope" }, 404), /no seller proof at .* \(HTTP 404\)/],
      [proofHost("<html>", 200), /could not read the seller proof/],
    ] as const) {
      const v = fakeVerifier();
      const r = await sellerProofChecker({ fetchImpl: host.fetchImpl, verifierFetch: v.fetchImpl, now: () => TODAY }, {})(ENDPOINT, ACCOUNT, NETWORK);
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(reason);
      expect(v.calls).toHaveLength(0);
    }
  });
});

describe("the purchase step", () => {
  const seller = { tokenAddress: "Tok", agent: { token_id: 7 }, report: { endpoint: ENDPOINT, agentWallet: ACCOUNT } } as unknown as RegisteredSeller;

  it("reports the proof as an event, and throws (no payment) when it does not pass", async () => {
    const events: PurchaseEvent[] = [];
    const good = sellerProofChecker({ fetchImpl: proofHost(sellerProof()).fetchImpl, verifierFetch: fakeVerifier().fetchImpl, now: () => TODAY }, {});
    await checkSellerIdentity(seller, good, NETWORK, (e) => events.push(e));
    expect(events[0]).toMatchObject({ type: "seller_identity", ok: true, payTo: ACCOUNT, facts: ["adult", "id-document-valid"], validTo: "2027-03-07", issuer: 0 });

    const bad = sellerProofChecker({ fetchImpl: proofHost({}, 404).fetchImpl, verifierFetch: fakeVerifier().fetchImpl }, {});
    await expect(checkSellerIdentity(seller, bad, NETWORK, (e) => events.push(e))).rejects.toThrow(/Refusing to pay agent 7: seller_identity_not_verified: no seller proof/);
    expect(events[1]).toMatchObject({ type: "seller_identity", ok: false });
  });
});

describe("identity.ts", () => {
  it("is the same file as the gateway's (the packages share no code)", () => {
    const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
    expect(read("../src/identity.ts")).toBe(read("../../gateway/src/identity.ts"));
  });
});
