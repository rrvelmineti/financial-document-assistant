/**
 * Replay a gateway's whole audit log and check the hash chain end to end.
 *
 *   GATEWAY_URL=https://<gateway> npm run audit:verify
 */
import { type StoredAudit, verifyChain } from "../src/audit.js";

const base = (process.env.GATEWAY_URL || process.env.PUBLIC_URL || "http://localhost:4021").replace(/\/$/, "");
const rows: StoredAudit[] = [];
for (let after = 0; ; ) {
  const page = (await (await fetch(`${base}/audit?after=${after}&limit=500`)).json()) as StoredAudit[];
  if (!page.length) break;
  rows.push(...page);
  after = page.at(-1)!.seq;
}
const head = (await (await fetch(`${base}/audit/head`)).json()) as { record_hash: string | null };
const { ok, brokenAt } = verifyChain(rows);
const tip = rows.at(-1)?.record_hash ?? null;
console.log(`${rows.length} records; chain ${ok ? "intact" : `BROKEN at seq ${brokenAt}`}; head ${tip === head.record_hash ? "matches" : "DOES NOT match"} ${head.record_hash}`);
let charged = 0;
for (const r of rows) {
  const rec = JSON.parse(r.record_json);
  if (rec.payment.settlement_status === "settled") charged++;
}
console.log(`${charged} settled (charged), ${rows.length - charged} not charged`);
if (!ok || tip !== head.record_hash) process.exit(1);
