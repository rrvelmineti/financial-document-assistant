/**
 * GET /prove: make a Concordium zero-knowledge identity proof with the Concordium Wallet for Web, for this seller
 * (bound to this origin and its payTo account) or for a buyer (bound to the buyer's account).
 *
 * The page uses Concordium's official browser wallet API (@concordium/browser-wallet-api-helpers, served from
 * node_modules at /prove/helpers.js) and asks the wallet for range proofs only (identity.ts): 18 or over, and the
 * ID document valid for at least 90 more days. No attribute is revealed. The statements and the challenge are built
 * here on the server (GET /prove/request), the result is checked with Concordium's hosted testnet verifier
 * (POST /prove/check) and the page offers the proof file for download. Nothing is stored on the server.
 *
 * If the wallet cannot make the ID-document proof (the identity has no document expiry date, which is optional at the
 * test identity provider, or the document expires within 90 days), the page offers an adult-only proof.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import express, { Router } from "express";
import { AccountAddress } from "@concordium/web-sdk";
import type { Config } from "./config.js";
import { esc } from "./dashboard.js";
import { NAV_CSS, siteNav } from "./layout.js";
import {
  BUYER_PROOF_TYPE, buyerBinding, buyerChallenge, DEFAULT_SANCTIONED, type Fact, ID_EXPIRY_DAYS, IDENTITY_FACTS, identityStatements, isoDay, parseFacts,
  proofValidTo, type Role, SELLER_PROOF_PATH, SELLER_PROOF_TYPE, sellerBinding, sellerChallenge, TESTNET_GENESIS_HASH, TESTNET_ISSUERS,
  verifyProof, ymd,
} from "./identity.js";

export interface ProveDeps {
  config: Config;
  /** Fetch used to reach Concordium's verifier (tests inject a fake). */
  verifierFetch?: typeof fetch;
  now?: () => Date;
}

/**
 * The /prove page's CSP. The Concordium Wallet for Web injects a script into the page that compiles WebAssembly,
 * which needs 'wasm-unsafe-eval' (WebAssembly compilation only; it does not allow eval() or new Function()).
 * Without it the wallet's inject.js throws a CompileError and never registers. 'unsafe-eval' stays out, and no
 * other route gets this: /try and /dashboard keep their own policies.
 */
export const PROVE_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** How long the page waits for the wallet to announce itself before saying it is missing. */
export const WALLET_DETECT_MS = 5000;

const CHECKS_PER_WINDOW = 60;
const WINDOW_MS = 10 * 60 * 1000;

let helpersJs: string | null = null;
/** The official helper's UMD build (global `concordiumHelpers`), about 2 KB. */
export function walletHelpersJs(): string {
  if (helpersJs === null) {
    const main = createRequire(import.meta.url).resolve("@concordium/browser-wallet-api-helpers");
    helpersJs = readFileSync(resolve(dirname(main), "concordiumHelpers.min.js"), "utf8");
  }
  return helpersJs;
}

export const originOf = (publicUrl: string) => new URL(publicUrl).origin;

function isAccount(s: string): boolean {
  try {
    AccountAddress.fromBase58(s);
    return true;
  } catch {
    return false;
  }
}

/** The facts asked for: a non-empty subset of the known facts ("adult" alone is the fallback). */
function factsParam(raw: unknown, fallback: Fact[]): Fact[] | null {
  if (raw === undefined || raw === "") return fallback;
  try {
    return typeof raw === "string" ? parseFacts(raw, "facts") : null;
  } catch {
    return null;
  }
}

export interface ProofRequest {
  role: Role;
  type: string;
  network: string;
  origin?: string;
  payTo?: string;
  account?: string;
  facts: Fact[];
  binding: string;
  challenge: string;
  statements: ReturnType<typeof identityStatements>;
  validTo: string | null;
  issuers: number[];
  verifier: string;
  expiryDays: number;
}

