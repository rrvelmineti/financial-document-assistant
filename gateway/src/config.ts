import { resolve } from "node:path";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";

/** The CIS-8004 Agent Registry contract on Concordium testnet (`<12802,0>`). */
export const TESTNET_REGISTRY = { index: 12802n, subindex: 0n };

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
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} must be set.`);
  return value;
}

function positiveMs(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer number of milliseconds.`);
  return Number(raw);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const price = env.PRICE_AMOUNT?.trim() || "50000"; // 0.05 CCD
  if (!/^[1-9]\d*$/.test(price)) throw new Error("PRICE_AMOUNT must be a positive integer in the asset's smallest unit.");
  return {
    port: Number(env.PORT || 4021),
    publicUrl: (env.PUBLIC_URL?.trim() || `http://localhost:${env.PORT || 4021}`).replace(/\/$/, ""),
    engineUrl: required(env, "ENGINE_URL").replace(/\/$/, ""),
    internalApiKey: env.INTERNAL_API_KEY?.trim() || "",
    facilitatorUrl: required(env, "FACILITATOR_URL").replace(/\/$/, ""),
    facilitatorToken: env.FACILITATOR_TOKEN?.trim() || "",
    network: env.NETWORK?.trim() || CONCORDIUM_TESTNET_CAIP2,
    sellerAddress: required(env, "SELLER_ADDRESS"),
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
  };
}
