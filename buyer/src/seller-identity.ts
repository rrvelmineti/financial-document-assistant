/**
 * The seller's zero-knowledge identity proof, checked before the buyer signs anything (x402 issue #4182,
 * `concordium-identity`): the seller serves a Concordium verifiable presentation at
 * <origin>/.well-known/concordium-proof.json, bound to sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>").
 * The buyer checks the binding, the identity provider and the facts itself, has Concordium's hosted testnet
 * verifier check the zero-knowledge proofs against the chain, and checks that the credential belongs to the payTo
 * account (which the registry checks already tied to the on-chain agentWallet). Missing or invalid: no payment.
 *
 * Env: PROOF_FACTS (default adult; adult,id-document-valid also requires a valid ID document), CONCORDIUM_VERIFIER_URL (default the hosted testnet verifier).
 */
import { type Check, DEFAULT_VERIFIER_URL, type Fact, parseCountries, parseFacts, type ProofResult, SELLER_PROOF_PATH, verifyProof } from "./identity.js";

export interface SellerIdentity extends ProofResult {
  proofUrl: string;
  /** The facts the buyer requires. */
  required: Fact[];
}

/** Checks (and caches, per origin, payTo and network) a seller's proof. */
export type SellerIdentityCheck = (endpoint: string, payTo: string, network: string) => Promise<SellerIdentity>;

export interface SellerProofOptions {
  /** Fetch for the seller's proof file. */
  fetchImpl?: typeof fetch;
  /** Fetch for Concordium's verifier. */
  verifierFetch?: typeof fetch;
  verifierUrl?: string;
  facts?: Fact[];
  /** not-sanctioned: countries the seller's proof must exclude (default: SANCTIONED_COUNTRIES or DEFAULT_SANCTIONED). */
  sanctioned?: string[];
  now?: () => Date;
}

const PROOF_FETCH_TIMEOUT_MS = 60_000; // a sleeping free-plan gateway takes ~50 s to wake

export function sellerProofUrl(endpoint: string): string {
  return `${new URL(endpoint).origin}${SELLER_PROOF_PATH}`;
}

export function sellerProofChecker(o: SellerProofOptions = {}, env: NodeJS.ProcessEnv = process.env): SellerIdentityCheck {
  const required = o.facts ?? parseFacts(env.PROOF_FACTS);
  const sanctioned = o.sanctioned ?? parseCountries(env.SANCTIONED_COUNTRIES);
  const verifierUrl = o.verifierUrl ?? (env.CONCORDIUM_VERIFIER_URL?.trim() || DEFAULT_VERIFIER_URL);
  const cache = new Map<string, Promise<SellerIdentity>>();

  async function check(endpoint: string, payTo: string, network: string): Promise<SellerIdentity> {
    const origin = new URL(endpoint).origin;
    const proofUrl = sellerProofUrl(endpoint);
    const fail = (detail: string, checks: Check[] = []): SellerIdentity => ({
      ok: false, reason: detail, checks: [...checks, { name: "seller proof", ok: false, detail }],
      facts: [], issuer: null, validTo: null, account: null, proofUrl, required,
    });
    let file: unknown;
    try {
      const res = await (o.fetchImpl ?? fetch)(proofUrl, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(PROOF_FETCH_TIMEOUT_MS) });
      if (!res.ok) return fail(`no seller proof at ${proofUrl} (HTTP ${res.status})`);
      file = JSON.parse(await res.text());
    } catch (error) {
      return fail(`could not read the seller proof at ${proofUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const result = await verifyProof(file, {
      role: "seller", network, origin, account: payTo, facts: required, today: o.now?.(), verifierUrl, fetchImpl: o.verifierFetch, sanctioned,
    });
    return { ...result, proofUrl, required };
  }

  return (endpoint, payTo, network) => {
    const key = `${new URL(endpoint).origin}|${payTo}|${network}`;
    let p = cache.get(key);
    if (!p) cache.set(key, (p = check(endpoint, payTo, network)));
    return p;
  };
}

/** The refusal reason for a seller whose proof did not pass (x402 issue #4182 error code). */
export const sellerIdentityRefusal = (r: SellerIdentity) => `seller_identity_not_verified: ${r.reason}`;
