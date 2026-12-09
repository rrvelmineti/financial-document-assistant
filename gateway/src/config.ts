import { resolve } from "node:path";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { DEFAULT_VERIFIER_URL, type Fact, parseCountries, parseFacts } from "./identity.js";

/** The CIS-8004 Agent Registry contract on Concordium testnet (`<12802,0>`), the default TRUSTED_REGISTRY. */
export const DEFAULT_TRUSTED_REGISTRY = `${CONCORDIUM_TESTNET_CAIP2}:12802.0`;

/** A CIS-8004 registry contract, written CAIP-10 style as `<chain>:<index>.<subindex>`. */
export interface Registry {
  /** CAIP-2 chain id, e.g. ccd:4221332d34e1694168c2a0c0b3fd0f27 */
  chain: string;
  index: bigint;
  subindex: bigint;
  /** The value as written, e.g. ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0 */
  caip10: string;
}

/** Parse `ccd:<32 hex genesis>:<index>.<subindex>`; throws on anything else. */
export function parseRegistry(value: string): Registry {
  const m = /^(ccd:[0-9a-f]{32}):(\d+)\.(\d+)$/.exec(value.trim());
  if (!m) throw new Error(`TRUSTED_REGISTRY must look like ${DEFAULT_TRUSTED_REGISTRY} (<chain>:<index>.<subindex>), not "${value}".`);
  return { chain: m[1], index: BigInt(m[2]), subindex: BigInt(m[3]), caip10: `${m[1]}:${BigInt(m[2])}.${BigInt(m[3])}` };
}

