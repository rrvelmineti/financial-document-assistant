/**
 * Step 2: build the Agent Card (ERC-8004 registration file + A2A v1 card + Concordium badge) and
 * write it to gateway/agent-card.json, which the gateway serves byte for byte.
 *
 *   PUBLIC_URL=... SELLER_ADDRESS=... AGENT_ID=<token id> npm run make-card
 *
 * The Concordium-specific blocks (badge extension, registrations, CAIP ids) come from the hosted
 * MCP's build_agent_card, so they match what the badge checker expects. We add the ERC-8004 fields
 * and our payment extensions, then commit + deploy the file and run `npm run pin`.
 *
 * The Concordium identity extension (seller proof, buyer-proof requirement) is copied from the deployed
 * gateway's GET /extensions/concordium-identity/v1 (`card_extension`), so the card states what the gateway
 * enforces. Deploy the gateway code first; the first call can take ~50 s while Render wakes it.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sha256Hex } from "../src/audit.js";
import { IDENTITY_EXTENSION_PATH } from "../src/identity-card.js";
import { A2A_PATH, A2A_PROTOCOL_VERSION, X402_EXTENSION_URI } from "../src/a2a.js";
import { MCP_PATH, MCP_TOOL } from "../src/mcp.js";
import { EVM_KEY_TYPE, evmAddressOfKey } from "../src/evm-link.js";
import { CAIP2, cardUrl, env, mcp } from "./lib.js";

const publicUrl = env("PUBLIC_URL").replace(/\/$/, "");
const owner = env("SELLER_ADDRESS");
const agentId = env("AGENT_ID");
const priceAmount = process.env.PRICE_AMOUNT || "50000";
const priceAsset = process.env.PRICE_ASSET || "CCD";
const agentUri = cardUrl(publicUrl);

/** The identity extension block, exactly as the deployed gateway states it. */
async function identityExtension(): Promise<{ uri: string; required: boolean; params: { buyerProof: { required: boolean; facts: string[] } } }> {
  const url = `${publicUrl}${IDENTITY_EXTENSION_PATH}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}: deploy the gateway with the identity extension first.`);
  const ext = (await res.json())?.card_extension;
  if (ext?.uri !== url || !ext?.params?.buyerProof) throw new Error(`${url} did not return a card_extension for this gateway.`);
  if (ext.params.sellerProof?.account !== owner) throw new Error(`The gateway's seller account is not SELLER_ADDRESS (${owner}).`);
  return ext;
}
const identity = await identityExtension();

/**
 * The agent's CIS-8 cross-chain link, read from chain (agent_of → external_reference), so the card states only what
 * is on chain. Passed to build_agent_card ({kind, namespace, identifier}); keyType and publicKey are added below.
 */
async function externalReference() {
  const agent = await mcp<{ owner_account: string; external_reference?: { kind?: string; contract_address?: { index: number; subindex: number }; key?: { namespace: string; key_type: string; public_key_hex: string } } | null }>("agent_of", { token_id: agentId });
  const ref = agent?.external_reference;
  if (!ref) return null;
  if (ref.kind !== "Cis8" || !ref.key) throw new Error(`Unsupported external reference on chain: ${JSON.stringify(ref)}`);
  const reg = await mcp<{ owner?: string; status?: string } | null>("owner_of_key", { external_key: ref.key });
  if (reg?.owner !== owner || reg?.status !== "Active") throw new Error(`The CIS-8 registration of the agent's key is not active and owned by ${owner}: ${JSON.stringify(reg)}`);
  if (ref.key.key_type !== EVM_KEY_TYPE) throw new Error(`Unexpected key type ${ref.key.key_type}.`);
  return { key: ref.key, address: evmAddressOfKey(ref.key.public_key_hex) };
}
const link = await externalReference();

const description =
  "Answers questions about public US federal financial reports (FDIC 2024 annual report financial section, SEC FY2025 agency financial report, " +
  "FY2025 Financial Report of the US Government). Every answer is checked before it is sold: each quote must appear word for word in the cited " +
  "page and every figure must appear in the cited text. Each citation links to the official source PDF at the cited page. Buyers pay over x402 " +
  "on Concordium only when that check passes; withheld and not-found answers are free. Available as POST /ask, as the paid MCP tool " +
  "ask_verified at /mcp, and as an A2A agent (JSON-RPC 0.3, a2a-x402 v0.2) at /a2a. Every request writes a hash-chained audit record (EU AI Act Article 12 style). The seller proves in zero knowledge " +
  "(Concordium ID) that a verified adult stands behind its account" +
  (identity.required ? ", and buyers must attach the same kind of proof for their paying account." : ".");

const built = await mcp<{ agent_card_json: string; token_address: string }>("build_agent_card", {
  name: "VerifiedAnswers",
  description,
  agent_uri: agentUri,
  owner_account: owner,
  token_id: agentId,
  version: "1.0.0",
  ...(link ? { external_reference: { kind: "Cis8", namespace: link.key.namespace, identifier: link.address } } : {}),
  skills: [
    {
      id: "verified-financial-answer",
      name: "Verified financial answer",
      description:
        "Answer a question from the indexed financial reports with page-level citations (title, page, exact quote, official source link); " +
        "charged only if every quote and figure is verified. Over HTTP (POST /ask), MCP (tool ask_verified) or A2A (message/send at /a2a).",
      tags: ["finance", "verification", "citations", "x402", "pay-on-verify", "mcp", "a2a", "zk-identity"],
      examples: ["What was the FDIC's net income in 2024?", "What was the US government's net cost of operations in FY2025?"],
    },
  ],
});

