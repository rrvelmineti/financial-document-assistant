import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkOwnRecord, fetchOwnRecord, ownRecordVerdict, RECEIPT_HEADER } from "../src/audit.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const PREV = "a".repeat(64);
const privateJson = JSON.stringify({ record: { payment: { payer: "4buyer" }, request: { question: "q?", transport: "mcp" } }, salt: "5".repeat(64) });
const recordJson = JSON.stringify({ billable: true, finished_at: "t", id: "r1", private_commitment: sha(privateJson), settlement_status: "settled", transaction: "tx1", v: 2, verdict: "answered" });
const opened = { seq: 7, id: "r1", prev_hash: PREV, record_hash: sha(PREV + recordJson), record_json: recordJson, private_json: privateJson, visibility: "payer" };

describe("checking our own audit record", () => {
  it("opens it with the receipt and checks the hash, the commitment and what we saw", async () => {
    let sent: string | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = (init.headers as Record<string, string>)[RECEIPT_HEADER];
      return new Response(JSON.stringify(opened));
    }) as typeof fetch;
    const c = (await fetchOwnRecord("http://g/audit/r1", "tok", fetchImpl))!;
    expect(sent).toBe("tok");
    expect(c).toMatchObject({ seq: 7, intact: true, committed: true, visibility: "payer", transaction: "tx1", question: "q?", transport: "mcp" });
    expect(ownRecordVerdict(c, { transaction: "tx1", question: "q?", transport: "mcp" })).toEqual({ ok: true, problems: [] });
  });

  it("catches a changed private part, a wrong transaction and a receipt that did not open the record", () => {
    const tampered = checkOwnRecord({ ...opened, private_json: privateJson.replace("q?", "other") })!;
    expect(tampered.committed).toBe(false);
    expect(ownRecordVerdict(tampered, { transaction: "tx1" }).problems).toContain("private part does not match its commitment");
    expect(ownRecordVerdict(checkOwnRecord(opened)!, { transaction: "" }).ok).toBe(false);
    const { private_json: _p, ...closed } = opened;
    const pub = checkOwnRecord({ ...closed, visibility: "public" })!;
    expect(pub).toMatchObject({ intact: true, committed: null, question: null });
    expect(ownRecordVerdict(pub, { transaction: "tx1" }).problems).toEqual(["the receipt did not open the record"]);
  });

  it("still reads a v1 record, which hashed the full record", () => {
    const v1 = JSON.stringify({ v: 1, payment: { settlement_status: "not_charged", transaction: null }, request: { question: "q?" } });
    const c = checkOwnRecord({ seq: 1, prev_hash: PREV, record_hash: sha(PREV + v1), record_json: v1 })!;
    expect(c).toMatchObject({ intact: true, committed: null, settlement_status: "not_charged", transaction: null, question: "q?", transport: "http" });
    expect(ownRecordVerdict(c, { transaction: "", question: "q?" }).ok).toBe(true);
  });
});
