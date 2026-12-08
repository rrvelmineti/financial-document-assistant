// The Agent Card's Concordium identity extension: the spec at /extensions/concordium-identity/v1 and the block make-card copies.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "../src/app.js";
import { MemoryAuditStore } from "../src/audit.js";
import { buyerProofDeclaration } from "../src/buyer-proof.js";
import { loadConfig } from "../src/config.js";
import { IDENTITY_EXTENSION_PATH, identityCardExtension, identityExtensionDoc } from "../src/identity-card.js";
import { ACCOUNT, NETWORK, ORIGIN } from "./fixtures/identity/synthetic.js";

const base = { ENGINE_URL: "http://engine.test", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: ACCOUNT, PUBLIC_URL: `${ORIGIN}/`, NETWORK };
const required = loadConfig({ ...base, REQUIRE_BUYER_PROOF: "1" });
const optional = loadConfig(base);
const facilitator = { getSupported: async () => ({ kinds: [], extensions: [], signers: {} }) } as unknown as FacilitatorClient;

describe("identity card extension", () => {
  it("advertises the seller proof and a required buyer proof, with the 402's facts and verifier", () => {
    const ext = identityCardExtension(required);
    expect(ext.uri).toBe(`${ORIGIN}${IDENTITY_EXTENSION_PATH}`);
    expect(ext.required).toBe(true);
    expect(ext.params.sellerProof).toMatchObject({
      url: `${ORIGIN}/.well-known/concordium-proof.json`, type: "concordium-x402-seller-proof", account: ACCOUNT, facts: ["adult"],
      binding: `concordium-x402-seller-proof:v1|${NETWORK}|${ORIGIN}|${ACCOUNT}`,
    });
    expect(ext.params.buyerProof).toMatchObject({
      required: true, extension: "concordium-buyer-proof", type: "concordium-x402-buyer-proof", refusals: ["buyer_proof_required", "buyer_proof_invalid"],
    });
    // The card states exactly what the 402 declares.
    const declared = buyerProofDeclaration(required).info;
    expect(ext.params.buyerProof.facts).toEqual(declared.facts);
    expect(ext.params.verifier).toBe(declared.verifier);
    expect(ext.params.issuers).toEqual(declared.issuers);
    expect(ext.params.network).toBe(declared.network);
    expect(ext.description).toContain("Buyers must attach a proof");
  });

  it("says buyer proofs are not required when REQUIRE_BUYER_PROOF is off", () => {
    const ext = identityCardExtension(optional);
    expect(ext.required).toBe(false);
    expect(ext.params.buyerProof.required).toBe(false);
    expect(ext.description).toContain("Buyer proofs are not required.");
    expect(identityExtensionDoc(optional).buyer).toBe("Not required by this gateway.");
  });

  it("follows PROOF_FACTS", () => {
    const both = loadConfig({ ...base, REQUIRE_BUYER_PROOF: "1", PROOF_FACTS: "adult,id-document-valid" });
    expect(identityCardExtension(both).params.buyerProof.facts).toEqual(["adult", "id-document-valid"]);
    expect(identityCardExtension(both).description).toContain("adult and id-document-valid");
  });

  it("matches the live gateway's settings in render.yaml", () => {
    const yaml = readFileSync(resolve(import.meta.dirname, "../../render.yaml"), "utf8");
    const value = (key: string) => yaml.match(new RegExp(`key: ${key}\\s*\\n\\s*value: "?([^"\\n]*)"?`))?.[1];
    const live = loadConfig({ ...base, REQUIRE_BUYER_PROOF: value("REQUIRE_BUYER_PROOF"), PROOF_FACTS: value("PROOF_FACTS") });
    expect(identityCardExtension(live)).toMatchObject({ required: true, params: { buyerProof: { required: true, facts: ["adult"] } } });
  });
});

describe("GET /extensions/concordium-identity/v1", () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createApp({ config: required, facilitator, audit: new MemoryAuditStore() }).listen(0);
    await new Promise((r) => server.once("listening", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it("serves the spec, with the exact block make-card copies into the card", async () => {
    const res = await fetch(`${url}${IDENTITY_EXTENSION_PATH}`);
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({ uri: `${ORIGIN}${IDENTITY_EXTENSION_PATH}`, title: "Concordium identity proofs (x402)" });
    expect(doc.card_extension).toEqual(JSON.parse(JSON.stringify(identityCardExtension(required))));
    expect(doc.params).toEqual(doc.card_extension.params);
    expect(doc.buyer).toContain("buyer_proof_required");
    expect(doc.checks).toHaveLength(6);
  });

  it("is linked from the index", async () => {
    expect((await (await fetch(`${url}/`)).json()).identity_extension).toBe(`${ORIGIN}${IDENTITY_EXTENSION_PATH}`);
  });
});
