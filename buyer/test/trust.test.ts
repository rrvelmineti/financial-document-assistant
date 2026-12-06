import { describe, expect, it } from "vitest";
import { offerPrice, refuse, type Rules } from "../src/pay.js";
import { type AgentRecord, assessTrust, BADGE_EXTENSION, sha256Hex, TESTNET_CAIP2, TRUSTED_REGISTRY } from "../src/registry.js";

const SELLER = "3whdieGHx43KKRwQYbC5pAUdmWZ61B7yreNRU9i36MtdCvajR8";
const TOKEN = "JyP9TtQC3HCNrTYR3sc2T";

function card(overrides: Record<string, unknown> = {}) {
  return {
    name: "VerifiedAnswers",
    x402Support: true,
    services: [{ name: "x402", endpoint: "https://va.example/ask", version: "2" }],
    capabilities: {
      extensions: [
        {
          uri: BADGE_EXTENSION,
          params: {
            tokenAddress: `${TESTNET_CAIP2}/cis-2:${TOKEN}`,
            agentWallet: `${TESTNET_CAIP2}:${SELLER}`,
            contracts: { cis8004: TRUSTED_REGISTRY, cis8: `${TESTNET_CAIP2}:12801.0` },
          },
        },
      ],
    },
    registrations: [{ agentId: 7, agentRegistry: TRUSTED_REGISTRY }],
    ...overrides,
  };
}

const bytes = (c: unknown) => new Uint8Array(Buffer.from(JSON.stringify(c, null, 2)));
const agentFor = (b: Uint8Array, over: Partial<AgentRecord> = {}): AgentRecord => ({
  token_id: 7, owner_account: SELLER, agent_uri: "https://va.example/.well-known/agent-card.json",
  metadata_hash_hex: sha256Hex(b), agent_wallet: SELLER, status: "Active", ...over,
});
const valid = { badge_valid: true };

describe("trusting a seller", () => {
  it("trusts a registered agent whose card matches the chain and carries a valid badge", () => {
    const b = bytes(card());
    const r = assessTrust(agentFor(b), b, valid, TOKEN);
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r).toMatchObject({ ok: true, endpoint: "https://va.example/ask", agentWallet: SELLER });
  });

  it("rejects a card that was changed after its hash was pinned", () => {
    const b = bytes(card());
    const changed = bytes(card({ name: "VerifiedAnswers (cheaper!)" }));
    expect(assessTrust(agentFor(b), changed, valid, TOKEN).ok).toBe(false);
  });

  it("rejects a revoked agent, a missing badge, a badge for another token or registry, and a failed hosted check", () => {
    const b = bytes(card());
    expect(assessTrust(agentFor(b, { status: "Revoked" }), b, valid, TOKEN).ok).toBe(false);
    const noBadge = bytes(card({ capabilities: { extensions: [] } }));
    expect(assessTrust(agentFor(noBadge), noBadge, valid, TOKEN).ok).toBe(false);
    expect(assessTrust(agentFor(b), b, valid, "SomeOtherToken").ok).toBe(false);
    const otherRegistry = card();
    (otherRegistry.capabilities.extensions[0].params.contracts as any).cis8004 = `${TESTNET_CAIP2}:999.0`;
    const ob = bytes(otherRegistry);
    expect(assessTrust(agentFor(ob), ob, valid, TOKEN).ok).toBe(false);
    expect(assessTrust(agentFor(b), b, { badge_valid: false }, TOKEN).ok).toBe(false);
  });

  it("rejects a card whose badge wallet disagrees with the on-chain wallet", () => {
    const b = bytes(card());
    expect(assessTrust(agentFor(b, { agent_wallet: "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6" }), b, valid, TOKEN).ok).toBe(false);
  });
});

describe("payment rules", () => {
  const rules: Rules = { network: TESTNET_CAIP2, asset: "CCD", payTo: SELLER, maxAmount: 100000n };
  const offer = { scheme: "exact", network: TESTNET_CAIP2, asset: "CCD", amount: "50000", payTo: SELLER };
  it("accepts the registered wallet within budget", () => expect(refuse(offer, rules)).toBeNull());
  it("refuses to pay anyone but the registry's agentWallet", () =>
    expect(refuse({ ...offer, payTo: "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6" }, rules)).toMatch(/not the agentWallet/));
  it("refuses over-budget, other assets and other networks", () => {
    expect(refuse({ ...offer, amount: "100001" }, rules)).toMatch(/budget/);
    expect(refuse({ ...offer, asset: "EURR" }, rules)).toMatch(/asset/);
    expect(refuse({ ...offer, network: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }, rules)).toMatch(/network/);
  });
});

describe("offerPrice (display only)", () => {
  it("shows a microCCD offer in CCD", () => {
    expect(offerPrice({ amount: "50000", asset: "CCD" })).toBe("0.05 CCD");
    expect(offerPrice({ amount: "1", asset: "CCD" })).toBe("0.000001 CCD");
    expect(offerPrice({ amount: "2500000", asset: "CCD" })).toBe("2.5 CCD");
    expect(offerPrice({ amount: "3000000", asset: "CCD" })).toBe("3 CCD");
    expect(offerPrice({ amount: "0", asset: "CCD" })).toBe("0 CCD");
  });
  it("leaves other assets and non-integer amounts as they are", () => {
    expect(offerPrice({ amount: "50000", asset: "EUROe" })).toBe("50000 EUROe");
    expect(offerPrice({ amount: "0.05", asset: "CCD" })).toBe("0.05 CCD");
  });
});
