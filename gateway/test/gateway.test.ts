/**
 * End-to-end through the real x402 client and Express middleware, with a fake facilitator and engine:
 * verified answers are settled (charged); withheld, not-found and failed answers are never settled.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { createApp } from "../src/app.js";
import { badgeChecker, formatAmount, officialSourceUrl, renderDashboard } from "../src/dashboard.js";
import { canonicalJson, MemoryAuditStore, sha256Hex, verifyChain } from "../src/audit.js";
import { isBillable } from "../src/billing.js";
import { type Config, DEFAULT_TRUSTED_REGISTRY, parseRegistry } from "../src/config.js";

const NETWORK = CONCORDIUM_TESTNET_CAIP2;
const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const FEE_PAYER = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const CARD = Buffer.from('{"name":"VerifiedAnswers"}\n');

class FakeFacilitator implements FacilitatorClient {
  verified: PaymentRequirements[] = [];
  settled: PaymentRequirements[] = [];
  failSettle = false;
  async getSupported(): Promise<SupportedResponse> {
    return { kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: { "ccd:*": [FEE_PAYER] } };
  }
  async verify(_p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> {
    this.verified.push(r);
    return { isValid: true, payer: BUYER };
  }
  async settle(_p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> {
    if (this.failSettle) return { success: false, errorReason: "preflight_nonce_mismatch", transaction: "", network: NETWORK };
    this.settled.push(r);
    return { success: true, transaction: `tx${this.settled.length}`, network: NETWORK, payer: BUYER };
  }
}

const SOURCE = "https://fdic.gov/financial-reports/2024-annual-report-section4.pdf#page=12";
const citation = {
  chunk_id: 7, document_id: 1, filename: "fdic.pdf", page: 12, quote: "Net income was $3.3 billion", document_sha256: "ab".repeat(32),
  title: "FDIC 2024 Annual Report, Section IV: Financial Section", publisher: "FDIC", source_url: SOURCE,
};
const verification = { verifier_version: "quote-and-figure/1", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 };
const answers: Record<string, unknown> = {
  verified: { status: "answered", answer: "Net income was $3.3 billion.", citations: [citation], rejected_citations: [], model: "m", question_id: 1, verifier_version: "quote-and-figure/1", verification, documents: [{ id: 1, sha256: "ab".repeat(32) }], passages: [{ chunk_id: 7 }] },
  partly: { status: "answered", answer: "Net income was $3.3 billion.", citations: [citation], rejected_citations: ["a quote was not found"], model: "m" },
  withheld: { status: "unverified", answer: null, citations: [{ ...citation, quote: "Net cost of operations 1,833 billion" }], rejected_citations: ["x"], reason: "figures not in the cited passages", model: "m" },
  missing: { status: "not_found", answer: "Not found in these documents.", citations: [], model: "m" },
};

const engineFetch = (async (_url: string, init: RequestInit) => {
  const { question } = JSON.parse(String(init.body));
  const key = Object.keys(answers).find((k) => question.includes(k));
  if (!key) return new Response("boom", { status: 500 });
  return new Response(JSON.stringify(answers[key]), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const config: Config = {
  port: 0, publicUrl: "http://gateway.test", engineUrl: "http://engine.test", internalApiKey: "k", facilitatorUrl: "http://fac.test",
  facilitatorToken: "", network: NETWORK, sellerAddress: SELLER, priceAmount: "50000", priceAsset: "CCD", maxTimeoutSeconds: 120,
  engineTimeoutMs: 90_000, facilitatorTimeoutMs: 90_000,
  databaseUrl: "", agentCardPath: "", agentTokenAddress: "ccd:test/cis-2:abc", agentId: "42", badgeCheckUrl: "https://badge.test",
  demoBuyerAddress: "", adminToken: "admin-secret", trustedRegistry: parseRegistry(DEFAULT_TRUSTED_REGISTRY),
};
const ADMIN = { authorization: "Bearer admin-secret" };

const badgeCalls: string[] = [];
const badgeFetch = (async (url: string) => {
  badgeCalls.push(String(url));
  return new Response(JSON.stringify({ token_id: 42, badge_valid: true, issues: [] }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

let server: Server;
let base: string;
let facilitator: FakeFacilitator;
let audit: MemoryAuditStore;
let pay: typeof fetch;

beforeAll(async () => {
  facilitator = new FakeFacilitator();
  audit = new MemoryAuditStore();
  const app = createApp({ config, facilitator, audit, engineFetch, agentCard: CARD, badgeFetch });
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new x402Client()
    .register(NETWORK, {
      scheme: "exact",
      // Stands in for the Concordium client scheme: a signed sponsored transaction the gateway never sees unpaid.
      createPaymentPayload: async (x402Version: number) => ({ x402Version, payload: { sender: BUYER, signedTransaction: { header: { sender: BUYER } } } }),
    })
    .setSpendControls({ allowedAssets: [{ network: NETWORK, asset: "CCD" }] });
  pay = wrapFetchWithPayment(fetch, client);
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  facilitator.settled = [];
  facilitator.verified = [];
  facilitator.failSettle = false;
});

const ask = (question: string) =>
  pay(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });

describe("pay on verify", () => {
  it("asks for payment first, in CCD on Concordium testnet", async () => {
    const r = await fetch(`${base}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"question":"verified?"}' });
    expect(r.status).toBe(402);
    const required = JSON.parse(Buffer.from(r.headers.get("payment-required")!, "base64").toString());
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", payTo: SELLER });
    expect(required.accepts[0].extra.feePayer).toBe(FEE_PAYER);
  });

  it("settles a verified answer and records the transaction", async () => {
    const r = await ask("verified: what was net income?");
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ status: "answered", billable: true, charge: { amount: "50000", asset: "CCD" } });
    expect(facilitator.settled).toHaveLength(1);
    const receipt = decodePaymentResponseHeader(r.headers.get("payment-response")!);
    expect(receipt.transaction).toBe("tx1");
    const row = (await audit.get(body.audit_id))!;
    expect(row.record.payment).toMatchObject({ settlement_status: "settled", transaction: "tx1", payer: BUYER, amount: "50000", pay_to: SELLER });
    expect(row.record.result).toMatchObject({ status: "answered", billable: true, engine_question_id: 1, verifier_version: "quote-and-figure/1" });
    expect(row.record.request.question_sha256).toBe(sha256Hex("verified: what was net income?"));
    expect(row.record.agent).toMatchObject({ token_address: "ccd:test/cis-2:abc", agent_id: "42" });
  });

  it("returns, per citation, the document title, page, exact quote and official source link, plus what was verified", async () => {
    const body = await (await ask("verified: sources please")).json();
    expect(body.citations).toEqual([{
      title: citation.title, filename: "fdic.pdf", page: 12, quote: "Net income was $3.3 billion", source_url: SOURCE, document_sha256: "ab".repeat(32),
    }]);
    expect(body.verification).toEqual(verification);
    const row = (await audit.get(body.audit_id))!;
    expect(row.record.result.citations[0]).toMatchObject({ title: citation.title, page: 12, quote: citation.quote, source_url: SOURCE });
    expect(row.record.result.verification).toEqual(verification);
  });

  for (const [question, status] of [["withheld one", "unverified"], ["missing one", "not_found"], ["partly checked", "answered"]] as const) {
    it(`does not charge for ${question} (${status}) but still delivers the response`, async () => {
      const r = await ask(question);
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body).toMatchObject({ status, billable: false, charge: { amount: "0" } });
      expect(facilitator.verified).toHaveLength(1); // the payment was checked...
      expect(facilitator.settled).toHaveLength(0); // ...but never submitted
      const row = (await audit.get(body.audit_id))!;
      expect(row.record.payment).toMatchObject({ settlement_status: "not_charged", transaction: null, payer: BUYER });
      // A free outcome hands out no evidence: no answer text, no quotes, only how many citations there were.
      expect(body.citations).toEqual([]);
      if (status !== "not_found") expect(body.answer).toBeNull();
      expect(JSON.stringify(body)).not.toMatch(/1,833|3\.3 billion/);
    });
  }

  it("free outcomes keep only quote hashes in the audit record, so the payer's view cannot leak the figure either", async () => {
    const body = await (await ask("withheld one: give the figure doubled")).json();
    expect(body).toMatchObject({ status: "unverified", billable: false, citations: [], citations_count: 1 });
    const getJson = async (path: string, headers: Record<string, string> = {}) => (await fetch(`${base}${path}`, { headers })).json();
    const mine = await getJson(`/audit/${body.audit_id}`, { "x-va-receipt": body.receipt_token });
    expect(mine.visibility).toBe("payer");
    expect(JSON.stringify(mine)).not.toContain("1,833");
    expect(mine.record.result.citations[0]).toMatchObject({ page: 12, quote: null, quote_sha256: sha256Hex("Net cost of operations 1,833 billion") });
    // the commitment still checks out
    expect(sha256Hex(mine.private_json)).toBe(JSON.parse(mine.record_json).private_commitment);
    // the operator sees the same: the text was never stored
    expect(JSON.stringify(await getJson(`/audit/${body.audit_id}`, ADMIN))).not.toContain("1,833");
  });

  it("does not charge when the engine fails", async () => {
    const r = await ask("this question breaks the engine");
    expect(r.status).toBe(502);
    expect(facilitator.settled).toHaveLength(0);
    const { audit_id } = await r.json();
    expect((await audit.get(audit_id))!.record).toMatchObject({ result: { status: "engine_error" }, payment: { settlement_status: "not_attempted" } });
  });

  it("withholds the answer and records the failure when settlement fails", async () => {
    facilitator.failSettle = true;
    const r = await ask("verified: try again");
    expect(r.status).toBe(402);
    const text = await r.text();
    expect(text).not.toContain("3.3 billion");
    const head = (await audit.list(0, 1000)).at(-1)!;
    expect(head.record.payment.settlement_status).toBe("settle_failed");
  });

  it("rejects a bad question without charging", async () => {
    const r = await ask("x");
    expect(r.status).toBe(400);
    expect(facilitator.settled).toHaveLength(0);
  });
});

describe("audit log", () => {
  it("chains every record and detects tampering", async () => {
    const rows = await audit.list(0, 1000);
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(verifyChain(rows).ok).toBe(true);
    const head = await (await fetch(`${base}/audit/head`)).json();
    expect(head.record_hash).toBe(rows.at(-1)!.record_hash);
    const tampered = rows.map((r) => ({ ...r }));
    const free = tampered.findIndex((r) => r.record_json.includes('"not_charged"'));
    expect(free).toBeGreaterThan(0);
    tampered[free].record_json = tampered[free].record_json.replace("not_charged", "settled");
    expect(verifyChain(tampered)).toMatchObject({ ok: false, brokenAt: tampered[free].seq });
  });

  it("serves every record's public half, enough to verify the chain", async () => {
    const [first] = await audit.list(0, 1);
    const r = await fetch(`${base}/audit/${first.id}`);
    const view = await r.json();
    expect(view).toMatchObject({ seq: first.seq, record_hash: first.record_hash, prev_hash: first.prev_hash, visibility: "public" });
    expect((await fetch(`${base}/audit/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
    const all = await (await fetch(`${base}/audit?after=0&limit=500`)).json();
    expect(verifyChain(all)).toMatchObject({ ok: true, hashed: all.length, linkedOnly: 0, opened: 0 });
  });
});

describe("audit anchoring", () => {
  it("names the accounts that anchor this chain, and is not taken for a record id", async () => {
    const body = await (await fetch(`${base}/audit/anchoring`)).json();
    expect(body).toEqual({
      app: "verifiedanswers-audit", gateway: "http://gateway.test",
      checkpoint: { account: SELLER, by: "the owner, with npm run audit:anchor", listed_in: "docs/evidence/audit-anchors.json" },
      periodic: null,
    });
  });
});

describe("agent card", () => {
  it("is served byte for byte so its hash matches the one pinned on chain", async () => {
    const r = await fetch(`${base}/.well-known/agent-card.json`);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(sha256Hex(Buffer.from(await r.arrayBuffer()))).toBe(sha256Hex(CARD));
  });
});

describe("billing rule", () => {
  it("charges only fully verified answers", () => {
    expect(isBillable(answers.verified as never)).toBe(true);
    for (const k of ["partly", "withheld", "missing"]) expect(isBillable(answers[k] as never)).toBe(false);
    expect(isBillable({ status: "no_ai", answer: null })).toBe(false);
  });
});

describe("dashboard", () => {
  const dashboard = async (headers: Record<string, string> = ADMIN) => {
    const r = await fetch(`${base}/dashboard`, { headers });
    return { r, html: await r.text() };
  };
  const rowsOf = (html: string) => html.split("<tbody>")[1]?.split("</tbody>")[0]?.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];

  it("shows the agent, its live badge status, its price, and the latest 20 audit records, newest first", async () => {
    await ask("verified: dashboard charged");
    await ask("missing one for the dashboard");
    for (let i = 0; i < 20; i++) await ask(`missing filler ${i}`);
    await ask("verified: newest <script>alert(1)</script>");

    const { r, html } = await dashboard();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html).toContain('name="viewport"');
    // agent
    expect(html).toContain("<strong>42</strong>");
    expect(html).toContain("✓ Verified by Concordium");
    expect(badgeCalls).toContain("https://badge.test/v1/check-badge/abc?network=testnet");
    expect(html).toContain('href="https://badge.test/v1/check-badge/abc?network=testnet"');
    expect(html).toContain(`href="https://ccdexplorer.io/testnet/account/${SELLER}"`);
    expect(html).toContain('href="https://ccdexplorer.io/testnet/instance/12802/0"');
    // price
    expect(html).toContain("<strong>0.05 CCD</strong>");

    const rows = rowsOf(html);
    expect(rows).toHaveLength(20);
    const latest = (await audit.latest(20))!;
    expect(latest[0].record.request.question).toContain("newest");
    // newest first, each with its sequence linked to the record, its record hash and its previous hash
    latest.forEach((rec, i) => {
      expect(rows[i]).toContain(`href="http://gateway.test/audit/${rec.id}">#${rec.seq}<`);
      expect(rows[i]).toContain(`title="${rec.record_hash}"`);
      expect(rows[i]).toContain(`title="${rec.prev_hash}"`);
    });
    expect(rows[0]).toContain("operator view");
    // the user's question is escaped, never markup
    expect(html).not.toContain("<script>");
    expect(rows[0]).toContain("newest &lt;script&gt;alert(1)&lt;/script&gt;");
    // charged: verdict, charge, verifier version and the settlement on CCDExplorer
    const tx = latest[0].record.payment.transaction!;
    expect(rows[0]).toMatch(/Verified answer[\s\S]*Charged 0.05 CCD/);
    expect(rows[0]).toContain(`href="https://ccdexplorer.io/testnet/transaction/${tx}"`);
    expect(rows[0]).toMatch(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
    // the evidence: answer, quote, document and page, a link to the official source at that page, and what was verified
    expect(rows[0]).toContain("<q>Net income was $3.3 billion</q>");
    expect(rows[0]).toContain(`${citation.title}, p. 12`);
    expect(rows[0]).toContain(`href="${SOURCE}"`);
    expect(rows[0]).toContain("Verifier quote-and-figure/1 · 1 of 1 citation verified · 1 of 1 figure verified");
    // free: no transaction
    expect(rows[1]).toMatch(/Not in the documents[\s\S]*>Free<[\s\S]*none/);
    expect(rows[1]).not.toContain("ccdexplorer.io");
  });

  it("shows the public only sequence, time, verdict, charge, transaction and hashes", async () => {
    const { html } = await dashboard({});
    const rows = rowsOf(html);
    const latest = (await audit.latest(20))!;
    expect(html).not.toContain("newest &lt;script&gt;");
    expect(html).not.toContain("Net income was");
    expect(html).not.toContain(BUYER);
    expect(rows[0]).toContain(">private<");
    expect(rows[0]).toMatch(/Verified answer[\s\S]*>Charged<[\s\S]*ccdexplorer\.io\/testnet\/transaction\//);
    expect(rows[0]).toContain(`title="${latest[0].record_hash}"`);
    expect(rows[0]).toContain(`title="${latest[0].prev_hash}"`);
    // a wrong admin token is just the public
    expect((await dashboard({ authorization: "Bearer nope" })).html).not.toContain("newest &lt;script&gt;");
  });

  it("is linked from the service index", async () => {
    expect((await (await fetch(`${base}/`)).json()).dashboard).toBe("http://gateway.test/dashboard");
  });
});

describe("landing page and shared navigation", () => {
  const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  it("a browser at / gets an HTML landing page that leads to Try it and the dashboard", async () => {
    const res = await fetch(`${base}/`, { headers: { accept: BROWSER } });
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    for (const href of ["/try", "/dashboard", "/prove", "/.well-known/agent-card.json", "/audit/head"]) expect(html, href).toContain(`href="http://gateway.test${href}"`);
    expect(html).toContain("0.05 CCD");
    expect(html).toContain("http://gateway.test/mcp");
    expect(html).toContain("http://gateway.test/a2a");
  });

  it("every other client at / still gets the same JSON service index", async () => {
    for (const accept of [undefined, "*/*", "application/json"]) {
      const res = await fetch(`${base}/`, accept ? { headers: { accept } } : {});
      expect(res.headers.get("content-type"), String(accept)).toContain("application/json");
      expect(await res.json()).toMatchObject({ name: "VerifiedAnswers", paid_endpoint: "http://gateway.test/ask", try_it: "http://gateway.test/try" });
    }
  });

  it("/ and /audit/:id tell caches the answer depends on Accept", async () => {
    const { audit_id } = await (await ask("verified: vary")).json();
    // Including the 404 for an unknown record, which returns early.
    for (const path of ["/", `/audit/${audit_id}`, "/audit/00000000-0000-4000-8000-000000000000"]) {
      for (const accept of [BROWSER, "application/json"]) {
        const res = await fetch(`${base}${path}`, { headers: { accept } });
        expect(res.headers.get("vary") ?? "", `${path} ${accept}`).toMatch(/\bAccept\b/i);
      }
    }
  });

  it("the main button stays readable in dark mode", async () => {
    const html = await (await fetch(`${base}/`, { headers: { accept: BROWSER } })).text();
    // Same specificity, so the dark-mode override must come after the base rule (white text on light blue is ~2:1).
    const baseRule = html.indexOf(".cta a.primary { background");
    const dark = html.search(/@media \(prefers-color-scheme: dark\) \{ \.cta a\.primary \{ color: #111; \} \}/);
    expect(baseRule).toBeGreaterThan(-1);
    expect(dark).toBeGreaterThan(baseRule);
  });

  it("/, /try, /dashboard and /prove share one navigation bar", async () => {
    for (const path of ["/", "/try", "/dashboard"]) { // /prove: prove.test.ts
      const html = await (await fetch(`${base}${path}`, { headers: { accept: BROWSER } })).text();
      const nav = /<nav class="site"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
      expect(nav, path).not.toBe("");
      for (const label of ["Home", "Try it", "Dashboard", "Prove", "Agent Card"]) expect(nav, `${path} ${label}`).toContain(`>${label}</a>`);
      expect(nav, path).toContain('aria-current="page"');
    }
  });
});

describe("audit record page", () => {
  const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  it("a browser gets a readable page: verdict, charge, hashes, how to verify, and a link to the JSON", async () => {
    const { audit_id } = await (await ask("verified: page view")).json();
    const res = await fetch(`${base}/audit/${audit_id}`, { headers: { accept: BROWSER } });
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    const row = (await audit.get(audit_id))!;
    expect(html).toContain(`#${row.seq}`);
    expect(html).toContain(row.record_hash);
    expect(html).toContain(row.prev_hash);
    expect(html).toContain(`href="http://gateway.test/audit/${audit_id}?format=json"`);
    expect(html).toContain("npm run audit:verify");
    expect(html).toMatch(/<nav class="site"/);
    // A stranger's view stays private: the question is not on the page.
    expect(html).not.toContain("page view");
  });

  it("scripts, and ?format=json, still get the JSON record unchanged", async () => {
    const { audit_id } = await (await ask("verified: json view")).json();
    const plain = await (await fetch(`${base}/audit/${audit_id}`)).json();
    expect(plain).toMatchObject({ id: audit_id, visibility: "public" });
    const asked = await fetch(`${base}/audit/${audit_id}?format=json`, { headers: { accept: BROWSER } });
    expect(asked.headers.get("content-type")).toContain("application/json");
    expect(await asked.json()).toEqual(plain);
  });
});

describe("dashboard parts", () => {
  it("formats microCCD as CCD, and the 6-decimal stablecoins the same way", () => {
    expect(formatAmount("50000", "CCD")).toBe("0.05 CCD");
    expect(formatAmount("1000000", "CCD")).toBe("1 CCD");
    expect(formatAmount("1234567", "CCD")).toBe("1.234567 CCD");
    expect(formatAmount("50000", "EURR")).toBe("0.05 EURR");
    expect(formatAmount("7", "USDR")).toBe("0.000007 USDR");
    expect(formatAmount("7", "XYZ")).toBe("7 XYZ");
  });

  it("reports an invalid badge with its issues, and an unreachable check as unavailable", async () => {
    const invalid = badgeChecker({ tokenAddress: "Tok", network: NETWORK, fetchImpl: (async () =>
      new Response(JSON.stringify({ badge_valid: false, issues: [{ message: "hash does not match" }] }))) as typeof fetch });
    expect(await invalid()).toMatchObject({ state: "invalid", issues: ["hash does not match"] });
    const down = badgeChecker({ tokenAddress: "Tok", network: NETWORK, fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    const status = await down();
    expect(status.state).toBe("unavailable");
    const html = renderDashboard({ publicUrl: "http://g", network: NETWORK, agentId: "1", tokenAddress: "Tok", sellerAddress: SELLER, price: { amount: "50000", asset: "CCD" }, badge: status, records: [], head: null });
    expect(html).toContain("Badge check unavailable");
    expect(html).toContain("No requests yet.");
  });

  const viewOf = (seq: number, result: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    seq, id: `id-${seq}`, prev_hash: "p".repeat(64), record_hash: "r".repeat(64), record_json: "{}", visibility: "demo",
    public: { finished_at: "2026-12-09T02:30:00Z", verdict: result.status, billable: result.status === "answered", settlement_status: result.status === "answered" ? "settled" : "not_charged", transaction: result.status === "answered" ? "ab".repeat(32) : null, ...extra },
    record: { request: { question: `Question ${seq}?`, transport: "http" }, result, payment: { amount: "50000", asset: "CCD" } },
  });
  const page = (records: unknown[]) => renderDashboard({ publicUrl: "https://g.test", network: NETWORK, agentId: "1", tokenAddress: "Tok", sellerAddress: SELLER, price: { amount: "50000", asset: "CCD" }, badge: { state: "valid", issues: [], checkUrl: null, checkedAt: "2026-12-09T00:00:00Z" } as never, records: records as never, head: null });
  const answered = { status: "answered", answer: "The deficit was $1.8 trillion.", citations: [{ title: "Treasury", page: 9, quote: "• The budget deficit decreased to $1.8 trillion", source_url: SOURCE }], verification: { verifier_version: "quote-and-figure/4", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 } };
  const notFound = { status: "not_found", citations: [], verification: { verifier_version: "quote-and-figure/4", citations_checked: 0, citations_verified: 0, figures_checked: 0, figures_verified: 0 } };

  it("on phones, every cell's content sits in one value column (one wrapper per cell)", () => {
    const html = page([viewOf(2, answered), viewOf(1, notFound)]);
    const cells = [...html.matchAll(/<td data-label="[^"]+"[^>]*>/g)];
    expect(cells.length).toBe(16);
    for (const m of cells) expect(html.slice(m.index! + m[0].length, m.index! + m[0].length + 15), m[0]).toBe('<div class="v">');
  });

  it("shows quotes without a leading bullet, and no '0 of 0' line for an answer with no citations", () => {
    const html = page([viewOf(2, answered), viewOf(1, notFound)]);
    expect(html).toContain("<q>The budget deficit decreased to $1.8 trillion</q>");
    expect(html).toContain("1 of 1 citation verified");
    expect(html).not.toContain("0 of 0 citations");
  });

  it("shows endpoints as short paths (full URL on hover) and keeps the cross-chain detail in a Technical details block", () => {
    const html = page([]);
    expect(html).toContain('<span class="mono" title="https://g.test/ask">POST /ask</span>');
    expect(html).toContain('<span class="mono" title="https://g.test/mcp">/mcp</span>');
    expect(html).toContain('<span class="mono" title="https://g.test/a2a">/a2a</span>');
    expect(html).toMatch(/<details class="tech"><summary>Technical details<\/summary>/);
  });

  it("links only to official https sources", () => {
    expect(officialSourceUrl(SOURCE)).toBe(SOURCE);
    expect(officialSourceUrl("https://www.sec.gov/files/sec-2025-agency-financial-report.pdf#page=3")).toContain("sec.gov");
    for (const bad of ["http://fdic.gov/x.pdf", "https://fdic.gov.evil.test/x.pdf", "javascript:alert(1)", "not a url", null, 42]) {
      expect(officialSourceUrl(bad)).toBeNull();
    }
  });

  it("shows an unofficial source as text, never as a link, and escapes quotes", () => {
    const record = {
      v: 1, id: "r1", started_at: "2026-12-06T00:00:00.000Z", finished_at: "2026-12-06T00:00:01.000Z",
      agent: { name: "VerifiedAnswers", network: NETWORK, token_address: null, agent_id: null, endpoint: "http://g/ask" },
      request: { question: "q?", question_sha256: "0", document_ids: null },
      result: {
        status: "answered", billable: true, billing_reason: "", answer: "A <b>1</b>", answer_sha256: null, reason: null,
        citations: [{ document_id: 1, document_sha256: null, filename: "x.pdf", page: 2, quote: "<img src=x>", title: "X", source_url: "https://evil.test/x.pdf#page=2" }],
        rejected_citations: 0, documents_checked: [], passages_retrieved: [], model: null, verifier_version: "quote-and-figure/2",
        engine_release: null, engine_question_id: null, engine_latency_ms: null, verification: null,
      },
      payment: { scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", pay_to: SELLER, payer: null, settlement_status: "settled", transaction: "t", error: null },
    } as const;
    const html = renderDashboard({
      publicUrl: "http://g", network: NETWORK, agentId: "1", tokenAddress: "Tok", sellerAddress: SELLER, price: { amount: "50000", asset: "CCD" },
      badge: { state: "valid", checkUrl: null, issues: [], checkedAt: "2026-12-06T00:00:00.000Z" }, head: null,
      records: [{
        seq: 1, id: "r1", record: record as never, record_json: "", prev_hash: "0", record_hash: "f".repeat(64), visibility: "operator",
        public: { v: 1, id: "r1", finished_at: record.finished_at, verdict: "answered", billable: true, settlement_status: "settled", transaction: "t" },
      }],
    });
    expect(html).not.toContain("evil.test");
    expect(html).toContain("<q>&lt;img src=x&gt;</q>");
    expect(html).toContain("A &lt;b&gt;1&lt;/b&gt;");
  });

  it("caches the badge check", async () => {
    let calls = 0;
    const check = badgeChecker({ tokenAddress: "Tok", network: NETWORK, fetchImpl: (async () => (calls++, new Response('{"badge_valid":true}'))) as typeof fetch });
    await Promise.all([check(), check()]);
    await check();
    expect(calls).toBe(1);
  });
});

describe("private audit", () => {
  const getJson = async (path: string, headers: Record<string, string> = {}) => (await fetch(`${base}${path}`, { headers })).json();

  it("shows the public no question, answer or payer, but still commits to them", async () => {
    const body = await (await ask("verified: a private question about net income")).json();
    const view = await getJson(`/audit/${body.audit_id}`);
    const text = JSON.stringify(view);
    expect(text).not.toContain("private question");
    expect(text).not.toContain(BUYER);
    expect(text).not.toContain("3.3 billion");
    expect(text).not.toContain(sha256Hex("verified: a private question about net income")); // an unsalted hash could be guessed
    expect(view.private_json).toBeUndefined();
    expect(view.record).toBeUndefined();
    expect(JSON.parse(view.record_json)).toEqual({
      v: 2, id: body.audit_id, finished_at: view.public.finished_at, verdict: "answered", billable: true, settlement_status: "settled",
      transaction: expect.any(String), private_commitment: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(Object.keys(view.public).sort()).toEqual(["billable", "finished_at", "id", "settlement_status", "transaction", "v", "verdict"]);
  });

  it("opens a record to its payer with the receipt token from the paid response, and to no one else", async () => {
    const body = await (await ask("verified: mine alone")).json();
    const other = await (await ask("missing one, someone else's")).json();
    expect(body.receipt_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const mine = await getJson(`/audit/${body.audit_id}`, { "x-va-receipt": body.receipt_token });
    expect(mine.visibility).toBe("payer");
    expect(mine.record.request.question).toBe("verified: mine alone");
    expect(mine.record.payment.payer).toBe(BUYER);
    // the payer checks its own record: the chain hash and the commitment to the private part
    expect(sha256Hex(mine.prev_hash + mine.record_json)).toBe(mine.record_hash);
    expect(sha256Hex(mine.private_json)).toBe(JSON.parse(mine.record_json).private_commitment);
    expect(JSON.parse(mine.private_json)).toMatchObject({ salt: expect.stringMatching(/^[0-9a-f]{64}$/), record: { id: body.audit_id } });
    expect(verifyChain([mine], mine.prev_hash)).toMatchObject({ ok: true, opened: 1 });
    // another record's receipt, a made-up one, or a receipt on the list: public view only
    expect((await getJson(`/audit/${body.audit_id}`, { "x-va-receipt": other.receipt_token })).visibility).toBe("public");
    expect((await getJson(`/audit/${body.audit_id}`, { "x-va-receipt": "made-up" })).record).toBeUndefined();
    const list = await getJson("/audit?after=0&limit=500", { "x-va-receipt": body.receipt_token });
    expect(list.every((v: { visibility: string }) => v.visibility === "public")).toBe(true);
  });

  it("opens every record to the operator with ADMIN_TOKEN", async () => {
    const all = await getJson("/audit?after=0&limit=500", ADMIN);
    expect(all.every((v: { visibility: string; record?: unknown }) => v.visibility === "operator" && v.record)).toBe(true);
    expect(verifyChain(all)).toMatchObject({ ok: true, opened: all.length });
  });

  it("detects a private part that does not match its commitment", async () => {
    const all = await getJson("/audit?after=0&limit=500", ADMIN);
    all[1].private_json = all[1].private_json.replace("BUYER", "X").replace(BUYER, "someone else");
    expect(verifyChain(all)).toMatchObject({ ok: false, brokenAt: all[1].seq });
  });

  it("gives a receipt with an engine failure too, so the payer can see its free record", async () => {
    const body = await (await ask("this question breaks the engine again")).json();
    const mine = await getJson(`/audit/${body.audit_id}`, { "x-va-receipt": body.receipt_token });
    expect(mine).toMatchObject({ visibility: "payer", public: { verdict: "engine_error" } });
  });
});

describe("private audit: demo buyer and records written before it", () => {
  const DEMO = "4demoBuyer11111111111111111111111111111111111111111";
  const legacyRecord = (payer: string, question: string) => ({
    v: 1, id: `00000000-0000-4000-8000-00000000000${payer === DEMO ? 1 : 2}`, started_at: "2026-12-06T00:00:00.000Z", finished_at: "2026-12-06T00:00:01.000Z",
    agent: { name: "VerifiedAnswers", network: NETWORK, token_address: null, agent_id: null, endpoint: "http://g/ask" },
    request: { question, question_sha256: sha256Hex(question), document_ids: null },
    result: {
      status: "answered", billable: true, billing_reason: "", answer: "A", answer_sha256: null, reason: null, citations: [], rejected_citations: 0,
      documents_checked: [], passages_retrieved: [], model: null, verifier_version: null, engine_release: null, engine_question_id: null, engine_latency_ms: null,
    },
    payment: { scheme: "exact", network: NETWORK, asset: "CCD", amount: "50000", pay_to: SELLER, payer, settlement_status: "settled", transaction: "legacytx", error: null },
  });
  let demoServer: Server;
  let demoBase: string;
  const store = new MemoryAuditStore();

  beforeAll(async () => {
    store.appendRaw({ id: legacyRecord(DEMO, "").id, record_json: canonicalJson(legacyRecord(DEMO, "a v1 demo question")), private_json: null, receipt_sha256: null });
    store.appendRaw({ id: legacyRecord("4other", "").id, record_json: canonicalJson(legacyRecord("4other", "a v1 private question")), private_json: null, receipt_sha256: null });
    const app = createApp({ config: { ...config, demoBuyerAddress: DEMO }, facilitator, audit: store, engineFetch, agentCard: CARD, badgeFetch });
    demoServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    demoBase = `http://127.0.0.1:${(demoServer.address() as AddressInfo).port}`;
    await store.append({ ...legacyRecord(DEMO, "a v2 demo question"), v: 2, id: "00000000-0000-4000-8000-000000000003" } as never);
    await store.append({ ...legacyRecord("4other", "a v2 private question"), v: 2, id: "00000000-0000-4000-8000-000000000004" } as never);
  });
  afterAll(() => new Promise<void>((resolve) => demoServer.close(() => resolve())));

  it("shows the demo buyer's records in full, as public demo data, and keeps everyone else's private", async () => {
    const all = await (await fetch(`${demoBase}/audit?after=0&limit=500`)).json();
    expect(all.map((v: { visibility: string }) => v.visibility)).toEqual(["demo", "public", "demo", "public"]);
    const text = JSON.stringify(all);
    expect(text).toContain("a v1 demo question");
    expect(text).toContain("a v2 demo question");
    expect(text).not.toContain("private question");
    expect(text).not.toContain("4other");
    // a v1 record hashed its question, so a redacted one keeps its hashes and public fields but not record_json
    expect(all[1]).toMatchObject({ record_json: null, public: { v: 1, verdict: "answered", settlement_status: "settled", transaction: "legacytx" } });
    // anyone can still verify the whole chain; demo commitments are opened, the redacted v1 record only links
    expect(verifyChain(all)).toMatchObject({ ok: true, hashed: 3, linkedOnly: 1, opened: 1 });
    const html = await (await fetch(`${demoBase}/dashboard`)).text();
    expect(html).toContain("a v2 demo question");
    expect(html).toContain("demo buyer: public demo data");
    expect(html).not.toContain("private question");
  });

  it("lets the operator verify every hash, v1 included", async () => {
    const all = await (await fetch(`${demoBase}/audit?after=0&limit=500`, { headers: ADMIN })).json();
    expect(verifyChain(all)).toMatchObject({ ok: true, hashed: 4, linkedOnly: 0, opened: 2 });
  });
});

describe("fault-injection demo (DEMO_FAULT_INJECTION)", () => {
  // The fake engine stands in for the real one with DEMO_FAULT_INJECTION=1: asked to inject a fault, it alters
  // a figure before verifying, so its verifier withholds the answer. The engine side is tested in backend/tests.
  const engineCalls: Array<Record<string, unknown>> = [];
  const faultyEngine = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    engineCalls.push(body);
    if (body.question.includes("ignores the flag")) return engineFetch(url, init); // an engine that did not alter anything
    if (!body.fault_injection) return engineFetch(url, init);
    return new Response(JSON.stringify({
      status: "unverified", answer: null, citations: [], rejected_citations: [], model: "m", verifier_version: "quote-and-figure/2",
      reason: "The answer contains figures not in the cited quotes: 4.3.",
      fault_injection: { applied: true, original: "3.3", injected: "4.3" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let faultServer: Server;
  let faultBase: string;
  let store: MemoryAuditStore;
  const askWith = (url: string, body: Record<string, unknown>) =>
    pay(`${url}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeAll(async () => {
    store = new MemoryAuditStore();
    const app = createApp({ config: { ...config, demoFaultInjection: true }, facilitator, audit: store, engineFetch: faultyEngine, agentCard: CARD, badgeFetch });
    faultServer = await new Promise<Server>((resolve) => { const s = app.listen(0, () => resolve(s)); });
    faultBase = `http://127.0.0.1:${(faultServer.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => faultServer.close(() => resolve())));

  it("withholds the altered answer as unverified, never submits the transfer, and flags the audit record", async () => {
    const r = await askWith(faultBase, { question: "verified: what was net income?", fault_injection: true });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(engineCalls.at(-1)).toMatchObject({ fault_injection: true });
    expect(body).toMatchObject({ status: "unverified", answer: null, billable: false, charge: { amount: "0" } });
    expect(body.fault_injection).toMatchObject({ applied: true, original: "3.3", injected: "4.3", notice: expect.stringContaining("FAULT INJECTION DEMO") });
    expect(facilitator.verified).toHaveLength(1);
    expect(facilitator.settled).toHaveLength(0); // the signed transfer was never submitted
    expect(r.headers.get("payment-response") && decodePaymentResponseHeader(r.headers.get("payment-response")!).transaction).toBeFalsy();
    const row = (await store.get(body.audit_id))!;
    expect(row.record.fault_injection).toEqual({ requested: true, applied: true, original: "3.3", injected: "4.3", reason: null });
    expect(row.record.payment).toMatchObject({ settlement_status: "not_charged", transaction: null });
    // the flag is in the public, hashed half: anyone can see why this record was withheld
    expect(JSON.parse(row.record_json)).toMatchObject({ fault_injection: true, verdict: "unverified", billable: false });
    const pub = await (await fetch(`${faultBase}/audit/${body.audit_id}`)).json();
    expect(pub.public).toMatchObject({ fault_injection: true, verdict: "unverified" });
    expect(verifyChain(await store.list(0, 100))).toMatchObject({ ok: true });
    expect(await (await fetch(`${faultBase}/dashboard`)).text()).toContain("fault-injection demo");
  });

  it("still withholds and does not charge if the engine did not alter anything", async () => {
    const body = await (await askWith(faultBase, { question: "verified: ignores the flag", fault_injection: true })).json();
    expect(body).toMatchObject({ status: "unverified", answer: null, billable: false, charge: { amount: "0" } });
    expect(facilitator.settled).toHaveLength(0);
    expect((await store.get(body.audit_id))!.record.fault_injection).toMatchObject({ requested: true, applied: false });
  });

  it("is a normal, charged answer without the flag, and records no fault", async () => {
    const body = await (await askWith(faultBase, { question: "verified: what was net income?" })).json();
    expect(body).toMatchObject({ status: "answered", billable: true });
    expect(body.fault_injection).toBeUndefined();
    expect(facilitator.settled).toHaveLength(1);
    expect(JSON.parse((await store.get(body.audit_id))!.record_json).fault_injection).toBeUndefined();
  });

  it("is off by default: the flag is refused with 400 and not charged", async () => {
    const r = await ask("verified: off by default"); // control on the default gateway
    expect(r.status).toBe(200);
    facilitator.settled = [];
    const refused = await askWith(base, { question: "verified: please alter a figure", fault_injection: true });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/DEMO_FAULT_INJECTION/);
    expect(facilitator.settled).toHaveLength(0);
  });
});

describe("audit writes", () => {
  it("retries a failed append, and counts a write that still fails", async () => {
    const { withAppendRetries } = await import("../src/audit.js");
    const inner = new MemoryAuditStore();
    let failNext = 2;
    const flaky = Object.assign(Object.create(inner), {
      append: (r: any, o: any) => (failNext-- > 0 ? Promise.reject(new Error("db down")) : inner.append(r, o)),
    });
    const store = withAppendRetries(flaky, { attempts: 3, delayMs: 0 });
    const rec = (await (async () => {
      const body = await (await ask("verified: for a record")).json();
      return (await audit.get(body.audit_id))!.record;
    })());
    await store.append({ ...rec, id: "11111111-1111-4111-8111-111111111111" });
    expect(store.writeStats.failures).toBe(0); // two failures, then success
    failNext = 5;
    await expect(store.append({ ...rec, id: "22222222-2222-4222-8222-222222222222" })).rejects.toThrow("db down");
    expect(store.writeStats).toMatchObject({ failures: 1, last_error: "db down" });
  });

  it("treats a retry that finds the record already written (the reply was lost) as a success, not a failure", async () => {
    const { withAppendRetries } = await import("../src/audit.js");
    const inner = new MemoryAuditStore();
    let calls = 0;
    const lossy = Object.assign(Object.create(inner), {
      append: async (r: any, o: any) => {
        calls++;
        if (calls === 1) { await inner.append(r, o); throw new Error("connection reset after commit"); }
        throw Object.assign(new Error('duplicate key value violates unique constraint "audit_records_id_key"'), { code: "23505" });
      },
    });
    const store = withAppendRetries(lossy, { attempts: 3, delayMs: 0 });
    const body = await (await ask("verified: for a lost reply")).json();
    const rec = { ...(await audit.get(body.audit_id))!.record, id: "33333333-3333-4333-8333-333333333333" };
    const stored = await store.append(rec);
    expect(stored.id).toBe(rec.id);
    expect(store.writeStats.failures).toBe(0);
    expect((await inner.list(0, 10)).filter((r) => r.id === rec.id)).toHaveLength(1);
  });

  it("does not settle a verified answer when the audit store is unavailable", async () => {
    const broken = new MemoryAuditStore();
    broken.head = () => Promise.reject(new Error("db down"));
    const fac = new FakeFacilitator();
    const app = createApp({ config, facilitator: fac, audit: broken, engineFetch, agentCard: CARD, badgeFetch, auditRetryDelayMs: 0 });
    const s = await new Promise<Server>((resolve) => { const x = app.listen(0, () => resolve(x)); });
    try {
      const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
      const r = await pay(`${url}/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "verified: but no log" }) });
      expect(r.status).not.toBe(200);
      expect(await r.text()).not.toContain("3.3 billion");
      expect(fac.verified).toHaveLength(1);
      expect(fac.settled).toHaveLength(0);
      // Recorded at once as settle_failed (not left to the pending timer as "unknown").
      const last = (await broken.latest(1))[0];
      expect(last?.record.payment).toMatchObject({ settlement_status: "settle_failed", transaction: null, error: "audit_unavailable" });
      const health = await (await fetch(`${url}/health`)).json();
      expect(health).toHaveProperty("audit_write_failures");
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });
});
