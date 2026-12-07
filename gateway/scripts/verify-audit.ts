/**
 * Replay a gateway's whole audit log and check the hash chain end to end.
 *
 *   GATEWAY_URL=https://<gateway> npm run audit:verify
 *
 * Public by default: every record's hash is recomputed from its public half (record_json), which commits to the
 * private half. Private halves this caller may open (the demo buyer's records) are checked against their
 * commitment too. Optional, never printed:
 *   ADMIN_TOKEN                   the operator's token: opens and checks every record
 *   AUDIT_ID + AUDIT_RECEIPT      a payer's own record and the receipt_token from its paid response
 */
import { type ChainRow, verifyChain } from "../src/audit.js";

type View = ChainRow & { id: string; visibility: string; public?: { settlement_status: string; transaction: string | null } };

/** From the public fields, or from a full v1 record (also what a gateway from before private audit serves). */
const settlementOf = (r: View) => r.public?.settlement_status ?? (r.record_json ? JSON.parse(r.record_json).payment?.settlement_status : null);

const base = (process.env.GATEWAY_URL || process.env.PUBLIC_URL || "http://localhost:4021").replace(/\/$/, "");
const adminToken = process.env.ADMIN_TOKEN?.trim();
const headers: Record<string, string> = adminToken ? { authorization: `Bearer ${adminToken}` } : {};

async function getJson<T>(url: string, extra: Record<string, string> = {}): Promise<T> {
  const r = await fetch(url, { headers: { ...headers, ...extra } });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

const rows: View[] = [];
for (let after = 0; ; ) {
  const page = await getJson<View[]>(`${base}/audit?after=${after}&limit=500`);
  if (!page.length) break;
  rows.push(...page);
  after = page.at(-1)!.seq;
}
const head = await getJson<{ record_hash: string | null }>(`${base}/audit/head`);
const check = verifyChain(rows);
const tip = rows.at(-1)?.record_hash ?? null;
const as = adminToken ? "as the operator" : "publicly";
console.log(
  `${rows.length} records, checked ${as}; chain ${check.ok ? "intact" : `BROKEN at seq ${check.brokenAt}`}; ` +
    `head ${tip === head.record_hash ? "matches" : "DOES NOT match"} ${head.record_hash}`,
);
const sealed = rows.filter((r) => r.record_json && JSON.parse(r.record_json).v === 2).length;
console.log(
  `${check.hashed} hashes recomputed; ${check.opened} of ${sealed} private parts opened and matched their commitment` +
    (check.linkedOnly ? `; ${check.linkedOnly} redacted v1 record(s): link to the previous record checked, hash not recomputable publicly` : ""),
);
const charged = rows.filter((r) => settlementOf(r) === "settled").length;
const faults = rows.filter((r) => r.record_json && JSON.parse(r.record_json).fault_injection === true).length;
console.log(`${charged} settled (charged), ${rows.length - charged} not charged${faults ? `; ${faults} fault-injection demo record(s), all expected free` : ""}`);
const chargedFault = rows.find((r) => r.record_json && JSON.parse(r.record_json).fault_injection === true && settlementOf(r) === "settled");
if (chargedFault) console.log(`FAULT-INJECTION RECORD #${chargedFault.seq} WAS CHARGED`);

let ownOk = true;
const ownId = process.env.AUDIT_ID?.trim();
const receipt = process.env.AUDIT_RECEIPT?.trim();
if (ownId && receipt) {
  const own = await getJson<View>(`${base}/audit/${encodeURIComponent(ownId)}`, { "x-va-receipt": receipt });
  const inChain = rows.find((r) => r.id === own.id);
  const one = verifyChain([own], own.prev_hash);
  ownOk = own.visibility !== "public" && one.ok && one.opened === 1 && inChain?.record_hash === own.record_hash;
  console.log(
    `record ${own.id} (#${own.seq}): ${own.visibility === "public" ? "the receipt did not open it" : `opened as ${own.visibility}`}; ` +
      `${ownOk ? "hash, commitment and place in the chain verified" : "VERIFICATION FAILED"}`,
  );
}
if (!check.ok || tip !== head.record_hash || !ownOk || chargedFault) process.exit(1);