const card = JSON.parse(built.agent_card_json);
const askUrl = `${publicUrl}/ask`;
const mcpUrl = `${publicUrl}${MCP_PATH}`;
const mcpEndpoint = { endpoint: mcpUrl, transport: "streamable-http", tool: MCP_TOOL };
const a2aUrl = `${publicUrl}${A2A_PATH}`;

// A2A 0.3: the main url serves the preferred transport (JSON-RPC at /a2a); the card itself stays at agentUri.
card.protocolVersion = A2A_PROTOCOL_VERSION;
card.url = a2aUrl;
card.preferredTransport = "JSONRPC";
card.additionalInterfaces = [{ url: a2aUrl, transport: "JSONRPC" }];

card.type = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
card.provider = { organization: "VerifiedAnswers", url: publicUrl };
card.documentationUrl = `${publicUrl}/`;
card.services = [
  { name: "x402", endpoint: askUrl, version: "2" }, // first and by name: buyers find the paid HTTP endpoint here
  { name: "MCP", endpoint: mcpUrl, version: "2025-06-18" }, // the same, as the paid MCP tool ask_verified
  { name: "A2A", endpoint: a2aUrl, version: A2A_PROTOCOL_VERSION }, // the same, as an A2A agent (message/send)
  { name: "agent-card", endpoint: agentUri, version: "1.0" },
  { name: "audit-log", endpoint: `${publicUrl}/audit/head`, version: "1" },
];
card.x402Support = true;
card.active = true;
card.capabilities.extensions.push(
  {
    uri: X402_EXTENSION_URI,
    description:
      "Payments over x402 (exact scheme) on Concordium for message/send at the A2A endpoint (a2a-x402 v0.2 Standalone flow), fees sponsored by " +
      "the seller's facilitator. Charged only for verified answers: free answers end payment-verified with a not_billable receipt.",
    required: true,
    params: { network: CAIP2, scheme: "exact", asset: priceAsset, amount: priceAmount, payTo: owner, endpoint: a2aUrl, transport: "JSONRPC" },
  },
  {
    uri: `${publicUrl}/extensions/pay-on-verify/v1`,
    description: "Pay on verify: the x402 payment is settled only when the answer passes the quote-and-figure verifier.",
    required: false,
    params: {
      verifier: "quote-and-figure/4",
      billable: "status == answered and no citation rejected",
      free: ["unverified (withheld)", "not_found", "no_ai", "error"],
      price: { amount: priceAmount, asset: priceAsset, decimals: 6 },
      audit: {
        head: `${publicUrl}/audit/head`, record: `${publicUrl}/audit/{audit_id}`, anchoring: `${publicUrl}/audit/anchoring`,
        // The account whose Concordium RegisterData transactions anchor the chain head (the periodic job's key),
        // pinned with the card so a verifier need not take the gateway's word for it.
        ...(process.env.ANCHOR_ADDRESS?.trim() ? { anchorAccount: process.env.ANCHOR_ADDRESS.trim() } : {}),
      },
      mcp: mcpEndpoint,
    },
  },
  identity,
);

// The link block (badge extension params.externalReference, from build_agent_card): add the key itself, as in
// Concordium's docs example (keyType, publicKey), so a reader can check it against CIS-8 owner_of_key.
if (link) {
  const badgeExt = card.capabilities.extensions.find((e: { uri?: string }) => e.uri === "https://docs.concordium.com/a2a-extensions/concordium-badge/v1");
  const block = badgeExt?.params?.externalReference;
  if (!block || block.identifier !== link.address) throw new Error(`build_agent_card did not emit the link block: ${JSON.stringify(block)}`);
  Object.assign(block, { keyType: link.key.key_type, publicKey: link.key.public_key_hex });
}

// Final pass through Concordium's own badge tool, so the badge block is exactly in the form its
// checker expects (it keeps our fields and extensions). We write its output byte for byte.
const badged = await mcp<{ agent_card_json: string; metadata_hash_hex: string }>("build_agent_badge", {
  card_json: JSON.stringify(card, null, 2),
  owner_account: owner,
  token_id: agentId,
});
const bytes = Buffer.from(badged.agent_card_json);
if (sha256Hex(bytes) !== badged.metadata_hash_hex) throw new Error("Hash mismatch between our bytes and build_agent_badge's hash.");
const out = resolve("agent-card.json");
writeFileSync(out, bytes);
console.log(`Wrote ${out}`);
console.log(`  badge (token address): ${built.token_address}`);
console.log(`  sha256: ${sha256Hex(bytes)}`);
if (link) {
  const ext = JSON.parse(bytes.toString("utf8")).capabilities.extensions.find((e: { uri?: string }) => e.uri === "https://docs.concordium.com/a2a-extensions/concordium-badge/v1");
  const block = ext?.params?.externalReference;
  if (block?.publicKey !== link.key.public_key_hex || block?.keyType !== link.key.key_type) throw new Error("build_agent_badge dropped keyType/publicKey from the link block.");
  console.log(`  cross-chain link: ${block.namespace}:${block.identifier} (${block.keyType} ${String(block.publicKey).slice(0, 10)}…, ${block.contractAddress})`);
}
console.log(`  a2a: url ${JSON.parse(bytes.toString("utf8")).url}`);
console.log(`  identity: facts ${identity.params.buyerProof.facts.join(",")}; buyer proof ${identity.required ? "required" : "not required"}`);
console.log("Next: commit and deploy the gateway with this file, then run npm run pin.");
