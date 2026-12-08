/**
 * GET /try, the public "Try it" page: disabled state, the run cap (20 an hour, one at a time), "demo paused",
 * the key never reaching the page or argv, and, end to end, a run of the REAL compiled demo buyer
 * (buyer/dist/src/try-run.js) that goes through this gateway's public POST /ask and the facilitator.
 * Build the buyer first: npm ci --prefix ../buyer && npm run build --prefix ../buyer.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { createApp } from "../src/app.js";
import { MemoryAuditStore, verifyChain } from "../src/audit.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";
import { cleanQuestion, loadDemoQuestions, loadTryConfig, parseDemoQuestions, redact, RunGate, type Runner, runnerScript, type TryConfig } from "../src/try.js";
import { DEMO_QUESTIONS } from "../../buyer/src/questions.js";
import { ACCOUNT, fakeVerifier, sellerProof } from "./fixtures/identity/synthetic.js";

const NETWORK = CONCORDIUM_TESTNET_CAIP2;
const SELLER = ACCOUNT; // the account the fixture identity credential opened (its seller proof belongs to it)
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const BUYER_DIR = resolve(__dirname, "../../buyer");
const DOC = resolve(__dirname, "../../docs/DEMO-QUESTIONS.md");
/** On /try only: npm run demo and buyer/src/questions.ts keep the five. */
const TRY_EXTRA = "What was the Deposit Insurance Fund's net income for 2024?";
/** A throwaway key made for this test run only: not an account anyone holds. */
const KEY = randomBytes(32).toString("hex");

const servers: Server[] = [];
afterAll(() => Promise.all(servers.map((s) => new Promise<void>((r) => (s.close(() => r()), s.closeAllConnections())))));

async function listen(handler: (req: IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

function baseConfig(publicUrl: string, over: Partial<Config> = {}): Config {
  return {
    port: 0, publicUrl, engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test", facilitatorToken: "",
    network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120, engineTimeoutMs: 90_000,
    facilitatorTimeoutMs: 90_000, databaseUrl: "", agentCardPath: "", agentTokenAddress: "ccd:test/cis-2:abc", agentId: "1843",
    badgeCheckUrl: "https://badge.test", demoBuyerAddress: BUYER, adminToken: "", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
    demoFaultInjection: false, ...over,
  };
}

const tryEnv = (over: Record<string, string> = {}) =>
  loadTryConfig({ TRY_BUYER_ADDRESS: BUYER, TRY_BUYER_PRIVATE_KEY: KEY, TRY_BUYER_DIR: BUYER_DIR, TRY_QUESTIONS_PATH: DOC, ...over });

class FakeFacilitator implements FacilitatorClient {
  verified: PaymentRequirements[] = [];
  settled: PaymentRequirements[] = [];
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "ccd:*": [FEE_PAYER] } };
  }
  async verify(_p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(r);
    return { isValid: true, payer: BUYER };
  }
  async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
    this.settled.push(r);
    return { success: true, transaction: `${"ab".repeat(31)}${String(this.settled.length).padStart(2, "0")}`, network: NETWORK, payer: BUYER };
  }
}

/** A gateway app on its own port, with the "Try it" page wired as given. */
async function gateway(
  tryIt: Parameters<typeof createApp>[0]["tryIt"], over: Partial<Config> = {},
  extra: { engineFetch?: typeof fetch; agentCard?: (base: string) => Buffer; sellerProof?: (base: string) => Buffer } = {},
) {
  const facilitator = new FakeFacilitator();
  const audit = new MemoryAuditStore();
  let app: ReturnType<typeof createApp>;
  const base = await listen((req, res) => app(req as any, res as any));
  app = createApp({ config: baseConfig(base, over), facilitator, audit, engineFetch: extra.engineFetch, agentCard: extra.agentCard?.(base) ?? null, sellerProof: extra.sellerProof?.(base) ?? null, tryIt });
  return { base, facilitator, audit };
}

