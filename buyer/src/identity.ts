/**
 * Concordium zero-knowledge identity proofs for x402 (seller and buyer side).
 *
 * A proof is a Concordium verifiable presentation (Web3 ID, V0) made by the Concordium Wallet for Web on our
 * /prove page. It proves facts about the identity behind ONE account credential through range and non-membership
 * proofs only, so no attribute is revealed:
 *   adult               dob in [18000101, today - 18 years + 1 day)      (the SDK's addMinimumAge)
 *   id-document-valid   idDocExpiresAt in [proof day + 90 days, 99990101)
 *   not-sanctioned      nationality and countryOfResidence each NOT in a list of sanctioned countries
 *                       (non-membership proofs; the list is SANCTIONED_COUNTRIES, default DEFAULT_SANCTIONED)
 *
 * The challenge binds the proof to its use (names from x402 issue #4182):
 *   seller  sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>")
 *   buyer   sha256("concordium-x402-buyer-proof:v1|<network>|<account>")
 *
 * verifyProof checks the binding, the issuer, that the statements still imply the required facts today, has
 * Concordium's hosted testnet verifier check the cryptography against the chain (it does NOT check the challenge,
 * the statements or the issuer: we do), and that the credential belongs to the expected account.
 *
 * The hosted verifier's answer can be cached (verifierCache): the same proof file is presented on every paid call,
 * and its cryptography does not change. The local checks (binding, issuer, facts as of today, account) still run on
 * every call; only the network round trip is reused, for at most the cache's lifetime, so a credential revoked on
 * chain is noticed within that time.
 *
 * The same module is in gateway/src/identity.ts and buyer/src/identity.ts (the packages share no code): keep
 * the two identical (a test in each package checks this).
 */
import { createHash } from "node:crypto";
import { AccountAddress } from "@concordium/web-sdk";

export const IDENTITY_FACTS = ["adult", "id-document-valid", "not-sanctioned"] as const;
export type Fact = (typeof IDENTITY_FACTS)[number];
/** The default: adult only. The seller's test identity has no ID-document expiry date; PROOF_FACTS=adult,id-document-valid adds it. */
export const DEFAULT_FACTS: Fact[] = ["adult"];

/**
 * not-sanctioned: ISO 3166-1 alpha-2 codes a buyer or seller must be neither a national nor a resident of. A
 * demonstration list of countries under broad EU, UK, UN or US sanctions programmes, not legal advice: an operator
 * sets its own with SANCTIONED_COUNTRIES. A proof passes when its excluded set contains every code of the checker's list.
 */
export const DEFAULT_SANCTIONED = ["BY", "CU", "IR", "KP", "RU", "SY"];

