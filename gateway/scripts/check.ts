/**
 * Step 4: confirm the "Verified by Concordium" badge resolves.
 *
 *   AGENT_TOKEN_ADDRESS=... [SELLER_ADDRESS=...] npm run check-badge
 */
import { env, mcp, MCP_NETWORK } from "./lib.js";

const token = env("AGENT_TOKEN_ADDRESS");
const verdict = await mcp<Record<string, any>>("check_badge", { id: token });
const checks: Record<string, unknown> = verdict.checks ?? verdict.badge?.checks ?? {};
for (const [name, ok] of Object.entries(checks)) console.log(`  ${ok ? "✓" : "✗"} ${name}`);
const valid = verdict.badge_valid ?? verdict.valid ?? verdict.badge?.badge_valid;
console.log(`badge_valid: ${valid}`);
console.log(`REST check: https://agent-registry-mcp.concordium.com/v1/check-badge/${token}?network=${MCP_NETWORK}`);

const agent = await mcp<{ token_id?: number; agent_wallet?: string; status?: string }>("agent_by_token_address", { token_address: token });
console.log(`agent: token_id=${agent?.token_id} status=${agent?.status} agentWallet=${agent?.agent_wallet}`);
const seller = process.env.SELLER_ADDRESS?.trim();
if (seller && agent?.agent_wallet !== seller) {
  console.warn(`agentWallet is not SELLER_ADDRESS (${seller}): buyers that check payTo against the registry will refuse to pay.`);
  process.exitCode = 1;
}
if (valid !== true) process.exitCode = 1;
