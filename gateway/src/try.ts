/**
 * GET /try: the public "Try it" page. A judge picks a question and watches a real paid purchase, no terminal needed.
 *
 * A server-side demo buyer runs the SAME buyer code as `npm run demo` (buyer/src/purchase.ts, compiled to
 * buyer/dist/src/try-run.js at build time and run with plain node in a child process): registry search, Agent Card
 * hash against the chain, badge check, payTo = on-chain agentWallet, then x402 against the card's public POST /ask,
 * through the real facilitator, paying from the demo buyer's account. Each step is streamed to the page as
 * server-sent events. When the run ends, the gateway checks that the paid endpoint was its own public /ask and that
 * the audit record the buyer got back exists, was written by POST /ask and names the demo buyer as payer.
 *
 * Safety:
 *   - TRY_BUYER_PRIVATE_KEY + TRY_BUYER_ADDRESS (= DEMO_BUYER_ADDRESS, so its records are public demo data);
 *     unset or mismatched: the page says it is not enabled and runs are refused. The key goes only into the
 *     child's environment, never to argv, logs or the page; anything the child prints is checked for it.
 *   - one run at a time, at most TRY_RUNS_PER_HOUR (default 20) per rolling hour, across everyone;
 *   - below TRY_MIN_BALANCE_CCD (default 5) on the buyer's account, the page shows "demo paused".
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Router, type Request, type Response } from "express";
import type { AuditStore, StoredAudit } from "./audit.js";
import type { Config } from "./config.js";
import { esc, formatAmount, officialSourceUrl } from "./dashboard.js";
import { NAV_CSS, siteNav } from "./layout.js";

export const TRY_QUESTION_MAX = 200;
const TRY_QUESTION_MIN = 3;
const RUN_TIMEOUT_MS = 4 * 60 * 1000;
const HEARTBEAT_MS = 15_000;
const HOUR_MS = 60 * 60 * 1000;
/** The child's heap limit: one run measured well under this (see docs/ARCHITECTURE.md), and it keeps gateway + run under 512 MB. */
export const CHILD_HEAP_MB = 128;

export interface TryConfig {
  /** TRY_BUYER_ADDRESS: the demo buyer's account. */
  buyerAddress: string;
  /** Whether TRY_BUYER_PRIVATE_KEY is set. The key itself is read only when a run starts. */
  keySet: boolean;
  key: () => string;
  runsPerHour: number;
  /** TRY_MIN_BALANCE_CCD in microCCD. */
  minBalance: bigint;
  /** The buyer package (default ../buyer); runs dist/src/try-run.js inside it. */
  buyerDir: string;
  walletProxyUrl: string;
  questionsPath: string;
  /** Settings passed through to the child when set on the gateway (none of them secret). */
  passEnv: Record<string, string>;
}

const PASS_THROUGH = [
  "ENGINE_URL", "FACILITATOR_URL", "WARMUP_SECONDS", "CONCORDIUM_MCP_URL", "CONCORDIUM_MCP_NETWORK", "MAX_PRICE_MICROCCD", "NODE_EXTRA_CA_CERTS",
  "PROOF_FACTS", "SANCTIONED_COUNTRIES", "PRICE_ASSET", "MAX_PRICE", "PLT_DECIMALS", "CONCORDIUM_VERIFIER_URL", "BUYER_PROOF_FILE",
];

export function loadTryConfig(env: NodeJS.ProcessEnv = process.env): TryConfig {
  const perHour = env.TRY_RUNS_PER_HOUR?.trim() || "20";
  if (!/^[1-9]\d*$/.test(perHour)) throw new Error("TRY_RUNS_PER_HOUR must be a positive whole number.");
  const minCcd = env.TRY_MIN_BALANCE_CCD?.trim() || "5";
  if (!/^\d+(\.\d{1,6})?$/.test(minCcd)) throw new Error("TRY_MIN_BALANCE_CCD must be a CCD amount, e.g. 5.");
  const [whole, frac = ""] = minCcd.split(".");
  const passEnv: Record<string, string> = {};
  for (const name of PASS_THROUGH) if (env[name]?.trim()) passEnv[name] = env[name]!.trim();
  return {
    buyerAddress: env.TRY_BUYER_ADDRESS?.trim() || "",
    keySet: Boolean(env.TRY_BUYER_PRIVATE_KEY?.trim()),
    key: () => env.TRY_BUYER_PRIVATE_KEY?.trim() || "",
    runsPerHour: Number(perHour),
    minBalance: BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0")),
    buyerDir: resolve(env.TRY_BUYER_DIR?.trim() || "../buyer"),
    walletProxyUrl: (env.CCD_WALLET_PROXY_URL?.trim() || "https://wallet-proxy.testnet.concordium.com").replace(/\/+$/, ""),
    questionsPath: resolve(env.TRY_QUESTIONS_PATH?.trim() || "../docs/DEMO-QUESTIONS.md"),
    passEnv,
  };
}

