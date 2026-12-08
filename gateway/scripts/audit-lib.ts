/** Shared by audit:verify and audit:anchor: fetch a gateway's whole audit chain and the listed anchors. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AnchorEntry } from "../src/anchor.js";
import type { ChainRow } from "../src/audit.js";

export type View = ChainRow & { id: string; visibility: string; public?: { settlement_status: string; transaction: string | null } };

export const gatewayBase = () => (process.env.GATEWAY_URL || process.env.PUBLIC_URL || "http://localhost:4021").replace(/\/+$/, "");

export async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  const r = await fetch(url, { headers, cache: "no-store" });
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

/** Every record, in order, as this caller may see it, and the head the gateway reports. */
export async function fetchChain(base: string, headers: Record<string, string> = {}) {
  const rows: View[] = [];
  for (let after = 0; ; ) {
    const page = await getJson<View[]>(`${base}/audit?after=${after}&limit=500`, headers);
    if (!page.length) break;
    rows.push(...page);
    after = page.at(-1)!.seq;
  }
  const head = await getJson<{ seq: number; record_hash: string | null }>(`${base}/audit/head`, headers);
  return { rows, head };
}

/** docs/evidence/audit-anchors.json (ANCHORS_FILE overrides): every anchor made so far, oldest first. */
export const anchorsFile = () => process.env.ANCHORS_FILE?.trim() || fileURLToPath(new URL("../../docs/evidence/audit-anchors.json", import.meta.url));

export function readAnchors(file = anchorsFile()): AnchorEntry[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as AnchorEntry[]) : [];
}

export function writeAnchors(entries: AnchorEntry[], file = anchorsFile()) {
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
}
