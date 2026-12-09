/**
 * Hash-chained audit log, written for every request to the paid route.
 *
 * Each record is serialised as canonical JSON (keys sorted, no whitespace) and chained:
 *   record_hash = sha256(prev_hash + record_json)
 * so the chain head commits to every earlier record. In Postgres the table is also append-only
 * (a trigger rejects UPDATE and DELETE). The fields follow EU AI Act Article 12(3): period of use,
 * reference data checked, input that led to the result, and who was involved.
 *
 * Private by default (record v2). The hashed, public record_json holds only what anyone may see: id, time,
 * verdict, billable, settlement status, transaction, and a commitment to the private part:
 *   private_json       = canonical_json({ salt, record })   (record: the full record, question and payer included)
 *   private_commitment = sha256(private_json)
 * The random salt stops anyone guessing a short question or a known payer address against the commitment.
 * Anyone can verify the whole chain from the public parts; whoever may open a record (the payer with its
 * receipt, the operator, or anyone for the demo buyer's records) also checks sha256(private_json).
 * Records written before v2 (v1) hashed the full record directly; see privacy.ts for how they are shown.
 */
import { createHash, randomBytes } from "node:crypto";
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
  /** null on free outcomes, which keep only `quote_sha256` (from 2026-12-08). */
  quote: unknown;
  quote_sha256?: unknown;
  title?: unknown;
  source_url?: unknown;
}

/** The full record. v1 records were hashed as they are; v2 records are sealed (see sealRecord). */
export interface AuditRecord {
  v: 1 | 2;
  id: string;
  started_at: string;
  finished_at: string;
  agent: { name: string; network: string; token_address: string | null; agent_id: string | null; endpoint: string };
  /** `transport` is set only on MCP calls (with `tool`) and A2A calls (with `method`, `task_id`); HTTP records are unchanged. */
  request: { question: string; question_sha256: string; document_ids: number[] | null; transport?: "mcp" | "a2a"; tool?: string; method?: string; task_id?: string };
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
  /** Only on records of the fault-injection demo: what the engine altered (never charged). */
  fault_injection?: { requested: true; applied: boolean; original: string | null; injected: string | null; reason: string | null };
  /**
   * Only when the gateway requires buyer identity proofs (REQUIRE_BUYER_PROOF): whether the payer's zero-knowledge
   * proof was verified, missing or invalid. No attribute, credential or issuer is stored, only this outcome.
   */
  buyer_proof?: BuyerProofOutcome;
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

/** The public, hashed half of a v2 record. */
export interface PublicRecord {
  v: 2;
  id: string;
  finished_at: string;
  verdict: string;
  billable: boolean;
  settlement_status: SettlementStatus;
  transaction: string | null;
  private_commitment: string;
  /** Only on records of the fault-injection demo, so anyone can see why that answer was withheld. */
  fault_injection?: true;
  /** Only when buyer identity proofs are required: the outcome of the buyer's proof check. */
  buyer_proof?: BuyerProofOutcome;
}

export type BuyerProofOutcome = "verified" | "missing" | "invalid";

export interface StoredAudit {
  seq: number;
  id: string;
  /** The full record: parsed from private_json for v2, from record_json for v1. */
  record: AuditRecord;
  /** Exactly what was hashed into the chain. */
  record_json: string;
  prev_hash: string;
  record_hash: string;
  /** v2 only: canonical_json({ salt, record }), committed to by record_json's private_commitment. */
  private_json: string | null;
  /** SHA-256 of the payer's receipt token (not part of the chain), or null. */
  receipt_sha256: string | null;
}

export interface AppendOptions {
  /** SHA-256 of the receipt token returned to the payer, so it can open its own record later. */
  receiptSha256?: string | null;
}

export interface AuditStore {
  append(record: AuditRecord, opts?: AppendOptions): Promise<StoredAudit>;
  get(id: string): Promise<StoredAudit | null>;
  head(): Promise<{ seq: number; record_hash: string } | null>;
  list(afterSeq: number, limit: number): Promise<StoredAudit[]>;
  /** The newest `limit` records, newest first. */
  latest(limit: number): Promise<StoredAudit[]>;
  close(): Promise<void>;
}

/** How often an audit write failed after every retry, for /health. */
export interface AuditWriteStats {
  failures: number;
  last_error: string | null;
  last_failed_at: string | null;
}

/**
 * The same store, with each append retried (`attempts` in all, with a growing delay) and every final failure
 * counted. The answer is delivered before its record is written, so a lost write must at least be visible on
 * /health rather than only in a log line.
 */
export function withAppendRetries(store: AuditStore, opts: { attempts?: number; delayMs?: number } = {}): AuditStore & { writeStats: AuditWriteStats } {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const delayMs = opts.delayMs ?? 200;
  const writeStats: AuditWriteStats = { failures: 0, last_error: null, last_failed_at: null };
  const append: AuditStore["append"] = async (record, appendOpts) => {
    let lastError: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await store.append(record, appendOpts);
      } catch (e) {
        lastError = e;
        // The write may have committed and only the reply was lost: a retry would then hit the unique id. A record
        // already stored under this id is that write, so it is a success, not a failure.
        const existing = await store.get(record.id).catch(() => null);
        if (existing) return existing;
        if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
      }
    }
    writeStats.failures++;
    writeStats.last_error = lastError instanceof Error ? lastError.message : String(lastError);
    writeStats.last_failed_at = new Date().toISOString();
    throw lastError;
  };
  return {
    writeStats,
    append,
    get: (id) => store.get(id),
    head: () => store.head(),
    list: (afterSeq, limit) => store.list(afterSeq, limit),
    latest: (limit) => store.latest(limit),
    close: () => store.close(),
  };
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