export const runnerScript = (t: TryConfig) => resolve(t.buyerDir, "dist/src/try-run.js");

/** Why the page is disabled, or null when it can run. Checks presence only: no value is ever shown. */
export function disabledReason(t: TryConfig | null, config: Config, scriptExists: (p: string) => boolean = existsSync): string | null {
  if (!t || !t.buyerAddress || !t.keySet) return "Try it is not enabled on this deployment (no demo buyer is configured).";
  // The demo buyer pays only this gateway's own registered token: a search by name would pay the newest agent
  // whose URI matches, and anyone with a Concordium identity can register a look-alike with its own badge.
  if (!config.agentTokenAddress) return "Try it is not enabled on this deployment: the seller's token address (AGENT_TOKEN_ADDRESS) is not configured.";
  if (t.buyerAddress !== config.demoBuyerAddress)
    return "Try it is not enabled on this deployment: the demo buyer must be the public demo account (TRY_BUYER_ADDRESS must equal DEMO_BUYER_ADDRESS).";
  if (!scriptExists(runnerScript(t))) return "Try it is not enabled on this deployment: the buyer agent is not built.";
  return null;
}

export interface DemoQuestion {
  question: string;
  expected: string;
  charged: string;
}

/**
 * A question as it is asked: whitespace collapsed, and stray wrapping double quotes or backticks (straight or curly) taken
 * off, so a question copied with its quotes, or a cell written as "…", is the same question.
 */
export function cleanQuestion(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().replace(/^["`\u201c\u201d]+(?=\S)/, "").replace(/(?<=\S)["`\u201c\u201d]+$/, "").trim();
}

/**
 * The questions tables in docs/DEMO-QUESTIONS.md: | # | Question | Expected verdict | Charged | Source |.
 * Every table under that header counts, in file order: the demo's questions first, then any /try-only extras.
 * Other tables in the file (run logs) are ignored.
 */
export function parseDemoQuestions(markdown: string): DemoQuestion[] {
  const out: DemoQuestion[] = [];
  let inTable = false;
  for (const line of markdown.split(/\r?\n/)) {
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (!line.trim().startsWith("|")) {
      inTable = false;
      continue;
    }
    if (/^#$/.test(cells[0]) && /^question$/i.test(cells[1] ?? "") && /^expected verdict$/i.test(cells[2] ?? "")) {
      inTable = true;
      continue;
    }
    if (!inTable || cells.length < 4 || !/^\d+$/.test(cells[0])) continue;
    const expected = /^`([a-z_]+)`$/.exec(cells[2]);
    const question = cleanQuestion(cells[1]);
    if (expected && question) out.push({ question, expected: expected[1], charged: cells[3] });
  }
  return out;
}

export function loadDemoQuestions(path: string): DemoQuestion[] {
  try {
    return parseDemoQuestions(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** One run at a time, at most `perHour` runs started in any rolling hour. */
export class RunGate {
  private starts: number[] = [];
  private running = false;
  constructor(private readonly perHour: number, private readonly now: () => number = Date.now) {}

  private prune() {
    const cutoff = this.now() - HOUR_MS;
    this.starts = this.starts.filter((t) => t > cutoff);
  }

  status() {
    this.prune();
    const left = Math.max(0, this.perHour - this.starts.length);
    const retryAfterSec = left > 0 ? 0 : Math.ceil((this.starts[0] + HOUR_MS - this.now()) / 1000);
    return { busy: this.running, used: this.starts.length, left, retryAfterSec };
  }

  acquire(): { ok: true; release: () => void } | { ok: false; reason: "busy" | "cap"; retryAfterSec: number } {
    const s = this.status();
    if (s.busy) return { ok: false, reason: "busy", retryAfterSec: 30 };
    if (s.left === 0) return { ok: false, reason: "cap", retryAfterSec: s.retryAfterSec };
    this.running = true;
    this.starts.push(this.now());
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.running = false;
      },
    };
  }
}

/** The buyer's balance (microCCD) from the Concordium wallet-proxy, cached for `ttlMs`; null if unreadable. */
export function balanceChecker(url: string, address: string, fetchImpl: typeof fetch = fetch, ttlMs = 60_000) {
  let cached: { at: number; value: bigint | null } | null = null;
  const read = async (): Promise<bigint | null> => {
    if (!address) return null;
    if (cached && Date.now() - cached.at < ttlMs) return cached.value;
    let value: bigint | null = null;
    try {
      const res = await fetchImpl(`${url}/v0/accBalance/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const body = (await res.json()) as { finalizedBalance?: { accountAmount?: string } };
        const amount = body.finalizedBalance?.accountAmount;
        if (typeof amount === "string" && /^\d+$/.test(amount)) value = BigInt(amount);
      }
    } catch {
      value = null;
    }
    cached = { at: Date.now(), value };
    return value;
  };
  read.invalidate = () => void (cached = null);
  return read;
}

