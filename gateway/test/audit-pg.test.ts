/** Postgres audit store. Runs only when TEST_DATABASE_URL is set (CI provides one). */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { type AuditRecord, canonicalJson, chainHash, GENESIS_HASH, PgAuditStore, sha256Hex, verifyChain } from "../src/audit.js";

const url = process.env.TEST_DATABASE_URL;

function record(id: string, status = "answered"): AuditRecord {
  return {
    v: 1, id, started_at: "2026-12-06T00:00:00.000Z", finished_at: "2026-12-06T00:00:01.000Z",
    agent: { name: "VerifiedAnswers", network: "ccd:test", token_address: null, agent_id: null, endpoint: "http://x/ask" },
    request: { question: "q?", question_sha256: "0".repeat(64), document_ids: null },
    result: {
      status, billable: status === "answered", billing_reason: "r", answer: null, answer_sha256: null, reason: null, citations: [],
      rejected_citations: 0, documents_checked: [], passages_retrieved: [], model: null, verifier_version: null, engine_release: null,
      engine_question_id: null, engine_latency_ms: null,
    },
    payment: { scheme: "exact", network: "ccd:test", asset: "CCD", amount: "50000", pay_to: "S", payer: "B", settlement_status: "settled", transaction: "tx", error: null },
  };
}

describe.skipIf(!url)("PgAuditStore", () => {
  let store: PgAuditStore;
  const legacyId = "00000000-0000-4000-8000-0000000000aa";
  beforeAll(async () => {
    // Start from the table as it is live today: migration 001 only, holding a v1 record.
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query("DROP TABLE IF EXISTS audit_records");
    await admin.query(await readFile("migrations/001_audit.sql", "utf8"));
    const legacy = canonicalJson(record(legacyId));
    await admin.query(
      "INSERT INTO audit_records (id, status, billable, settlement_status, payer, transaction, record_json, prev_hash, record_hash) VALUES ($1,'answered',true,'settled','B','tx',$2,$3,$4)",
      [legacyId, legacy, GENESIS_HASH, chainHash(GENESIS_HASH, legacy)],
    );
    await admin.end();
    store = await PgAuditStore.connect(url!);
    await PgAuditStore.connect(url!).then((s) => s.close()); // migrations are idempotent
  });
  afterAll(() => store?.close());

  it("chains concurrent appends without forking", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    await Promise.all(ids.map((id, i) => store.append(record(id, i % 2 ? "answered" : "not_found"))));
    const rows = await store.list(0, 100);
    expect(rows).toHaveLength(21);
    expect(verifyChain(rows)).toMatchObject({ ok: true, hashed: 21 });
    // the v1 record written before migration 002 reads back as it was hashed
    expect(rows[0]).toMatchObject({ id: legacyId, private_json: null, receipt_sha256: null, record: { v: 1, request: { question: "q?" } } });
    // new records are sealed: the question is only in the private half, committed to by the public one
    for (const r of rows.slice(1)) {
      expect(r.record_json).not.toContain("q?");
      expect(JSON.parse(r.record_json).private_commitment).toBe(sha256Hex(r.private_json!));
    }
    expect((await store.head())!.record_hash).toBe(rows.at(-1)!.record_hash);
    expect((await store.latest(3)).map((r) => r.seq)).toEqual(rows.slice(-3).reverse().map((r) => r.seq));
    expect((await store.get(ids[3]))!.record.id).toBe(ids[3]);
    expect(await store.get("not-a-uuid")).toBeNull();
  });

  it("keeps the payer's receipt hash with the record", async () => {
    const id = "00000000-0000-4000-8000-0000000000bb";
    await store.append(record(id), { receiptSha256: "e".repeat(64) });
    expect((await store.get(id))!.receipt_sha256).toBe("e".repeat(64));
  });

  it("refuses to change or delete records", async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await expect(client.query("UPDATE audit_records SET billable = false")).rejects.toThrow(/append-only/);
    await expect(client.query("DELETE FROM audit_records")).rejects.toThrow(/append-only/);
    await expect(client.query("TRUNCATE audit_records")).rejects.toThrow(/append-only/);
    await client.end();
  });
});
