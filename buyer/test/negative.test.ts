/**
 * Negative tests: the buyer must refuse a seller BEFORE signing any payment when
 *   (a) the endpoint answers 402 but is not in the Concordium Agent Registry, or
 *   (b) the endpoint belongs to a registered agent but its 402 asks to pay someone other than the agent's
 *       on-chain agentWallet, or
 *   (c) the seller's zero-knowledge identity proof is missing or invalid.
 * The fake seller is a real HTTP server answering real x402 402s, and the buyer uses the real x402 client.
 * Each test counts signatures and the payment headers the fake received, and keeps the buyer's balance in a
 * ledger the fake would debit if it were ever paid.
 */
import { randomBytes } from "node:crypto";
import { buildBasicAccountSigner } from "@concordium/web-sdk";
import type { SchemeNetworkClient } from "@x402/core/types";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeSeller, hijack, startFakeSeller } from "../src/fake-seller.js";
import { countingSigner, knownSellers, type Limits, PaymentRefused, payingFetch, vetOffer } from "../src/pay.js";
import { type AgentRecord, findSellerByEndpoint, type RegisteredSeller, TESTNET_CAIP2, type TrustReport } from "../src/registry.js";
import { sellerProofChecker } from "../src/seller-identity.js";
import { ACCOUNT, fakeVerifier, sellerProof, TODAY } from "./fixtures/identity/synthetic.js";

const SELLER = ACCOUNT; // the registered agentWallet (the account the fixture credential opened)
const ATTACKER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "4LUEAFFdb8ScPkF5A8nbnWuLrrqNDgx7YMYwH7wxWV7pDKEvD4";
const PRICE = 50_000n;
const limits: Limits = { network: TESTNET_CAIP2, asset: "CCD", maxAmount: 100_000n };
const body = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "What was net income?" }) };

/** Stands in for the Concordium exact scheme and counts the payloads (signatures) it creates. */
function countingScheme() {
  let signed = 0;
  const scheme: SchemeNetworkClient = {
    scheme: "exact",
    createPaymentPayload: async (x402Version: number) => {
      signed++;
      return { x402Version, payload: { sender: BUYER, signedTransaction: { header: { sender: BUYER } } } };
    },
  };
  return { scheme, signed: () => signed };
}

function trusted(endpoint: string, agentWallet = SELLER, over: Partial<TrustReport> = {}): TrustReport {
  return { ok: true, checks: [{ name: "every check", ok: true, detail: "" }], card: {}, endpoint, agentWallet, ...over };
}

function agentAt(cardUrl: string, token_id = 7, over: Partial<AgentRecord> = {}): AgentRecord {
  return { token_id, token_address: `Tok${token_id}`, owner_account: SELLER, agent_uri: cardUrl, metadata_hash_hex: "ab", agent_wallet: SELLER, status: "Active", ...over };
}

const cardOf = (endpoint: string) => new URL("/.well-known/agent-card.json", endpoint).toString();

let fakes: FakeSeller[] = [];
let balance: bigint;
async function fake(payTo: string) {
  balance = 1_000_000n;
  const f = await startFakeSeller({ payTo, network: TESTNET_CAIP2, onPayment: () => void (balance -= PRICE) });
  fakes.push(f);
  return f;
}
afterEach(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  fakes = [];
});

/** The seller-proof check as the buyer runs it, with Concordium's verifier replaced by a fake. */
function identityCheck(mode: Parameters<typeof fakeVerifier>[0] = "ok") {
  const verifier = fakeVerifier(mode);
  return { check: sellerProofChecker({ verifierFetch: verifier.fetchImpl, now: () => TODAY }, {}), verifier };
}

describe("control: the guard lets a registered seller with the right payTo and a valid identity proof through", () => {
  it("signs and pays once", async () => {
    const seller = await fake(SELLER);
    seller.serveProof(sellerProof({ origin: new URL(seller.url).origin, payTo: SELLER }));
    const { scheme, signed } = countingScheme();
    const { check, verifier } = identityCheck();
    const lookup = knownSellers({ tokenAddress: "Tok7", agent: agentAt(cardOf(seller.url)), report: trusted(seller.url) });
    const res = await payingFetch({ address: BUYER, signer: null as never }, limits, lookup, { scheme, sellerIdentity: check })(seller.url, body);
    expect(res.status).toBe(200);
    expect(verifier.calls).toHaveLength(1);
    expect(signed()).toBe(1);
    expect(seller.payments()).toBe(1);
    expect(balance).toBe(1_000_000n - PRICE);
  });
});

