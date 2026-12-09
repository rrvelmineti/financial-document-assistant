/** GET /prove: the page, the wallet helper, the server-built proof request and the server-side check. */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "../src/app.js";
import { MemoryAuditStore } from "../src/audit.js";
import { loadConfig } from "../src/config.js";
import { sellerChallenge } from "../src/identity.js";
import { PROVE_CSP, PROVE_JS } from "../src/prove.js";
import { pageEvent } from "../src/try.js";
import { LIVE_ORIGIN, LIVE_PAY_TO } from "./fixtures/identity/real.js";
import { ACCOUNT, buyerProof, fakeVerifier, NETWORK, ORIGIN, OTHER_ACCOUNT, sellerProof, TODAY } from "./fixtures/identity/synthetic.js";

const config = loadConfig({ ENGINE_URL: "http://engine.test", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: ACCOUNT, PUBLIC_URL: `${ORIGIN}/`, NETWORK, CONCORDIUM_VERIFIER_URL: "https://verifier.test/v0/verify", PROOF_FACTS: "adult,id-document-valid" });
const verifier = fakeVerifier();
const facilitator = { getSupported: async () => ({ kinds: [], extensions: [], signers: {} }) } as unknown as FacilitatorClient;

let server: Server;
let base: string;
beforeAll(async () => {
  const app = createApp({ config, facilitator, audit: new MemoryAuditStore(), prove: { verifierFetch: verifier.fetchImpl, now: () => TODAY } });
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const check = (body: unknown) => fetch(`${base}/prove/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("GET /prove", () => {
  it("serves the page with a strict CSP, naming the facts and the binding", async () => {
    const res = await fetch(`${base}/prove`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await res.text();
    expect(html).toContain("18 or over");
    expect(html).toContain("ID document valid until at least 2027-03-07");
    expect(html).toContain(ACCOUNT);
    expect(html).toContain('<script src="/prove/helpers.js">');
    expect(html).not.toMatch(/<script>(?!<)/); // no inline script
  });

  it("lets the wallet compile WebAssembly on /prove only: 'wasm-unsafe-eval', never 'unsafe-eval'", async () => {
    const csp = (await fetch(`${base}/prove`)).headers.get("content-security-policy") ?? "";
    expect(csp).toBe(PROVE_CSP);
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "));
    expect(scriptSrc).toBe("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/(^|\s)'unsafe-eval'/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
  });

  it("leaves every other route's CSP unchanged", async () => {
    const cspOf = async (path: string) => (await fetch(`${base}${path}`)).headers.get("content-security-policy");
    expect(await cspOf("/try")).toBe("default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(await cspOf("/dashboard")).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    for (const path of ["/", "/health", "/prove.js", "/prove/helpers.js", "/prove/request?role=seller", "/try.js"]) expect(await cspOf(path), path).toBeNull();
  });

  it("?facts= asks for other facts than the gateway requires, such as not-sanctioned; an unknown fact is refused", async () => {
    const html = await (await fetch(`${base}/prove?facts=adult,not-sanctioned`)).text();
    expect(html).toContain('data-facts="adult,not-sanctioned"');
    expect(html).toContain("neither a national nor a resident of BY, CU, IR, KP, RU, SY");
    const req = await (await fetch(`${base}/prove/request?role=seller&facts=adult,not-sanctioned`)).json();
    expect(req.statements[0].statement.map((s: { type: string; attributeTag: string }) => `${s.type}:${s.attributeTag}`)).toEqual([
      "AttributeInRange:dob", "AttributeNotInSet:nationality", "AttributeNotInSet:countryOfResidence",
    ]);
    expect((await fetch(`${base}/prove?facts=rich`)).status).toBe(400);
  });

  it("carries the shared navigation bar, with Prove as the current page", async () => {
    const html = await (await fetch(`${base}/prove`)).text();
    const nav = /<nav class="site"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
    for (const label of ["Home", "Try it", "Dashboard", "Prove", "Agent Card"]) expect(nav, label).toContain(`>${label}</a>`);
    expect(nav).toContain('aria-current="page">Prove</a>');
  });

  it("waits up to 5 seconds for the wallet and offers Retry detection", async () => {
    const html = await (await fetch(`${base}/prove`)).text();
    expect(html).toContain('<button type="button" id="redetect" class="alt" hidden>Retry detection</button>');
    expect(PROVE_JS).toContain("detectConcordiumProvider(5000)");
    expect(PROVE_JS).toContain('$("redetect").addEventListener("click", detect)');
  });

  it("serves Concordium's official wallet helper and the page script", async () => {
    const helpers = await (await fetch(`${base}/prove/helpers.js`)).text();
    expect(helpers).toContain("concordiumHelpers");
    expect(helpers).toContain("detectConcordiumProvider");
    const js = await fetch(`${base}/prove.js`);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toBe(PROVE_JS);
    expect(PROVE_JS).toContain("requestVerifiablePresentation");
  });

  it("is listed in the service index", async () => {
    expect((await (await fetch(`${base}/`)).json()).prove).toBe(`${ORIGIN}/prove`);
  });
});

describe("GET /prove/request", () => {
  it("binds a seller proof to this origin and payTo", async () => {
    const r = await (await fetch(`${base}/prove/request?role=seller`)).json();
    expect(r).toMatchObject({
      role: "seller", type: "concordium-x402-seller-proof", network: NETWORK, origin: ORIGIN, payTo: ACCOUNT, facts: ["adult", "id-document-valid"],
      binding: `concordium-x402-seller-proof:v1|${NETWORK}|${ORIGIN}|${ACCOUNT}`, challenge: sellerChallenge(NETWORK, ORIGIN, ACCOUNT), validTo: "2027-03-07",
    });
    expect(r.statements[0].statement.map((s: { attributeTag: string }) => s.attributeTag)).toEqual(["dob", "idDocExpiresAt"]);
  });

  it("binds a buyer proof to the given account, and offers the adult-only fallback", async () => {
    const r = await (await fetch(`${base}/prove/request?role=buyer&account=${OTHER_ACCOUNT}&facts=adult`)).json();
    expect(r).toMatchObject({ role: "buyer", account: OTHER_ACCOUNT, facts: ["adult"], validTo: null, binding: `concordium-x402-buyer-proof:v1|${NETWORK}|${OTHER_ACCOUNT}` });
    expect(r.statements[0].statement).toHaveLength(1);
  });

  it("refuses a bad role, account or fact", async () => {
    expect((await fetch(`${base}/prove/request?role=admin`)).status).toBe(400);
    expect((await fetch(`${base}/prove/request?role=buyer&account=nope`)).status).toBe(400);
    expect((await fetch(`${base}/prove/request?role=seller&facts=eu-residence`)).status).toBe(400);
  });
});

describe("POST /prove/check", () => {
  it("verifies a seller proof (larger than the gateway's 16 kB JSON limit)", async () => {
    const proof = sellerProof();
    proof.presentation.verifiableCredential[0].credentialSubject.proof = { pad: "00".repeat(9000) }; // ~18 kB; the fake verifier ignores it
    const res = await check({ role: "seller", proof });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, facts: ["adult", "id-document-valid"], served_at: `${ORIGIN}/.well-known/concordium-proof.json` });
  });

  it("verifies a buyer proof for the account it names, and an adult-only one", async () => {
    expect(await (await check({ role: "buyer", proof: buyerProof() })).json()).toMatchObject({ ok: true, account: ACCOUNT });
    expect(await (await check({ role: "buyer", proof: buyerProof({ facts: ["adult"] }) })).json()).toMatchObject({ ok: true, facts: ["adult"] });
  });

  it("reports a proof bound elsewhere as not passing", async () => {
    const body = await (await check({ role: "seller", proof: sellerProof({ origin: "https://other.test" }) })).json();
    expect(body.ok).toBe(false);
    expect(body.reason).toMatch(/challenge is not sha256/);
  });
});

describe("GET /.well-known/concordium-proof.json", () => {
  const serve = async (sellerProofFile: Buffer | null) => {
    const app = createApp({ config, facilitator, audit: new MemoryAuditStore(), sellerProof: sellerProofFile });
    const s = app.listen(0);
    await new Promise((r) => s.once("listening", r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/.well-known/concordium-proof.json`;
    const res = await fetch(url);
    s.close();
    return res;
  };

  it("serves the seller's proof file byte for byte", async () => {
    const bytes = Buffer.from(`${JSON.stringify(sellerProof(), null, 2)}\n`);
    const res = await serve(bytes);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("by default serves the committed seller proof (gateway/concordium-proof.json), bound to the live origin and payTo", async () => {
    const live = loadConfig({ ENGINE_URL: "http://engine.test", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: LIVE_PAY_TO, PUBLIC_URL: LIVE_ORIGIN, NETWORK });
    expect(live.sellerProofPath).toBe(resolve(import.meta.dirname, "../concordium-proof.json"));
    const bytes = readFileSync(live.sellerProofPath);
    const res = await serve(bytes);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    const file = JSON.parse(bytes.toString("utf8"));
    expect(live.proofFacts).toEqual(["adult"]); // the default, which the committed (adult-only) proof meets
    expect(file).toMatchObject({ origin: LIVE_ORIGIN, payTo: LIVE_PAY_TO, network: NETWORK, facts: live.proofFacts, validTo: null });
    expect(file.challenge).toBe(sellerChallenge(NETWORK, LIVE_ORIGIN, LIVE_PAY_TO));
  });

  it("is 404 until a proof is made, and listed in the service index", async () => {
    const res = await serve(null);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toMatch(/\/prove/);
    expect((await (await fetch(`${base}/`)).json()).seller_identity_proof).toBe(`${ORIGIN}/.well-known/concordium-proof.json`);
  });
});

describe("the Try it page's seller_identity step", () => {
  it("passes the event, linking only to this gateway's own proof", () => {
    const e = { type: "seller_identity", ok: true, proofUrl: `${ORIGIN}/.well-known/concordium-proof.json`, facts: ["adult"], checks: [] };
    expect(pageEvent(e, ORIGIN)).toMatchObject({ type: "seller_identity", proofUrl: e.proofUrl });
    expect(pageEvent({ ...e, proofUrl: "https://evil.test/x" }, ORIGIN)?.proofUrl).toBeNull();
  });

  it("passes the buyer_proof step without server paths", () => {
    const e = { type: "buyer_proof", required: true, facts: ["adult"], attached: false, account: null, reason: "could not read the buyer proof /srv/app/buyer/proofs/demo-buyer.json" };
    expect(JSON.stringify(pageEvent(e, ORIGIN))).not.toContain("/srv/");
    expect(pageEvent({ ...e, attached: true, account: ACCOUNT, reason: null }, ORIGIN)).toMatchObject({ attached: true, account: ACCOUNT });
  });
});
