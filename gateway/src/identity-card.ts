/**
 * The Agent Card's Concordium identity extension and the spec served behind its URI.
 *
 * The gateway serves the spec at GET /extensions/concordium-identity/v1 from its own config, including
 * `card_extension`: the exact block the card carries. `npm run make-card` fetches that block from the
 * deployed gateway instead of rebuilding it, so the card advertises what the gateway actually enforces
 * (REQUIRE_BUYER_PROOF, PROOF_FACTS, the verifier) and cannot drift from it.
 */
import { BUYER_PROOF_INVALID, BUYER_PROOF_REQUIRED } from "./buyer-proof.js";
import type { Config } from "./config.js";
import { BUYER_PROOF_EXTENSION, BUYER_PROOF_TYPE, DEFAULT_SANCTIONED, SELLER_PROOF_PATH, SELLER_PROOF_TYPE, TESTNET_ISSUERS } from "./identity.js";

export const IDENTITY_EXTENSION_PATH = "/extensions/concordium-identity/v1";

type IdentityConfig = Pick<Config, "publicUrl" | "network" | "sellerAddress" | "proofFacts" | "requireBuyerProof" | "verifierUrl" | "sanctionedCountries">;

const originOf = (publicUrl: string) => new URL(publicUrl).origin;

/** The params both the card and the spec carry. */
export function identityParams(config: IdentityConfig) {
  const origin = originOf(config.publicUrl);
  // Only when the fact is asked for, so a card made without it is unchanged.
  const sanctioned = config.proofFacts.includes("not-sanctioned") ? { sanctionedCountries: config.sanctionedCountries ?? DEFAULT_SANCTIONED } : {};
  return {
    network: config.network,
    ...sanctioned,
    issuers: TESTNET_ISSUERS,
    verifier: config.verifierUrl,
    prove: `${config.publicUrl}/prove`,
    sellerProof: {
      url: `${origin}${SELLER_PROOF_PATH}`,
      type: SELLER_PROOF_TYPE,
      account: config.sellerAddress,
      facts: config.proofFacts,
      binding: `concordium-x402-seller-proof:v1|${config.network}|${origin}|${config.sellerAddress}`,
    },
    buyerProof: {
      required: config.requireBuyerProof,
      extension: BUYER_PROOF_EXTENSION,
      type: BUYER_PROOF_TYPE,
      facts: config.proofFacts,
      binding: `concordium-x402-buyer-proof:v1|${config.network}|<paying account>`,
      refusals: [BUYER_PROOF_REQUIRED, BUYER_PROOF_INVALID],
    },
    audit: { field: "buyer_proof", values: ["verified", "missing", "invalid"] },
  };
}

/** The block `make-card` puts in the card's capabilities.extensions. */
export function identityCardExtension(config: IdentityConfig) {
  const facts = config.proofFacts.join(" and ");
  return {
    uri: `${config.publicUrl}${IDENTITY_EXTENSION_PATH}`,
    description:
      `Concordium zero-knowledge identity proofs (${facts}), checked with Concordium's verifier. The seller's proof, bound to this origin ` +
      `and its payTo account, is served at ${SELLER_PROOF_PATH}. ` +
      (config.requireBuyerProof
        ? `Buyers must attach a proof for their paying account in the x402 payment (extension ${BUYER_PROOF_EXTENSION}); ` +
          "it is checked before the payment is verified or settled."
        : "Buyer proofs are not required."),
    required: config.requireBuyerProof,
    params: identityParams(config),
  };
}

/** The spec served at the extension's URI. */
export function identityExtensionDoc(config: IdentityConfig) {
  return {
    uri: `${config.publicUrl}${IDENTITY_EXTENSION_PATH}`,
    title: "Concordium identity proofs (x402)",
    summary:
      "Both sides of a payment prove, in zero knowledge, that a person with a verified Concordium identity stands behind their account, " +
      "without revealing who. Proofs are Concordium verifiable presentations made on /prove with the Concordium Wallet for Web, bound to " +
      "a challenge that names the account, and checked with Concordium's hosted verifier.",
    seller:
      `The seller's proof is served at ${SELLER_PROOF_PATH}. Its challenge is sha256 of the seller binding, so it cannot be replayed by ` +
      "another origin or payTo account. A buyer checks it before signing anything.",
    buyer: config.requireBuyerProof
      ? `Required. The 402 declares PaymentRequired.extensions["${BUYER_PROOF_EXTENSION}"]; the buyer echoes it in the payment payload ` +
        `with its proof file under "proof". The gateway checks it before the facilitator's verify: no proof is ${BUYER_PROOF_REQUIRED}, ` +
        `a proof that fails any check is ${BUYER_PROOF_INVALID}, and neither is charged. Every request is checked; nothing is cached.`
      : "Not required by this gateway.",
    checks: [
      "the file names the right role, network and account (or origin and payTo)",
      "the challenge is sha256 of the binding",
      "the issuer is a testnet identity provider",
      "the statements prove the required facts and reveal no attribute",
      "Concordium's verifier accepts the presentation",
      "the credential belongs to the account",
    ],
    audit: "Every audit record carries buyer_proof: verified, missing or invalid. No attribute, credential id or issuer is stored.",
    params: identityParams(config),
    card_extension: identityCardExtension(config),
  };
}
