/**
 * Finding and trusting a seller through the Concordium Agent Registry (CIS-8004).
 *
 * Trust is anchored in the registry contract, not in anything the seller says about itself:
 *   1. the agent NFT exists in the known registry contract and is Active;
 *   2. the card served at its agent_uri hashes to the metadata_hash pinned on chain;
 *   3. the card carries a well-formed "Verified by Concordium" badge naming this token and registry,
 *      and Concordium's hosted checker agrees (badge_valid);
 *   4. the on-chain agentWallet is where we will send money (checked again before every payment).
 * Every Concordium account owner has been identified by an identity provider, so the agent's owner
 * is an identified party, without the buyer learning who they are.
 */
import { createHash } from "node:crypto";

export const MCP_URL = process.env.CONCORDIUM_MCP_URL || "https://agent-registry-mcp.concordium.com/mcp";
export const MCP_NETWORK = process.env.CONCORDIUM_MCP_NETWORK || "testnet";
export const TESTNET_CAIP2 = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
export const DEFAULT_TRUSTED_REGISTRY = `${TESTNET_CAIP2}:12802.0`;

/** A CIS-8004 registry contract: CAIP-2 chain, contract index and subindex. */
export interface Registry {
  chain: string;
  index: number;
  subindex: number;
  /** As the card and badge write it: <chain>:<index>.<subindex> */
  caip10: string;
}

/** Parse `ccd:<32 hex genesis>:<index>.<subindex>`; throws on anything else. */
export function parseRegistry(value: string): Registry {
  const m = /^(ccd:[0-9a-f]{32}):(\d+)\.(\d+)$/.exec(value.trim());
  if (!m || !Number.isSafeInteger(Number(m[2])) || !Number.isSafeInteger(Number(m[3])))
    throw new Error(`TRUSTED_REGISTRY must look like ${DEFAULT_TRUSTED_REGISTRY} (<chain>:<index>.<subindex>), not "${value}".`);
  const [index, subindex] = [Number(m[2]), Number(m[3])];
  return { chain: m[1], index, subindex, caip10: `${m[1]}:${index}.${subindex}` };
}

/** The CIS-8004 registry we trust (TRUSTED_REGISTRY, default testnet <12802,0>). */
export const REGISTRY = parseRegistry(process.env.TRUSTED_REGISTRY?.trim() || DEFAULT_TRUSTED_REGISTRY);
/** The same, as CAIP-10: <chain>:<index>.<subindex>. */
export const TRUSTED_REGISTRY = REGISTRY.caip10;

/** Refuse to run with a registry on another chain than the one we pay on. */
export function assertRegistryOn(network: string, registry: Registry = REGISTRY): void {
  if (registry.chain !== network) throw new Error(`TRUSTED_REGISTRY is on ${registry.chain}, but NETWORK is ${network}.`);
}

/** The agent's CIS-2 token address, from the registry indexer if it did not come with the record. */
export async function tokenAddressOf(agent: AgentRecord, registry: Registry = REGISTRY, call: typeof mcp = mcp): Promise<string> {
  if (agent.token_address) return agent.token_address;
  return (await call<{ token_address: string }>("token_address", { contract_index: registry.index, token_id: String(agent.token_id) })).token_address;
}
export const BADGE_EXTENSION = "https://docs.concordium.com/a2a-extensions/concordium-badge/v1";

export interface AgentRecord {
  token_id: string | number;
  token_address?: string;
  owner_account: string;
  agent_uri: string | null;
  metadata_hash_hex: string | null;
  agent_wallet: string | null;
  status: string;
}

