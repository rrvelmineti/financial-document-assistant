/**
 * The real seller proof, made on the live /prove page with the Concordium Wallet for Web (adult-only; the test
 * identity has no ID-document expiry date) and committed as gateway/concordium-proof.json, plus Concordium's hosted
 * testnet verifier's real 200 answer for it, recorded once (verifier-ok.json). Tests replay the answer offline.
 */
import ok from "./verifier-ok.json" with { type: "json" };
import proof from "./seller-proof.json" with { type: "json" };
import type { Presentation, ProofFile } from "../../../src/identity.js";

export const LIVE_ORIGIN = "https://verifiedanswers-gateway.onrender.com";
export const LIVE_PAY_TO = "2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U";
/** The proof as made on /prove: no keys, no personal data (one dob range proof; the credential id is on chain). */
export const realSellerProof = (): ProofFile => structuredClone(proof) as unknown as ProofFile;

/** Concordium's verifier, replayed: the recorded 200 for the recorded presentation, and a 400 for anything else. */
export function recordedVerifier() {
  const calls: Presentation[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const p = JSON.parse(String(init?.body)) as Presentation;
    calls.push(p);
    const same = JSON.stringify(p) === JSON.stringify(proof.presentation);
    return same
      ? new Response(JSON.stringify(ok.body), { status: ok.status, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify("Invalid proof."), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