export function proofRequest(config: Config, role: Role, account: string, facts: Fact[], today: Date): ProofRequest {
  const origin = originOf(config.publicUrl);
  const common = {
    network: config.network, facts, statements: identityStatements(facts, today, ID_EXPIRY_DAYS, config.sanctionedCountries), validTo: proofValidTo(facts, today),
    issuers: [...TESTNET_ISSUERS], verifier: config.verifierUrl, expiryDays: ID_EXPIRY_DAYS,
  };
  return role === "seller"
    ? { role, type: SELLER_PROOF_TYPE, origin, payTo: config.sellerAddress, binding: sellerBinding(config.network, origin, config.sellerAddress), challenge: sellerChallenge(config.network, origin, config.sellerAddress), ...common }
    : { role, type: BUYER_PROOF_TYPE, account, binding: buyerBinding(config.network, account), challenge: buyerChallenge(config.network, account), ...common };
}

export function proveRouter({ config, verifierFetch = fetch, now = () => new Date() }: ProveDeps): Router {
  const router = Router();
  let window = { start: 0, count: 0 };

  router.get("/prove", (req, res) => {
    // ?facts=adult,not-sanctioned makes proofs for other facts than this gateway requires (e.g. before requiring them).
    const facts = factsParam(req.query.facts, config.proofFacts);
    if (!facts) return void res.status(400).type("text/plain").send(`facts must be a comma list of ${IDENTITY_FACTS.join(", ")}.`);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", PROVE_CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(renderProvePage({ ...config, proofFacts: facts }, now()));
  });

  router.get("/prove.js", (_req, res) => {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(PROVE_JS);
  });

  router.get("/prove/helpers.js", (_req, res) => {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(walletHelpersJs());
  });

  router.get("/prove/request", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const role = req.query.role;
    if (role !== "seller" && role !== "buyer") return void res.status(400).json({ error: "role must be seller or buyer." });
    const facts = factsParam(req.query.facts, config.proofFacts);
    if (!facts) return void res.status(400).json({ error: `facts must be a comma list of ${IDENTITY_FACTS.join(", ")}.` });
    const account = typeof req.query.account === "string" ? req.query.account.trim() : "";
    if (role === "buyer" && !isAccount(account)) return void res.status(400).json({ error: "account must be the buyer's Concordium account address." });
    res.json(proofRequest(config, role, account, facts, now()));
  });

  router.post("/prove/check", express.json({ limit: "64kb" }), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const t = Date.now();
    if (t - window.start > WINDOW_MS) window = { start: t, count: 0 };
    if (++window.count > CHECKS_PER_WINDOW) return void res.status(429).json({ error: "Too many checks; please try again in a few minutes." });
    const { role, proof } = (req.body ?? {}) as { role?: unknown; proof?: { account?: unknown; facts?: unknown } };
    if (role !== "seller" && role !== "buyer") return void res.status(400).json({ error: "role must be seller or buyer." });
    const facts = factsParam(Array.isArray(proof?.facts) ? proof!.facts.join(",") : undefined, config.proofFacts);
    if (!facts) return void res.status(400).json({ error: "proof.facts lists an unknown fact." });
    const account = role === "seller" ? config.sellerAddress : typeof proof?.account === "string" ? proof.account : "";
    if (!isAccount(account)) return void res.status(400).json({ error: "proof.account must be the buyer's account address." });
    const result = await verifyProof(proof, {
      role, network: config.network, origin: originOf(config.publicUrl), account, facts,
      today: now(), verifierUrl: config.verifierUrl, fetchImpl: verifierFetch, sanctioned: config.sanctionedCountries,
    });
    res.json({ ...result, role, account, ...(role === "seller" ? { served_at: `${originOf(config.publicUrl)}${SELLER_PROOF_PATH}` } : {}) });
  });

  return router;
}