/** One event from the demo buyer (see buyer/src/try-run.ts), or one the gateway adds. */
export type RunEvent = { type: string; [key: string]: unknown };

/** Starts the demo buyer for one question; events arrive line by line; resolves with the exit code. */
export type Runner = (question: string, onEvent: (e: RunEvent) => void) => { done: Promise<number | null>; kill: () => void };

/** The real runner: plain node on the compiled buyer, the key only in the child's environment. */
export function childRunner(t: TryConfig, config: Config, baseEnv: NodeJS.ProcessEnv = process.env): Runner {
  return (question, onEvent) => {
    const key = t.key();
    const env: NodeJS.ProcessEnv = {
      PATH: baseEnv.PATH ?? "/usr/bin:/bin",
      ...t.passEnv,
      NETWORK: config.network,
      TRUSTED_REGISTRY: config.trustedRegistry.caip10,
      AGENT_TOKEN_ADDRESS: config.agentTokenAddress, // pinned: the buyer pays this seller or no one
      CCD_SUBMIT: "wallet-proxy", // HTTPS only: no gRPC client in the child
      CCD_WALLET_PROXY_URL: t.walletProxyUrl,
      BUYER_ADDRESS: t.buyerAddress,
      BUYER_PRIVATE_KEY: key,
    };
    const child = spawn(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, runnerScript(t)], {
      cwd: t.buyerDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(question);
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = redact(buffer.slice(0, nl), key);
        buffer = buffer.slice(nl + 1);
        if (!line.trim() || line.length > 64_000) continue;
        try {
          const e = JSON.parse(line);
          if (e && typeof e.type === "string") onEvent(e);
        } catch {
          // not an event line: ignore
        }
      }
      if (buffer.length > 64_000) buffer = "";
    });
    // stderr is drained but never shown or logged: it is not part of the event protocol.
    child.stderr.resume();
    const done = new Promise<number | null>((resolveDone) => {
      child.on("error", () => resolveDone(null));
      child.on("close", (code) => resolveDone(code));
    });
    return { done, kill: () => void child.kill("SIGKILL") };
  };
}

/** Remove the key (any case) from text before it can reach the page. */
export function redact(text: string, key: string): string {
  if (!key || key.length < 8) return text;
  const lower = text.toLowerCase();
  const k = key.toLowerCase();
  if (!lower.includes(k)) return text;
  let out = "";
  let i = 0;
  for (let at = lower.indexOf(k); at >= 0; at = lower.indexOf(k, i)) {
    out += text.slice(i, at) + "[redacted]";
    i = at + k.length;
  }
  return out + text.slice(i);
}

const EVENT_TYPES = new Set([
  "search", "candidate", "wake_missing", "wake_start", "wake_ready", "skip", "trust", "seller_identity", "balance", "question",
  "offer", "vetted", "buyer_proof", "signed", "refused", "http_error", "answer", "audit", "done", "error",
]);

const sameEndpoint = (a: unknown, b: string) => typeof a === "string" && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** What of a child event may reach the page: known types only; links only to CCDExplorer, official sources and our own audit. */
export function pageEvent(e: RunEvent, publicUrl: string): RunEvent | null {
  if (!EVENT_TYPES.has(e.type)) return null;
  if (e.type === "answer") {
    const citations = Array.isArray(e.citations) ? e.citations : [];
    return {
      ...e,
      citations: citations.map((c: any) => ({ title: c?.title ?? c?.filename ?? null, page: c?.page ?? null, quote: c?.quote ?? null, source_url: officialSourceUrl(c?.source_url) })),
      explorerUrl: typeof e.explorerUrl === "string" && e.explorerUrl.startsWith("https://ccdexplorer.io/") ? e.explorerUrl : null,
      auditUrl: typeof e.auditUrl === "string" && e.auditUrl.startsWith(`${publicUrl}/audit/`) ? e.auditUrl : null,
    };
  }
  if (e.type === "audit") return { type: "audit", auditUrl: e.auditUrl, ok: e.ok, problems: e.problems, check: e.check };
  if (e.type === "buyer_proof") // no server paths on the page
    return { ...e, reason: e.attached ? null : "no usable buyer proof for the demo buyer on this server (BUYER_PROOF_FILE)" };
  if (e.type === "seller_identity")
    return { ...e, proofUrl: typeof e.proofUrl === "string" && e.proofUrl.startsWith(`${publicUrl}/`) ? e.proofUrl : null };
  return e;
}

