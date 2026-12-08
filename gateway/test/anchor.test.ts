import { afterEach, describe, expect, it, vi } from "vitest";
import { type AnchorEntry, anchorPayload, anchorsInTransactions, checkAnchor, decodeAnchor, discoverAnchors, encodeAnchor, startAnchorJob } from "../src/anchor.js";
import { type AuditRecord, MemoryAuditStore } from "../src/audit.js";
import { loadConfig } from "../src/config.js";

const GW = "https://verifiedanswers-gateway.onrender.com";
const HEAD = "ab".repeat(32);
const SELLER = "2z8naD6nBRhyKWaXTvk1xS68EbjEUyhgFWbkDFbWWjCmUKQH2U";

describe("anchor payload", () => {
  it("round-trips through RegisterData bytes as one CBOR text string of canonical JSON", () => {
    const bytes = encodeAnchor(anchorPayload(`${GW}/`, 42, HEAD));
    expect(bytes.length).toBeLessThanOrEqual(256);
    expect(bytes[0]).toBe(0x78); // CBOR text string, one-byte length
    expect(bytes.subarray(2).toString()).toBe(`{"app":"verifiedanswers-audit","gateway":"${GW}","head":"${HEAD}","seq":42,"v":1}`);
    expect(decodeAnchor(bytes.toString("hex"))).toEqual({ app: "verifiedanswers-audit", v: 1, gateway: GW, seq: 42, head: HEAD });
  });

  it("refuses bad input and data that is not one of its anchors", () => {
    expect(() => anchorPayload(GW, 0, HEAD)).toThrow(/seq/);
    expect(() => anchorPayload(GW, 1, "XYZ")).toThrow(/head/);
    expect(() => encodeAnchor(anchorPayload(`https://${"x".repeat(200)}.example`, 1, HEAD))).toThrow(/256/);
    expect(decodeAnchor("")).toBeNull();
    expect(decodeAnchor(Buffer.from("plain bytes").toString("hex"))).toBeNull();
    const other = Buffer.from(JSON.stringify({ app: "someone-else", v: 1, gateway: GW, seq: 1, head: HEAD }));
    expect(decodeAnchor(Buffer.concat([Buffer.from([0x78, other.length]), other]))).toBeNull();
  });
});