describe("(c) a registered seller with the right payTo but no valid identity proof", () => {
  const cases: Array<[string, (url: string) => unknown, Parameters<typeof fakeVerifier>[0], RegExp, number]> = [
    ["no proof at /.well-known/concordium-proof.json", () => null, "ok", /seller_identity_not_verified: no seller proof at .*concordium-proof\.json \(HTTP 404\)/, 0],
    ["a proof bound to another origin", () => sellerProof({ origin: "https://elsewhere.example", payTo: SELLER }), "ok", /seller_identity_not_verified: the challenge is not sha256/, 0],
    ["a proof for another account", (url) => sellerProof({ origin: new URL(url).origin, payTo: ATTACKER }), "ok", /seller_identity_not_verified: the challenge is not sha256/, 0],
    ["a proof Concordium's verifier rejects", (url) => sellerProof({ origin: new URL(url).origin, payTo: SELLER }), "inactive", /seller_identity_not_verified: the verifier refused it \(HTTP 400: One or more credentials are not active/, 1],
  ];
  for (const [label, proof, mode, reason, verifierCalls] of cases)
    it(`is refused before signing: ${label}; the buyer's balance is unchanged`, async () => {
      const seller = await fake(SELLER);
      seller.serveProof(proof(seller.url));
      const { scheme, signed } = countingScheme();
      const { check, verifier } = identityCheck(mode);
      const lookup = knownSellers({ tokenAddress: "Tok7", agent: agentAt(cardOf(seller.url)), report: trusted(seller.url) });
      const refused = await payingFetch({ address: BUYER, signer: null as never }, limits, lookup, { scheme, sellerIdentity: check })(seller.url, body).catch((e) => e);
      expect(refused).toBeInstanceOf(PaymentRefused);
      expect(refused.reason).toMatch(reason);
      expect(verifier.calls).toHaveLength(verifierCalls);
      expect([signed(), seller.payments(), seller.offers()]).toEqual([0, 0, 1]);
      expect(balance).toBe(1_000_000n);
    });
});

describe("(a) an endpoint that answers 402 but is not in the Agent Registry", () => {
  it("is refused before signing; the buyer's balance is unchanged", async () => {
    const seller = await fake(ATTACKER);
    const { scheme, signed } = countingScheme();
    const searched: string[] = [];
    // Like the live registry: other people's agents are registered on 127.0.0.1, just not at this origin.
    const lookup = (endpoint: string) =>
      findSellerByEndpoint(endpoint, {
        searchAgents: async (q) => (searched.push(q), [agentAt("http://127.0.0.1:5500/ui/index.html", 191), agentAt("http://127.0.0.1:8080/card.json", 192)]),
        verify: async () => {
          throw new Error("no agent at this origin should be verified");
        },
      });
    const offers: string[] = [];
    const pay = payingFetch({ address: BUYER, signer: null as never }, limits, lookup, { scheme, onOffer: (o) => offers.push(o.payTo) });

    const before = balance;
    const refused = await pay(seller.url, body).catch((e) => e);
    expect(refused).toBeInstanceOf(PaymentRefused);
    expect(refused.reason).toMatch(/is not the x402 endpoint of any agent in the Concordium Agent Registry/);
    expect(seller.offers()).toBe(1); // it did answer 402...
    expect(offers).toEqual([ATTACKER]); // ...the buyer read the offer...
    expect(searched).toEqual(["127.0.0.1"]); // ...looked the endpoint up in the registry...
    expect(signed()).toBe(0); // ...and signed nothing,
    expect(seller.payments()).toBe(0); // so no payment ever reached the seller
    expect(balance).toBe(before);
  });
});

describe("(b) a registered agent whose payTo is not its on-chain agentWallet", () => {
  it("is refused before signing when the registered agent's own endpoint asks to pay someone else", async () => {
    const seller = await fake(ATTACKER);
    const { scheme, signed } = countingScheme();
    const lookup = (endpoint: string) =>
      findSellerByEndpoint(endpoint, {
        searchAgents: async () => [agentAt(cardOf(seller.url))],
        verify: async () => trusted(seller.url, SELLER), // registered, card hash and badge fine, agentWallet = SELLER
      });
    const pay = payingFetch({ address: BUYER, signer: null as never }, limits, lookup, { scheme });

    const before = balance;
    const refused = await pay(seller.url, body).catch((e) => e);
    expect(refused).toBeInstanceOf(PaymentRefused);
    expect(refused.reason).toBe(`payTo ${ATTACKER} is not the agentWallet registered on chain (${SELLER})`);
    expect([signed(), seller.payments(), seller.offers()]).toEqual([0, 0, 1]);
    expect(balance).toBe(before);
  });

  it("is refused when a hijacked route serves the registered endpoint (the demo's case)", async () => {
    const registered = "https://va.example/ask";
    const seller = await fake(ATTACKER);
    const { scheme, signed } = countingScheme();
    const lookup = knownSellers({ tokenAddress: "Tok7", agent: agentAt(cardOf(registered)), report: trusted(registered) });
    const pay = payingFetch({ address: BUYER, signer: null as never }, limits, lookup, { scheme, fetchImpl: hijack(registered, seller.url) });

    const refused = await pay(registered, body).catch((e) => e);
    expect(refused).toBeInstanceOf(PaymentRefused);
    expect(refused.reason).toMatch(/is not the agentWallet registered on chain/);
    expect([signed(), seller.payments(), seller.offers()]).toEqual([0, 0, 1]);
    expect(balance).toBe(1_000_000n);
  });

  it("never asks the real Concordium signer for a signature", async () => {
    const seller = await fake(ATTACKER);
    const signer = countingSigner(buildBasicAccountSigner(randomBytes(32).toString("hex")));
    const lookup = knownSellers({ tokenAddress: "Tok7", agent: agentAt(cardOf(seller.url)), report: trusted(seller.url) });
    // The real ExactConcordiumScheme: had the guard let the offer through, it would sign with this key.
    const refused = await payingFetch({ address: BUYER, signer }, limits, lookup)(seller.url, body).catch((e) => e);
    expect(refused).toBeInstanceOf(PaymentRefused);
    expect(signer.signatures()).toBe(0);
    expect(seller.payments()).toBe(0);
  });
});

describe("finding the registered agent behind an endpoint", () => {
  const endpoint = "https://va.example/ask";
  const search = (agents: AgentRecord[]) => async () => agents;

  it("matches the exact origin and the endpoint advertised by the verified card", async () => {
    const found = await findSellerByEndpoint(endpoint, {
      searchAgents: search([agentAt("https://va.example:8443/card.json", 1), agentAt("http://va.example/card.json", 2), agentAt(cardOf(endpoint), 3)]),
      verify: async (_t, a) => trusted(Number(a.token_id) === 3 ? endpoint : "https://elsewhere.example/ask"),
    });
    expect(found?.agent.token_id).toBe(3);
  });

  it("ignores revoked agents and agents whose card advertises another endpoint", async () => {
    expect(await findSellerByEndpoint(endpoint, { searchAgents: search([agentAt(cardOf(endpoint), 1, { status: "Revoked" })]), verify: async () => trusted(endpoint) })).toBeNull();
    expect(await findSellerByEndpoint(endpoint, { searchAgents: search([agentAt(cardOf(endpoint))]), verify: async () => trusted("https://va.example/other") })).toBeNull();
  });

  it("returns an agent that fails its trust checks only so the refusal can say why", async () => {
    const failing = trusted(endpoint, SELLER, { ok: false, checks: [{ name: "card SHA-256 matches the hash pinned on chain", ok: false, detail: "" }] });
    const seller = (await findSellerByEndpoint(endpoint, { searchAgents: search([agentAt(cardOf(endpoint))]), verify: async () => failing })) as RegisteredSeller;
    const offer = { scheme: "exact", network: TESTNET_CAIP2, asset: "CCD", amount: "50000", payTo: SELLER };
    expect(vetOffer(offer, endpoint, seller, limits)).toMatch(/fails the trust checks: card SHA-256 matches/);
    expect(vetOffer(offer, endpoint, { ...seller, report: trusted(endpoint) }, limits)).toBeNull();
  });
});
