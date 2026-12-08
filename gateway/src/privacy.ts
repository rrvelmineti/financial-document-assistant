/**
 * Who may see which part of an audit record.
 *
 *   anyone     the public half: seq, id, time, verdict, billable, settlement status, transaction, record hash,
 *              previous hash (and, for v2, the commitment to the private half). Enough to verify the whole chain.
 *   demo       records paid by the designated demo buyer (DEMO_BUYER_ADDRESS) are public demo data: anyone sees
 *              them in full, private half included, so anyone can also check the commitment.
 *   payer      the payer opens its own record with the receipt token returned in the paid response
 *              (header X-VA-Receipt on GET /audit/:id).
 *   operator   ADMIN_TOKEN as a bearer token opens every record.
 *
 * v1 records (written before private audit) hashed the full record, question and payer included. They can be
 * shown either in full or not at all: a redacted v1 record keeps its hashes and public fields, and a verifier
 * can check only that it links to the record before it.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuditRecord, BuyerProofOutcome, SettlementStatus, StoredAudit } from "./audit.js";

export const RECEIPT_HEADER = "x-va-receipt";

export type Visibility = "public" | "demo" | "payer" | "operator";

/** The fields anyone may see, for v1 and v2 records alike. */
export interface PublicFields {
  v: 1 | 2;
  id: string;
  finished_at: string;
  verdict: string;
  billable: boolean;
  settlement_status: SettlementStatus;
  transaction: string | null;
  /** Set only on records of the fault-injection demo. */
  fault_injection?: true;
  /** Set only when buyer identity proofs were required: verified, missing or invalid. */
  buyer_proof?: BuyerProofOutcome;
}

export interface AuditView {
  seq: number;
  id: string;
  prev_hash: string;
  record_hash: string;
  /** What was hashed into the chain; null for a redacted v1 record. */
  record_json: string | null;
  /** v2 only, when this caller may open the record: canonical_json({ salt, record }). */
  private_json?: string;
  public: PublicFields;
  /** Who this caller is to the record: "public" means the private half is hidden. */
  visibility: Visibility;
  /** The full record, when visibility is not "public". */
  record?: AuditRecord;
}

export interface Access {
  /** Caller presented the operator's ADMIN_TOKEN. */
  admin: boolean;
  /** SHA-256 of the receipt token the caller presented, if any. */
  receiptSha256?: string | null;
  /** The demo buyer's account, whose records are public demo data ("" for none). */
  demoBuyer: string;
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** A fresh receipt for one record: the token goes to the payer, only its hash is stored. */
export function newReceipt(): { token: string; sha256: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, sha256: sha256(token) };
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a), "hex");
  const y = Buffer.from(sha256(b), "hex");
  return timingSafeEqual(x, y);
}

/** Read the caller's access from its headers. A missing or unset ADMIN_TOKEN never grants admin. */
export function accessFrom(headers: { authorization?: string; receipt?: string }, cfg: { adminToken: string; demoBuyerAddress: string }): Access {
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization?.trim() ?? "")?.[1]?.trim() ?? "";
  const receipt = headers.receipt?.trim();
  return {
    admin: Boolean(cfg.adminToken) && Boolean(bearer) && sameSecret(bearer, cfg.adminToken),
    receiptSha256: receipt ? sha256(receipt) : null,
    demoBuyer: cfg.demoBuyerAddress,
  };
}

export function publicFields(row: StoredAudit): PublicFields {
  const r = row.record;
  return {
    v: row.private_json ? 2 : 1,
    id: row.id,
    finished_at: r.finished_at,
    verdict: r.result.status,
    billable: r.result.billable,
    settlement_status: r.payment.settlement_status,
    transaction: r.payment.transaction,
    ...(r.fault_injection ? { fault_injection: true as const } : {}),
    ...(r.buyer_proof ? { buyer_proof: r.buyer_proof } : {}),
  };
}

export function visibilityOf(row: StoredAudit, access: Access): Visibility {
  if (access.admin) return "operator";
  const [given, stored] = [access.receiptSha256 ?? "", row.receipt_sha256 ?? ""];
  if (given && stored && given.length === stored.length && timingSafeEqual(Buffer.from(given), Buffer.from(stored))) return "payer";
  if (access.demoBuyer && row.record.payment.payer === access.demoBuyer) return "demo";
  return "public";
}

/** The record as this caller may see it. */
export function viewOf(row: StoredAudit, access: Access): AuditView {
  const visibility = visibilityOf(row, access);
  const open = visibility !== "public";
  const isV2 = row.private_json !== null;
  return {
    seq: row.seq,
    id: row.id,
    prev_hash: row.prev_hash,
    record_hash: row.record_hash,
    record_json: isV2 || open ? row.record_json : null,
    ...(isV2 && open ? { private_json: row.private_json! } : {}),
    public: publicFields(row),
    visibility,
    ...(open ? { record: row.record } : {}),
  };
}