/** Split a full record into its public, hashed half and its salted private half. */
export function sealRecord(record: AuditRecord, salt = randomBytes(32).toString("hex")): { record_json: string; private_json: string } {
  const full: AuditRecord = { ...record, v: 2 };
  const private_json = canonicalJson({ salt, record: full });
  const pub: PublicRecord = {
    v: 2,
    id: full.id,
    finished_at: full.finished_at,
    verdict: full.result.status,
    billable: full.result.billable,
    settlement_status: full.payment.settlement_status,
    transaction: full.payment.transaction,
    private_commitment: sha256Hex(private_json),
    ...(full.fault_injection ? { fault_injection: true as const } : {}),
    ...(full.buyer_proof ? { buyer_proof: full.buyer_proof } : {}),
  };
  return { record_json: canonicalJson(pub), private_json };
}

/** The full record behind a stored row. */
export function fullRecord(record_json: string, private_json: string | null): AuditRecord {
  return private_json ? (JSON.parse(private_json) as { record: AuditRecord }).record : (JSON.parse(record_json) as AuditRecord);
}

/** One row as a verifier sees it: record_json is null when a v1 record is redacted; private_json only when opened. */
export interface ChainRow {
  seq: number;
  prev_hash: string;
  record_hash: string;
  record_json?: string | null;
  private_json?: string | null;
}

export interface ChainCheck {
  ok: boolean;
  /** The first seq whose hash, link or commitment does not check out. */
  brokenAt: number | null;
  /** Records whose hash was recomputed from record_json. */
  hashed: number;
  /** Redacted v1 records: only their link to the previous record could be checked. */
  linkedOnly: number;
  /** v2 records whose private part was opened and matched its commitment. */
  opened: number;
}

/**
 * Recompute a run of consecutive records. Every record's prev_hash must be the previous record_hash; every
 * record_json must hash to its record_hash; every opened private part must match its commitment.
 */
export function verifyChain(records: ChainRow[], expectedPrev = GENESIS_HASH): ChainCheck {
  let prev = expectedPrev;
  let hashed = 0, linkedOnly = 0, opened = 0;
  const broken = (seq: number): ChainCheck => ({ ok: false, brokenAt: seq, hashed, linkedOnly, opened });
  for (const r of records) {
    if (r.prev_hash !== prev) return broken(r.seq);
    if (typeof r.record_json === "string") {
      if (chainHash(r.prev_hash, r.record_json) !== r.record_hash) return broken(r.seq);
      hashed++;
      if (typeof r.private_json === "string") {
        let commitment: unknown;
        try {
          commitment = (JSON.parse(r.record_json) as { private_commitment?: unknown }).private_commitment;
        } catch {
          return broken(r.seq);
        }
        if (commitment !== sha256Hex(r.private_json)) return broken(r.seq);
        opened++;
      }
    } else linkedOnly++;
    prev = r.record_hash;
  }
  return { ok: true, brokenAt: null, hashed, linkedOnly, opened };
}

