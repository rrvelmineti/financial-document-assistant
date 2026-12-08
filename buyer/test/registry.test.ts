import { describe, expect, it } from "vitest";
import { assertRegistryOn, DEFAULT_TRUSTED_REGISTRY, parseRegistry, REGISTRY, TESTNET_CAIP2, tokenAddressOf, TRUSTED_REGISTRY } from "../src/registry.js";

const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";

describe("trusted registry (TRUSTED_REGISTRY)", () => {
  it("defaults to the testnet CIS-8004 registry <12802,0>", () => {
    expect(DEFAULT_TRUSTED_REGISTRY).toBe(`${TESTNET_CAIP2}:12802.0`);
    if (!process.env.TRUSTED_REGISTRY) {
      expect(REGISTRY).toEqual({ chain: TESTNET_CAIP2, index: 12802, subindex: 0, caip10: `${TESTNET_CAIP2}:12802.0` });
      expect(TRUSTED_REGISTRY).toBe(`${TESTNET_CAIP2}:12802.0`);
    }
  });

  it("parses another registry and refuses malformed ones", () => {
    expect(parseRegistry(`${MAINNET}:9999.1`)).toEqual({ chain: MAINNET, index: 9999, subindex: 1, caip10: `${MAINNET}:9999.1` });
    for (const bad of ["12802", "ccd:abc:12802.0", `${TESTNET_CAIP2}:12802`, `${TESTNET_CAIP2}:x.0`, `${TESTNET_CAIP2}:99999999999999999999.0`]) {
      expect(() => parseRegistry(bad)).toThrow(/TRUSTED_REGISTRY must look like/);
    }
  });

  it("refuses a registry on another chain than the one it pays on", () => {
    expect(() => assertRegistryOn(TESTNET_CAIP2, parseRegistry(`${TESTNET_CAIP2}:12802.0`))).not.toThrow();
    expect(() => assertRegistryOn(TESTNET_CAIP2, parseRegistry(`${MAINNET}:9999.0`))).toThrow(/NETWORK is/);
  });

  it("looks token addresses up in the configured registry contract, not a fixed one", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const call = (async (tool: string, args: Record<string, unknown>) => (calls.push([tool, args]), { token_address: "Tok" })) as never;
    const agent = { token_id: 5, owner_account: "o", agent_uri: null, metadata_hash_hex: null, agent_wallet: null, status: "Active" };
    expect(await tokenAddressOf(agent, parseRegistry(`${MAINNET}:9999.0`), call)).toBe("Tok");
    expect(calls).toEqual([["token_address", { contract_index: 9999, token_id: "5" }]]);
    expect(await tokenAddressOf({ ...agent, token_address: "Known" }, REGISTRY, call)).toBe("Known");
    expect(calls).toHaveLength(1);
  });
});
