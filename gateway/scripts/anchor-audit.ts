/**
 * Anchor the gateway's audit chain head on chain (Concordium RegisterData), at a checkpoint.
 *
 *   GATEWAY_URL=https://<gateway> SELLER_ADDRESS=... SELLER_PRIVATE_KEY=... npm run audit:anchor -- "after re-pin"
 *
 * Run by the owner from their own machine, never on the gateway: the seller key controls agent 1843's
 * registry entry. A dedicated anchoring account (ANCHOR_ADDRESS + ANCHOR_PRIVATE_KEY) is used instead when set.
 * Replays the whole chain first and refuses to anchor a broken one; skips when the head is already anchored
 * (FORCE=1 anchors again). Appends the anchor to docs/evidence/audit-anchors.json, which `npm run audit:verify`
 * checks against the chain. Costs one RegisterData fee (well under 0.01 CCD on testnet). CCD_SUBMIT=wallet-proxy
 * behind an HTTPS-only proxy.
 */
import { buildBasicAccountSigner } from "@concordium/web-sdk";
import { anchorPayload, checkAnchor, chainOptionsFromEnv, explorerTx, readAnchor, submitAnchor } from "../src/anchor.js";
import { verifyChain } from "../src/audit.js";
import { anchorsFile, fetchChain, gatewayBase, readAnchors, writeAnchors } from "./audit-lib.js";
import { CAIP2, sellerSigner } from "./lib.js";

const base = gatewayBase();
const note = process.argv.slice(2).join(" ").trim() || process.env.ANCHOR_NOTE?.trim() || undefined;
const chain = chainOptionsFromEnv(CAIP2);

const dedicated = process.env.ANCHOR_ADDRESS?.trim() && process.env.ANCHOR_PRIVATE_KEY?.trim();
const { address, signer } = dedicated
  ? { address: process.env.ANCHOR_ADDRESS!.trim(), signer: buildBasicAccountSigner(process.env.ANCHOR_PRIVATE_KEY!.trim()) }
  : sellerSigner();

const { rows, head } = await fetchChain(base);
const check = verifyChain(rows);
const tip = rows.at(-1);
if (!check.ok || !tip || tip.record_hash !== head.record_hash) {
  console.error(`Not anchoring: ${!tip ? "the chain is empty" : !check.ok ? `chain broken at seq ${check.brokenAt}` : "the replayed tip does not match /audit/head"}.`);
  process.exit(1);
}
console.log(`${base}: ${rows.length} records, chain intact, head #${tip.seq} ${tip.record_hash}`);

const anchors = readAnchors();
const last = anchors.filter((a) => a.gateway === base).at(-1);
if (last?.head === tip.record_hash && process.env.FORCE !== "1") {
  console.log(`Already anchored in ${last.tx} (${last.anchored_at}). FORCE=1 to anchor again.`);
  process.exit(0);
}

const payload = anchorPayload(base, tip.seq, tip.record_hash);
console.log(`Anchoring from ${address}${dedicated ? " (dedicated anchoring account)" : " (seller account, owner's machine)"}...`);
const tx = await submitAnchor(payload, signer, address, chain);
console.log(`  finalized: ${explorerTx(CAIP2, tx)}`);

const entry = { gateway: base, seq: tip.seq, head: tip.record_hash, tx, sender: address, anchored_at: new Date().toISOString(), ...(note ? { note } : {}) };
const readBack = await readAnchor(tx, chain);
const ok = checkAnchor(entry, readBack, (seq) => rows[seq - 1]?.record_hash);
console.log(`  read back from chain: ${ok.ok ? "payload, sender and head match" : `PROBLEM: ${ok.problem}`}`);

writeAnchors([...anchors, entry]);
console.log(`Listed in ${anchorsFile()}; commit it. Check any time with: GATEWAY_URL=${base} npm run audit:verify`);
if (!ok.ok) process.exit(1);
