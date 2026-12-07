/**
 * The real proofs, made on the live /prove page with the Concordium Wallet for Web (adult-only; the test identities
 * have no ID-document expiry date):
 *   - the seller's, committed as gateway/concordium-proof.json (seller-proof.json here);
 *   - the demo buyer's, committed as buyer/proofs/demo-buyer.json (buyer-proof.json here);
 * plus Concordium's hosted testnet verifier's real 200 answer for each, recorded once (verifier-ok*.json). Tests
 * replay the answers offline.
 */
import ok from "./verifier-ok.json" with { type: "json" };
import okBuyer from "./verifier-ok-buyer.json" with { type: "json" };
import buyer from "./buyer-proof.json" with { type: "json" };
import proof from "./seller-proof.json" with { type: "json" };
import type { Presentation, ProofFile } from "../../../src/identity.js";

export const LIVE_ORIGIN = "https://verifiedanswers-gateway.onrender.com";
export const LIVE_PAY_TO = "2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U";
/** The demo buyer, whose proof is committed as buyer/proofs/demo-buyer.json. */
export const LIVE_BUYER = "4LUEAFFdb8ScPkF5A8nbnWuLrrqNDgx7YMYwH7wxWV7pDKEvD4";
/** The proofs as made on /prove: no keys, no personal data (one dob range proof; the credential id is on chain). */
export const realSellerProof = (): ProofFile => structuredClone(proof) as unknown as ProofFile;
export const realBuyerProof = (): ProofFile => structuredClone(buyer) as unknown as ProofFile;

const recorded = [
  { presentation: JSON.stringify(proof.presentation), answer: ok },
  { presentation: JSON.stringify(buyer.presentation), answer: okBuyer },
];

/** Concordium's verifier, replayed: the recorded 200 for a recorded presentation, and a 400 for anything else. */
export function recordedVerifier() {
  const calls: Presentation[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const p = JSON.parse(String(init?.body)) as Presentation;
    calls.push(p);
    const hit = recorded.find((r) => r.presentation === JSON.stringify(p));
    return hit
      ? new Response(JSON.stringify(hit.answer.body), { status: hit.answer.status, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify("Invalid proof."), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