/**
 * After the run: the buyer paid our own public POST /ask, and the record it got back is in our audit store,
 * written by POST /ask (transport http), with the demo buyer as payer and the same transaction (or none).
 */
export async function confirmRun(
  done: RunEvent, deps: { audit: AuditStore; publicUrl: string; buyerAddress: string; waitMs?: number },
): Promise<{ ok: true; row: StoredAudit } | { ok: false; reason: string }> {
  const expected = `${deps.publicUrl}/ask`;
  if (!sameEndpoint(done.endpoint, expected)) return { ok: false, reason: `the buyer paid ${String(done.endpoint)}, not this gateway's public ${expected}` };
  const id = typeof done.auditId === "string" ? done.auditId : null;
  if (!id) return { ok: false, reason: "the gateway returned no audit record" };
  const deadline = Date.now() + (deps.waitMs ?? 5_000);
  let row = await deps.audit.get(id);
  while (!row && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    row = await deps.audit.get(id);
  }
  if (!row) return { ok: false, reason: `audit record ${id} is not in this gateway's log` };
  const r = row.record;
  if (r.request.transport) return { ok: false, reason: `audit record ${id} came from ${r.request.transport}, not POST /ask` };
  if (!sameEndpoint(r.agent.endpoint, expected)) return { ok: false, reason: `audit record ${id} names endpoint ${r.agent.endpoint}` };
  if (r.payment.payer !== deps.buyerAddress) return { ok: false, reason: `audit record ${id} was paid by another account` };
  if ((r.payment.transaction || null) !== ((done.transaction as string | null) || null)) return { ok: false, reason: `audit record ${id} has another transaction` };
  return { ok: true, row };
}

export interface TryDeps {
  config: Config;
  audit: AuditStore;
  /** Null: the page is disabled. */
  tryConfig: TryConfig | null;
  runner?: Runner;
  balance?: (() => Promise<bigint | null>) & { invalidate?: () => void };
  now?: () => number;
  scriptExists?: (path: string) => boolean;
  questions?: DemoQuestion[];
  /** How long to wait for the audit record after a run (tests shorten it). */
  confirmWaitMs?: number;
}

