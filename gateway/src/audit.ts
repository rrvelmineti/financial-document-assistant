/**
 * Tamper-evident audit log, written for every request to the paid route.
 *
 * Each record is serialised as canonical JSON (keys sorted, no whitespace) and chained:
 *   record_hash = sha256(prev_hash + record_json)
 * so the chain head commits to every earlier record. In Postgres the table is also append-only
 * (a trigger rejects UPDATE and DELETE). The fields follow EU AI Act Article 12(3): period of use,
 * reference data checked, input that led to the result, and who was involved.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pg from "pg";

export const GENESIS_HASH = "0".repeat(64);
const LOCK_KEY = 4020_8004; // pg_advisory_xact_lock key that serialises appends

export type SettlementStatus = "settled" | "not_charged" | "settle_failed" | "not_attempted" | "unknown";

/** What the verifier checked for one answer (engine `verification`). */
export interface VerificationSummary {
  verifier_version: string | null;
  citations_checked: number;
  citations_verified: number;
  figures_checked: number;
  figures_verified: number;
}

/** One citation as kept in the audit record. `title` and `source_url` were added later: older records lack them. */
export interface AuditCitation {
  document_id: unknown;
  document_sha256: unknown;
  filename: unknown;
  page: unknown;
  quote: unknown;
  title?: unknown;
  source_url?: unknown;
}

export interface AuditRecord {
  v: 1;
  id: string;
  started_at: string;
  finished_at: string;
  agent: { name: string; network: string; token_address: string | null; agent_id: string | null; endpoint: string };
  /** `transport` and `tool` are set only on MCP calls; HTTP records are unchanged. */
  request: { question: string; question_sha256: string; document_ids: number[] | null; transport?: "mcp"; tool?: string };
  result: {
    status: string;
    billable: boolean;
    billing_reason: string;
    answer: string | null;
    answer_sha256: string | null;
    reason: string | null;
    citations: AuditCitation[];
    rejected_citations: number;
    documents_checked: Array<{ id: number; sha256: string }>;
    passages_retrieved: unknown[];
    model: string | null;
    verifier_version: string | null;
    engine_release: string | null;
    engine_question_id: number | null;
    engine_latency_ms: number | null;
    /** Added with source links; absent in older records. */
    verification?: VerificationSummary | null;
  };
  payment: {
    scheme: string;
    network: string;
    asset: string;
    amount: string;
    pay_to: string;
    payer: string | null;
    settlement_status: SettlementStatus;
    transaction: string | null;
    error: string | null;
  };
}

export interface StoredAudit {
  seq: number;
  id: string;
  record: AuditRecord;
  record_json: string;
  prev_hash: string;
  record_hash: string;
}

export interface AuditStore {
  append(record: AuditRecord): Promise<StoredAudit>;
  get(id: string): Promise<StoredAudit | null>;
  head(): Promise<{ seq: number; record_hash: string } | null>;
  list(afterSeq: number, limit: number): Promise<StoredAudit[]>;
  /** The newest `limit` records, newest first. */
  latest(limit: number): Promise<StoredAudit[]>;
  close(): Promise<void>;
}

/** JSON with object keys sorted at every level and undefined values dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Cannot hash a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function chainHash(prevHash: string, recordJson: string): string {
  return sha256Hex(prevHash + recordJson);
}

/** Recompute a run of consecutive records; returns the first broken seq, or null if all are intact. */
export function verifyChain(records: StoredAudit[], expectedPrev = GENESIS_HASH): { ok: boolean; brokenAt: number | null } {
  let prev = expectedPrev;
  for (const r of records) {
    if (r.prev_hash !== prev || chainHash(r.prev_hash, r.record_json) !== r.record_hash) {
      return { ok: false, brokenAt: r.seq };
    }
    prev = r.record_hash;
  }
  return { ok: true, brokenAt: null };
}

