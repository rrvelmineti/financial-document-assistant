import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { chainOptionsFromEnv, startAnchorJob } from "./anchor.js";
import { createApp } from "./app.js";
import { type AuditStore, MemoryAuditStore, PgAuditStore, sha256Hex } from "./audit.js";
import { loadConfig } from "./config.js";
import { loadTryConfig } from "./try.js";

const config = loadConfig();
const MAX_HEADER_BYTES = 64 * 1024;

const audit: AuditStore = config.databaseUrl
  ? await PgAuditStore.connect(config.databaseUrl)
  : (console.warn("[gateway] DATABASE_URL is not set: audit records are kept in memory only."), new MemoryAuditStore());

const agentCard = await readFile(config.agentCardPath).catch(() => null);
if (agentCard) console.log(`[gateway] agent card ${config.agentCardPath} sha256=${sha256Hex(agentCard)}`);
else console.warn(`[gateway] no agent card at ${config.agentCardPath}; run npm run make-card`);

const sellerProof = await readFile(config.sellerProofPath).catch(() => null);
if (sellerProof) console.log(`[gateway] seller identity proof ${config.sellerProofPath} sha256=${sha256Hex(sellerProof)}`);
else console.warn(`[gateway] no seller identity proof at ${config.sellerProofPath}; make one on /prove (buyers refuse to pay without it)`);

const facilitator = new HTTPFacilitatorClient({
  url: config.facilitatorUrl,
  timeoutMs: config.facilitatorTimeoutMs, // covers a sleeping free-plan facilitator waking up
  ...(config.facilitatorToken && {
    createAuthHeaders: async () => {
      const headers = { Authorization: `Bearer ${config.facilitatorToken}` };
      return { verify: headers, settle: headers, supported: headers };
    },
  }),
});

const tryConfig = loadTryConfig();
const app = createApp({ config, facilitator, audit, agentCard, sellerProof, tryIt: { tryConfig } });
// 64 KiB of request headers (Node's default is 16 KiB): with REQUIRE_BUYER_PROOF the PAYMENT-SIGNATURE header also
// carries the buyer's zero-knowledge proof (an adult-only proof adds about 5 KB).
const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, app).listen(config.port, () => {
  console.log(`[gateway] VerifiedAnswers on :${config.port} (${config.network}), ${config.priceAmount} ${config.priceAsset} per verified answer, payTo ${config.sellerAddress}`);
  if (config.requireBuyerProof) console.log(`[gateway] buyer identity proofs required (${config.proofFacts.join(", ")})`);
});

// Off by default: the owner anchors at checkpoints with `npm run audit:anchor`. Only a dedicated anchoring
// account may run here (config refuses the seller account).
const stopAnchoring = config.anchor
  ? (console.log(`[gateway] anchoring the audit head every ${config.anchor.intervalMinutes} min from ${config.anchor.address}`),
    startAnchorJob({
      store: audit, publicUrl: config.publicUrl, intervalMinutes: config.anchor.intervalMinutes,
      sender: config.anchor.address, privateKey: config.anchor.privateKey, chain: chainOptionsFromEnv(config.network),
    }))
  : () => {};

const shutdown = () => {
  stopAnchoring();
  server.close(() => void audit.close().then(() => process.exit(0)));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
