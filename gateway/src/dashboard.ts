/**
 * GET /dashboard: one plain HTML page for people (judges, buyers, the seller) to see the agent at a glance:
 * its registry identity and live badge status, its price, and the latest audit records with links to the
 * settlement transactions on CCDExplorer. No scripts, no external assets; everything user-supplied is escaped.
 *
 * Private by default: a row shows its sequence, time, verdict, charge, transaction and hashes. The question and
 * the evidence appear only on records this viewer may open (the demo buyer's public demo data, or every record
 * for the operator with ADMIN_TOKEN).
 */
import { CONCORDIUM_MAINNET_CAIP2, CONCORDIUM_NETWORK_TO_EXPLORER, CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import type { AuditRecord, SettlementStatus } from "./audit.js";
import type { AuditView } from "./privacy.js";
import type { Registry } from "./config.js";
import type { LinkStatus } from "./evm-link.js";
import { NAV_CSS, siteNav } from "./layout.js";

export const DASHBOARD_RECORDS = 20;
export const DEFAULT_BADGE_CHECK_BASE = "https://agent-registry-mcp.concordium.com";

export interface BadgeStatus {
  state: "valid" | "invalid" | "unavailable";
  /** The public check anyone can open. */
  checkUrl: string | null;
  issues: string[];
  checkedAt: string;
}

const mcpNetwork = (caip2: string) => (caip2 === CONCORDIUM_MAINNET_CAIP2 ? "mainnet" : caip2 === CONCORDIUM_TESTNET_CAIP2 ? "testnet" : null);

/** The agent's token address without a CAIP prefix (the badge check takes the bare base58 address). */
export const bareToken = (tokenAddress: string) => tokenAddress.split(/[:/]/).at(-1) ?? tokenAddress;

/**
 * Concordium's public badge check (GET /v1/check-badge/{token}?network=...), cached for `ttlMs` (a failed
 * check for 15 s) so a busy dashboard does not hammer it. Never throws: a check that cannot be reached is
 * reported as "unavailable".
 */
export function badgeChecker(opts: { tokenAddress: string; network: string; base?: string; fetchImpl?: typeof fetch; ttlMs?: number; timeoutMs?: number }) {
  const { tokenAddress, network, base = DEFAULT_BADGE_CHECK_BASE, fetchImpl = fetch, ttlMs = 60_000, timeoutMs = 8_000 } = opts;
  const net = mcpNetwork(network);
  const checkUrl = tokenAddress && net ? `${base.replace(/\/+$/, "")}/v1/check-badge/${encodeURIComponent(bareToken(tokenAddress))}?network=${net}` : null;
  let cached: { at: number; ttl: number; value: BadgeStatus } | null = null;
  let inflight: Promise<BadgeStatus> | null = null;

  const check = async (): Promise<BadgeStatus> => {
    const checkedAt = new Date().toISOString();
    if (!checkUrl) return { state: "unavailable", checkUrl, issues: ["No agent token address is configured (AGENT_TOKEN_ADDRESS)."], checkedAt };
    try {
      const res = await fetchImpl(checkUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
      if (!res.ok) return { state: "unavailable", checkUrl, issues: [`The badge check answered HTTP ${res.status}.`], checkedAt };
      const body = (await res.json()) as { badge_valid?: unknown; issues?: Array<{ message?: string } | string> };
      const issues = (body.issues ?? []).map((i) => (typeof i === "string" ? i : i?.message ?? JSON.stringify(i)));
      return { state: body.badge_valid === true ? "valid" : "invalid", checkUrl, issues, checkedAt };
    } catch (error) {
      return { state: "unavailable", checkUrl, issues: [`The badge check could not be reached: ${error instanceof Error ? error.message : error}`], checkedAt };
    }
  };

  return async (): Promise<BadgeStatus> => {
    if (cached && Date.now() - cached.at < cached.ttl) return cached.value;
    inflight ??= check().then((value) => {
      cached = { at: Date.now(), ttl: value.state === "unavailable" ? 15_000 : ttlMs, value };
      inflight = null;
      return value;
    });
    return inflight;
  };
}

export interface DashboardData {
  publicUrl: string;
  network: string;
  agentId: string;
  tokenAddress: string;
  sellerAddress: string;
  /** The CIS-8004 registry contract (TRUSTED_REGISTRY), linked on CCDExplorer when it is on this network. */
  registry?: Registry;
  price: { amount: string; asset: string };
  badge: BadgeStatus;
  /** The agent's CIS-8 cross-chain link (CIS-8004 external_reference), read live from chain. */
  link?: LinkStatus;
  /** Newest first, as this viewer may see them. */
  records: AuditView[];
  head: { seq: number; record_hash: string } | null;
}

export const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Assets shown in whole units: CCD and the Concordium stablecoins (PLTs) we may price in, all with 6 decimals. */
const SIX_DECIMALS = new Set(["CCD", "EURR", "USDR"]);

/** "50000" CCD -> "0.05 CCD", "50000" EURR -> "0.05 EURR"; other assets as given. */
export function formatAmount(amount: string, asset: string): string {
  if (!SIX_DECIMALS.has(asset.toUpperCase()) || !/^\d+$/.test(amount)) return `${amount} ${asset}`;
  const padded = amount.padStart(7, "0");
  const whole = padded.slice(0, -6).replace(/^0+(?=\d)/, "");
  const frac = padded.slice(-6).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ${asset}`;
}

/** 2026-12-06T22:03:58.721Z -> 2026-12-06 22:03:58 UTC */
export const utc = (iso: string) => (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC` : iso);

export const explorerBase = (network: string) => CONCORDIUM_NETWORK_TO_EXPLORER.get(network as never) ?? null;

export function verdictLabel(r: { status: string; billable: boolean }): string {
  switch (r.status) {
    case "answered":
      return r.billable ? "Verified answer" : "Answered, a citation failed";
    case "unverified":
      return "Withheld (not verified)";
    case "not_found":
      return "Not in the documents";
    case "no_ai":
      return "No model configured";
    case "engine_error":
      return "Engine unavailable";
    case "buyer_proof_required":
      return "Refused: no buyer identity proof";
    case "buyer_proof_invalid":
      return "Refused: buyer identity proof invalid";
    default:
      return r.status;
  }
}

/** Official sources the dashboard links to; any other URL in a record is shown as text, never as a link. */
export const SOURCE_HOSTS = new Set(["fdic.gov", "www.fdic.gov", "sec.gov", "www.sec.gov", "fiscal.treasury.gov"]);

export function officialSourceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && SOURCE_HOSTS.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

/** "Verifier quote-and-figure/2 · 1 of 1 citations verified · 2 of 2 figures verified" */
export function verificationLine(r: AuditRecord["result"]): string | null {
  const v = r.verification;
  if (!v) return null;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [
    `Verifier ${v.verifier_version ?? r.verifier_version ?? "unknown"}`,
    `${v.citations_verified} of ${plural(v.citations_checked, "citation")} verified`,
    `${v.figures_verified} of ${plural(v.figures_checked, "figure")} verified`,
  ].join(" · ");
}

/** Charged or free. The amount is shown only where the record is open (it is part of the private half). */
export function chargeLabel(p: { settlement_status: SettlementStatus; transaction: string | null; amount?: string; asset?: string }): { text: string; charged: boolean } {
  if (p.settlement_status === "settled" && p.transaction)
    return { text: p.amount && p.asset ? `Charged ${formatAmount(p.amount, p.asset)}` : "Charged", charged: true };
  switch (p.settlement_status) {
    case "settle_failed":
      return { text: "Free (settlement failed, answer withheld)", charged: false };
    case "unknown":
      return { text: "Unknown (no settlement outcome)", charged: false };
    default:
      return { text: "Free", charged: false };
  }
}

/** The Agent card's "Cross-chain link" row: the CIS-8 key the agent references, checked live on chain. */
function linkRow(d: DashboardData, explorer: string | null): string {
  const l = d.link;
  if (!l) return "";
  if (l.state === "none") return `<dt>Cross-chain link</dt><dd class="muted">none</dd>`;
  if (l.state === "unavailable") return `<dt>Cross-chain link</dt><dd class="muted">${esc(l.issues.join(" ") || "unavailable")}</dd>`;
  const contract = l.contract ? `CIS-8 &lt;${l.contract.index},${l.contract.subindex}&gt;` : "CIS-8";
  const contractLink = explorer && l.contract ? `<br><a href="${esc(`${explorer}/instance/${l.contract.index}/${l.contract.subindex}`)}">${contract} on CCDExplorer</a>` : `<br>${contract}`;
  const verdict = l.state === "linked"
    ? `<span class="pill" title="agent_of: external_reference names this key; CIS-8 owner_of_key: Active, owned by the seller account. Checked live on chain.">verified on chain ✓</span>`
    : `<span class="pill warn">${esc(l.issues.join(" "))}</span>`;
  return `<dt>Cross-chain link</dt><dd><span class="mono">${esc(l.caip10 ?? "")}</span><br>${verdict}${contractLink}<br><span class="muted">EVM key ${esc(l.key?.key_type ?? "")} ${esc((l.key?.public_key_hex ?? "").slice(0, 10))}…, owned by the seller account (demonstration key)</span></dd>`;
}

export function renderDashboard(d: DashboardData): string {
  const explorer = explorerBase(d.network);
  const net = mcpNetwork(d.network) ?? d.network;
  const link = (href: string | null | undefined, text: string, cls = "") =>
    href ? `<a${cls ? ` class="${cls}"` : ""} href="${esc(href)}" rel="noopener">${esc(text)}</a>` : esc(text);
  const registryLink = explorer && d.registry?.chain === d.network ? `${explorer}/instance/${d.registry.index}/${d.registry.subindex}` : null;
  const walletLink = explorer ? `${explorer}/account/${d.sellerAddress}` : null;

  const badge = {
    valid: `<span class="pill ok">✓ Verified by Concordium</span>`,
    invalid: `<span class="pill bad">✗ Badge not valid</span>`,
    unavailable: `<span class="pill warn">? Badge check unavailable</span>`,
  }[d.badge.state];
  const issues = d.badge.issues.length ? `<ul class="issues">${d.badge.issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "";

  const visibilityNote = { demo: "demo buyer: public demo data", operator: "operator view", payer: "your record", public: "" };
  const rows = d.records
    .map((row) => {
      const pub = row.public;
      const record = row.record;
      const charge = chargeLabel({ ...pub, amount: record?.payment.amount, asset: record?.payment.asset });
      const tx = pub.transaction;
      const txCell = tx ? link(explorer ? `${explorer}/transaction/${tx}` : null, `${tx.slice(0, 10)}…`, "mono") : `<span class="muted">none</span>`;
      const question = record
        ? `${esc(record.request.question)}${evidence(record.result)}<br><span class="muted">${esc(visibilityNote[row.visibility])}</span>`
        : `<span class="muted">private</span>`;
      const hash = (h: string) => `<span class="mono" title="${esc(h)}">${esc(h.slice(0, 12))}…</span>`;
      return `<tr>
<td data-label="Seq"><div class="v"><a class="mono" href="${esc(`${d.publicUrl}/audit/${row.id}`)}">#${row.seq}</a></div></td>
<td data-label="Time" class="t"><div class="v">${esc(utc(pub.finished_at))}</div></td>
<td data-label="Question" class="q"><div class="v">${question}</div></td>
<td data-label="Verdict"><div class="v">${esc(verdictLabel({ status: pub.verdict, billable: pub.billable }))}${record?.request.transport === "mcp" ? `<br><span class="muted">via MCP</span>` : record?.request.transport === "a2a" ? `<br><span class="muted">via A2A</span>` : ""}${pub.fault_injection ? `<br><span class="pill warn" title="A figure was altered on purpose before verification, to show the verifier withholding it. Never charged.">fault-injection demo</span>` : ""}${pub.buyer_proof === "verified" ? `<br><span class="pill" title="The payer's zero-knowledge identity proof was checked with Concordium's testnet verifier before the payment was verified. Nothing about the payer is stored.">buyer proof ✓</span>` : ""}</div></td>
<td data-label="Charge"><div class="v"><span class="pill ${charge.charged ? "paid" : "free"}">${esc(charge.text)}</span></div></td>
<td data-label="CCDExplorer"><div class="v">${txCell}</div></td>
<td data-label="Record hash"><div class="v">${hash(row.record_hash)}</div></td>
<td data-label="Previous hash"><div class="v">${hash(row.prev_hash)}</div></td>
</tr>`;
    })
    .join("\n");

  function evidence(r: AuditRecord["result"]): string {
    const cites = (r.citations ?? [])
      .filter((c) => typeof c.quote === "string")
      .map((c) => {
        const url = officialSourceUrl(c.source_url);
        const where = `${String(c.title ?? c.filename ?? "document")}, p. ${String(c.page)}`;
        return `<li><q>${esc(String(c.quote).replace(/^[\s•·▪◦‣*-]+/, ""))}</q> <span class="muted">— ${esc(where)}</span>${url ? ` · ${link(url, `official source, p. ${String(c.page)}`)}` : ""}</li>`;
      })
      .join("");
    const line = (r.verification?.citations_checked ?? 0) > 0 ? verificationLine(r) : null;
    if (!cites && !line) return "";
    const answer = r.status === "answered" && r.answer ? `<p class="ans">${esc(r.answer)}</p>` : "";
    return `<div class="ev">${answer}${cites ? `<ul class="cites">${cites}</ul>` : ""}${line ? `<p class="vline muted">${esc(line)}</p>` : ""}</div>`;
  }

  const charged = d.records.filter((r) => chargeLabel(r.public).charged).length;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VerifiedAnswers dashboard</title>
<style>
:root { color-scheme: light dark; --fg: #1b1f24; --muted: #5b6470; --bg: #fff; --card: #f5f7fa; --line: #dde2e8; --ok: #0a7d3c; --bad: #b42318; --warn: #8a5a00; --link: #0b5cad; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6e9ee; --muted: #9aa4b1; --bg: #111418; --card: #1a1f25; --line: #2c333b; --ok: #4cc38a; --bad: #ff8a80; --warn: #e0b04a; --link: #7cb7ff; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 1200px; margin: 0 auto; padding: 16px; }
h1 { font-size: 1.4rem; margin: 0 0 4px; }
h2 { font-size: 1.05rem; margin: 24px 0 8px; }
a { color: var(--link); }
.muted { color: var(--muted); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; word-break: break-all; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
.card dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; }
.card dt { color: var(--muted); }
.card dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: .85em; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; }
.ok, .paid { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); } .free { color: var(--muted); }
.issues { margin: 6px 0 0; padding-left: 18px; color: var(--bad); }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; vertical-align: top; padding: 8px; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; font-size: .85em; }
td.q { min-width: 220px; }
td .mono, td.t { white-space: nowrap; word-break: normal; }
@media (max-width: 760px) {
  thead { display: none; }
  table, tbody, tr, td { display: block; width: 100%; }
  tr { background: var(--card); border: 1px solid var(--line); border-radius: 8px; margin: 0 0 10px; padding: 4px 10px; }
  td { border: 0; padding: 4px 0; display: grid; grid-template-columns: 7.5em 1fr; gap: 8px; }
  td::before { content: attr(data-label); color: var(--muted); font-size: .85em; }
  td > * { justify-self: start; }
  td.q { min-width: 0; font-weight: 600; }
  td.q .ev, td.q .muted { font-weight: 400; }
}
footer { margin: 24px 0 8px; font-size: .85em; }
.ev { margin-top: 6px; font-size: .9em; }
.ev .ans { margin: 0 0 4px; }
.ev .cites { margin: 0; padding-left: 18px; }
.ev .cites li { margin: 2px 0; }
.ev .vline { margin: 4px 0 0; font-size: .9em; }
details.tech { margin: 16px 0 0; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; }
details.tech summary { cursor: pointer; font-weight: 600; }
details.tech dl { margin: 10px 0 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 12px; }
details.tech dt { color: var(--muted); } details.tech dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 760px) { details.tech dl { grid-template-columns: 1fr; } }
${NAV_CSS}</style>
</head>
<body>
<main>
${siteNav(d.publicUrl, "dashboard")}
<h1>Dashboard</h1>
<p class="muted">Verified answers about public US financial reports, sold over x402 on Concordium ${esc(net)}. Buyers pay only when every quote and figure checks out.</p>
<p><a class="try" href="${esc(`${d.publicUrl}/try`)}"><strong>Try it:</strong> watch a real paid purchase, no terminal needed →</a></p>

<div class="cards">
<section class="card" aria-label="Agent">
<h2 style="margin-top:0">Agent</h2>
<dl>
<dt>Agent ID</dt><dd><strong>${esc(d.agentId || "not registered")}</strong></dd>
<dt>Token</dt><dd class="mono">${esc(d.tokenAddress ? bareToken(d.tokenAddress) : "–")}</dd>
<dt>Badge</dt><dd>${badge} ${d.badge.checkUrl ? `<br>${link(d.badge.checkUrl, "public badge check")}` : ""}${issues}</dd>
<dt>Explorer</dt><dd>${link(walletLink, "agent wallet on CCDExplorer")}${registryLink ? `<br>${link(registryLink, `registry contract ${d.registry!.index},${d.registry!.subindex} on CCDExplorer`)}` : ""}</dd>
<dt>Card</dt><dd>${link(`${d.publicUrl}/.well-known/agent-card.json`, "agent-card.json")}</dd>
</dl>
</section>
<section class="card" aria-label="Price">
<h2 style="margin-top:0">Price</h2>
<dl>
<dt>Verified answer</dt><dd><strong>${esc(formatAmount(d.price.amount, d.price.asset))}</strong></dd>
<dt>Withheld, not found</dt><dd>Free</dd>
<dt>Pay to</dt><dd class="mono">${esc(d.sellerAddress)}</dd>
<dt>HTTP</dt><dd><span class="mono" title="${esc(`${d.publicUrl}/ask`)}">POST /ask</span></dd>
<dt>MCP</dt><dd><span class="mono" title="${esc(`${d.publicUrl}/mcp`)}">/mcp</span> <span class="muted">tool ask_verified</span></dd>
<dt>A2A</dt><dd><span class="mono" title="${esc(`${d.publicUrl}/a2a`)}">/a2a</span> <span class="muted">JSON-RPC 0.3, a2a-x402 v0.2</span></dd>
</dl>
</section>
<section class="card" aria-label="Audit log">
<h2 style="margin-top:0">Audit log</h2>
<dl>
<dt>Records</dt><dd><strong>${d.head?.seq ?? 0}</strong></dd>
<dt>Head hash</dt><dd class="mono">${d.head ? link(`${d.publicUrl}/audit/head`, d.head.record_hash) : "–"}</dd>
<dt>Below</dt><dd>${d.records.length} latest: ${charged} charged, ${d.records.length - charged} free</dd>
</dl>
</section>
</div>

<details class="tech"><summary>Technical details</summary>
<dl>
${linkRow(d, explorer) || `<dt>Cross-chain link</dt><dd class="muted">none configured</dd>`}
<dt>Hash chain</dt><dd>record_hash = sha256(prev_hash + record_json); record_json commits to the private part with a salted sha256.</dd>
<dt>Payments</dt><dd>x402 (HTTP 402 Payment Required) with Concordium's <span class="mono">exact</span> scheme: the buyer signs a sponsored transfer; it is submitted only for a verified answer.</dd>
</dl>
</details>

<h2>Latest ${d.records.length} audit records</h2>
${
  d.records.length
    ? `<table>
<thead><tr><th>Seq</th><th>Time</th><th>Question</th><th>Verdict</th><th>Charge</th><th>CCDExplorer</th><th>Record hash</th><th>Previous hash</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`
    : `<p class="muted">No requests yet.</p>`
}
<footer class="muted">Badge checked ${esc(utc(d.badge.checkedAt))}. Audit records are private by default: questions and payers are shown only for the demo buyer's records (public demo data); a payer opens its own record with the receipt token from its paid response. Each record hash is sha256(prev_hash + record_json), and record_json commits to the private part, so ${link(`${d.publicUrl}/audit?after=0&limit=100`, "the full chain as JSON")} can be verified by anyone.</footer>
</main>
</body>
</html>
`;
}