/** In-memory store for tests and local runs without a database. */
export class MemoryAuditStore implements AuditStore {
  private rows: StoredAudit[] = [];

  async append(record: AuditRecord): Promise<StoredAudit> {
    const record_json = canonicalJson(record);
    const prev_hash = this.rows.at(-1)?.record_hash ?? GENESIS_HASH;
    const row = { seq: this.rows.length + 1, id: record.id, record, record_json, prev_hash, record_hash: chainHash(prev_hash, record_json) };
    this.rows.push(row);
    return row;
  }
  async get(id: string) {
    return this.rows.find((r) => r.id === id) ?? null;
  }
  async head() {
    const last = this.rows.at(-1);
    return last ? { seq: last.seq, record_hash: last.record_hash } : null;
  }
  async list(afterSeq: number, limit: number) {
    return this.rows.filter((r) => r.seq > afterSeq).slice(0, limit);
  }
  async latest(limit: number) {
    return this.rows.slice(-limit).reverse();
  }
  async close() {}
}

export class PgAuditStore implements AuditStore {
  constructor(private pool: pg.Pool) {}

  static async connect(databaseUrl: string, migrationsDir = resolve("migrations")): Promise<PgAuditStore> {
    const ssl = /sslmode=require|render\.com/.test(databaseUrl) ? { rejectUnauthorized: false } : undefined;
    const pool = new pg.Pool({ connectionString: databaseUrl, ssl, max: 5 });
    for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort()) {
      await pool.query(await readFile(join(migrationsDir, file), "utf8"));
    }
    return new PgAuditStore(pool);
  }

  async append(record: AuditRecord): Promise<StoredAudit> {
    const record_json = canonicalJson(record);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
      const last = await client.query<{ record_hash: string }>("SELECT record_hash FROM audit_records ORDER BY seq DESC LIMIT 1");
      const prev_hash = last.rows[0]?.record_hash ?? GENESIS_HASH;
      const record_hash = chainHash(prev_hash, record_json);
      const inserted = await client.query<{ seq: string }>(
        `INSERT INTO audit_records (id, created_at, status, billable, settlement_status, payer, transaction, record_json, prev_hash, record_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING seq`,
        [record.id, record.finished_at, record.result.status, record.result.billable, record.payment.settlement_status,
         record.payment.payer, record.payment.transaction, record_json, prev_hash, record_hash],
      );
      await client.query("COMMIT");
      return { seq: Number(inserted.rows[0].seq), id: record.id, record, record_json, prev_hash, record_hash };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private static row(r: { seq: string; id: string; record_json: string; prev_hash: string; record_hash: string }): StoredAudit {
    return { seq: Number(r.seq), id: r.id, record: JSON.parse(r.record_json), record_json: r.record_json, prev_hash: r.prev_hash, record_hash: r.record_hash };
  }

  async get(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const r = await this.pool.query("SELECT seq, id, record_json, prev_hash, record_hash FROM audit_records WHERE id = $1", [id]);
    return r.rows[0] ? PgAuditStore.row(r.rows[0]) : null;
  }

  async head() {
    const r = await this.pool.query("SELECT seq, record_hash FROM audit_records ORDER BY seq DESC LIMIT 1");
    return r.rows[0] ? { seq: Number(r.rows[0].seq), record_hash: r.rows[0].record_hash } : null;
  }

  async list(afterSeq: number, limit: number) {
    const r = await this.pool.query(
      "SELECT seq, id, record_json, prev_hash, record_hash FROM audit_records WHERE seq > $1 ORDER BY seq LIMIT $2",
      [afterSeq, limit],
    );
    return r.rows.map(PgAuditStore.row);
  }

  async latest(limit: number) {
    const r = await this.pool.query("SELECT seq, id, record_json, prev_hash, record_hash FROM audit_records ORDER BY seq DESC LIMIT $1", [limit]);
    return r.rows.map(PgAuditStore.row);
  }

  async close() {
    await this.pool.end();
  }
}
