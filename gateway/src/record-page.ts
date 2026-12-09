/**
 * GET /audit/:id for browsers: one audit record as a readable page. It shows exactly what the JSON view shows to the
 * same caller (privacy.ts decides): the public fields for anyone, the question, answer and citations only where the
 * record is open (demo buyer, payer with its receipt token, operator). Scripts and ?format=json get the JSON.
 */
import type { Config } from "./config.js";
import { chargeLabel, esc, explorerBase, officialSourceUrl, utc, verdictLabel, verificationLine } from "./dashboard.js";
import { NAV_CSS, siteNav } from "./layout.js";
import type { AuditView } from "./privacy.js";

export function renderRecordPage(config: Config, view: AuditView): string {
  const u = config.publicUrl.replace(/\/$/, "");
  const pub = view.public;
  const record = view.record;
  const explorer = explorerBase(config.network);
  const charge = chargeLabel({ ...pub, amount: record?.payment.amount, asset: record?.payment.asset });
  const a = (href: string, text: string) => `<a href="${esc(href)}" rel="noopener">${esc(text)}</a>`;
  const tx = pub.transaction
    ? explorer ? a(`${explorer}/transaction/${pub.transaction}`, pub.transaction) : esc(pub.transaction)
    : `<span class="muted">none: nothing was submitted on chain</span>`;
  const transport = record?.request.transport ? ` via ${esc(String(record.request.transport).toUpperCase())}` : "";
  const proof = pub.buyer_proof ? `<dt>Buyer proof</dt><dd>${esc(pub.buyer_proof)}</dd>` : "";
  let detail = `<p class="muted">The question, answer and payer are private. The payer opens them with the receipt token from its paid response;
the operator opens every record. The hashes below still let anyone check this record's place in the chain.</p>`;
  if (record) {
    const r = record.result;
    const cites = (r.citations ?? [])
      .filter((c) => typeof c.quote === "string")
      .map((c) => {
        const url = officialSourceUrl(c.source_url);
        const where = `${String(c.title ?? c.filename ?? "document")}, p. ${String(c.page)}`;
        return `<li><q>${esc(String(c.quote).replace(/^[\s•·▪◦‣*-]+/, ""))}</q> <span class="muted">— ${esc(where)}</span>${url ? ` · ${a(url, "official source")}` : ""}</li>`;
      })
      .join("");
    const line = (r.verification?.citations_checked ?? 0) > 0 ? verificationLine(r) : null;
    detail = `<h2>Question</h2><p class="big">${esc(record.request.question)}</p>
${r.status === "answered" && r.answer ? `<h2>Answer</h2><p>${esc(r.answer)}</p>` : ""}
${cites ? `<ul class="cites">${cites}</ul>` : ""}
${line ? `<p class="muted">${esc(line)}</p>` : ""}`;
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Audit record #${view.seq}: VerifiedAnswers</title>
<style>
:root { --bg: #fafafa; --fg: #1a1a1a; --muted: #666; --line: #ddd; --card: #fff; --ok: #0a7a3d; --link: #0b57d0; }
@media (prefers-color-scheme: dark) { :root { --bg: #111; --fg: #eee; --muted: #9a9a9a; --line: #333; --card: #1a1a1a; --ok: #5bd08a; --link: #8ab4f8; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 16px; }
${NAV_CSS}h1 { font-size: 1.4rem; margin: 8px 0 12px; } h2 { font-size: 1.05rem; margin: 20px 0 6px; }
a { color: var(--link); } .muted { color: var(--muted); } .big { font-weight: 600; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; }
dt { color: var(--muted); } dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.mono, dd.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; }
.pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: .85em; font-weight: 600; border: 1px solid currentColor; }
.paid { color: var(--ok); } .free { color: var(--muted); }
ul.cites { padding-left: 18px; } ul.cites li { margin: 4px 0; }
pre { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px; overflow-x: auto; font-size: .85em; }
@media (max-width: 560px) { dl { grid-template-columns: 1fr; gap: 2px 0; } dd { margin-bottom: 6px; } }
</style>
</head>
<body>
<main>
${siteNav(u, "dashboard")}
<h1>Audit record #${view.seq}</h1>
<div class="card">
<dl>
<dt>Time</dt><dd>${esc(utc(pub.finished_at))}${transport}</dd>
<dt>Verdict</dt><dd>${esc(verdictLabel({ status: pub.verdict, billable: pub.billable }))}</dd>
<dt>Charge</dt><dd><span class="pill ${charge.charged ? "paid" : "free"}">${esc(charge.text)}</span></dd>
<dt>Transaction</dt><dd class="mono">${tx}</dd>
${proof}<dt>Record hash</dt><dd class="mono">${esc(view.record_hash)}</dd>
<dt>Previous hash</dt><dd class="mono">${esc(view.prev_hash)}</dd>
</dl>
</div>
${detail}
<h2>Check it yourself</h2>
<p>record_hash = sha256(prev_hash + record_json). The record_json commits to the private part with a salted hash, so the
whole chain can be replayed by anyone, and its head is anchored on Concordium:</p>
<pre>cd gateway &amp;&amp; npm ci &amp;&amp; GATEWAY_URL=${esc(u)} npm run audit:verify</pre>
<p>${a(`${u}/audit/${view.id}?format=json`, "This record as JSON")} · ${a(`${u}/audit/head`, "Chain head")} · ${a(`${u}/audit/anchoring`, "Anchoring accounts")} · ${a(`${u}/dashboard`, "Dashboard")}</p>
</main>
</body>
</html>
`;
}
