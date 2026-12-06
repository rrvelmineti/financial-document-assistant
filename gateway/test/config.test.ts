import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const base = { ENGINE_URL: "http://engine.test/", FACILITATOR_URL: "http://fac.test", SELLER_ADDRESS: "seller" };

describe("config", () => {
  it("waits long enough for a sleeping free-plan engine and facilitator to wake (~50 s)", () => {
    const c = loadConfig(base);
    expect(c.engineTimeoutMs).toBe(90_000);
    expect(c.facilitatorTimeoutMs).toBe(90_000);
    expect(c.engineTimeoutMs).toBeGreaterThanOrEqual(60_000);
    expect(c.engineUrl).toBe("http://engine.test");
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
