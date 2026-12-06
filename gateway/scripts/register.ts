/**
 * Step 1: mint the VerifiedAnswers agent in the CIS-8004 Agent Registry on testnet.
 *
 *   PUBLIC_URL=https://<gateway> SELLER_ADDRESS=... SELLER_PRIVATE_KEY=... npm run register
 *
 * The agent NFT goes to the seller account (its agentWallet defaults to the owner, so payments to
 * SELLER_ADDRESS are payments to the registered agent). The card hash is pinned later by `npm run pin`.
 */
import { cardUrl, env, mcp, mintedTokenIds, sellerSigner, submitUpdate } from "./lib.js";

const publicUrl = env("PUBLIC_URL");
const { address, signer } = sellerSigner();
const agentUri = cardUrl(publicUrl);

const existing = await mcp<{ agents?: Array<{ token_id: number; agent_uri: string; status: string }> }>("search_agents", { q: agentUri, limit: 10 }).catch(() => null);
const mine = existing?.agents?.find((a) => a.agent_uri === agentUri && a.status === "Active");
if (mine && !process.argv.includes("--force")) {
  console.log(`An active agent with this URI is already registered: token_id ${mine.token_id}. Use --force to mint another.`);
  process.exit(0);
}

console.log(`Registering ${agentUri} for ${address} on the CIS-8004 registry...`);
const built = await mcp("build_register", { sender: address, agent_uri: agentUri });
const { hash, outcome } = await submitUpdate(built, signer, address);

let tokenId: bigint | undefined;
for (const candidate of mintedTokenIds(outcome)) {
  const agent = await mcp<{ owner_account?: string; agent_uri?: string } | null>("agent_of", { token_id: candidate.toString() }).catch(() => null);
  if (agent?.owner_account === address && agent?.agent_uri === agentUri) {
    tokenId = candidate;
    break;
  }
}
if (tokenId === undefined) {
  console.log(`Registered (tx ${hash}), but could not read the token id from the events. Look it up with:`);
  console.log(`  search_agents q="${agentUri}" on the MCP, then set AGENT_ID.`);
  process.exit(0);
}
const { token_address } = await mcp<{ token_address: string }>("token_address", { contract_index: built.contract_address.index, token_id: tokenId.toString() });
console.log(`\nRegistered. Set these on the gateway (Render env) and in your shell:`);
console.log(`  AGENT_ID=${tokenId}`);
console.log(`  AGENT_TOKEN_ADDRESS=${token_address}`);
console.log(`Next: npm run make-card`);
