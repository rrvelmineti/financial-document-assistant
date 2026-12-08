import { describe, expect, it } from "vitest";
import { type AnchorEntry, anchorPayload, checkAnchor, decodeAnchor, encodeAnchor, startAnchorJob } from "../src/anchor.js";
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
    };
    const stop = startAnchorJob(opts);
    await new Promise((r) => setTimeout(r, 10));
    stop();
    expect(sent).toEqual([{ seq: 1, head: (await store.head())!.record_hash }]);
    expect(lines.join("\n")).toMatch(/head #1 .* anchored/);
    expect(lines.join("\n")).not.toContain("11".repeat(32));
  });
});
