import { describe, expect, it } from "vitest";
import { servicesToWake, siblingUrl, wakeServices, warmupTimeoutMs } from "../src/warmup.js";

describe("which services to wake", () => {
  it("derives the engine and facilitator from the gateway's Render host name", () => {
    const { services, missing } = servicesToWake("https://verifiedanswers-gateway.onrender.com/.well-known/agent-card.json", {});
    expect(missing).toEqual([]);
    expect(services).toEqual([
      { name: "gateway", url: "https://verifiedanswers-gateway.onrender.com/health" },
      { name: "engine", url: "https://verifiedanswers-engine.onrender.com/api/health" },
      { name: "facilitator", url: "https://verifiedanswers-facilitator.onrender.com/health" },
    ]);
  });

  it("prefers ENGINE_URL, FACILITATOR_URL and GATEWAY_URL from the environment", () => {
    const { services } = servicesToWake("https://va.example/ask", {
      GATEWAY_URL: "https://gw.example/", ENGINE_URL: "https://eng.example/", FACILITATOR_URL: "https://fac.example",
    });
    expect(services.map((s) => s.url)).toEqual(["https://gw.example/health", "https://eng.example/api/health", "https://fac.example/health"]);
  });

  it("reports what it cannot derive", () => {
    expect(siblingUrl("http://localhost:4021", "engine")).toBeNull();
    const { services, missing } = servicesToWake("http://localhost:4021/ask", {});
    expect(services.map((s) => s.name)).toEqual(["gateway"]);
    expect(missing).toEqual(["ENGINE_URL", "FACILITATOR_URL"]);
  });

  it("waits 90 s by default, and WARMUP_SECONDS=0 turns it off", () => {
    expect(warmupTimeoutMs({})).toBe(90_000);
    expect(warmupTimeoutMs({ WARMUP_SECONDS: "0" })).toBe(0);
    expect(warmupTimeoutMs({ WARMUP_SECONDS: "120" })).toBe(120_000);
    expect(() => warmupTimeoutMs({ WARMUP_SECONDS: "soon" })).toThrow(/WARMUP_SECONDS/);
  });
});

describe("waking the services", () => {
  const services = [
    { name: "gateway", url: "https://g.example/health" },
    { name: "engine", url: "https://e.example/api/health" },
    { name: "facilitator", url: "https://f.example/health" },
  ];

  it("keeps polling a sleeping service until it answers", async () => {
    const calls: Record<string, number> = {};
    const fetchImpl = (async (url: string) => {
      calls[url] = (calls[url] ?? 0) + 1;
      // The engine answers 503 twice while Render starts it, then wakes.
      if (url.includes("e.example") && calls[url] < 3) return new Response("waking", { status: 503 });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    const ready: string[] = [];
    const woke = await wakeServices(services, { fetchImpl, intervalMs: 5, onReady: (s) => ready.push(s.name) });
    expect(woke.map((w) => w.service.name)).toEqual(["gateway", "engine", "facilitator"]);
    expect(calls["https://e.example/api/health"]).toBe(3);
    expect(ready.at(-1)).toBe("engine");
  });

  it("treats a hung or refused request as not awake yet", async () => {
    let attempts = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed");
      if (attempts === 2) return new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await expect(wakeServices([services[0]], { fetchImpl, intervalMs: 5, attemptTimeoutMs: 20 })).resolves.toHaveLength(1);
    expect(attempts).toBe(3);
  });

  it("gives up at the deadline, names every service that did not answer, and says nothing was paid", async () => {
    const fetchImpl = (async (url: string) =>
      url.includes("g.example") ? new Response("ok") : new Response("down", { status: 502 })) as typeof fetch;
    const started = Date.now();
    const failure = wakeServices(services, { fetchImpl, timeoutMs: 100, intervalMs: 10 });
    await expect(failure).rejects.toThrow(/engine \(https:\/\/e\.example\/api\/health\): HTTP 502/);
    await expect(failure).rejects.toThrow(/facilitator .*HTTP 502/);
    await expect(failure).rejects.toThrow(/nothing was signed or paid/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
