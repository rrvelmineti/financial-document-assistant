/**
 * Step 3: pin the deployed card's SHA-256 on chain with CIS-8004 setAgentURI.
 *
 *   PUBLIC_URL=... SELLER_ADDRESS=... SELLER_PRIVATE_KEY=... AGENT_ID=... npm run pin
 *
 * Hashes the bytes the gateway actually serves (not the local file), so the badge check matches.
 */
import { readFileSync } from "node:fs";
import { sha256Hex } from "../src/audit.js";
import { cardUrl, env, mcp, sellerSigner, submitUpdate } from "./lib.js";

const agentUri = cardUrl(env("PUBLIC_URL"));
const agentId = env("AGENT_ID");
const { address, signer } = sellerSigner();

const res = await fetch(agentUri, { cache: "no-store" });
if (!res.ok) throw new Error(`${agentUri} answered HTTP ${res.status}; deploy the gateway with agent-card.json first.`);
const served = Buffer.from(await res.arrayBuffer());
const hash = sha256Hex(served);
const local = (() => { try { return sha256Hex(readFileSync("agent-card.json")); } catch { return null; } })();
if (local && local !== hash) {
  console.error(`The served card (${hash}) differs from gateway/agent-card.json (${local}). Wait for the deploy to finish, then retry.`);
  process.exit(1);
}

const agent = await mcp<{ owner_account: string; agent_uri: string | null; metadata_hash_hex?: string | null; metadata_hash?: string | null }>("agent_of", { token_id: agentId });
if (!agent) throw new Error(`No agent with token id ${agentId} on the registry.`);
if (agent.owner_account !== address) throw new Error(`Agent ${agentId} is owned by ${agent.owner_account}, not ${address}.`);
const onChain = agent.metadata_hash_hex ?? agent.metadata_hash ?? null;
if (onChain === hash && agent.agent_uri === agentUri) {
  console.log(`Already pinned: ${agentUri} sha256=${hash}`);
} else {
  console.log(`Pinning ${agentUri} sha256=${hash} (on chain now: ${onChain ?? "none"})`);
  const built = await mcp("build_set_agent_uri", { token_id: agentId, agent_uri: agentUri, metadata_hash_hex: hash, sender: address });
  await submitUpdate(built, signer, address);
}

const check = await mcp<{ match: boolean | null }>("verify_agent_card", { token_id: agentId });
console.log(`verify_agent_card: match=${check.match}`);
console.log("Next: npm run check-badge");
