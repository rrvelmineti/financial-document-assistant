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
import { MemoryAuditStore, sha256Hex, verifyChain } from "../src/audit.js";
import { isBillable } from "../src/billing.js";
import type { Config } from "../src/config.js";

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
  withheld: { status: "unverified", answer: null, citations: [], rejected_citations: ["x"], reason: "figures not in the cited passages", model: "m" },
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
};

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
    });
  }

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
    expect(verifyChain(tampered)).toEqual({ ok: false, brokenAt: tampered[free].seq });
  });

  it("serves records publicly", async () => {
    const [first] = await audit.list(0, 1);
    const r = await fetch(`${base}/audit/${first.id}`);
    expect((await r.json()).record_hash).toBe(first.record_hash);
    expect((await fetch(`${base}/audit/00000000-0000-0000-0000-000000000000`)).status).toBe(404);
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
  const dashboard = async () => {
    const r = await fetch(`${base}/dashboard`);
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
    expect(badgeCalls.at(-1)).toBe("https://badge.test/v1/check-badge/abc?network=testnet");
    expect(html).toContain('href="https://badge.test/v1/check-badge/abc?network=testnet"');
    expect(html).toContain(`href="https://ccdexplorer.io/testnet/account/${SELLER}"`);
    expect(html).toContain('href="https://ccdexplorer.io/testnet/instance/12802/0"');
    // price
    expect(html).toContain("<strong>0.05 CCD</strong>");

    const rows = rowsOf(html);
    expect(rows).toHaveLength(20);
    const latest = (await audit.latest(20))!;
    expect(latest[0].record.request.question).toContain("newest");
    // newest first, each with its audit hash linked to the record
    latest.forEach((rec, i) => expect(rows[i]).toContain(`href="http://gateway.test/audit/${rec.id}" title="${rec.record_hash}"`));
    // the user's question is escaped, never markup
    expect(html).not.toContain("<script>");
    expect(rows[0]).toContain("newest &lt;script&gt;alert(1)&lt;/script&gt;");
    // charged: verdict, charge, verifier version and the settlement on CCDExplorer
    const tx = latest[0].record.payment.transaction!;
    expect(rows[0]).toMatch(/Verified answer[\s\S]*Charged 0.05 CCD[\s\S]*quote-and-figure\/1/);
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

  it("is linked from the service index", async () => {
    expect((await (await fetch(`${base}/`)).json()).dashboard).toBe("http://gateway.test/dashboard");
  });
});

describe("dashboard parts", () => {
  it("formats microCCD as CCD", () => {
    expect(formatAmount("50000", "CCD")).toBe("0.05 CCD");
    expect(formatAmount("1000000", "CCD")).toBe("1 CCD");
    expect(formatAmount("1234567", "CCD")).toBe("1.234567 CCD");
    expect(formatAmount("7", "EURR")).toBe("7 EURR");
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
      records: [{ seq: 1, id: "r1", record: record as never, record_json: "", prev_hash: "0", record_hash: "f".repeat(64) }],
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
