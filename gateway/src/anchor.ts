/**
 * On-chain anchoring of the audit chain head.
 *
 * The hash chain (audit.ts) lets anyone check that no record was changed after the fact, but the operator
 * controls the whole table and could rewrite every record and the head together. Anchoring publishes the head
 * at a point in time in a Concordium RegisterData transaction, so a later rewrite of anything up to that record
 * no longer matches what is on chain: `npm run audit:verify` replays the chain and checks every listed anchor.
 *
 * The registered data is one CBOR text string (CCDScan and CCDExplorer show it as text) holding canonical JSON:
 *   {"app":"verifiedanswers-audit","gateway":"https://…","head":"<record_hash>","seq":<n>,"v":1}
 *
 * Who signs. Today the owner anchors at checkpoints with `npm run audit:anchor` from their own machine, signing
 * with the seller account (SELLER_PRIVATE_KEY or SELLER_WALLET_FILE). That key also controls agent 1843's registry
 * entry, so it never goes on the internet-facing gateway. The gateway has a periodic job for production
 * (AUDIT_ANCHOR_INTERVAL_MINUTES), off by default; it only runs with a dedicated anchoring account
 * (ANCHOR_ADDRESS + ANCHOR_PRIVATE_KEY) and refuses the seller account. See docs/TESTNET-SETUP.md, section 5.
 */
