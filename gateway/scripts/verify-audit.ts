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
 *
 * On-chain anchors: every anchor listed for this gateway in docs/evidence/audit-anchors.json (made with
 * `npm run audit:anchor`) is read back from chain and must hold the record_hash the gateway serves today at that
 * seq, so a rewrite of anything up to an anchored record is caught. Anchors made by the gateway's periodic job are
 * found on chain: every RegisterData of this gateway's payload sent by the anchoring account (ANCHOR_ACCOUNTS, comma
 * list; else the `periodic.account` the gateway names at /audit/anchoring). AUDIT_SKIP_ANCHORS=1 skips this (offline);
 * CCD_SUBMIT=wallet-proxy reads over HTTPS where gRPC :20000 is blocked.
 */
import { type AnchorEntry, checkAnchor, chainOptionsFromEnv, discoverAnchors, explorerTx, readAnchor } from "../src/anchor.js";
import { verifyChain } from "../src/audit.js";
import { fetchChain, gatewayBase, getJson as get, readAnchors, type View } from "./audit-lib.js";
import { CAIP2 } from "./lib.js";

/** From the public fields, or from a full v1 record (also what a gateway from before private audit serves). */
const settlementOf = (r: View) => r.public?.settlement_status ?? (r.record_json ? JSON.parse(r.record_json).payment?.settlement_status : null);

const base = gatewayBase();
const adminToken = process.env.ADMIN_TOKEN?.trim();
const headers: Record<string, string> = adminToken ? { authorization: `Bearer ${adminToken}` } : {};

const getJson = <T>(url: string, extra: Record<string, string> = {}) => get<T>(url, { ...headers, ...extra });

const { rows, head } = await fetchChain(base, headers);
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
// REQUIRE_BUYER_PROOF records: "verified" may be charged; "missing" and "invalid" refusals never reach settlement.
const proofOf = (r: View) => (r.record_json ? JSON.parse(r.record_json).buyer_proof : undefined) as string | undefined;
const proofs = rows.filter((r) => proofOf(r));
if (proofs.length) {
  const refused = proofs.filter((r) => proofOf(r) !== "verified");
  console.log(`buyer identity proofs: ${proofs.length - refused.length} verified, ${refused.length} refused (missing or invalid), none charged`);
}
const chargedRefusal = rows.find((r) => proofOf(r) && proofOf(r) !== "verified" && settlementOf(r) === "settled");
if (chargedRefusal) console.log(`BUYER-PROOF REFUSAL #${chargedRefusal.seq} WAS CHARGED`);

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
let anchorsOk = true;
const listed = readAnchors().filter((a) => a.gateway === base);
let anchors: AnchorEntry[] = listed;
if (process.env.AUDIT_SKIP_ANCHORS !== "1") {
  // The periodic job's anchors are not in the repository's list: find them on chain from the anchoring account.
  let accounts = (process.env.ANCHOR_ACCOUNTS ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  if (!accounts.length) {
    const periodic = await get<{ periodic?: { account?: string } | null }>(`${base}/audit/anchoring`).then((r) => r.periodic?.account, () => undefined);
    if (periodic) accounts = [periodic];
  }
  const chain = chainOptionsFromEnv(CAIP2);
  for (const account of accounts) {
    try {
      const found = await discoverAnchors(account, base, chain);
      const fresh = found.filter((f) => !anchors.some((a) => a.tx === f.tx));
      console.log(`on-chain anchors from ${account}: ${found.length} found, ${fresh.length} not in the repository's list`);
      anchors = [...anchors, ...fresh];
    } catch (e) {
      anchorsOk = false;
      console.log(`on-chain anchors from ${account}: could not be read (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  anchors.sort((a, b) => a.seq - b.seq);
}
if (process.env.AUDIT_SKIP_ANCHORS === "1") console.log(`on-chain anchors: skipped (${anchors.length} listed)`);
else if (!anchors.length) console.log("on-chain anchors: none listed or found for this gateway");
else {
  const chain = chainOptionsFromEnv(CAIP2);
  const hashAt = (seq: number) => rows[seq - 1]?.seq === seq ? rows[seq - 1].record_hash : rows.find((r) => r.seq === seq)?.record_hash;
  for (const a of anchors) {
    const result = checkAnchor(a, await readAnchor(a.tx, chain), hashAt);
    anchorsOk &&= result.ok;
    console.log(`anchor #${a.seq} (${a.anchored_at.slice(0, 10)}${a.note ? `, ${a.note}` : ""}): ${result.ok ? "matches the chain" : `FAILED: ${result.problem}`}  ${explorerTx(CAIP2, a.tx)}`);
  }
  const newest = anchors.at(-1)!;
  console.log(`on-chain anchors: ${anchors.length} checked, ${anchorsOk ? "all match" : "MISMATCH"}; records after #${newest.seq} are covered by the hash chain only until the next anchor`);
}
if (!check.ok || tip !== head.record_hash || !ownOk || chargedFault || chargedRefusal || !anchorsOk) process.exit(1);