describe("checking an anchor", () => {
  const entry: AnchorEntry = { gateway: GW, seq: 3, head: HEAD, tx: "cd".repeat(32), sender: SELLER, anchored_at: "2026-12-07T00:00:00Z" };
  const onChain = { sender: SELLER, payload: anchorPayload(GW, 3, HEAD) };
  const served = (hash: string | undefined) => (seq: number) => (seq === 3 ? hash : undefined);

  it("passes when chain, listing and the served record agree", () => {
    expect(checkAnchor(entry, onChain, served(HEAD))).toEqual({ ok: true, problem: null });
  });

  it("catches a rewritten chain, a wrong sender, a missing record and a non-anchor transaction", () => {
    expect(checkAnchor(entry, onChain, served("ef".repeat(32))).problem).toMatch(/rewritten/);
    expect(checkAnchor(entry, { ...onChain, sender: "someone" }, served(HEAD)).problem).toMatch(/sent by someone/);
    expect(checkAnchor(entry, onChain, served(undefined)).problem).toMatch(/no record #3/);
    expect(checkAnchor(entry, null, served(HEAD)).problem).toMatch(/RegisterData/);
    expect(checkAnchor(entry, { sender: SELLER, payload: null }, served(HEAD)).problem).toMatch(/not a VerifiedAnswers anchor/);
    expect(checkAnchor({ ...entry, head: "00".repeat(32) }, onChain, served(HEAD)).problem).toMatch(/differs/);
  });
});

describe("periodic anchoring on the gateway", () => {
  const base = { ENGINE_URL: "http://engine.test", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: SELLER };

  it("is off by default", () => {
    expect(loadConfig(base).anchor).toBeNull();
    expect(loadConfig({ ...base, AUDIT_ANCHOR_INTERVAL_MINUTES: "0", SELLER_PRIVATE_KEY: "11".repeat(32) }).anchor).toBeNull();
  });

  it("needs a dedicated anchoring account and refuses the seller account", () => {
    expect(() => loadConfig({ ...base, AUDIT_ANCHOR_INTERVAL_MINUTES: "60" })).toThrow(/ANCHOR_ADDRESS and ANCHOR_PRIVATE_KEY/);
    expect(() => loadConfig({ ...base, AUDIT_ANCHOR_INTERVAL_MINUTES: "60", ANCHOR_ADDRESS: SELLER, ANCHOR_PRIVATE_KEY: "11".repeat(32) })).toThrow(
      /must not be the seller account/,
    );
    expect(() => loadConfig({ ...base, AUDIT_ANCHOR_INTERVAL_MINUTES: "hourly" })).toThrow(/whole number/);
    const on = loadConfig({ ...base, AUDIT_ANCHOR_INTERVAL_MINUTES: "60", ANCHOR_ADDRESS: "anchorer", ANCHOR_PRIVATE_KEY: "11".repeat(32) });
    expect(on.anchor).toMatchObject({ intervalMinutes: 60, address: "anchorer" });
  });

  it("anchors the current head on start and never logs the key", async () => {
    const store = new MemoryAuditStore();
    await store.append({ id: "00000000-0000-0000-0000-000000000001", finished_at: "t", result: { status: "verified", billable: true }, payment: { settlement_status: "settled", transaction: null } } as unknown as AuditRecord);
    const sent: Array<{ seq: number; head: string }> = [];
    const lines: string[] = [];
    const opts = {
      store, publicUrl: GW, intervalMinutes: 60, sender: "anchorer", privateKey: "11".repeat(32), chain: { network: "ccd:4221332d34e1694168c2a0c0b3fd0f27" },
      log: (l: string) => lines.push(l),
      submit: async (p: { seq: number; head: string }) => (sent.push({ seq: p.seq, head: p.head }), "ee".repeat(32)),
      lastAnchored: async () => null,
    };
    const stop = startAnchorJob(opts);
    await new Promise((r) => setTimeout(r, 10));
    stop();
    expect(sent).toEqual([{ seq: 1, head: (await store.head())!.record_hash }]);
    expect(lines.join("\n")).toMatch(/head #1 .* anchored/);
    expect(lines.join("\n")).not.toContain("11".repeat(32));
  });
});

describe("the periodic job after a restart", () => {
  it("does not pay to anchor a head that is already anchored on chain, and still anchors a new one", async () => {
    const store = new MemoryAuditStore();
    await store.append({ id: "00000000-0000-0000-0000-000000000002", finished_at: "t", result: { status: "verified", billable: true }, payment: { settlement_status: "settled", transaction: null } } as unknown as AuditRecord);
    const anchored = (await store.head())!.record_hash;
    const sent: string[] = [];
    const run = async (lastAnchored: () => Promise<string | null>) => {
      const stop = startAnchorJob({
        store, publicUrl: GW, intervalMinutes: 60, sender: "anchorer", privateKey: "11".repeat(32), chain: { network: "ccd:x" },
        log: () => {}, submit: async (p) => (sent.push(p.head), "ee".repeat(32)), lastAnchored,
      });
      await new Promise((r) => setTimeout(r, 10));
      stop();
    };
    await run(async () => anchored);
    expect(sent).toEqual([]);
    await run(async () => { throw new Error("wallet-proxy down"); }); // unknown: anchor rather than leave a gap
    expect(sent).toEqual([anchored]);
  });
});

describe("finding the periodic job's anchors on chain (not only the listed ones)", () => {
  const GW = "https://gw.test";
  const tx = (id: number, seq: number, o: { gateway?: string; type?: string; outcome?: string } = {}) => ({
    id, transactionHash: `${id}`.padStart(64, "0"), blockTime: 1_765_000_000 + id,
    details: { type: o.type ?? "registerData", outcome: o.outcome ?? "success", registeredData: encodeAnchor(anchorPayload(o.gateway ?? GW, seq, "ab".repeat(32))).toString("hex") },
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps only successful RegisterData transactions holding this gateway's payload", () => {
    const found = anchorsInTransactions([tx(1, 10), tx(2, 20, { gateway: "https://other.test" }), tx(3, 30, { type: "transfer" }), tx(4, 40, { outcome: "reject" })], "anchorAcct", `${GW}/`);
    expect(found).toEqual([{ gateway: GW, seq: 10, head: "ab".repeat(32), tx: tx(1, 10).transactionHash, sender: "anchorAcct", anchored_at: new Date((1_765_000_001) * 1000).toISOString(), note: "found on chain" }]);
  });

  it("pages through the account's transactions on the wallet-proxy, oldest first", async () => {
    const pages = [Array.from({ length: 100 }, (_, i) => tx(i + 1, i + 1)), [tx(101, 101)]];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ transactions: pages[urls.length - 1] ?? [] }), { status: 200 });
    });
    const found = await discoverAnchors("anchorAcct", GW, { network: "ccd:x", walletProxyUrl: "https://wp.test" });
    expect(found.map((a) => a.seq)).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
    expect(urls).toEqual(["https://wp.test/v1/accTransactions/anchorAcct?limit=100&order=a", "https://wp.test/v1/accTransactions/anchorAcct?limit=100&order=a&from=100"]);
  });
});