/** POST /try/run and read the whole event stream. */
async function run(base: string, question: string): Promise<{ status: number; events: any[]; body: any }> {
  const res = await fetch(`${base}/try/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
  const text = await res.text();
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return { status: res.status, events: [], body: JSON.parse(text || "{}") };
  const events = text.split("\n\n").flatMap((c) => c.split("\n")).filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  return { status: res.status, events, body: null };
}

const quickRunner: Runner = (_q, onEvent) => {
  onEvent({ type: "error", message: "stub run" });
  return { done: Promise.resolve(1), kill: () => undefined };
};
const rich = async () => 100_000_000n; // 100 CCD

describe("Try it: disabled state", () => {
  it("is off with a friendly message when TRY_BUYER_* are unset, and refuses runs", async () => {
    const { base } = await gateway(undefined);
    const page = await (await fetch(`${base}/try`)).text();
    expect(page).toContain("Try it is not enabled on this deployment");
    expect(page).toMatch(/<button class="go" type="submit" disabled>/);
    const r = await run(base, "What was the budget deficit?");
    expect(r.status).toBe(503);
    expect(r.body.error).toContain("not enabled");
  });

  it("is off when only one of the two is set, when the buyer is not the public demo account, or when the buyer is not built", async () => {
    for (const [tryConfig, over, built] of [
      [loadTryConfig({ TRY_BUYER_ADDRESS: BUYER }), {}, true],
      [loadTryConfig({ TRY_BUYER_PRIVATE_KEY: KEY }), {}, true],
      [tryEnv(), { demoBuyerAddress: SELLER }, true],
      [tryEnv(), {}, false],
      [tryEnv(), { agentTokenAddress: "" }, true],
    ] as Array<[TryConfig, Partial<Config>, boolean]>) {
      const { base } = await gateway({ tryConfig, runner: quickRunner, balance: rich, scriptExists: () => built }, over);
      expect(await (await fetch(`${base}/try`)).text()).toContain("not enabled on this deployment");
      expect((await run(base, "What was the budget deficit?")).status).toBe(503);
    }
  });

  it("shows \"demo paused\" when the demo buyer has less than 5 CCD", async () => {
    const { base } = await gateway({ tryConfig: tryEnv(), runner: quickRunner, balance: async () => 4_999_999n, scriptExists: () => true });
    expect(await (await fetch(`${base}/try`)).text()).toContain("Demo paused");
    const r = await run(base, "What was the budget deficit?");
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ state: "paused" });
  });

  it("checks the question: 3 to 200 characters, sent as JSON", async () => {
    const { base } = await gateway({ tryConfig: tryEnv(), runner: quickRunner, balance: rich, scriptExists: () => true });
    expect((await run(base, "x".repeat(201))).status).toBe(400);
    expect((await run(base, "  ")).status).toBe(400);
    const form = await fetch(`${base}/try/run`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "question=hello+there" });
    expect(form.status).toBe(415);
  });
});

describe("Try it: run cap", () => {
  it("allows 20 runs an hour across everyone, then 429 until the oldest is an hour old", async () => {
    let now = 1_000_000;
    const { base } = await gateway({ tryConfig: tryEnv(), runner: quickRunner, balance: rich, scriptExists: () => true, now: () => now });
    for (let i = 0; i < 20; i++) {
      expect((await run(base, `What was the budget deficit? ${i}`)).status).toBe(200);
      now += 60_000;
    }
    const over = await run(base, "What was the budget deficit?");
    expect(over.status).toBe(429);
    expect(over.body.error).toContain("20 runs an hour");
    expect(await (await fetch(`${base}/try`)).text()).toContain("0 of 20 runs left");
    now = 1_000_000 + 60 * 60_000 + 1; // the first run is now more than an hour old
    expect((await run(base, "What was the budget deficit?")).status).toBe(200);
  });

  it("runs one at a time: a second visitor gets 409 while a run is in progress", async () => {
    let finish!: () => void;
    let calls = 0;
    const slow: Runner = (q, onEvent) =>
      ++calls === 1 ? { done: new Promise<number>((r) => (finish = () => r(1))), kill: () => undefined } : quickRunner(q, onEvent);
    const { base } = await gateway({ tryConfig: tryEnv(), runner: slow, balance: rich, scriptExists: () => true });
    const first = run(base, "What was the budget deficit?");
    await new Promise((r) => setTimeout(r, 100));
    const second = await run(base, "What were the gross costs?");
    expect(second.status).toBe(409);
    finish();
    expect((await first).status).toBe(200);
    expect((await run(base, "What were the gross costs?")).status).toBe(200);
  });

  it("counts starts in a rolling hour", () => {
    let now = 0;
    const gate = new RunGate(2, () => now);
    const a = gate.acquire();
    expect(a.ok).toBe(true);
    expect(gate.acquire()).toMatchObject({ ok: false, reason: "busy" });
    if (a.ok) a.release();
    const b = gate.acquire();
    if (b.ok) b.release();
    expect(gate.acquire()).toMatchObject({ ok: false, reason: "cap", retryAfterSec: 3600 });
    now = 3_600_001;
    expect(gate.acquire().ok).toBe(true);
  });
});

describe("Try it: the key stays out of reach", () => {
  it("passes the key to the child only in its environment, never on its command line, and redacts it from anything shown", async () => {
    // A stand-in buyer that tries to leak the key and its argv to the page.
    const dir = mkdtempSync(join(tmpdir(), "try-leak-"));
    mkdirSync(join(dir, "dist/src"), { recursive: true });
    writeFileSync(join(dir, "dist/src/try-run.js"),
      `process.stdout.write(JSON.stringify({ type: "error", message: "key=" + process.env.BUYER_PRIVATE_KEY + " KEY=" + process.env.BUYER_PRIVATE_KEY.toUpperCase() + " argv=" + process.argv.slice(1).join(" ") + " addr=" + process.env.BUYER_ADDRESS + " pinned=" + process.env.AGENT_TOKEN_ADDRESS + " secretEnv=" + Object.keys(process.env).filter(k => k.startsWith("TRY_")).join(",") }) + "\\n");`);
    const { base } = await gateway({ tryConfig: tryEnv({ TRY_BUYER_DIR: dir }), balance: rich });
    const r = await run(base, "What was the budget deficit?");
    const shown = JSON.stringify(r.events);
    expect(shown).not.toContain(KEY);
    expect(shown.toLowerCase()).not.toContain(KEY.toLowerCase());
    expect(shown).toContain("key=[redacted] KEY=[redacted]");
    expect(shown).toContain(`addr=${BUYER}`);
    expect(shown).toContain("pinned=ccd:test/cis-2:abc"); // the demo buyer pays only this gateway's own token
    expect(shown).toContain("secretEnv="); // no TRY_* variables reach the child
    expect(shown).not.toMatch(/secretEnv=TRY_/);
    expect(shown).toMatch(/argv=\S*try-run\.js addr/); // the script, and nothing else, on the command line
  });

  it("redacts any case of the key", () => {
    expect(redact(`a ${KEY} b ${KEY.toUpperCase()}`, KEY)).toBe("a [redacted] b [redacted]");
  });
});

describe("Try it: the demo questions", () => {
  it("come from docs/DEMO-QUESTIONS.md: the demo's five (four charged, one free), then the /try-only Deposit Insurance Fund question", () => {
    const qs = loadDemoQuestions(DOC);
    expect(qs).toHaveLength(6);
    expect(qs[0].question).toBe("What was the U.S. government's budget deficit for fiscal year 2025?");
    expect(qs.map((q) => q.expected)).toEqual(["answered", "answered", "answered", "answered", "not_found", "answered"]);
    expect(qs[5]).toEqual({ question: TRY_EXTRA, expected: "answered", charged: "0.05 CCD" });
    expect(parseDemoQuestions("| # | Question |\n| --- | --- |")).toEqual([]);
    // A run log elsewhere in the file has rows of the same shape; only the questions table counts.
    const withLog = "| # | Question | Expected verdict | Charged | Source |\n| --- | --- | --- | --- | --- |\n" +
      "| 1 | What was net income? | `answered` | 0.05 CCD | p.3 |\n\n### 1. Net income\n\n| Run | Audit | Verdict | Settlement |\n" +
      "| --- | --- | --- | --- |\n| 1 | [#52](https://x/audit/1) | `answered` | [tx](https://x) |";
    expect(parseDemoQuestions(withLog).map((q) => q.question)).toEqual(["What was net income?"]);
    // A second questions table (the /try-only extras) counts too, after the first one.
    const extra = withLog + "\n\n## Extra\n\n| # | Question | Expected verdict | Charged | Source |\n| --- | --- | --- | --- | --- |\n" +
      "| 2 | What was the deficit? | `answered` | 0.05 CCD | p.9 |\n";
    expect(parseDemoQuestions(extra).map((q) => q.question)).toEqual(["What was net income?", "What was the deficit?"]);
  });

  it("are buttons on the page, which links back to the dashboard", async () => {
    const { base } = await gateway({ tryConfig: tryEnv(), runner: quickRunner, balance: rich, scriptExists: () => true });
    const page = await (await fetch(`${base}/try`)).text();
    expect(page.match(/<button type="button" class="q"/g)).toHaveLength(6);
    expect(page).toContain(`data-q="What was Apple&#39;s total revenue in fiscal year 2025?"`);
    expect(page).toContain('maxlength="200"');
    expect(page).toContain(`href="${base}/dashboard"`);
    expect(page).toContain('<script src="/try.js" defer></script>');
  });

  it("are the buyer's demo list exactly, then the /try-only extra, as parsed and as every button sends them", async () => {
    expect(loadDemoQuestions(DOC).map((q) => q.question)).toEqual([...DEMO_QUESTIONS, TRY_EXTRA]);
    const { base } = await gateway({ tryConfig: tryEnv(), runner: quickRunner, balance: rich, scriptExists: () => true });
    const page = await (await fetch(`${base}/try`)).text();
    const unescape = (v: string) => v.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const sent = [...page.matchAll(/<button type="button" class="q" data-q="([^"]*)"/g)].map((m) => unescape(m[1]));
    expect(sent).toEqual([...DEMO_QUESTIONS, TRY_EXTRA]);
    for (const q of sent) expect(q).not.toMatch(/["\u201c\u201d`]/);
  });

  it("parse a table whose question cell carries stray quotes to the plain question", () => {
    const table = [
      "| # | Question | Expected verdict | Charged | Source |",
      "| --- | --- | --- | --- | --- |",
      `| 5 | What was Apple's total revenue in fiscal year 2025?" | \`not_found\` | free | not in the documents |`,
      `| 6 | \u201cWhat was Apple's total revenue in fiscal year 2025?\u201d | \`not_found\` | free | x |`,
    ].join("\n");
    expect(parseDemoQuestions(table).map((q) => q.question)).toEqual([
      "What was Apple's total revenue in fiscal year 2025?",
      "What was Apple's total revenue in fiscal year 2025?",
    ]);
    expect(cleanQuestion("  What were  investors' gains?  ")).toBe("What were investors' gains?");
  });

  it("reach the buyer without a stray quote, even when one is pasted", async () => {
    const seen: string[] = [];
    const recording: Runner = (q, onEvent) => (seen.push(q), quickRunner(q, onEvent));
    const { base } = await gateway({ tryConfig: tryEnv(), runner: recording, balance: rich, scriptExists: () => true });
    const { events } = await run(base, `What was Apple's total revenue in fiscal year 2025?"`);
    expect(seen).toEqual(["What was Apple's total revenue in fiscal year 2025?"]);
    expect(events.find((e) => e.type === "start")?.question).toBe("What was Apple's total revenue in fiscal year 2025?");
  });

  it("is linked from the dashboard and the service index", async () => {
    const { base } = await gateway(undefined);
    expect(await (await fetch(`${base}/dashboard`)).text()).toContain(`href="${base}/try"`);
    expect((await (await fetch(base)).json()).try_it).toBe(`${base}/try`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// End to end: the real compiled buyer, through this gateway's public POST /ask.
// ---------------------------------------------------------------------------------------------------------------

const TOKEN = "TestTok1843";
const TRUSTED = DEFAULT_TRUSTED_REGISTRY;
const verifiedAnswer = {
  status: "answered", answer: "For fiscal year 2025, the budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion.",
  citations: [{
    chunk_id: 7, document_id: 3, filename: "treasury.pdf", page: 9, title: "Treasury FY2025 Financial Report", document_sha256: "cd".repeat(32),
    quote: "The budget deficit decreased by $41.4 billion (2.3 percent) to $1.8 trillion",
    source_url: "https://fiscal.treasury.gov/files/reports-statements/financial-report/2025/frusg-2025.pdf#page=9",
  }],
  rejected_citations: [], model: "m", verifier_version: "quote-and-figure/2",
  verification: { verifier_version: "quote-and-figure/2", citations_checked: 1, citations_verified: 1, figures_checked: 3, figures_verified: 3 },
};
const notFound = { status: "not_found", answer: "Not found in these documents.", citations: [], model: "m" };
const engineFetch = (async (_url: string, init: RequestInit) => {
  const { question } = JSON.parse(String(init.body));
  const body = question.includes("Apple") ? notFound : verifiedAnswer;
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const cardFor = (base: string) =>
  Buffer.from(`${JSON.stringify({
    name: "VerifiedAnswers", x402Support: true, services: [{ name: "x402", endpoint: `${base}/ask` }],
    capabilities: { extensions: [{ uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", params: { tokenAddress: `${NETWORK}/cis-2:${TOKEN}`, contracts: { cis8004: TRUSTED }, agentWallet: `${NETWORK}:${SELLER}` } }] },
    registrations: [{ agentId: 1843, agentRegistry: TRUSTED }],
  }, null, 2)}\n`);

describe("Try it, end to end: the real demo buyer pays this gateway's public POST /ask", () => {
  let g: Awaited<ReturnType<typeof gateway>>;
  const registryCalls: string[] = [];
  const urls = { registry: "", walletProxy: "", verifier: "" };
  const verifier = fakeVerifier();

  beforeAll(async () => {
    if (!existsSync(runnerScript(tryEnv()))) throw new Error("Build the buyer first: npm ci --prefix ../buyer && npm run build --prefix ../buyer");
    let card: Buffer;
    // The Concordium Agent Registry MCP, as the buyer calls it (JSON-RPC tools/call).
    const registry = await listen(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const { id, params } = JSON.parse(raw);
      registryCalls.push(params.name);
      const agent = {
        token_id: 1843, token_address: TOKEN, owner_account: SELLER, agent_uri: `${g.base}/.well-known/agent-card.json`,
        metadata_hash_hex: createHash("sha256").update(card).digest("hex"), agent_wallet: SELLER, status: "Active",
      };
      const result = { search_agents: { agents: [agent] }, agent_by_token_address: agent, check_badge: { badge_valid: true, issues: [] } }[params.name as string];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result ?? null) }] } }));
    });
    // The Concordium wallet-proxy: the buyer's nonce and balance.
    const walletProxy = await listen((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(req.url!.startsWith("/v0/accNonce/") ? JSON.stringify({ nonce: 7, allFinal: true }) : JSON.stringify({ finalizedBalance: { accountAmount: "100000000" } }));
    });
    // Concordium's Web3 ID verifier (POST /v0/verify), answering as the hosted one does.
    const verifierBase = await listen(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const answer = await verifier.fetchImpl(`${verifierBase}/v0/verify`, { method: "POST", body: raw });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(await answer.text());
    });
    Object.assign(urls, { registry, walletProxy, verifier: `${verifierBase}/v0/verify` });
    const tryConfig = tryEnv({ CONCORDIUM_MCP_URL: `${registry}/mcp`, CCD_WALLET_PROXY_URL: walletProxy, WARMUP_SECONDS: "0", CONCORDIUM_VERIFIER_URL: urls.verifier });
    g = await gateway({ tryConfig, confirmWaitMs: 2_000 }, { agentTokenAddress: TOKEN }, {
      engineFetch, agentCard: (base) => (card = cardFor(base)),
      // The seller's proof as /prove makes it: bound to this gateway's origin and payTo.
      sellerProof: (base) => Buffer.from(JSON.stringify(sellerProof({ origin: new URL(base).origin, payTo: SELLER, today: new Date() }))),
    });
  });

  it("streams every step of a charged purchase, and the payment went through POST /ask and the facilitator", async () => {
    const verifierCalls = verifier.calls.length;
    const r = await run(g.base, "What was the U.S. government's budget deficit for fiscal year 2025?");
    expect(r.status).toBe(200);
    const types = r.events.map((e) => e.type);
    // Pinned to this gateway's token: no search by name, straight to the registry entry for that token.
    const order = ["start", "candidate", "trust", "seller_identity", "balance", "question", "offer", "vetted", "signed", "answer", "audit", "confirmed", "end"];
    expect(types.filter((t) => order.includes(t))).toEqual(order);
    expect(types).not.toContain("error");

    const by = (t: string) => r.events.find((e) => e.type === t);
    expect(by("candidate")).toMatchObject({ agentId: "1843" });
    expect(by("trust")).toMatchObject({ ok: true, agentId: "1843", badgeValid: true, agentWallet: SELLER, endpoint: `${g.base}/ask` });
    expect(by("trust").cardSha256).toBe(by("trust").onChainHash);
    // The seller's zero-knowledge identity proof, checked once (the payment reuses the result) before anything is signed.
    expect(by("seller_identity")).toMatchObject({
      ok: true, payTo: SELLER, facts: ["adult", "id-document-valid"], issuer: 0, proofUrl: `${g.base}/.well-known/concordium-proof.json`,
    });
    expect(verifier.calls.length - verifierCalls).toBe(1);
    expect(by("offer")).toMatchObject({ price: "0.05 CCD", payTo: SELLER, endpoint: `${g.base}/ask` });
    expect(by("vetted")).toMatchObject({ payTo: SELLER, agentWallet: SELLER });
    expect(by("signed")).toMatchObject({ payer: BUYER });
    const answer = by("answer");
    expect(answer).toMatchObject({ status: "answered", billable: true, charge: { amount: "50000", asset: "CCD" } });
    expect(answer.verification).toMatchObject({ citations_checked: 1, citations_verified: 1, figures_checked: 3, figures_verified: 3 });
    expect(answer.explorerUrl).toBe(`https://ccdexplorer.io/testnet/transaction/${answer.transaction}`);
    expect(answer.citations[0].source_url).toContain("https://fiscal.treasury.gov/");
    expect(answer.auditUrl).toBe(`${g.base}/audit/${by("confirmed").audit_url.split("/").at(-1)}`);
    expect(by("audit")).toMatchObject({ ok: true });
    expect(by("confirmed")).toMatchObject({ endpoint: `${g.base}/ask`, settlement_status: "settled", transaction: answer.transaction, verdict: "answered" });
    expect(registryCalls).toEqual(expect.arrayContaining(["agent_by_token_address", "check_badge"]));
    expect(registryCalls).not.toContain("search_agents");

    // The facilitator verified and settled exactly this payment, to the on-chain agentWallet.
    expect(g.facilitator.verified).toHaveLength(1);
    expect(g.facilitator.settled).toHaveLength(1);
    expect(g.facilitator.settled[0]).toMatchObject({ payTo: SELLER, amount: "50000", network: NETWORK });
    // The record was written by POST /ask (no MCP transport), paid by the demo buyer, and the chain is intact.
    const row = (await g.audit.latest(1))[0];
    expect(row.record.request.transport).toBeUndefined();
    expect(row.record.agent.endpoint).toBe(`${g.base}/ask`);
    expect(row.record.payment).toMatchObject({ payer: BUYER, settlement_status: "settled", transaction: answer.transaction });
    expect(verifyChain(await g.audit.list(0, 100)).ok).toBe(true);
  });

  it("is free when the answer is not in the documents: the signed transfer is never settled", async () => {
    const settledBefore = g.facilitator.settled.length;
    const r = await run(g.base, "What was Apple's total revenue in fiscal year 2025?");
    const by = (t: string) => r.events.find((e) => e.type === t);
    expect(by("signed")).toBeTruthy();
    expect(by("answer")).toMatchObject({ status: "not_found", billable: false, transaction: null, explorerUrl: null });
    expect(by("confirmed")).toMatchObject({ settlement_status: "not_charged", transaction: null });
    expect(g.facilitator.settled.length).toBe(settledBefore);
  });

  it("keeps one run of the demo buyer small: well under the 512 MB of a free Render instance", async () => {
    // try-run.js reports its own peak RSS (maxRssMb) in its last line; the gateway does not forward it, so run it directly.
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--max-old-space-size=128", runnerScript(tryEnv())], {
      cwd: BUYER_DIR,
      env: { PATH: process.env.PATH, BUYER_ADDRESS: BUYER, BUYER_PRIVATE_KEY: KEY, CCD_SUBMIT: "wallet-proxy", WARMUP_SECONDS: "0", CONCORDIUM_MCP_URL: `${urls.registry}/mcp`, CCD_WALLET_PROXY_URL: urls.walletProxy, CONCORDIUM_VERIFIER_URL: urls.verifier },
    });
    child.stdin.end("What was the U.S. government's budget deficit for fiscal year 2025?");
    let out = "";
    for await (const c of child.stdout) out += c;
    const last = out.trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    expect(last).toMatchObject({ type: "done", status: "answered" });
    console.log(`[try] one demo buyer run: peak RSS ${last.maxRssMb} MB`);
    expect(last.maxRssMb).toBeLessThan(200);
  });
});