export function tryRouter(deps: TryDeps) {
  const { config, audit, tryConfig: t } = deps;
  const reason = disabledReason(t, config, deps.scriptExists);
  const gate = new RunGate(t?.runsPerHour ?? 20, deps.now);
  const runner = reason ? null : deps.runner ?? childRunner(t!, config);
  const balance = deps.balance ?? balanceChecker(t?.walletProxyUrl ?? "", t?.buyerAddress ?? "");
  const questions = deps.questions ?? (t ? loadDemoQuestions(t.questionsPath) : []);
  if (reason) console.warn(`[try] ${reason}`);

  async function state(): Promise<{ state: "disabled" | "paused" | "ready"; message: string; balance: bigint | null }> {
    if (reason) return { state: "disabled", message: reason, balance: null };
    const b = await balance();
    if (b !== null && b < t!.minBalance)
      return { state: "paused", message: `Demo paused: the demo buyer's balance is below ${formatAmount(t!.minBalance.toString(), "CCD")}. Please check back later.`, balance: b };
    return { state: "ready", message: "", balance: b };
  }

  const router = Router();

  router.get("/try", async (_req, res) => {
    const s = await state();
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(renderTryPage({ config, state: s.state, message: s.message, balance: s.balance, buyer: t?.buyerAddress ?? "", gate: gate.status(), perHour: t?.runsPerHour ?? 20, questions }));
  });

  router.get("/try.js", (_req, res) => {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(TRY_JS);
  });

  router.post("/try/run", async (req: Request, res: Response) => {
    if (!req.is("application/json")) return void res.status(415).json({ error: "Send the question as JSON: {\"question\": \"...\"}." });
    const raw = (req.body ?? {}).question;
    const question = typeof raw === "string" ? cleanQuestion(raw) : "";
    if (question.length < TRY_QUESTION_MIN || question.length > TRY_QUESTION_MAX)
      return void res.status(400).json({ error: `The question must be ${TRY_QUESTION_MIN} to ${TRY_QUESTION_MAX} characters.` });
    const s = await state();
    if (s.state !== "ready") return void res.status(503).json({ error: s.message, state: s.state });
    const slot = gate.acquire();
    if (!slot.ok) {
      res.setHeader("Retry-After", String(slot.retryAfterSec));
      return slot.reason === "busy"
        ? void res.status(409).json({ error: "Another visitor's run is in progress. Please try again in a minute." })
        : void res.status(429).json({ error: `The demo is limited to ${t!.runsPerHour} runs an hour. Please try again in ${Math.ceil(slot.retryAfterSec / 60)} min.` });
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();
    const send = (e: RunEvent) => {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    const heartbeat = setInterval(() => !res.writableEnded && !res.destroyed && res.write(": keep-alive\n\n"), HEARTBEAT_MS);
    heartbeat.unref();

    let doneEvent: RunEvent | null = null;
    let failed = false;
    try {
      send({ type: "start", question, buyer: t!.buyerAddress, runs_left: gate.status().left });
      // The run keeps going if the visitor closes the page: a payment may be in flight.
      const run = runner!(question, (e) => {
        const shown = pageEvent(e, config.publicUrl);
        if (!shown) return;
        if (shown.type === "done") doneEvent = shown;
        else {
          if (shown.type === "error") failed = true;
          send(shown);
        }
      });
      const timer = setTimeout(run.kill, RUN_TIMEOUT_MS);
      timer.unref();
      const code = await run.done;
      clearTimeout(timer);
      if (!doneEvent) {
        if (!failed) send({ type: "error", message: code === null ? "The demo buyer could not be started." : "The demo buyer stopped before finishing (timed out or crashed)." });
      } else {
        const result = await confirmRun(doneEvent, { audit, publicUrl: config.publicUrl, buyerAddress: t!.buyerAddress, waitMs: deps.confirmWaitMs });
        if (result.ok) {
          const pub = result.row.record;
          send({
            type: "confirmed", endpoint: `${config.publicUrl}/ask`, seq: result.row.seq, audit_url: `${config.publicUrl}/audit/${result.row.id}`,
            settlement_status: pub.payment.settlement_status, transaction: pub.payment.transaction, verdict: pub.result.status,
          });
        } else send({ type: "error", message: `Run not confirmed: ${result.reason}.` });
      }
    } catch (error) {
      send({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      clearInterval(heartbeat);
      slot.release();
      balance.invalidate?.();
      send({ type: "end" });
      if (!res.writableEnded) res.end();
    }
  });

  return router;
}

interface PageData {
  config: Config;
  state: "disabled" | "paused" | "ready";
  message: string;
  balance: bigint | null;
  buyer: string;
  gate: { busy: boolean; left: number };
  perHour: number;
  questions: DemoQuestion[];
}

export function renderTryPage(d: PageData): string {
  const u = d.config.publicUrl;
  const ready = d.state === "ready";
  const price = formatAmount(d.config.priceAmount, d.config.priceAsset);
  const buttons = d.questions
    .map((q) => {
      const outcome = q.expected === "answered" ? `expected: verified, ${q.charged}` : `expected: ${q.expected.replace("_", " ")}, ${q.charged}`;
      return `<button type="button" class="q" data-q="${esc(q.question)}"${ready ? "" : " disabled"}>${esc(q.question)}<span class="muted">${esc(outcome)}</span></button>`;
    })
    .join("\n");
  const notice = ready
    ? `<p class="status ok">Ready. ${d.gate.left} of ${d.perHour} runs left this hour${d.balance !== null ? `; demo buyer balance ${esc(formatAmount(d.balance.toString(), "CCD"))}` : ""}.</p>`
    : `<p class="status ${d.state === "paused" ? "warn" : "off"}" id="notice">${esc(d.message)}</p>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Try VerifiedAnswers: a real paid purchase on Concordium testnet</title>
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
.status.ok { border-color: var(--ok); } .status.warn { border-color: var(--warn); color: var(--warn); } .status.off { color: var(--muted); }
.qs { display: grid; gap: 8px; }
button { font: inherit; color: inherit; cursor: pointer; }
button.q { text-align: left; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; min-height: 44px; }
button.q span { display: block; font-size: .85em; }
button:disabled { cursor: not-allowed; opacity: .55; }
form { margin-top: 12px; display: grid; gap: 8px; }
textarea { font: inherit; width: 100%; min-height: 64px; padding: 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: var(--fg); }
.row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
button.go { background: var(--link); color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; min-height: 44px; font-weight: 600; }
ol#steps { padding-left: 0; list-style: none; margin: 0; }
ol#steps li { padding: 6px 0 6px 28px; border-bottom: 1px solid var(--line); position: relative; overflow-wrap: anywhere; }
ol#steps li::before { content: attr(data-mark); position: absolute; left: 4px; font-weight: 700; }
li.ok::before { color: var(--ok); } li.bad::before { color: var(--bad); } li.info::before { color: var(--muted); }
li.bad { color: var(--bad); }
.answer { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-top: 12px; }
.answer blockquote { margin: 6px 0; padding-left: 10px; border-left: 3px solid var(--line); color: var(--muted); }
.big { font-size: 1.1rem; font-weight: 600; }
footer { margin: 24px 0 8px; font-size: .85em; }
${NAV_CSS}</style>
</head>
<body>
<main>
${siteNav(u, "try")}
<h1>Try VerifiedAnswers</h1>
<p class="muted">Watch a real paid purchase on Concordium testnet. A demo buyer agent on this server finds the seller in the
Concordium Agent Registry, checks its Agent Card and badge, and pays ${esc(price)} over x402 for the answer, but only if every
quote and figure is verified against the source. Withheld or not-found answers are free: the signed payment is never submitted.</p>
${notice}

<h2>Pick a question</h2>
<div class="qs">
${buttons || `<p class="muted">The demo questions are not available; ask your own below.</p>`}
</div>
<form id="ask" autocomplete="off">
<label for="question">Or ask your own (public US financial reports: FDIC 2024, SEC FY2025, Treasury FY2025)</label>
<textarea id="question" name="question" maxlength="${TRY_QUESTION_MAX}" required${ready ? "" : " disabled"}></textarea>
<div class="row"><span class="muted" id="count">0 / ${TRY_QUESTION_MAX}</span><button class="go" type="submit"${ready ? "" : " disabled"}>Ask and pay</button></div>
</form>
<p class="muted" style="font-size:.85em">Questions and answers asked here are paid by the public demo account <span class="mono">${esc(d.buyer || "–")}</span>,
so they appear in full on the <a href="${esc(`${u}/dashboard`)}">dashboard</a> and in the audit log as public demo data. Do not type anything private.
One run at a time, at most ${d.perHour} an hour. A cold start can take about a minute.</p>

<h2>Live steps</h2>
<ol id="steps"><li class="info" data-mark="·">Nothing yet: pick a question.</li></ol>
<div id="result"></div>

<footer class="muted">Same buyer code as <span class="mono">npm run demo</span> (buyer/src/purchase.ts), calling this gateway's public
<span class="mono">POST ${esc(`${u}/ask`)}</span> through the real facilitator.
<a href="${esc(`${u}/dashboard`)}">Dashboard</a> · <a href="${esc(`${u}/.well-known/agent-card.json`)}">Agent Card</a> ·
<a href="${esc(`${u}/audit/head`)}">Audit head</a></footer>
</main>
<script src="/try.js" defer></script>
</body>
</html>
`;
}

/** The page's script: posts the question and reads the server-sent events with fetch (no EventSource: it would reconnect and could start a second paid run). */
export const TRY_JS = `"use strict";
(function () {
  var form = document.getElementById("ask"), box = document.getElementById("question"), count = document.getElementById("count");
  var steps = document.getElementById("steps"), result = document.getElementById("result");
  var controls = Array.prototype.slice.call(document.querySelectorAll("button, textarea"));
  var MAX = ${TRY_QUESTION_MAX};
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function link(href, text) { if (typeof href !== "string" || href.indexOf("https://") !== 0 && href.indexOf(location.origin + "/") !== 0) return document.createTextNode(text); var a = el("a", "", text); a.href = href; a.rel = "noopener"; a.target = "_blank"; return a; }
  function add(kind, parts) {
    var li = el("li", kind); li.setAttribute("data-mark", kind === "ok" ? "\\u2713" : kind === "bad" ? "\\u2717" : "\\u00b7");
    (Array.isArray(parts) ? parts : [parts]).forEach(function (p) { li.appendChild(typeof p === "string" ? document.createTextNode(p) : p); });
    steps.appendChild(li); li.scrollIntoView({ block: "nearest" });
  }
  var asset = "CCD"; // the demo buyer's asset, from its balance event (CCD, or a 6-decimal stablecoin)
  function ccd(micro, a) { if (micro == null) return "?"; var s = String(micro).padStart(7, "0"); var w = s.slice(0, -6), f = s.slice(-6).replace(/0+$/, ""); return w + (f ? "." + f : "") + " " + (a || asset); }
  function short(h) { return h ? String(h).slice(0, 16) + "\\u2026" : "-"; }
  function plural(n, w) { return n + " " + w + (n === 1 ? "" : "s"); }
  function busy(on) { controls.forEach(function (c) { c.disabled = on; }); }
  var endpoint = "the agent's x402 endpoint";
  function check(e, name) { return (e.checks || []).filter(function (c) { return c.name.indexOf(name) >= 0; })[0]; }

  function render(e) {
    switch (e.type) {
      case "start": return add("info", "Run started. Demo buyer " + e.buyer + ". Question: \\u201c" + e.question + "\\u201d");
      case "search": return add("info", "Registry search \\u201c" + e.query + "\\u201d on testnet: " + plural(e.matches, "active agent"));
      case "candidate": return add("info", "Candidate agent " + e.agentId + " at " + e.agentUri);
      case "wake_start": return add("info", "Waking " + e.services.join(", ") + " (free services sleep; up to " + e.seconds + " s)");
      case "wake_ready": return add("ok", e.service + " awake after " + e.seconds + " s");
      case "wake_missing": return add("info", "Cannot derive " + e.missing.join(" and ") + " from " + e.url);
      case "skip": return add("info", "Agent " + e.agentId + (e.reason === "wake" ? ": services did not wake" : ": failed the trust checks") + "; trying the next one");
      case "trust": {
        var hash = check(e, "card SHA-256"), wallet = check(e, "payment wallet");
        if (e.endpoint) endpoint = e.endpoint;
        add(e.ok ? "ok" : "bad", ["Found agent " + e.agentId + " in the Concordium Agent Registry (token ", el("span", "mono", e.tokenAddress), ")"]);
        add(hash && hash.ok ? "ok" : "bad", ["Agent Card hash matches the chain: served ", el("span", "mono", short(e.cardSha256)), " = on chain ", el("span", "mono", short(e.onChainHash))]);
        add(e.badgeValid ? "ok" : "bad", [e.badgeValid ? "Verified by Concordium badge valid (" : "Badge NOT valid (", link(e.badgeUrl, "public check"), ")"]);
        add(wallet && wallet.ok ? "ok" : "bad", ["On-chain agentWallet ", el("span", "mono", e.agentWallet || "none")]);
        if (!e.ok) add("bad", "Not trusted: " + e.checks.filter(function (c) { return !c.ok; }).map(function (c) { return c.name; }).join("; "));
        return;
      }
      case "seller_identity": {
        var zk = check(e, "zero-knowledge");
        if (!e.ok) return add("bad", ["Seller identity NOT proven: " + e.reason + " (", e.proofUrl ? link(e.proofUrl, "proof") : "no proof", "). Refusing to pay."]);
        add("ok", ["Seller identity proven in zero knowledge (Concordium Web3 ID): " + e.facts.join(", ") + (e.validTo ? "; ID document valid until at least " + e.validTo : "") + "; nothing revealed (", link(e.proofUrl, "proof"), ")"]);
        add("ok", [zk ? zk.detail : "Checked by Concordium's testnet verifier", "; credential belongs to payTo ", el("span", "mono", e.payTo)]);
        return;
      }
      case "balance": if (e.asset) asset = e.asset; return add("info", "Demo buyer balance: " + ccd(e.microccd));
      case "question": return add("info", ["POST ", el("span", "mono", endpoint), " from the Agent Card, without payment first\\u2026"]);
      case "offer": return add("ok", ["HTTP 402 Payment Required from ", el("span", "mono", e.endpoint), ": " + e.price + " to ", el("span", "mono", e.payTo)]);
      case "vetted": return add("ok", ["payTo = on-chain agentWallet ", el("span", "mono", e.agentWallet), "; within budget, testnet, " + (e.asset || "CCD")]);
      case "buyer_proof":
        if (!e.attached) return add("bad", "The seller requires a buyer identity proof (" + (e.facts || []).join(", ") + "), and the demo buyer has none: " + e.reason);
        return add("ok", ["The seller requires a buyer identity proof (" + (e.facts || []).join(", ") + "): the demo buyer attaches its zero-knowledge proof, bound to ", el("span", "mono", e.account), "; nothing revealed"]);
      case "signed": return add("ok", "Payment signed by the demo buyer (a sponsored transfer, submitted by the facilitator only if the answer is verified)");
      case "refused": return add("bad", "Refused before signing: " + e.reason);
      case "http_error": return add("bad", "HTTP " + e.status + ": " + e.error);
      case "answer": return answer(e);
      case "audit": return add(e.ok ? "ok" : "bad", ["Audit record #" + e.check.seq + " opened with the buyer's receipt: hash " + (e.check.intact ? "\\u2713" : "\\u2717") + (e.check.committed == null ? "" : ", commitment " + (e.check.committed ? "\\u2713" : "\\u2717")) + " (", link(e.auditUrl, "record"), ")"]);
      case "confirmed": return add("ok", ["Gateway confirmed: this run went through its public POST /ask and the facilitator; audit record ", link(e.audit_url, "#" + e.seq), " (" + e.settlement_status + ")"]);
      case "error": return add("bad", e.message);
      case "end": return;
    }
  }

  function answer(e) {
    var v = e.verification;
    if (v) add(v.citations_verified === v.citations_checked && v.figures_verified === v.figures_checked && v.citations_checked > 0 ? "ok" : "bad",
      "Verifier " + (v.verifier_version || "") + ": " + v.citations_verified + " of " + plural(v.citations_checked, "citation") + " and " + v.figures_verified + " of " + plural(v.figures_checked, "figure") + " checked against the source");
    else add("info", "Verifier: nothing to check (" + e.status + ")");
    if (e.transaction) add("ok", ["Charged " + ccd(e.charge && e.charge.amount, e.charge && e.charge.asset) + ": ", link(e.explorerUrl, "settlement on CCDExplorer"), " ", el("span", "mono", short(e.transaction))]);
    else add("ok", "Free: " + (e.status === "unverified" ? "answer withheld, " : e.status === "not_found" ? "not in the documents, " : "") + "the signed transfer was never submitted");
    if (e.balanceBefore != null && e.balanceAfter != null) add("info", "Buyer balance " + ccd(e.balanceBefore) + " \\u2192 " + ccd(e.balanceAfter) + (e.transaction && e.balanceBefore === e.balanceAfter ? " (the finalized balance can lag the settlement by a few seconds)" : ""));

    var box = el("div", "answer");
    box.appendChild(el("div", "muted", e.status === "answered" ? "Verified answer" : e.status === "unverified" ? "Answer withheld (not verified)" : "Answer"));
    box.appendChild(el("p", "big", e.answer || e.reason || "(none)"));
    (e.citations || []).forEach(function (c) {
      var p = el("p", ""); p.appendChild(document.createTextNode((c.title || "Source") + ", p. " + c.page + " "));
      if (c.source_url) p.appendChild(link(c.source_url, "official source"));
      box.appendChild(p); box.appendChild(el("blockquote", "", "\\u201c" + c.quote + "\\u201d"));
    });
    if (!e.billable && !(e.citations || []).length && e.citationsCount > 0)
      box.appendChild(el("p", "muted", e.citationsCount + (e.citationsCount === 1 ? " citation was" : " citations were") + " checked. A free answer returns no quotes: they would hand out the figure for free."));
    var foot = el("p", "muted"); foot.appendChild(document.createTextNode(e.billingReason + " "));
    if (e.auditUrl) foot.appendChild(link(e.auditUrl, "Audit record"));
    box.appendChild(foot);
    result.textContent = ""; result.appendChild(box);
  }

  function run(question) {
    steps.textContent = ""; result.textContent = ""; busy(true);
    fetch("/try/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: question }) })
      .then(function (res) {
        if (!res.ok || !res.body) return res.json().catch(function () { return {}; }).then(function (b) { add("bad", b.error || "HTTP " + res.status); });
        var reader = res.body.getReader(), dec = new TextDecoder(), buf = "";
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += dec.decode(r.value, { stream: true });
            var i;
            while ((i = buf.indexOf("\\n\\n")) >= 0) {
              var chunk = buf.slice(0, i); buf = buf.slice(i + 2);
              chunk.split("\\n").forEach(function (line) { if (line.indexOf("data: ") === 0) { try { render(JSON.parse(line.slice(6))); } catch (err) {} } });
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) { add("bad", "Connection lost: " + err.message + ". The run may still finish; see the dashboard."); })
      .then(function () { busy(false); });
  }

  if (!form) return;
  box.addEventListener("input", function () { count.textContent = box.value.length + " / " + MAX; });
  form.addEventListener("submit", function (ev) { ev.preventDefault(); var q = box.value.trim(); if (q.length >= 3) run(q.slice(0, MAX)); });
  Array.prototype.forEach.call(document.querySelectorAll("button.q"), function (b) {
    b.addEventListener("click", function () { box.value = b.getAttribute("data-q"); count.textContent = box.value.length + " / " + MAX; run(box.value); });
  });
})();
`;
