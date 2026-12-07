/**
 * The buyer checks its own audit record. Records are private by default: the public sees only hashes, the verdict,
 * the charge and the transaction. The paid response carries a receipt_token; sent as the X-VA-Receipt header to the
 * record URL, it opens the buyer's own record, which the buyer then checks:
 *   - record_hash = sha256(prev_hash + record_json)            (the record's place in the chain)
 *   - private_commitment in record_json = sha256(private_json)  (the private part was not changed)
 *   - the record says what the buyer saw: its question, the settlement transaction (or none), the transport.
 * A record written by a gateway from before private audit (v1) has no private part; only its hash is checked.
 */
import { createHash } from "node:crypto";

export const RECEIPT_HEADER = "x-va-receipt";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface OwnRecordCheck {
  seq: number | null;
  /** How the gateway showed the record: payer (opened with the receipt), demo, operator or public. */
  visibility: string;
  /** The chain hash recomputes. */
  intact: boolean;
  /** The private part matches its commitment; null when there is none to check (v1, or not opened). */
  committed: boolean | null;
  settlement_status: string | null;
  transaction: string | null;
  question: string | null;
  transport: string;
}

/** Interpret a record as GET /audit/:id served it. */
export function checkOwnRecord(view: any): OwnRecordCheck | null {
  if (!view || typeof view.record_json !== "string") return null;
  const intact = sha256(String(view.prev_hash) + view.record_json) === view.record_hash;
  const pub = JSON.parse(view.record_json);
  let committed: boolean | null = null;
  let full: any = null;
  if (pub.v === 2) {
    if (typeof view.private_json === "string") {
      committed = sha256(view.private_json) === pub.private_commitment;
      full = JSON.parse(view.private_json).record;
    }
  } else full = pub; // v1: the hashed record is the full record
  return {
    seq: typeof view.seq === "number" ? view.seq : null,
    visibility: String(view.visibility ?? (pub.v === 2 ? "public" : "legacy")),
    intact,
    committed,
    settlement_status: pub.v === 2 ? pub.settlement_status : full?.payment?.settlement_status ?? null,
    transaction: (pub.v === 2 ? pub.transaction : full?.payment?.transaction) ?? null,
    question: full?.request?.question ?? null,
    transport: full?.request?.transport ?? "http",
  };
}

/** Fetch and check the buyer's own record with its receipt. Null when it cannot be fetched. */
export async function fetchOwnRecord(auditUrl: string, receiptToken: string | undefined, fetchImpl: typeof fetch = fetch): Promise<OwnRecordCheck | null> {
  const res = await fetchImpl(auditUrl, { headers: receiptToken ? { [RECEIPT_HEADER]: receiptToken } : {} }).catch(() => null);
  if (!res?.ok) return null;
  return checkOwnRecord(await res.json().catch(() => null));
}

/** "hash ✓ commitment ✓" style summary; `ok` is everything the buyer can check, all passing. */
export function ownRecordVerdict(c: OwnRecordCheck, expected: { transaction: string; question?: string; transport?: string }): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (!c.intact) problems.push("hash does not recompute");
  if (c.committed === false) problems.push("private part does not match its commitment");
  if (c.visibility === "public") problems.push("the receipt did not open the record");
  if ((c.transaction ?? "") !== expected.transaction) problems.push("transaction differs from the receipt");
  if (expected.question !== undefined && c.question !== null && c.question !== expected.question) problems.push("question differs");
  if (expected.transport && c.question !== null && c.transport !== expected.transport) problems.push(`transport is ${c.transport}`);
  return { ok: problems.length === 0, problems };
}