/** In-memory store for tests and local runs without a database. */
export class MemoryAuditStore implements AuditStore {
  private rows: StoredAudit[] = [];

  async append(record: AuditRecord, opts: AppendOptions = {}): Promise<StoredAudit> {
    const { record_json, private_json } = sealRecord(record);
    const prev_hash = this.rows.at(-1)?.record_hash ?? GENESIS_HASH;
    const row: StoredAudit = {
      seq: this.rows.length + 1, id: record.id, record: fullRecord(record_json, private_json), record_json, prev_hash,
      record_hash: chainHash(prev_hash, record_json), private_json, receipt_sha256: opts.receiptSha256 ?? null,
    };
    this.rows.push(row);
    return row;
  }

  /** Tests and local runs only: add a row as it was hashed (e.g. a v1 record), bypassing sealing. */
  appendRaw(row: Omit<StoredAudit, "seq" | "prev_hash" | "record_hash" | "record">): StoredAudit {
    const prev_hash = this.rows.at(-1)?.record_hash ?? GENESIS_HASH;
    const stored: StoredAudit = {
      ...row, seq: this.rows.length + 1, record: fullRecord(row.record_json, row.private_json), prev_hash,
      record_hash: chainHash(prev_hash, row.record_json),
    };
    this.rows.push(stored);
    return stored;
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

  async append(record: AuditRecord, opts: AppendOptions = {}): Promise<StoredAudit> {
    const { record_json, private_json } = sealRecord(record);
    const receipt_sha256 = opts.receiptSha256 ?? null;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
      const last = await client.query<{ record_hash: string }>("SELECT record_hash FROM audit_records ORDER BY seq DESC LIMIT 1");
      const prev_hash = last.rows[0]?.record_hash ?? GENESIS_HASH;
      const record_hash = chainHash(prev_hash, record_json);
      const inserted = await client.query<{ seq: string }>(
        `INSERT INTO audit_records (id, created_at, status, billable, settlement_status, payer, transaction, record_json, prev_hash, record_hash, private_json, receipt_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING seq`,
        [record.id, record.finished_at, record.result.status, record.result.billable, record.payment.settlement_status,
         record.payment.payer, record.payment.transaction, record_json, prev_hash, record_hash, private_json, receipt_sha256],
      );
      await client.query("COMMIT");
      return {
        seq: Number(inserted.rows[0].seq), id: record.id, record: fullRecord(record_json, private_json), record_json, prev_hash, record_hash,
        private_json, receipt_sha256,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  private static row(r: {
    seq: string; id: string; record_json: string; prev_hash: string; record_hash: string; private_json: string | null; receipt_sha256: string | null;
  }): StoredAudit {
    return {
      seq: Number(r.seq), id: r.id, record: fullRecord(r.record_json, r.private_json), record_json: r.record_json, prev_hash: r.prev_hash,
      record_hash: r.record_hash, private_json: r.private_json ?? null, receipt_sha256: r.receipt_sha256?.trim() || null,
    };
  }

  async get(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const r = await this.pool.query("SELECT seq, id, record_json, prev_hash, record_hash, private_json, receipt_sha256 FROM audit_records WHERE id = $1", [id]);
    return r.rows[0] ? PgAuditStore.row(r.rows[0]) : null;
  }

  async head() {
    const r = await this.pool.query("SELECT seq, record_hash FROM audit_records ORDER BY seq DESC LIMIT 1");
    return r.rows[0] ? { seq: Number(r.rows[0].seq), record_hash: r.rows[0].record_hash } : null;
  }

  async list(afterSeq: number, limit: number) {
    const r = await this.pool.query(
      "SELECT seq, id, record_json, prev_hash, record_hash, private_json, receipt_sha256 FROM audit_records WHERE seq > $1 ORDER BY seq LIMIT $2",
      [afterSeq, limit],
    );
    return r.rows.map(PgAuditStore.row);
  }

  async latest(limit: number) {
    const r = await this.pool.query("SELECT seq, id, record_json, prev_hash, record_hash, private_json, receipt_sha256 FROM audit_records ORDER BY seq DESC LIMIT $1", [limit]);
    return r.rows.map(PgAuditStore.row);
  }

  async close() {
    await this.pool.end();
  }
}