export interface BadgeVerdict {
  badge_valid: boolean;
  checks?: Record<string, boolean>;
  issues?: Array<{ message: string }>;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface TrustReport {
  ok: boolean;
  checks: Check[];
  card: any;
  endpoint: string | null;
  /** The card's paid MCP endpoint (services entry named "MCP"), if it advertises one. */
  mcpEndpoint?: string | null;
  /** The card's A2A JSON-RPC endpoint: `url` of an A2A 0.3 card whose preferredTransport is JSONRPC, if any. */
  a2aEndpoint?: string | null;
  agentWallet: string | null;
  /** SHA-256 of the card served at agent_uri (null when none could be fetched). */
  cardSha256?: string | null;
}

let rpcId = 0;
export async function mcp<T = any>(tool: string, args: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<T> {
  const res = await fetchImpl(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: { network: MCP_NETWORK, ...args } } }),
  });
  if (!res.ok) throw new Error(`Concordium MCP ${tool}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
  if (body.error || body.result?.isError) throw new Error(`Concordium MCP ${tool}: ${body.error?.message ?? body.result?.content?.[0]?.text}`);
  return JSON.parse(body.result?.content?.[0]?.text ?? "null") as T;
}

export const sha256Hex = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Registered, active agents whose agent_uri matches the query (substring match on the registry indexer). */
export async function searchAgents(query: string): Promise<AgentRecord[]> {
  const found = await mcp<{ agents?: AgentRecord[] }>("search_agents", { q: query, limit: 50 });
  return (found.agents ?? []).filter((a) => a.status === "Active").sort((a, b) => Number(b.token_id) - Number(a.token_id));
}

const caipAccount = (value: unknown) => (typeof value === "string" ? value.split(":").at(-1) ?? null : null);

/** A2A 0.3: the card's main `url` serves its preferredTransport. Only a JSON-RPC 0.3 url on http(s) counts. */
export function a2aEndpointOf(card: any): string | null {
  const url = card?.url;
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) return null;
  if (card?.preferredTransport !== "JSONRPC" || typeof card?.protocolVersion !== "string" || !card.protocolVersion.startsWith("0.3")) return null;
  if (url === card?.services?.find?.((s: any) => s?.name === "agent-card")?.endpoint) return null; // the card's own URL is no endpoint
  return url;
}

/** Pure trust decision from what the registry, the seller's URL and the badge checker returned. */
export function assessTrust(agent: AgentRecord, cardBytes: Uint8Array | null, badge: BadgeVerdict | null, tokenAddress: string): TrustReport {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  add("registered and active in the CIS-8004 registry", agent.status === "Active", `token ${agent.token_id}, status ${agent.status}`);

  let card: any = null;
  if (cardBytes) {
    try {
      card = JSON.parse(Buffer.from(cardBytes).toString("utf8"));
    } catch {
      card = null;
    }
  }
  const hash = cardBytes ? sha256Hex(cardBytes) : null;
  add("agent card fetched from its registered URI", Boolean(card), agent.agent_uri ?? "no agent_uri on chain");
  add("card SHA-256 matches the hash pinned on chain", Boolean(hash && hash === agent.metadata_hash_hex), `served ${hash?.slice(0, 16) ?? "-"}…, on chain ${agent.metadata_hash_hex?.slice(0, 16) ?? "-"}…`);

  const ext = (card?.capabilities?.extensions ?? []).find((e: any) => e?.uri === BADGE_EXTENSION);
  const params = ext?.params ?? {};
  const badgeToken = typeof params.tokenAddress === "string" ? params.tokenAddress.split(":").at(-1) : null;
  add("card carries the Verified by Concordium badge for this token", Boolean(ext) && badgeToken === tokenAddress, `badge token ${badgeToken ?? "none"}`);
  add("badge names the trusted registry contract", params?.contracts?.cis8004 === TRUSTED_REGISTRY, `${params?.contracts?.cis8004 ?? "none"}`);
  const registered = (card?.registrations ?? []).some((r: any) => String(r?.agentId) === String(agent.token_id) && r?.agentRegistry === TRUSTED_REGISTRY);
  add("card's ERC-8004 registration points back to this token", registered, `agentId ${agent.token_id} @ ${TRUSTED_REGISTRY}`);
  add("Concordium badge checker says badge_valid", badge?.badge_valid === true, badge?.issues?.map((i) => i.message).join("; ") || "hosted check passed");

  const wallet = agent.agent_wallet;
  add("payment wallet is set on chain", Boolean(wallet), `agentWallet ${wallet ?? "none"}`);
  const badgeWallet = caipAccount(params.agentWallet);
  add("badge wallet agrees with the on-chain agentWallet", !badgeWallet || badgeWallet === wallet, `${badgeWallet ?? "not stated"}`);

  const x402 = (card?.services ?? []).find((s: any) => s?.name === "x402")?.endpoint ?? null;
  add("card advertises an x402 endpoint", typeof x402 === "string" && /^https?:\/\//.test(x402) && card?.x402Support === true, x402 ?? "none");

  const mcpService = (card?.services ?? []).find((s: any) => typeof s?.name === "string" && s.name.toLowerCase() === "mcp")?.endpoint;
  const mcpEndpoint = typeof mcpService === "string" && /^https?:\/\//.test(mcpService) ? mcpService : null;

  const a2aEndpoint = a2aEndpointOf(card);

  return { ok: checks.every((c) => c.ok), checks, card, endpoint: x402, mcpEndpoint, a2aEndpoint, agentWallet: wallet, cardSha256: hash };
}

/** The agent's on-chain record, from the registry indexer only (the seller is not contacted). */
export async function lookupAgent(tokenAddress: string): Promise<AgentRecord> {
  const agent = await mcp<AgentRecord>("agent_by_token_address", { token_address: tokenAddress });
  if (!agent) throw new Error(`No agent with token address ${tokenAddress}.`);
  return agent;
}

/** Run every trust check against live data. Pass `known` to reuse a record from lookupAgent. */
export async function verifyAgent(
  tokenAddress: string,
  fetchImpl: typeof fetch = fetch,
  known?: AgentRecord,
): Promise<{ agent: AgentRecord; report: TrustReport }> {
  const agent = known ?? (await lookupAgent(tokenAddress));
  let cardBytes: Uint8Array | null = null;
  if (agent.agent_uri) {
    const r = await fetchImpl(agent.agent_uri, { cache: "no-store", signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) cardBytes = new Uint8Array(await r.arrayBuffer());
  }
  const badge = await mcp<BadgeVerdict>("check_badge", { id: tokenAddress }).catch(() => null);
  return { agent, report: assessTrust(agent, cardBytes, badge, tokenAddress) };
}

export interface RegisteredSeller {
  tokenAddress: string;
  agent: AgentRecord;
  report: TrustReport;
}

export interface EndpointLookupDeps {
  searchAgents?: (query: string) => Promise<AgentRecord[]>;
  tokenAddressOf?: (agent: AgentRecord) => Promise<string>;
  verify?: (tokenAddress: string, agent: AgentRecord) => Promise<TrustReport>;
  /** Told how many registered agents were searched and how many were at the endpoint's origin. */
  onSearch?: (endpoint: string, found: number, sameOrigin: number) => void;
}

/** The same endpoint, ignoring a trailing slash, the query, the fragment and host-name case. */
export function sameEndpoint(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

/**
 * Which agent in the Concordium Agent Registry serves this x402 endpoint, if any.
 *
 * The registry indexes agents by agent_uri, so the buyer searches for the endpoint's host name, keeps the active
 * agents whose agent card is served from the endpoint's exact origin (scheme, host and port), runs every trust
 * check on each, and returns the one whose verified card advertises exactly this endpoint. Anything else is
 * treated as unregistered: an endpoint whose card lives on another origin is refused rather than guessed at.
 * Prefers an agent that passes every trust check; returns one that fails only if no other matches (so the
 * refusal can say why).
 */
export async function findSellerByEndpoint(endpoint: string, deps: EndpointLookupDeps = {}): Promise<RegisteredSeller | null> {
  const {
    searchAgents: search = searchAgents,
    tokenAddressOf: tokenOf = (a: AgentRecord) => tokenAddressOf(a),
    verify = async (tokenAddress: string, agent: AgentRecord) => (await verifyAgent(tokenAddress, fetch, agent)).report,
    onSearch,
  } = deps;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const agents = await search(url.hostname);
  const local = agents.filter((a) => {
    try {
      return a.status === "Active" && a.agent_uri !== null && new URL(a.agent_uri).origin === url.origin;
    } catch {
      return false;
    }
  });
  onSearch?.(endpoint, agents.length, local.length);
  let fallback: RegisteredSeller | null = null;
  for (const agent of local) {
    const tokenAddress = await tokenOf(agent);
    const report = await verify(tokenAddress, agent);
    if (!report.endpoint || !sameEndpoint(report.endpoint, endpoint)) continue;
    if (report.ok) return { tokenAddress, agent, report };
    fallback ??= { tokenAddress, agent, report };
  }
  return fallback;
}
