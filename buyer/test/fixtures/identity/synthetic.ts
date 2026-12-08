/**
 * Synthetic proof fixtures: the exact shape the Concordium Wallet for Web returns for an identity (account
 * credential) presentation, with placeholder proof bytes. Concordium's verifier is replaced by a fake that answers
 * the way the real one does (shape of its 200 response; error bodies recorded in verifier-errors.json). They stand
 * in until real proofs from /prove are recorded here.
 */
import errors from "./verifier-errors.json" with { type: "json" };
import {
  accountOfInitialCredential, BUYER_PROOF_TYPE, buyerBinding, buyerChallenge, type CredentialStatement, type Fact, identityStatements,
  type Presentation, type ProofFile, proofValidTo, SELLER_PROOF_TYPE, sellerBinding, sellerChallenge, TESTNET_CAIP2, TESTNET_ISSUERS,
} from "../../../src/identity.js";

export const NETWORK = TESTNET_CAIP2;
export const ORIGIN = "https://gateway.test";
export const TODAY = new Date("2026-12-07T12:00:00Z");
/** A 48-byte credential id; the account it opened is sha256(credId). */
export const CRED_ID = "a1".repeat(48);
export const OTHER_CRED_ID = "b2".repeat(48);
export const ACCOUNT = accountOfInitialCredential(CRED_ID);
export const OTHER_ACCOUNT = accountOfInitialCredential(OTHER_CRED_ID);

export function presentation(challenge: string, statements: CredentialStatement[], o: { credId?: string; idp?: number } = {}): Presentation {
  const created = "2026-12-07T12:00:00.000Z";
  return {
    presentationContext: challenge,
    proof: { created, proofValue: [], type: "ConcordiumWeakLinkingProofV1" },
    type: "VerifiablePresentation",
    verifiableCredential: statements.map((s) => ({
      credentialSubject: {
        id: `did:ccd:testnet:cred:${o.credId ?? CRED_ID}`,
        proof: { created, proofValue: s.statement.map(() => ({ proof: "00".repeat(1028), type: "AttributeInRange" })), type: "ConcordiumZKProofV3" },
        statement: s.statement,
      },
      issuer: `did:ccd:testnet:idp:${o.idp ?? 0}`,
      type: ["VerifiableCredential", "ConcordiumVerifiableCredential"],
    })),
  };
}

export function sellerProof(o: { payTo?: string; origin?: string; facts?: Fact[]; today?: Date; credId?: string; idp?: number; challenge?: string } = {}): ProofFile {
  const payTo = o.payTo ?? ACCOUNT, origin = o.origin ?? ORIGIN, facts = o.facts ?? ["adult", "id-document-valid"], today = o.today ?? TODAY;
  const challenge = o.challenge ?? sellerChallenge(NETWORK, origin, payTo);
  return {
    version: 1, type: SELLER_PROOF_TYPE, network: NETWORK, origin, payTo, facts, binding: sellerBinding(NETWORK, origin, payTo), challenge,
    created: today.toISOString(), validTo: proofValidTo(facts, today), issuers: TESTNET_ISSUERS, verifier: "https://verifier.test/v0/verify",
    presentation: presentation(challenge, identityStatements(facts, today), o),
  };
}

export function buyerProof(o: { account?: string; facts?: Fact[]; today?: Date; credId?: string; idp?: number } = {}): ProofFile {
  const account = o.account ?? ACCOUNT, facts = o.facts ?? ["adult", "id-document-valid"], today = o.today ?? TODAY;
  const challenge = buyerChallenge(NETWORK, account);
  return {
    version: 1, type: BUYER_PROOF_TYPE, network: NETWORK, account, facts, binding: buyerBinding(NETWORK, account), challenge,
    created: today.toISOString(), validTo: proofValidTo(facts, today), issuers: TESTNET_ISSUERS, verifier: "https://verifier.test/v0/verify",
    presentation: presentation(challenge, identityStatements(facts, today), o),
  };
}

type Mode = "ok" | "inactive" | "malformed" | "down" | "other-challenge";

/** A fake of Concordium's verifier: answers like the real one (200 shape; recorded 400 bodies). Counts calls. */
export function fakeVerifier(mode: Mode | (() => Mode) = "ok") {
  const calls: Presentation[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const p = JSON.parse(String(init?.body)) as Presentation;
    calls.push(p);
    const m = typeof mode === "function" ? mode() : mode;
    if (m === "down") throw new TypeError("fetch failed");
    if (m === "inactive" || m === "malformed") return new Response(errors[m].body, { status: errors[m].status, headers: { "content-type": "application/json" } });
    return new Response(
      JSON.stringify({
        block: "ab".repeat(32),
        blockTime: "2026-12-07T12:00:01Z",
        challenge: m === "other-challenge" ? "00".repeat(32) : p.presentationContext,
        credentialStatements: p.verifiableCredential.map((c) => ({ id: c.credentialSubject.id, statement: c.credentialSubject.statement })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return { fetchImpl, calls };
}
