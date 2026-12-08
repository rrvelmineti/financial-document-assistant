import { describe, expect, it } from "vitest";
import { CONCORDIUM_MAINNET_CAIP2 } from "@x402/concordium";
import { renderDashboard } from "../src/dashboard.js";
import { loadConfig, parseRegistry } from "../src/config.js";

const base = { ENGINE_URL: "http://engine.test/", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: "seller" };

describe("config", () => {
  it("waits long enough for a sleeping free-plan engine and facilitator to wake (~50 s)", () => {
    const c = loadConfig(base);
    expect(c.engineTimeoutMs).toBe(90_000);
    expect(c.facilitatorTimeoutMs).toBe(90_000);
    expect(c.engineTimeoutMs).toBeGreaterThanOrEqual(60_000);
    expect(c.engineUrl).toBe("http://engine.test");
  });

  it("requires buyer identity proofs only with REQUIRE_BUYER_PROOF=1 (default off)", () => {
    expect(loadConfig(base).requireBuyerProof).toBe(false);
    expect(loadConfig({ ...base, REQUIRE_BUYER_PROOF: "1" }).requireBuyerProof).toBe(true);
    expect(loadConfig({ ...base, REQUIRE_BUYER_PROOF: "true" }).requireBuyerProof).toBe(false);
    expect(loadConfig(base).verifierCacheSeconds).toBe(600);
    expect(loadConfig({ ...base, VERIFIER_CACHE_SECONDS: "0" }).verifierCacheSeconds).toBe(0);
    expect(() => loadConfig({ ...base, VERIFIER_CACHE_SECONDS: "-5" })).toThrow(/VERIFIER_CACHE_SECONDS/);
    expect(loadConfig({ ...base, REQUIRE_BUYER_PROOF: "0" }).requireBuyerProof).toBe(false);
  });

  it("takes the timeouts from the environment", () => {
    const c = loadConfig({ ...base, ENGINE_TIMEOUT_MS: "120000", FACILITATOR_TIMEOUT_MS: "100000" });
    expect(c).toMatchObject({ engineTimeoutMs: 120_000, facilitatorTimeoutMs: 100_000 });
  });

  it("refuses a timeout that is not a positive number of milliseconds", () => {
    expect(() => loadConfig({ ...base, ENGINE_TIMEOUT_MS: "90s" })).toThrow(/ENGINE_TIMEOUT_MS/);
    expect(() => loadConfig({ ...base, FACILITATOR_TIMEOUT_MS: "0" })).toThrow(/FACILITATOR_TIMEOUT_MS/);
  });
});

describe("trusted registry", () => {
  const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";

  it("defaults to the testnet CIS-8004 registry <12802,0>", () => {
    expect(loadConfig(base).trustedRegistry).toEqual({ chain: TESTNET, index: 12802n, subindex: 0n, caip10: `${TESTNET}:12802.0` });
  });

  it("takes the registry from TRUSTED_REGISTRY, and a mainnet one with NETWORK set to mainnet", () => {
    expect(loadConfig({ ...base, TRUSTED_REGISTRY: `${TESTNET}:13000.1` }).trustedRegistry).toMatchObject({ index: 13000n, subindex: 1n });
    const main = loadConfig({ ...base, NETWORK: CONCORDIUM_MAINNET_CAIP2, TRUSTED_REGISTRY: `${CONCORDIUM_MAINNET_CAIP2}:9999.0` });
    expect(main.trustedRegistry).toMatchObject({ chain: CONCORDIUM_MAINNET_CAIP2, index: 9999n });
  });

  it("refuses a malformed registry, and one on another chain than NETWORK", () => {
    for (const bad of ["12802", "ccd:abc:12802.0", `${TESTNET}:12802`, `${TESTNET}:-1.0`, `eip155:1:12802.0`]) {
      expect(() => loadConfig({ ...base, TRUSTED_REGISTRY: bad })).toThrow(/TRUSTED_REGISTRY must look like/);
    }
    expect(() => loadConfig({ ...base, TRUSTED_REGISTRY: `${CONCORDIUM_MAINNET_CAIP2}:9999.0` })).toThrow(/NETWORK is/);
  });

  it("links the configured registry contract on the dashboard", () => {
    const html = renderDashboard({
      publicUrl: "http://g", network: TESTNET, agentId: "1", tokenAddress: "", sellerAddress: "S", registry: parseRegistry(`${TESTNET}:13000.1`),
      price: { amount: "50000", asset: "CCD" }, badge: { state: "valid", checkUrl: null, issues: [], checkedAt: "" }, records: [], head: null,
    });
    expect(html).toContain('href="https://ccdexplorer.io/testnet/instance/13000/1"');
    expect(html).toContain("registry contract 13000,1 on CCDExplorer");
    expect(html).not.toContain("12802");
  });
});