function renderProvePage(config: Config, today: Date): string {
  const origin = originOf(config.publicUrl);
  const until = isoDay(ymd(new Date(today.getTime() + ID_EXPIRY_DAYS * 86_400_000)));
  const both = config.proofFacts.includes("id-document-valid");
  const sanctions = config.proofFacts.includes("not-sanctioned") ? config.sanctionedCountries ?? DEFAULT_SANCTIONED : null;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Prove: Concordium zero-knowledge identity proof for x402</title>
<style>
:root { --bg: #fafafa; --fg: #1a1a1a; --muted: #666; --line: #ddd; --card: #fff; --ok: #0a7a3d; --bad: #b3261e; --warn: #8a5a00; --link: #0b57d0; }
@media (prefers-color-scheme: dark) { :root { --bg: #111; --fg: #eee; --muted: #9a9a9a; --line: #333; --card: #1a1a1a; --ok: #5bd08a; --bad: #ff8a80; --warn: #f0c060; --link: #8ab4f8; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 760px; margin: 0 auto; padding: 16px; }
h1 { font-size: 1.4rem; margin: 8px 0 4px; } h2 { font-size: 1.05rem; margin: 20px 0 8px; }
a { color: var(--link); } .muted { color: var(--muted); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; word-break: break-all; }
.status { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); }
.status.ok { border-color: var(--ok); } .status.bad { border-color: var(--bad); color: var(--bad); } .status.warn { border-color: var(--warn); color: var(--warn); }
fieldset { border: 1px solid var(--line); border-radius: 8px; background: var(--card); margin: 0 0 10px; }
label { display: block; padding: 4px 0; }
button { font: inherit; cursor: pointer; background: var(--link); color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; min-height: 44px; font-weight: 600; margin: 4px 8px 4px 0; }
button.alt { background: transparent; color: var(--link); border: 1px solid var(--link); }
button:disabled { cursor: not-allowed; opacity: .55; }
ol#checks { padding-left: 0; list-style: none; margin: 0; }
ol#checks li { padding: 6px 0 6px 28px; border-bottom: 1px solid var(--line); position: relative; overflow-wrap: anywhere; }
ol#checks li::before { content: attr(data-mark); position: absolute; left: 4px; font-weight: 700; }
li.ok::before { color: var(--ok); } li.bad::before { color: var(--bad); }
textarea { width: 100%; min-height: 120px; font: 12px ui-monospace, Menlo, Consolas, monospace; background: var(--card); color: var(--fg); border: 1px solid var(--line); border-radius: 8px; }
[hidden] { display: none !important; }
${NAV_CSS}</style>
</head>
<body>
<main id="app" data-network="${esc(config.network)}" data-genesis="${esc(TESTNET_GENESIS_HASH)}" data-seller="${esc(config.sellerAddress)}" data-origin="${esc(origin)}" data-facts="${esc(config.proofFacts.join(","))}">
${siteNav(config.publicUrl, "prove")}
<h1>Make a zero-knowledge identity proof</h1>
<p class="muted">Your Concordium Wallet for Web proves facts about the identity behind one of your testnet accounts, without revealing them:
<b>18 or over</b>${both ? ` and <b>ID document valid until at least ${esc(until)}</b>` : ""}${sanctions ? ` and <b>neither a national nor a resident of ${esc(sanctions.join(", "))}</b>` : ""}.
Only range and non-membership proofs: no name, date of birth, nationality, country of residence or document number leaves your wallet. The proof is bound to how it will be used, checked with Concordium's testnet
verifier, and offered for download. Nothing is stored on this server.</p>

<h2>1. Connect your wallet</h2>
<p id="wallet" class="status">Looking for the Concordium Wallet for Web extension…</p>
<button type="button" id="connect" disabled>Connect wallet</button>
<button type="button" id="redetect" class="alt" hidden>Retry detection</button>

<h2>2. What to prove</h2>
<fieldset>
<label><input type="radio" name="role" value="seller" checked> <b>Seller</b>: bound to this gateway <span class="mono">${esc(origin)}</span> and its payTo account
<span class="mono">${esc(config.sellerAddress)}</span>. Served at <span class="mono">${esc(SELLER_PROOF_PATH)}</span>; buyers check it before they pay.</label>
<label><input type="radio" name="role" value="buyer"> <b>Buyer</b>: bound to the account you connect; the buyer agent attaches it to its payments.</label>
</fieldset>
<p class="muted">Bound account: <span class="mono" id="bound">–</span></p>
<p id="mismatch" class="status warn" hidden></p>
<button type="button" id="prove" disabled>Request proof</button>
<button type="button" id="adult" class="alt" hidden>Make an adult-only proof instead</button>

<h2>3. Result</h2>
<p id="status" class="status">No proof yet.</p>
<ol id="checks"></ol>
<p><button type="button" id="download" disabled>Download proof JSON</button></p>
<textarea id="json" readonly hidden></textarea>
<p class="muted" style="font-size:.85em">Statements: <span class="mono">dob</span> before ${esc(isoDay(identityStatements(["adult"], today)[0].statement[0].upper!))}${both ? `,
<span class="mono">idDocExpiresAt</span> on or after ${esc(until)}` : ""}${sanctions ? `; <span class="mono">nationality</span> and
<span class="mono">countryOfResidence</span> not in {${esc(sanctions.join(", "))}}` : ""}; issuers: testnet identity providers ${esc(TESTNET_ISSUERS.join(", "))}.
Challenge = sha256 of the binding string (x402 issue #4182). <a href="/">Home</a> · <a href="/try">Try it</a> · <a href="/dashboard">Dashboard</a></p>
</main>
<script src="/prove/helpers.js"></script>
<script src="/prove.js" defer></script>
</body>
</html>
`;
}

/** The page's script (ES5). The wallet does the proving; the server builds the request and checks the result. */
export const PROVE_JS = `"use strict";
(function () {
  var app = document.getElementById("app");
  var NETWORK = app.getAttribute("data-network"), GENESIS = app.getAttribute("data-genesis");
  var SELLER = app.getAttribute("data-seller"), DEFAULT_FACTS = app.getAttribute("data-facts");
  var $ = function (id) { return document.getElementById(id); };
  var provider = null, account = null, file = null, facts = DEFAULT_FACTS;
  function status(cls, text) { var s = $("status"); s.className = "status " + cls; s.textContent = text; }
  function role() { var r = document.querySelector("input[name=role]:checked"); return r ? r.value : "seller"; }
  function bound() { return role() === "seller" ? SELLER : account; }
  function refresh() {
    $("bound").textContent = bound() || "connect your wallet";
    var m = $("mismatch");
    if (account && role() === "seller" && account !== SELLER) {
      m.hidden = false;
      m.textContent = "Your wallet's connected account is " + account + ". The seller proof must come from the seller account " + SELLER + ": select it in the wallet (and in the proof popup).";
    } else m.hidden = true;
    $("prove").disabled = !provider || !account;
  }
  function addCheck(c) {
    var li = document.createElement("li"); li.className = c.ok ? "ok" : "bad"; li.setAttribute("data-mark", c.ok ? "\\u2713" : "\\u2717");
    li.textContent = c.name + ": " + c.detail; $("checks").appendChild(li);
  }
  function getJson(url, init) {
    return fetch(url, init).then(function (r) { return r.json().then(function (b) { if (!r.ok) throw new Error(b.error || ("HTTP " + r.status)); return b; }); });
  }

  if (!window.concordiumHelpers) { $("wallet").textContent = "The wallet helper did not load."; return; }
  var detecting = false;
  function detect() {
    if (detecting || provider) return;
    detecting = true; $("redetect").hidden = true;
    $("wallet").className = "status"; $("wallet").textContent = "Looking for the Concordium Wallet for Web extension (up to ${WALLET_DETECT_MS / 1000} seconds)\u2026";
    window.concordiumHelpers.detectConcordiumProvider(${WALLET_DETECT_MS}).then(function (p) {
      detecting = false; provider = p; $("wallet").className = "status ok"; $("wallet").textContent = "Concordium Wallet for Web found. Connect it to continue."; $("connect").disabled = false;
      p.on && p.on("accountChanged", function (a) { account = a; refresh(); });
    }).catch(function () {
      detecting = false; $("redetect").hidden = false;
      $("wallet").className = "status bad";
      $("wallet").textContent = "No Concordium Wallet for Web found after ${WALLET_DETECT_MS / 1000} seconds. Install the extension in Chrome and create or restore your testnet wallet, then press Retry detection (or reload this page).";
    });
  }
  $("redetect").addEventListener("click", detect);
  detect();

  $("connect").addEventListener("click", function () {
    provider.connect().then(function (a) {
      account = a || null;
      return provider.getSelectedChain();
    }).then(function (chain) {
      if (chain && chain !== GENESIS) {
        $("wallet").className = "status bad"; $("wallet").textContent = "Your wallet is not on testnet. Switch the wallet's network to Testnet and connect again."; account = null;
      } else if (!account) {
        $("wallet").className = "status warn"; $("wallet").textContent = "Connected, but no account was shared. Select an account in the wallet.";
      } else { $("wallet").className = "status ok"; $("wallet").textContent = "Connected on testnet: " + account; }
      refresh();
    }).catch(function (e) { $("wallet").className = "status bad"; $("wallet").textContent = "Could not connect: " + (e && e.message || e); });
  });
  Array.prototype.forEach.call(document.querySelectorAll("input[name=role]"), function (r) { r.addEventListener("change", function () { facts = DEFAULT_FACTS; $("adult").hidden = true; refresh(); }); });

  function prove() {
    var r = role(), acct = bound();
    file = null; $("download").disabled = true; $("json").hidden = true; $("checks").innerHTML = ""; $("adult").hidden = true;
    status("", "Asking the server for the statements and challenge\\u2026");
    var q = "/prove/request?role=" + r + "&facts=" + encodeURIComponent(facts) + (r === "buyer" ? "&account=" + encodeURIComponent(acct) : "");
    var req;
    getJson(q).then(function (body) {
      req = body;
      status("", "Approve the proof request in your wallet popup. Pick the account " + acct + ".");
      return provider.requestVerifiablePresentation(req.challenge, req.statements);
    }).then(function (presentation) {
      var p = JSON.parse(typeof presentation.toString === "function" && presentation.toString !== Object.prototype.toString ? presentation.toString() : JSON.stringify(presentation));
      file = { version: 1, type: req.type, network: req.network, facts: req.facts, binding: req.binding, challenge: req.challenge,
        created: new Date().toISOString(), validTo: req.validTo, issuers: req.issuers, verifier: req.verifier, presentation: p };
      if (r === "seller") { file.origin = req.origin; file.payTo = req.payTo; } else file.account = req.account;
      status("", "Checking the proof with Concordium's testnet verifier\\u2026");
      return getJson("/prove/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role: r, proof: file }) });
    }).then(function (result) {
      (result.checks || []).forEach(addCheck);
      $("json").value = JSON.stringify(file, null, 2); $("json").hidden = false;
      $("download").disabled = false;
      if (result.ok) status("ok", "Proof verified: " + result.facts.join(", ") + (result.validTo ? " (ID document valid until at least " + result.validTo + ")" : "") + ". Download it below.");
      else status("bad", "The proof did not pass: " + result.reason + ". You can still download it to inspect it, but it will be refused.");
    }).catch(function (e) {
      var msg = e && e.message || String(e);
      if (req && facts.indexOf("id-document-valid") >= 0) {
        status("bad", "The wallet could not make the proof: " + msg + ". If you approved the request, the likely reason is the ID-document fact: either your identity has no ID document expiry date (it is optional at the test identity provider) or your document expires before " + req.validTo + ". You can make an adult-only proof instead; then set PROOF_FACTS=adult where it is checked.");
        $("adult").hidden = false;
      } else status("bad", "The wallet could not make the proof: " + msg);
    });
  }
  $("prove").addEventListener("click", prove);
  $("adult").addEventListener("click", function () { facts = "adult"; prove(); });
  $("download").addEventListener("click", function () {
    if (!file) return;
    var blob = new Blob([JSON.stringify(file, null, 2) + "\\n"], { type: "application/json" });
    var a = document.createElement("a"); a.href = URL.createObjectURL(blob);
    a.download = file.type === "${SELLER_PROOF_TYPE}" ? "concordium-proof.json" : "buyer-proof.json";
    document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });
})();
`;