import {
  AccountAddress,
  type AccountSigner,
  type AccountTransaction,
  AccountTransactionType,
  buildBasicAccountSigner,
  DataBlob,
  SequenceNumber,
  serializeAccountTransaction,
  signTransaction,
  TransactionExpiry,
  TransactionHash,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { getConcordiumGrpcUrl, getExplorerTxUrl, parseGrpcUrl } from "@x402/concordium";
import { type AuditStore, canonicalJson } from "./audit.js";

export const ANCHOR_APP = "verifiedanswers-audit";
/** RegisterData accepts at most 256 bytes. */
const MAX_DATA = 256;

export interface AnchorPayload {
  app: typeof ANCHOR_APP;
  v: 1;
  /** Public base URL of the gateway whose chain this is. */
  gateway: string;
  seq: number;
  /** record_hash of record `seq`: commits to every record up to and including it. */
  head: string;
}

/** One anchor as listed in docs/evidence/audit-anchors.json. */
export interface AnchorEntry {
  gateway: string;
  seq: number;
  head: string;
  tx: string;
  sender: string;
  anchored_at: string;
  /** Why this checkpoint, e.g. "after re-pin" (optional). */
  note?: string;
}

export function anchorPayload(gateway: string, seq: number, head: string): AnchorPayload {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Anchor seq must be a positive integer, not ${seq}.`);
  if (!/^[0-9a-f]{64}$/.test(head)) throw new Error("Anchor head must be a lowercase 64-hex SHA-256.");
  return { app: ANCHOR_APP, v: 1, gateway: gateway.replace(/\/+$/, ""), seq, head };
}

/** CBOR major type 3 (text string) around the canonical JSON of the payload. */
export function encodeAnchor(payload: AnchorPayload): Buffer {
  const text = Buffer.from(canonicalJson(payload), "utf8");
  const header =
    text.length < 24 ? Buffer.from([0x60 + text.length])
    : text.length < 256 ? Buffer.from([0x78, text.length])
    : Buffer.from([0x79, text.length >> 8, text.length & 0xff]);
  const out = Buffer.concat([header, text]);
  if (out.length > MAX_DATA) throw new Error(`Anchor data is ${out.length} bytes; RegisterData takes at most ${MAX_DATA}. Shorten PUBLIC_URL.`);
  return out;
}

/** The payload in registered data (hex or bytes), or null when it is not one of our anchors. */
export function decodeAnchor(data: string | Uint8Array): AnchorPayload | null {
  const buf = typeof data === "string" ? Buffer.from(data, "hex") : Buffer.from(data);
  if (!buf.length || buf[0] >> 5 !== 3) return null;
  const info = buf[0] & 0x1f;
  let len: number, start: number;
  if (info < 24) [len, start] = [info, 1];
  else if (info === 24) [len, start] = [buf[1], 2];
  else if (info === 25) [len, start] = [buf.readUInt16BE(1), 3];
  else return null;
  if (buf.length !== start + len) return null;
  try {
    const p = JSON.parse(buf.subarray(start).toString("utf8")) as AnchorPayload;
    if (p?.app !== ANCHOR_APP || p.v !== 1 || typeof p.gateway !== "string") return null;
    return anchorPayload(p.gateway, p.seq, p.head);
  } catch {
    return null;
  }
}

export interface ChainOptions {
  /** CAIP-2 network id, for the default gRPC endpoint and explorer links. */
  network: string;
  /** "grpc" (default) or "wallet-proxy" (HTTPS only, for networks that block gRPC on :20000). */
  submit?: "grpc" | "wallet-proxy";
  grpcUrl?: string;
  walletProxyUrl?: string;
}

const walletProxyBase = (o: ChainOptions) => (o.walletProxyUrl || "https://wallet-proxy.testnet.concordium.com").replace(/\/+$/, "");

export function chainOptionsFromEnv(network: string, env: NodeJS.ProcessEnv = process.env): ChainOptions {
  return {
    network,
    submit: env.CCD_SUBMIT === "wallet-proxy" ? "wallet-proxy" : "grpc",
    grpcUrl: env.CCD_GRPC_URL?.trim() || undefined,
    walletProxyUrl: env.CCD_WALLET_PROXY_URL?.trim() || undefined,
  };
}

function grpc(o: ChainOptions): ConcordiumGRPCNodeClient {
  const [host, port] = parseGrpcUrl(o.grpcUrl || getConcordiumGrpcUrl(o.network as `${string}:${string}`));
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 20_000 });
}

async function walletProxy<T>(o: ChainOptions, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${walletProxyBase(o)}${path}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`wallet-proxy ${path}: HTTP ${res.status} ${text}`);
  return JSON.parse(text) as T;
}

export function explorerTx(network: string, hash: string): string {
  return getExplorerTxUrl(network as `${string}:${string}`, hash) ?? hash;
}

/** Sign and submit a RegisterData transaction, wait for finalization and return its hash. */
export async function submitAnchor(payload: AnchorPayload, signer: AccountSigner, sender: string, o: ChainOptions): Promise<string> {
  const address = AccountAddress.fromBase58(sender);
  const bytes = encodeAnchor(payload);
  const data = new DataBlob(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) as ArrayBuffer);
  const build = (nonce: SequenceNumber.Type): AccountTransaction => ({
    type: AccountTransactionType.RegisterData,
    header: { sender: address, nonce, expiry: TransactionExpiry.futureMinutes(10) },
    payload: { data },
  });

  if (o.submit === "wallet-proxy") {
    const { nonce } = await walletProxy<{ nonce: number }>(o, `/v0/accNonce/${sender}`);
    const tx = build(SequenceNumber.create(nonce));
    const raw = serializeAccountTransaction(tx, await signTransaction(tx, signer));
    const { submissionId: hash } = await walletProxy<{ submissionId: string }>(o, "/v0/submitRawTransaction", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(raw),
    });
    type Status = { status: string; outcome?: string; rejectReason?: unknown };
    const deadline = Date.now() + 180_000;
    for (;;) {
      const s = await walletProxy<Status>(o, `/v0/submissionStatus/${hash}`);
      if (s.status === "finalized") {
        if (s.outcome !== "success") throw new Error(`Anchor ${hash} was rejected on chain: ${JSON.stringify(s.rejectReason ?? s)}`);
        return hash;
      }
      if (Date.now() > deadline) throw new Error(`Anchor ${hash} not finalized after 180 s (last status: ${s.status}).`);
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }

  const client = grpc(o);
  const { nonce } = await client.getNextAccountNonce(address);
  const tx = build(nonce);
  const txHash = await client.sendAccountTransaction(tx, await signTransaction(tx, signer));
  const outcome = await client.waitForTransactionFinalization(txHash, 120_000);
  const summary = outcome.summary as { transactionType?: string; rejectReason?: unknown };
  const hash = TransactionHash.toHexString(txHash);
  if (summary.transactionType !== "registerData") throw new Error(`Anchor ${hash} was rejected on chain: ${JSON.stringify(summary.rejectReason ?? summary.transactionType)}`);
  return hash;
}

/** What a finalized anchor transaction says on chain. */
export interface OnChainAnchor {
  sender: string;
  payload: AnchorPayload | null;
}

/** Read the registered data and sender of a finalized transaction; null if it is not a finalized RegisterData. */
export async function readAnchor(hash: string, o: ChainOptions): Promise<OnChainAnchor | null> {
  if (o.submit === "wallet-proxy") {
    const s = await walletProxy<{ status: string; outcome?: string; sender?: string }>(o, `/v0/submissionStatus/${hash}`);
    if (s.status !== "finalized" || s.outcome !== "success" || !s.sender) return null;
    // submissionStatus has no data; the sender's transaction list has it (details.registeredData, hex).
    type Tx = { id: number; transactionHash: string; details?: { type?: string; registeredData?: string } };
    let from: number | null = null;
    for (let pages = 0; pages < 50; pages++) {
      const q: string = `limit=100&order=d${from === null ? "" : `&from=${from}`}`;
      const page: { transactions: Tx[] } = await walletProxy<{ transactions: Tx[] }>(o, `/v1/accTransactions/${s.sender}?${q}`);
      const hit = page.transactions.find((t) => t.transactionHash === hash);
      if (hit) {
        const data = hit.details?.type === "registerData" ? hit.details.registeredData : undefined;
        return data ? { sender: s.sender, payload: decodeAnchor(data) } : null;
      }
      if (page.transactions.length < 100) return null;
      from = page.transactions.at(-1)!.id;
    }
    return null;
  }
  const status = (await grpc(o).getBlockItemStatus(TransactionHash.fromHexString(hash))) as {
    status: string;
    outcome?: { summary: { transactionType?: string; sender?: AccountAddress.Type; dataRegistered?: { data: string } } };
  };
  const summary = status.status === "finalized" ? status.outcome?.summary : undefined;
  if (summary?.transactionType !== "registerData" || !summary.dataRegistered || !summary.sender) return null;
  return { sender: AccountAddress.toBase58(summary.sender), payload: decodeAnchor(summary.dataRegistered.data) };
}

/** One entry of the wallet-proxy's account transaction list (/v1/accTransactions), as far as anchors need it. */
export interface WalletProxyTx {
  id: number;
  transactionHash: string;
  blockTime?: number;
  details?: { type?: string; outcome?: string; registeredData?: string };
}

/** This gateway's anchors among an account's transactions: successful RegisterData holding our payload. */
export function anchorsInTransactions(txs: WalletProxyTx[], sender: string, gateway: string): AnchorEntry[] {
  const out: AnchorEntry[] = [];
  const base = gateway.replace(/\/+$/, "");
  for (const t of txs) {
    if (t.details?.type !== "registerData" || !t.details.registeredData || (t.details.outcome && t.details.outcome !== "success")) continue;
    const p = decodeAnchor(t.details.registeredData);
    if (!p || p.gateway !== base) continue;
    const at = typeof t.blockTime === "number" ? new Date(t.blockTime * 1000).toISOString() : "";
    out.push({ gateway: base, seq: p.seq, head: p.head, tx: t.transactionHash, sender, anchored_at: at, note: "found on chain" });
  }
  return out;
}

/**
 * Every anchor of `gateway` that `account` registered on chain, oldest first, read from the wallet-proxy's
 * transaction list (HTTPS). This is how the periodic anchoring job's anchors are found: they are not added to
 * docs/evidence/audit-anchors.json, but the anchoring account is published (GET /audit/anchoring, the Agent Card).
 */
export async function discoverAnchors(account: string, gateway: string, o: ChainOptions, maxPages = 50): Promise<AnchorEntry[]> {
  const found: AnchorEntry[] = [];
  let from: number | null = null;
  for (let pages = 0; pages < maxPages; pages++) {
    const q: string = `limit=100&order=a${from === null ? "" : `&from=${from}`}`;
    const page: { transactions: WalletProxyTx[] } = await walletProxy<{ transactions: WalletProxyTx[] }>(o, `/v1/accTransactions/${account}?${q}`);
    found.push(...anchorsInTransactions(page.transactions, account, gateway));
    if (page.transactions.length < 100) break;
    from = page.transactions.at(-1)!.id;
  }
  return found.sort((a, b) => a.seq - b.seq);
}

export interface AnchorCheck {
  ok: boolean;
  problem: string | null;
}

/**
 * Check one listed anchor against what is on chain and against the replayed chain:
 * the transaction holds this gateway's payload, was sent by the listed account, and its head is the
 * record_hash the gateway serves today at that seq.
 */
export function checkAnchor(entry: AnchorEntry, onChain: OnChainAnchor | null, recordHashAt: (seq: number) => string | undefined): AnchorCheck {
  const fail = (problem: string): AnchorCheck => ({ ok: false, problem });
  if (!onChain) return fail("not a finalized RegisterData transaction");
  if (!onChain.payload) return fail("registered data is not a VerifiedAnswers anchor");
  const p = onChain.payload;
  if (onChain.sender !== entry.sender) return fail(`sent by ${onChain.sender}, not the listed ${entry.sender}`);
  if (p.gateway !== entry.gateway.replace(/\/+$/, "") || p.seq !== entry.seq || p.head !== entry.head) return fail("on-chain payload differs from the listed anchor");
  const served = recordHashAt(p.seq);
  if (served === undefined) return fail(`the gateway has no record #${p.seq} any more`);
  if (served !== p.head) return fail(`record #${p.seq} now hashes to ${served}, but ${p.head} was anchored: the chain was rewritten`);
  return { ok: true, problem: null };
}

export interface AnchorJobOptions {
  store: AuditStore;
  publicUrl: string;
  intervalMinutes: number;
  sender: string;
  privateKey: string;
  chain: ChainOptions;
  log?: (line: string) => void;
  /** Tests only: replaces the on-chain submission. */
  submit?: typeof submitAnchor;
  /**
   * The head this account anchored last, read once before the first anchor (default: discoverAnchors on chain), so a
   * restart does not pay to anchor the same head again. A failure to read it is logged and treated as "none".
   */
  lastAnchored?: () => Promise<string | null>;
}

/**
 * The periodic anchor job (production only, off unless AUDIT_ANCHOR_INTERVAL_MINUTES is set): every interval,
 * anchor the head if it moved since the last anchor. Returns a stop function. Never logs the key.
 */
export function startAnchorJob(opts: AnchorJobOptions): () => void {
  const log = opts.log ?? ((l: string) => console.log(l));
  const signer = buildBasicAccountSigner(opts.privateKey);
  let last: string | null = null;
  let known = false;
  let running = false;
  const lastAnchored = opts.lastAnchored ?? (async () => (await discoverAnchors(opts.sender, opts.publicUrl, opts.chain)).at(-1)?.head ?? null);
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!known) {
        known = true;
        last = await lastAnchored().catch((e) => (log(`[anchor] could not read the last anchor: ${(e as Error).message}`), null));
      }
      const head = await opts.store.head();
      if (!head || head.record_hash === last) return;
      const tx = await (opts.submit ?? submitAnchor)(anchorPayload(opts.publicUrl, head.seq, head.record_hash), signer, opts.sender, opts.chain);
      last = head.record_hash;
      log(`[anchor] head #${head.seq} ${head.record_hash} anchored: ${explorerTx(opts.chain.network, tx)}`);
    } catch (error) {
      log(`[anchor] failed: ${(error as Error).message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMinutes * 60_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
