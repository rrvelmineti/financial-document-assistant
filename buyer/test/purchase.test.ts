/**
 * The purchase steps shared by `npm run demo` and the gateway's "Try it" page (src/purchase.ts): the events they
 * report for a charged and a free answer, the signature hook, and the demo questions matching the docs.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { askOne, type PurchaseEvent, reportingSigner, trustEvent } from "../src/purchase.js";
import { DEMO_QUESTIONS } from "../src/questions.js";
import { TESTNET_CAIP2 } from "../src/registry.js";

const BUYER = "3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G";
const TX = "ab".repeat(32);
const receipt = (transaction: string) => Buffer.from(JSON.stringify({ success: true, transaction, network: TESTNET_CAIP2 })).toString("base64");

function stub(body: object, transaction: string) {
  let balance = 10_000_000n;
  return {
    pay: async () => {
      if (transaction) balance -= 50_000n;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "payment-response": receipt(transaction) } });
    },
    balance: async () => balance,
  };
}

describe("askOne", () => {
  it("reports a charged, verified answer with its settlement link and the balance change", async () => {
    const events: PurchaseEvent[] = [];
    const { pay, balance } = stub({
      status: "answered", answer: "99 percent.", billable: true, charge: { amount: "50000", asset: "CCD" }, billing_reason: "verified",
      citations: [{ title: "Treasury", page: 33, quote: "99 percent of GDP", source_url: "https://fiscal.treasury.gov/x.pdf#page=33" }],
      verification: { verifier_version: "quote-and-figure/2", citations_checked: 1, citations_verified: 1, figures_checked: 1, figures_verified: 1 },
      audit_id: "a1",
    }, TX);
    const out = await askOne("What was the debt-to-GDP ratio?", { pay, balance, address: BUYER, network: TESTNET_CAIP2, endpoint: "https://g.test/ask" }, (e) => events.push(e));
    expect(events.map((e) => e.type)).toEqual(["question", "answer"]);
    expect(events[1]).toMatchObject({
      status: "answered", billable: true, transaction: TX, explorerUrl: `https://ccdexplorer.io/testnet/transaction/${TX}`,
      balanceBefore: "10000000", balanceAfter: "9950000", auditId: "a1", endpoint: "https://g.test/ask",
    });
    expect(out).toEqual({ paid: 50_000n, status: "answered", transaction: TX, auditId: "a1" });
  });

  it("reports a free answer: no transaction, nothing paid, balance unchanged", async () => {
    const events: PurchaseEvent[] = [];
    const { pay, balance } = stub({ status: "not_found", answer: "Not found in these documents.", billable: false, charge: { amount: "0", asset: "CCD" }, billing_reason: "free" }, "");
    const out = await askOne("What was Apple's revenue?", { pay, balance, address: BUYER, network: TESTNET_CAIP2, endpoint: "https://g.test/ask" }, (e) => events.push(e));
    expect(events[1]).toMatchObject({ status: "not_found", billable: false, transaction: null, explorerUrl: null, balanceBefore: "10000000", balanceAfter: "10000000" });
    expect(out.paid).toBe(0n);
  });

  it("reports an HTTP error without paying", async () => {
    const events: PurchaseEvent[] = [];
    const pay = async () => new Response(JSON.stringify({ error: "engine down" }), { status: 502 });
    await askOne("Q?", { pay, balance: async () => null, address: BUYER, network: TESTNET_CAIP2, endpoint: "https://g.test/ask" }, (e) => events.push(e));
    expect(events.at(-1)).toEqual({ type: "http_error", status: 502, error: "engine down" });
  });
});

describe("events for the trust checks and the signature", () => {
  it("names the card hash served and pinned, the badge verdict and the agentWallet", () => {
    const e = trustEvent({
      tokenAddress: "Tok", agent: { token_id: 1843, owner_account: "o", agent_uri: "https://g.test/card", metadata_hash_hex: "aa", agent_wallet: "W", status: "Active" },
      report: { ok: true, card: {}, endpoint: "https://g.test/ask", agentWallet: "W", cardSha256: "aa", checks: [{ name: "Concordium badge checker says badge_valid", ok: true, detail: "" }] },
    });
    expect(e).toMatchObject({ agentId: "1843", cardSha256: "aa", onChainHash: "aa", badgeValid: true, agentWallet: "W", endpoint: "https://g.test/ask" });
  });

  it("reports each signature the buyer's key makes", async () => {
    const events: PurchaseEvent[] = [];
    const signer = reportingSigner({ sign: async () => ({ 0: { 0: "sig" } }), getSignatureCount: () => 1n }, BUYER, (e) => events.push(e));
    await signer.sign(new Uint8Array(32));
    expect(events).toEqual([{ type: "signed", payer: BUYER }]);
  });
});

describe("demo questions", () => {
  it("are the questions in docs/DEMO-QUESTIONS.md, in order (also the buttons on the gateway's /try page)", () => {
    const doc = readFileSync(resolve(__dirname, "../../docs/DEMO-QUESTIONS.md"), "utf8");
    // Only the questions table (the first section); later tables are run logs with audit links.
    const table = doc.split(/\n## /)[0];
    const rows = table.split("\n").map((l) => /^\|\s*\d+\s*\|\s*(.+?)\s*\|\s*`[a-z_]+`\s*\|/.exec(l)?.[1]).filter(Boolean);
    expect(rows).toEqual(DEMO_QUESTIONS);
  });
});

describe("seller allowlist (TRUSTED_SELLERS)", () => {
  it("drops a newer, badged look-alike found by name, and keeps every match when no list is set", async () => {
    const { allowedTokens } = await import("../src/purchase.js");
    const found = ["impostor-1999", "ours-1843"]; // newest first, as searchAgents sorts them
    expect(allowedTokens(found, { TRUSTED_SELLERS: "ours-1843" })).toEqual(["ours-1843"]);
    expect(allowedTokens(found, { TRUSTED_SELLERS: " ours-1843 , other " })).toEqual(["ours-1843"]);
    expect(allowedTokens(found, {})).toEqual(found);
    expect(allowedTokens(found, { TRUSTED_SELLERS: "nobody" })).toEqual([]);
  });
});

describe("sellerTokens (shared by demo, /try, mcp-ask and a2a-ask)", () => {
  const deps = {
    searchAgents: async () => [{ id: "impostor" }, { id: "ours" }] as never[],
    tokenAddressOf: async (a: { id: string }) => (a.id === "ours" ? "ours-1843" : "impostor-1999"),
  };
  it("applies TRUSTED_SELLERS to a name search", async () => {
    const { sellerTokens } = await import("../src/purchase.js");
    const out = await sellerTokens({ TRUSTED_SELLERS: "ours-1843" }, deps as never);
    expect(out).toMatchObject({ given: false, query: "verifiedanswers", found: 2, tokens: ["ours-1843"] });
  });
  it("uses AGENT_TOKEN_ADDRESS alone when it is set, without searching", async () => {
    const { sellerTokens } = await import("../src/purchase.js");
    const out = await sellerTokens({ AGENT_TOKEN_ADDRESS: " pinned " }, { ...deps, searchAgents: async () => { throw new Error("searched"); } } as never);
    expect(out).toMatchObject({ given: true, tokens: ["pinned"] });
  });
});

describe("MCP and A2A buyers use the shared seller selection", () => {
  it("neither CLI keeps its own unfiltered name search", () => {
    for (const f of ["mcp-ask.ts", "a2a-ask.ts"]) {
      const src = readFileSync(resolve(__dirname, "../src", f), "utf8");
      expect(src, f).toContain("sellerTokens(");
      expect(src, f).not.toMatch(/tokens\.push\(await tokenAddressOf/);
    }
  });
});
