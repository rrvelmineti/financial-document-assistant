/**
 * The buyer's own zero-knowledge identity proof (x402 issue #4182, extension "concordium-buyer-proof").
 *
 * When a seller's PaymentRequired declares extensions["concordium-buyer-proof"], the buyer echoes the declaration
 * in its PaymentPayload and adds `proof`: its proof file from the gateway's /prove page, bound to
 * sha256("concordium-x402-buyer-proof:v1|<network>|<account>"). The seller checks it with Concordium's verifier
 * before it verifies or settles the payment. A proof made for another account is never attached.
 *
 * Env: BUYER_PROOF_FILE (default proofs/demo-buyer.json in the buyer package, the demo buyer's proof).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ClientExtension } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { BUYER_PROOF_EXTENSION, BUYER_PROOF_TYPE, type Fact, type ProofFile } from "./identity.js";

/** The demo buyer's proof, from src/ (tsx) or dist/src/ (compiled). */
const DEFAULT_PATHS = ["../proofs/demo-buyer.json", "../../proofs/demo-buyer.json"].map((p) => fileURLToPath(new URL(p, import.meta.url)));

export interface BuyerProof {
  /** The proof to attach, or null (none configured, unreadable, or for another account). */
  file: ProofFile | null;
  path: string | null;
  /** Why there is no proof to attach. */
  reason: string | null;
}

/** The buyer's proof file for `account`, from BUYER_PROOF_FILE or the default path. */
export function loadBuyerProof(account: string, env: NodeJS.ProcessEnv = process.env): BuyerProof {
  const given = env.BUYER_PROOF_FILE?.trim();
  const path = given || DEFAULT_PATHS.find((p) => existsSync(p)) || null;
  if (!path) return { file: null, path: null, reason: "no buyer proof configured (BUYER_PROOF_FILE; make one on the gateway's /prove)" };
  let file: ProofFile;
  try {
    file = JSON.parse(readFileSync(path, "utf8")) as ProofFile;
  } catch {
    return { file: null, path, reason: `could not read the buyer proof ${path}` };
  }
  if (file?.type !== BUYER_PROOF_TYPE) return { file: null, path, reason: `${path} is not a buyer proof` };
  if (file.account !== account) return { file: null, path, reason: `${path} is bound to ${String(file.account)}, not to this buyer (${account})` };
  return { file, path, reason: null };
}

/** What the seller asked for, and whether the buyer attaches its proof. */
export interface BuyerProofUse {
  required: boolean;
  facts: Fact[];
  attached: boolean;
  account: string | null;
  reason: string | null;
}

/** The seller's buyer-proof declaration in a PaymentRequired, or null. */
export function buyerProofDeclared(required: Pick<PaymentRequired, "extensions"> | null | undefined): { info?: { required?: boolean; facts?: Fact[] } } | null {
  const decl = required?.extensions?.[BUYER_PROOF_EXTENSION];
  return decl && typeof decl === "object" ? (decl as { info?: { required?: boolean; facts?: Fact[] } }) : null;
}

/** How the buyer will answer a PaymentRequired: attach its proof when the seller declares the requirement. */
export function buyerProofUse(required: Pick<PaymentRequired, "extensions"> | null | undefined, proof: BuyerProof): BuyerProofUse | null {
  const decl = buyerProofDeclared(required);
  if (!decl) return null;
  return {
    required: decl.info?.required !== false,
    facts: Array.isArray(decl.info?.facts) ? decl.info!.facts! : [],
    attached: Boolean(proof.file),
    account: proof.file?.account ?? null,
    reason: proof.reason,
  };
}

/** The x402 client extension that attaches the proof, only when the seller declared the requirement. */
export function buyerProofExtension(proof: BuyerProof): ClientExtension {
  return {
    key: BUYER_PROOF_EXTENSION,
    enrichPaymentPayload: async (payload: PaymentPayload, required: PaymentRequired) => {
      const decl = buyerProofDeclared(required);
      if (!decl || !proof.file) return payload;
      const echoed = (payload.extensions?.[BUYER_PROOF_EXTENSION] as Record<string, unknown> | undefined) ?? decl;
      return { ...payload, extensions: { ...payload.extensions, [BUYER_PROOF_EXTENSION]: { ...echoed, proof: proof.file } } };
    },
  };
}
