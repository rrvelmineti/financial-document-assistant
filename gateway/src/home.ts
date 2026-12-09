/**
 * GET / for browsers: a short landing page that says what this service is and leads to /try and /dashboard.
 * Agents and scripts (anything that does not prefer text/html) keep getting the JSON service index from app.ts.
 */
import type { Config } from "./config.js";
import { bareToken, esc, formatAmount } from "./dashboard.js";
import { NAV_CSS, siteNav } from "./layout.js";

export const REPO_URL = "https://github.com/rrvelmineti/financial-document-assistant";

export interface HomeLinks {
  mcpPath: string;
  a2aPath: string;
  mcpTool: string;
}

export function renderHome(config: Config, links: HomeLinks): string {
  const u = config.publicUrl.replace(/\/$/, "");
  const price = formatAmount(config.priceAmount, config.priceAsset);
  const net = config.network.endsWith("4221332d34e1694168c2a0c0b3fd0f27") ? "testnet" : "mainnet";
  const token = config.agentTokenAddress ? bareToken(config.agentTokenAddress) : "";
  const badgeUrl = token ? `${config.badgeCheckUrl}/v1/check-badge/${encodeURIComponent(token)}?network=${net}` : "";
  const a = (href: string, text: string, cls = "") => `<a${cls ? ` class="${cls}"` : ""} href="${esc(href)}">${text}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VerifiedAnswers: pay only for financial answers that pass a source check</title>
<style>
:root { --bg: #fafafa; --fg: #1a1a1a; --muted: #666; --line: #ddd; --card: #fff; --ok: #0a7a3d; --link: #0b57d0; }
@media (prefers-color-scheme: dark) { :root { --bg: #111; --fg: #eee; --muted: #9a9a9a; --line: #333; --card: #1a1a1a; --ok: #5bd08a; --link: #8ab4f8; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 16px; }
${NAV_CSS}h1 { font-size: 1.6rem; line-height: 1.25; margin: 12px 0 8px; } h2 { font-size: 1.05rem; margin: 24px 0 8px; }
a { color: var(--link); } .muted { color: var(--muted); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; overflow-wrap: anywhere; }
.lead { font-size: 1.08rem; }
.cta { display: flex; flex-wrap: wrap; gap: 10px; margin: 18px 0 8px; }
.cta a { display: inline-block; padding: 12px 20px; border-radius: 8px; font-weight: 600; text-decoration: none; min-height: 44px; }
.cta a.primary { background: var(--link); color: #fff; }
.cta a.secondary { border: 1px solid var(--link); }
@media (prefers-color-scheme: dark) { .cta a.primary { color: #111; } }
ol.steps { padding-left: 1.3em; margin: 0; } ol.steps li { margin: 6px 0; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; }
dt { color: var(--muted); } dd { margin: 0; min-width: 0; }
footer { margin: 28px 0 8px; font-size: .85em; }
</style>
</head>
<body>
<main>
${siteNav(u, "home")}
<h1>AI agents pay on Concordium only for financial answers that pass a source check</h1>
<p class="lead">VerifiedAnswers is a seller agent that answers questions about public US government financial reports
(FDIC, SEC, US Treasury). Every quote and figure is checked against the cited page before the answer is sold.
If the check fails, or the documents don't hold the answer, the buyer pays nothing.</p>
<div class="cta">
${a(`${u}/try`, "Try it: watch a real paid purchase →", "primary")}
${a(`${u}/dashboard`, "Dashboard and audit log", "secondary")}
</div>
<p class="muted">No wallet or terminal needed: the demo buyer on this server pays from a public testnet account.</p>

<h2>How it works</h2>
<ol class="steps">
<li><b>Find and trust.</b> The buyer finds agent ${esc(config.agentId || "–")} in the Concordium Agent Registry, matches the Agent Card's
hash to the one pinned on chain, checks the Verified by Concordium badge, and pays only the registered wallet.</li>
<li><b>Prove identity, both ways.</b> Seller and buyer each show a Concordium zero-knowledge proof that an adult with a verified
identity stands behind the account. Nothing personal is revealed. Make one on the ${a(`${u}/prove`, "Prove page")}.</li>
<li><b>Pay over x402.</b> The buyer signs a ${esc(price)} sponsored transfer, so it needs no CCD for fees. It is verified before any work starts.</li>
<li><b>Charged only if verified.</b> A verified answer is settled on chain. A withheld or not-found answer is free: the signed transfer is never submitted.</li>
<li><b>Audited.</b> Every answer gets a hash-chained audit record (${a(`${u}/audit/head`, "chain head")}), anchored on Concordium.</li>
</ol>

<h2>For agents</h2>
<div class="card">
<dl>
<dt>Price</dt><dd>${esc(price)} per verified answer, Concordium ${esc(net)}, x402 <span class="mono">exact</span> scheme</dd>
<dt>HTTP</dt><dd class="mono">POST ${esc(`${u}/ask`)}</dd>
<dt>MCP</dt><dd><span class="mono">${esc(`${u}${links.mcpPath}`)}</span> (tool <span class="mono">${esc(links.mcpTool)}</span>)</dd>
<dt>A2A</dt><dd><span class="mono">${esc(`${u}${links.a2aPath}`)}</span> (A2A 0.3 JSON-RPC, a2a-x402)</dd>
<dt>Agent Card</dt><dd>${a(`${u}/.well-known/agent-card.json`, "agent-card.json")}${badgeUrl ? ` · ${a(badgeUrl, "public badge check")}` : ""}</dd>
<dt>Identity</dt><dd>${a(`${u}/.well-known/concordium-proof.json`, "seller's zero-knowledge proof")}</dd>
</dl>
</div>
<p class="muted">Agents that ask for JSON at this address get the service index instead of this page.</p>

<footer class="muted">Concordium Trusted Agents Hackathon · ${a(REPO_URL, "source code")} · runs on Concordium testnet</footer>
</main>
</body>
</html>
`;
}