/** "kp, ir" -> ["IR", "KP"]; unset/empty -> the default. Throws on anything but two-letter codes. */
export function parseCountries(raw: string | undefined, name = "SANCTIONED_COUNTRIES"): string[] {
  const parts = (raw ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (parts.length === 0) return [...DEFAULT_SANCTIONED];
  for (const p of parts) if (!/^[A-Z]{2}$/.test(p)) throw new Error(`${name}: "${p}" is not an ISO 3166-1 alpha-2 country code.`);
  return [...new Set(parts)].sort();
}

/** Concordium's hosted Web3 ID verifier on testnet (concordium-web3id/services/web3id-verifier). */
export const DEFAULT_VERIFIER_URL = "https://web3id-verifier.testnet.concordium.com/v0/verify";
/** Identity providers on testnet (wallet-proxy /v2/ip_info): Test IDP Personal, Test IDP Business, Digital Trust Solutions, Global FinReg, Dataspike. */
export const TESTNET_ISSUERS = [0, 2, 3, 4, 5];
/** Genesis block of testnet, as the wallet's getSelectedChain() returns it. */
export const TESTNET_GENESIS_HASH = "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796";
/** The CAIP-2 id of testnet: the first 32 hex characters of the genesis hash. */
export const TESTNET_CAIP2 = `ccd:${TESTNET_GENESIS_HASH.slice(0, 32)}`;
/** /prove proves that the ID document stays valid at least this many days past the proof day. */
export const ID_EXPIRY_DAYS = 90;
export const SELLER_PROOF_PATH = "/.well-known/concordium-proof.json";
export const SELLER_PROOF_TYPE = "concordium-x402-seller-proof";
export const BUYER_PROOF_TYPE = "concordium-x402-buyer-proof";
/** The x402 extension key for the buyer requirement (PaymentRequired.extensions) and proof (PaymentPayload.extensions). */
export const BUYER_PROOF_EXTENSION = "concordium-buyer-proof";
const VERIFIER_TIMEOUT_MS = 5_000;

export type Role = "seller" | "buyer";

/** "adult,id-document-valid" -> facts; unset/empty -> the default. Throws on an unknown fact. */
export function parseFacts(raw: string | undefined, name = "PROOF_FACTS"): Fact[] {
  const parts = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return [...DEFAULT_FACTS];
  const out: Fact[] = [];
  for (const p of parts) {
    if (!(IDENTITY_FACTS as readonly string[]).includes(p)) throw new Error(`${name}: unknown fact "${p}" (known: ${IDENTITY_FACTS.join(", ")}).`);
    if (!out.includes(p as Fact)) out.push(p as Fact);
  }
  return IDENTITY_FACTS.filter((f) => out.includes(f));
}

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export const sellerBinding = (network: string, origin: string, payTo: string) => `concordium-x402-seller-proof:v1|${network}|${origin}|${payTo}`;
export const buyerBinding = (network: string, account: string) => `concordium-x402-buyer-proof:v1|${network}|${account}`;
export const sellerChallenge = (network: string, origin: string, payTo: string) => sha256Hex(sellerBinding(network, origin, payTo));
export const buyerChallenge = (network: string, account: string) => sha256Hex(buyerBinding(network, account));

// ---- dates (UTC, YYYYMMDD as the identity attributes use) ----

export function ymd(d: Date): string {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}
export const isoDay = (yyyymmdd: string) => `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
function addDays(d: Date, days: number): Date {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() + days);
  return x;
}
/** Exclusive upper bound on dob for "18 or over on `today`": today - 18 years + 1 day (as the SDK's addMinimumAge). */
export function adultDobUpper(today: Date): string {
  const x = new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
  x.setUTCDate(x.getUTCDate() + 1);
  return ymd(x);
}

// ---- statements ----

export interface AtomicStatement {
  type: string;
  attributeTag: string;
  lower?: string;
  upper?: string;
  set?: string[];
}
export interface CredentialStatement {
  idQualifier: { type: "cred"; issuers: number[] };
  statement: AtomicStatement[];
}

/** The statements /prove asks the wallet for: range proofs only, nothing revealed. */
export function identityStatements(facts: Fact[], today: Date, expiryDays = ID_EXPIRY_DAYS, sanctioned: string[] = DEFAULT_SANCTIONED): CredentialStatement[] {
  const statement: AtomicStatement[] = [];
  if (facts.includes("adult")) statement.push({ type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: adultDobUpper(today) });
  if (facts.includes("id-document-valid"))
    statement.push({ type: "AttributeInRange", attributeTag: "idDocExpiresAt", lower: ymd(addDays(today, expiryDays)), upper: "99990101" });
  if (facts.includes("not-sanctioned"))
    for (const attributeTag of SANCTION_ATTRIBUTES) statement.push({ type: "AttributeNotInSet", attributeTag, set: [...sanctioned].sort() });
  if (statement.length === 0) throw new Error("No facts to prove.");
  return [{ idQualifier: { type: "cred", issuers: [...TESTNET_ISSUERS] }, statement }];
}

/** The day the proof's ID-document fact runs out (YYYY-MM-DD), or null when it proves no such fact. */
export function proofValidTo(facts: Fact[], today: Date, expiryDays = ID_EXPIRY_DAYS): string | null {
  return facts.includes("id-document-valid") ? isoDay(ymd(addDays(today, expiryDays))) : null;
}

/** not-sanctioned is proved by one non-membership statement for each of these attributes. */
export const SANCTION_ATTRIBUTES = ["nationality", "countryOfResidence"] as const;

/** Which facts these statements prove as of `today` (against `sanctioned`), and until when the ID-document fact holds. */
export function factsProved(statements: AtomicStatement[], today: Date, sanctioned: string[] = DEFAULT_SANCTIONED): { facts: Fact[]; validTo: string | null } {
  const facts: Fact[] = [];
  let validTo: string | null = null;
  const dateLike = (s: unknown): s is string => typeof s === "string" && /^\d{8}$/.test(s);
  for (const s of statements) {
    if (s?.type !== "AttributeInRange" || !dateLike(s.lower) || !dateLike(s.upper)) continue;
    // dob < upper <= today - 18y + 1d  =>  born on or before today - 18y: 18 or over today.
    if (s.attributeTag === "dob" && s.upper <= adultDobUpper(today) && !facts.includes("adult")) facts.push("adult");
    // idDocExpiresAt >= lower >= today  =>  the document has not expired.
    if (s.attributeTag === "idDocExpiresAt" && s.lower >= ymd(today) && !facts.includes("id-document-valid")) {
      facts.push("id-document-valid");
      validTo = isoDay(s.lower);
    }
  }
  // nationality and countryOfResidence each outside a set that contains every sanctioned country.
  const excludes = (tag: string) => statements.some((s) => s?.type === "AttributeNotInSet" && s.attributeTag === tag && Array.isArray(s.set)
    && sanctioned.every((c) => s.set!.map((x) => String(x).toUpperCase()).includes(c)));
  if (SANCTION_ATTRIBUTES.every(excludes)) facts.push("not-sanctioned");
  return { facts: IDENTITY_FACTS.filter((f) => facts.includes(f)), validTo };
}

// ---- credential -> account ----

/** The account an account credential opened: its address is sha256(credId) (web-sdk getAccountAddress). */
export function accountOfInitialCredential(credIdHex: string): string {
  const hash = createHash("sha256").update(Buffer.from(credIdHex, "hex")).digest();
  return AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(hash).buffer));
}

// ---- the proof file ----

export interface Presentation {
  presentationContext: string;
  type: string;
  proof: unknown;
  verifiableCredential: Array<{
    issuer: string;
    type?: unknown;
    credentialSubject: { id: string; proof: unknown; statement: AtomicStatement[] };
  }>;
}

/** What /prove downloads. No personal data: range proofs only, and a credential id that is public on chain. */
export interface ProofFile {
  version: 1;
  type: typeof SELLER_PROOF_TYPE | typeof BUYER_PROOF_TYPE;
  network: string;
  origin?: string;
  payTo?: string;
  account?: string;
  facts: Fact[];
  binding: string;
  challenge: string;
  created: string;
  validTo: string | null;
  issuers: number[];
  verifier: string;
  presentation: Presentation;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ProofResult {
  ok: boolean;
  checks: Check[];
  /** The first failed check's detail ("" when ok). */
  reason: string;
  facts: Fact[];
  /** IdP index that issued the identity (e.g. 0 = Test IDP). */
  issuer: number | null;
  validTo: string | null;
  account: string | null;
}

export interface VerifyOptions {
  role: Role;
  network: string;
  /** Seller: the origin the proof must be bound to (scheme://host[:port]). */
  origin?: string;
  /** Seller: payTo. Buyer: the paying account. The credential must belong to this account. */
  account: string;
  /** Facts that must hold. */
  facts: Fact[];
  today?: Date;
  verifierUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** not-sanctioned: the countries the proof must exclude (default DEFAULT_SANCTIONED). */
  sanctioned?: string[];
  /** Reuse the hosted verifier's answer for a proof it already accepted (see verifierCache). */
  cache?: VerifierCache;
  /** Optional lookup for credentials that are not the account's first (gRPC getAccountInfo by credential id). */
  accountOfCred?: (credIdHex: string) => Promise<string | null>;
}

/** Accepted proofs by the SHA-256 of their presentation: what the hosted verifier said, and when. */
export interface VerifierCache {
  get(key: string): string | undefined;
  set(key: string, detail: string): void;
  readonly size: number;
}

/**
 * An in-memory cache of the hosted verifier's acceptances, each kept for `ttlMs` (default 10 minutes). Only
 * acceptances are cached: a refusal or an unreachable verifier is asked again next time. At most `max` entries.
 */
export function verifierCache(ttlMs = 10 * 60_000, now: () => number = Date.now, max = 1000): VerifierCache {
  const entries = new Map<string, { detail: string; until: number }>();
  return {
    get(key) {
      const e = entries.get(key);
      if (!e) return undefined;
      if (e.until <= now()) return void entries.delete(key);
      return e.detail;
    },
    set(key, detail) {
      if (ttlMs <= 0) return;
      if (entries.size >= max) entries.delete(entries.keys().next().value as string);
      entries.set(key, { detail, until: now() + ttlMs });
    },
    get size() {
      return entries.size;
    },
  };
}

function networkName(caip2: string): string | null {
  return caip2 === TESTNET_CAIP2 ? "testnet" : null; // testnet only
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** The presentation inside a proof file (or a bare presentation). */
export function presentationOf(file: unknown): Presentation | null {
  const f = file as Partial<ProofFile> & Partial<Presentation>;
  const p = (f && typeof f === "object" && "presentation" in f ? f.presentation : f) as Presentation | undefined;
  if (!p || typeof p !== "object" || p.type !== "VerifiablePresentation" || typeof p.presentationContext !== "string" || !Array.isArray(p.verifiableCredential))
    return null;
  return p;
}

/** Verify a proof file for its use. Never throws; a verifier timeout or error is a failure. */
export async function verifyProof(file: unknown, o: VerifyOptions): Promise<ProofResult> {
  const today = o.today ?? new Date();
  const checks: Check[] = [];
  const result = (extra: Partial<ProofResult> = {}): ProofResult => {
    const failed = checks.find((c) => !c.ok);
    return { ok: !failed, checks, reason: failed?.detail ?? "", facts: [], issuer: null, validTo: null, account: null, ...extra };
  };
  const add = (name: string, ok: boolean, detail: string) => (checks.push({ name, ok, detail }), ok);

  const presentation = presentationOf(file);
  const wantType = o.role === "seller" ? SELLER_PROOF_TYPE : BUYER_PROOF_TYPE;
  const declared = (file as Partial<ProofFile> | null)?.type;
  if (!add("proof file", Boolean(presentation) && (declared === undefined || declared === wantType),
    presentation ? (declared && declared !== wantType ? `a ${declared}, not a ${wantType}` : "a Concordium verifiable presentation") : "not a Concordium verifiable presentation"))
    return result();
  const creds = presentation!.verifiableCredential;
  if (!add("one credential", creds.length === 1, creds.length === 1 ? "one account credential" : `${creds.length} credentials (expected exactly one account credential)`)) return result();
  const vc = creds[0];

  const net = networkName(o.network);
  const did = /^did:ccd:([a-z]+):cred:([0-9a-f]{96})$/.exec(vc.credentialSubject?.id ?? "");
  if (!add("network", Boolean(net) && did?.[1] === net, did ? `credential on ${did[1]}${net ? "" : `; ${o.network} is not supported (testnet only)`}` : "not an account credential (did:ccd:<network>:cred:<id>)"))
    return result();
  const credId = did![2];

  const challenge = o.role === "seller" ? sellerChallenge(o.network, o.origin ?? "", o.account) : buyerChallenge(o.network, o.account);
  const binding = o.role === "seller" ? sellerBinding(o.network, o.origin ?? "", o.account) : buyerBinding(o.network, o.account);
  add("bound to this use", presentation!.presentationContext === challenge,
    presentation!.presentationContext === challenge ? `challenge = sha256("${binding}")` : `the challenge is not sha256("${binding}")`);

  const idp = /^did:ccd:[a-z]+:idp:(\d+)$/.exec(vc.issuer ?? "");
  const issuer = idp ? Number(idp[1]) : null;
  add("identity provider", issuer !== null && TESTNET_ISSUERS.includes(issuer), issuer !== null ? `identity provider ${issuer}` : `unexpected issuer ${vc.issuer}`);

  const statements = Array.isArray(vc.credentialSubject?.statement) ? vc.credentialSubject.statement : [];
  const reveals = statements.filter((s) => s?.type === "RevealAttribute").map((s) => s.attributeTag);
  const proved = factsProved(statements, today, o.sanctioned);
  const missing = o.facts.filter((f) => !proved.facts.includes(f));
  add("facts", missing.length === 0 && reveals.length === 0,
    reveals.length ? `reveals ${reveals.join(", ")} (only range and membership proofs are accepted)`
      : missing.length ? `does not prove ${missing.join(", ")} as of ${isoDay(ymd(today))}${missing.includes("id-document-valid") ? " (ID-document proof missing or past its date)" : ""}${missing.includes("not-sanctioned") ? ` (nationality and country of residence must each be proved outside ${(o.sanctioned ?? DEFAULT_SANCTIONED).join(", ")})` : ""}`
        : `${proved.facts.join(", ")}${proved.validTo ? `; ID document valid until at least ${proved.validTo}` : ""}; nothing revealed`);

  if (checks.some((c) => !c.ok)) return result({ facts: proved.facts, issuer, validTo: proved.validTo });

  // Concordium's hosted verifier: the zero-knowledge proofs, the credential on chain and active, the network.
  const url = o.verifierUrl || DEFAULT_VERIFIER_URL;
  const cacheKey = sha256Hex(`${url}|${JSON.stringify(canonical(presentation))}`);
  const cached = o.cache?.get(cacheKey);
  let verified = cached !== undefined;
  let detail = cached !== undefined ? `${cached} (cached)` : "";
  if (!verified) try {
    const res = await (o.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(presentation),
      signal: AbortSignal.timeout(o.timeoutMs ?? VERIFIER_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) detail = `the verifier refused it (HTTP ${res.status}: ${text.slice(0, 160).replace(/^"|"$/g, "")})`;
    else {
      const body = JSON.parse(text) as { challenge?: string; credentialStatements?: Array<{ id?: string; statement?: unknown }>; block?: string };
      const cs = body.credentialStatements ?? [];
      if (body.challenge !== challenge) detail = "the verifier's answer is for another challenge";
      else if (cs.length !== 1 || cs[0].id !== vc.credentialSubject.id || !sameJson(cs[0].statement, statements)) detail = "the verifier's answer is for other statements";
      else {
        verified = true;
        detail = `Concordium's testnet verifier checked the proofs at block ${String(body.block ?? "?").slice(0, 16)}…`;
        o.cache?.set(cacheKey, detail);
      }
    }
  } catch (e) {
    detail = `the verifier could not be reached (${e instanceof Error ? e.message : String(e)})`;
  }
  if (!add("zero-knowledge proofs", verified, detail)) return result({ facts: proved.facts, issuer, validTo: proved.validTo });

  // The credential must belong to the expected account.
  let owner = accountOfInitialCredential(credId);
  if (owner !== o.account && o.accountOfCred) owner = (await o.accountOfCred(credId).catch(() => null)) ?? owner;
  add("account", owner === o.account, owner === o.account ? `credential belongs to ${o.account}` : `credential belongs to ${owner}, not ${o.account}`);
  return result({ facts: proved.facts, issuer, validTo: proved.validTo, account: owner });
}