export interface Config {
  port: number;
  /** Public base URL of this gateway, e.g. https://va-gateway.onrender.com */
  publicUrl: string;
  engineUrl: string;
  internalApiKey: string;
  facilitatorUrl: string;
  facilitatorToken: string;
  /** CAIP-2 network id; testnet by default. */
  network: string;
  /** Seller account that receives payments (also the agent's on-chain `agentWallet`). */
  sellerAddress: string;
  /** Price per verified answer, in the asset's smallest unit (microCCD for CCD). */
  priceAmount: string;
  priceAsset: string;
  maxTimeoutSeconds: number;
  /** How long to wait for the engine's answer. Long enough for a Render free instance to wake (~50 s). */
  engineTimeoutMs: number;
  /** Per-request timeout for the facilitator (verify, settle, supported); also covers a cold start. */
  facilitatorTimeoutMs: number;
  databaseUrl: string;
  agentCardPath: string;
  /** CIS-2 token address of the registered agent (optional until registration). */
  agentTokenAddress: string;
  agentId: string;
  /** Concordium's public badge check service, shown live on /dashboard. */
  badgeCheckUrl: string;
  /** The demo buyer's account: its audit records are public demo data ("" for none). */
  demoBuyerAddress: string;
  /** Operator token that opens every audit record ("" disables operator access). Never logged. */
  adminToken: string;
  /** The CIS-8004 registry the agent is registered in (TRUSTED_REGISTRY); on the same chain as `network`. */
  trustedRegistry: Registry;
  /** DEMO_FAULT_INJECTION=1: buyers may ask for the labelled fault-injection demo. Off by default. */
  demoFaultInjection: boolean;
  /**
   * Periodic on-chain anchoring of the audit head by a dedicated anchoring account (AUDIT_ANCHOR_INTERVAL_MINUTES with
   * ANCHOR_ADDRESS and ANCHOR_PRIVATE_KEY): null = off when unset. The live gateway runs it; the owner also anchors
   * checkpoints with `npm run audit:anchor`; see anchor.ts. Never the seller key: that key controls the registry entry
   * and stays off this internet-facing server.
   */
  anchor: { intervalMinutes: number; address: string; privateKey: string } | null;
  /** PROOF_FACTS: the identity facts proofs must show (default adult; adult,id-document-valid to also require a valid ID document); /prove asks for these. */
  proofFacts: Fact[];
  /**
   * REQUIRE_BUYER_PROOF=1: every paid request must carry the buyer's zero-knowledge identity proof (x402 extension
   * concordium-buyer-proof), checked before the facilitator verifies or settles anything. Off by default.
   */
  requireBuyerProof: boolean;
  /** CONCORDIUM_VERIFIER_URL: Concordium's Web3 ID verifier (default: the hosted testnet one). */
  verifierUrl: string;
  /** not-sanctioned: countries a proof must exclude (SANCTIONED_COUNTRIES). */
  sanctionedCountries?: string[];
  /** How long an accepted buyer proof's hosted-verifier result is reused (seconds; 0 = never). */
  verifierCacheSeconds?: number;
  /** SELLER_PROOF_PATH: the seller's identity proof made on /prove, served at /.well-known/concordium-proof.json. */
  sellerProofPath: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

/** VERIFIER_CACHE_SECONDS: a whole number of seconds, 0 to 86400; default 600. */
function cacheSeconds(raw: string | undefined): number {
  const v = raw?.trim();
  if (!v) return 600;
  if (!/^\d+$/.test(v) || Number(v) > 86_400) throw new Error("VERIFIER_CACHE_SECONDS must be a whole number of seconds from 0 to 86400.");
  return Number(v);
}

function positiveMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer number of milliseconds.`);
  return Number(raw);
}

/** AUDIT_ANCHOR_INTERVAL_MINUTES unset or 0 = off. When on, a dedicated ANCHOR_ADDRESS + ANCHOR_PRIVATE_KEY is required. */
function anchorConfig(env: NodeJS.ProcessEnv, sellerAddress: string): Config["anchor"] {
  const raw = env.AUDIT_ANCHOR_INTERVAL_MINUTES?.trim() || "0";
  if (!/^\d+$/.test(raw)) throw new Error("AUDIT_ANCHOR_INTERVAL_MINUTES must be a whole number of minutes (0 or unset = off).");
  const intervalMinutes = Number(raw);
  if (intervalMinutes === 0) return null;
  const address = env.ANCHOR_ADDRESS?.trim() || "";
  const privateKey = env.ANCHOR_PRIVATE_KEY?.trim() || "";
  if (!address || !privateKey) throw new Error("AUDIT_ANCHOR_INTERVAL_MINUTES needs a dedicated anchoring account: set ANCHOR_ADDRESS and ANCHOR_PRIVATE_KEY.");
  if (address === sellerAddress) {
    throw new Error("ANCHOR_ADDRESS must not be the seller account: its key controls the agent's registry entry and stays off the gateway. Use a dedicated anchoring account.");
  }
  return { intervalMinutes, address, privateKey };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const price = env.PRICE_AMOUNT?.trim() || "50000"; // 0.05 CCD
  if (!/^[1-9]\d*$/.test(price)) throw new Error("PRICE_AMOUNT must be a positive integer in the asset's smallest unit.");
  const network = env.NETWORK?.trim() || CONCORDIUM_TESTNET_CAIP2;
  const trustedRegistry = parseRegistry(env.TRUSTED_REGISTRY?.trim() || DEFAULT_TRUSTED_REGISTRY);
  if (trustedRegistry.chain !== network) throw new Error(`TRUSTED_REGISTRY is on ${trustedRegistry.chain}, but NETWORK is ${network}.`);
  const sellerAddress = required(env, "SELLER_ADDRESS");
  return {
    port: Number(env.PORT || 4021),
    publicUrl: (env.PUBLIC_URL?.trim() || `http://localhost:${env.PORT || 4021}`).replace(/\/$/, ""),
    engineUrl: required(env, "ENGINE_URL").replace(/\/$/, ""),
    internalApiKey: env.INTERNAL_API_KEY?.trim() || "",
    facilitatorUrl: required(env, "FACILITATOR_URL").replace(/\/$/, ""),
    facilitatorToken: env.FACILITATOR_TOKEN?.trim() || "",
    network,
    sellerAddress,
    priceAmount: price,
    priceAsset: env.PRICE_ASSET?.trim() || "CCD",
    maxTimeoutSeconds: Number(env.MAX_TIMEOUT_SECONDS || 120),
    engineTimeoutMs: positiveMs(env, "ENGINE_TIMEOUT_MS", 90_000),
    facilitatorTimeoutMs: positiveMs(env, "FACILITATOR_TIMEOUT_MS", 90_000),
    databaseUrl: env.DATABASE_URL?.trim() || "",
    agentCardPath: resolve(env.AGENT_CARD_PATH?.trim() || "agent-card.json"), // relative to gateway/
    agentTokenAddress: env.AGENT_TOKEN_ADDRESS?.trim() || "",
    agentId: env.AGENT_ID?.trim() || "",
    badgeCheckUrl: (env.BADGE_CHECK_URL?.trim() || "https://agent-registry-mcp.concordium.com").replace(/\/+$/, ""),
    demoBuyerAddress: env.DEMO_BUYER_ADDRESS?.trim() || "",
    adminToken: env.ADMIN_TOKEN?.trim() || "",
    trustedRegistry,
    demoFaultInjection: env.DEMO_FAULT_INJECTION?.trim() === "1",
    anchor: anchorConfig(env, sellerAddress),
    proofFacts: parseFacts(env.PROOF_FACTS),
    requireBuyerProof: env.REQUIRE_BUYER_PROOF?.trim() === "1",
    verifierUrl: env.CONCORDIUM_VERIFIER_URL?.trim() || DEFAULT_VERIFIER_URL,
    verifierCacheSeconds: cacheSeconds(env.VERIFIER_CACHE_SECONDS),
    sanctionedCountries: parseCountries(env.SANCTIONED_COUNTRIES),
    sellerProofPath: resolve(env.SELLER_PROOF_PATH?.trim() || "concordium-proof.json"), // relative to gateway/
  };
}
