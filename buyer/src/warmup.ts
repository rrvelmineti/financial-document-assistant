/**
 * Waking the seller's services before paying.
 *
 * On Render's free plan a web service sleeps after 15 minutes without traffic and takes about 50 s to
 * wake. An x402 payment is only valid for a short window (the transaction expires about two minutes after
 * signing), so the buyer first calls /health on the gateway, the engine and the facilitator and waits until
 * all three answer. Only then does it request the 402 and sign a payment.
 */

export interface Service {
  name: string;
  /** The health URL to poll. */
  url: string;
}

export interface WakeOptions {
  /** Give up after this long, for all services together. */
  timeoutMs?: number;
  /** Pause between attempts on a service that has not answered yet. */
  intervalMs?: number;
  /** Longest a single attempt may hang (Render holds the request while the instance starts). */
  attemptTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onReady?: (service: Service, elapsedMs: number) => void;
}

export const DEFAULT_WARMUP_MS = 90_000;

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** The sibling service URL on the same host pattern: verifiedanswers-gateway.onrender.com -> verifiedanswers-engine.onrender.com. */
export function siblingUrl(gatewayOrigin: string, role: "engine" | "facilitator"): string | null {
  let url: URL;
  try {
    url = new URL(gatewayOrigin);
  } catch {
    return null;
  }
  const [first, ...rest] = url.hostname.split(".");
  const at = first.lastIndexOf("gateway");
  if (at < 0 || rest.length === 0) return null;
  url.hostname = [first.slice(0, at) + role + first.slice(at + "gateway".length), ...rest].join(".");
  return trimSlash(url.origin);
}

/**
 * The three services behind the agent, with their health URLs. ENGINE_URL and FACILITATOR_URL override
 * the URLs derived from the gateway's host name (needed if Render gave a service a different name).
 */
export function servicesToWake(gatewayUrl: string, env: NodeJS.ProcessEnv = process.env): { services: Service[]; missing: string[] } {
  const gateway = trimSlash(env.GATEWAY_URL?.trim() || new URL(gatewayUrl).origin);
  const engine = env.ENGINE_URL?.trim() ? trimSlash(env.ENGINE_URL.trim()) : siblingUrl(gateway, "engine");
  const facilitator = env.FACILITATOR_URL?.trim() ? trimSlash(env.FACILITATOR_URL.trim()) : siblingUrl(gateway, "facilitator");
  const services: Service[] = [{ name: "gateway", url: `${gateway}/health` }];
  const missing: string[] = [];
  if (engine) services.push({ name: "engine", url: `${engine}/api/health` });
  else missing.push("ENGINE_URL");
  if (facilitator) services.push({ name: "facilitator", url: `${facilitator}/health` });
  else missing.push("FACILITATOR_URL");
  return { services, missing };
}

/** WARMUP_SECONDS, default 90; 0 turns the warm-up off. */
export function warmupTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WARMUP_SECONDS?.trim();
  if (!raw) return DEFAULT_WARMUP_MS;
  if (!/^\d+$/.test(raw)) throw new Error("WARMUP_SECONDS must be a whole number of seconds (0 turns the warm-up off).");
  return Number(raw) * 1000;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll every service's health URL in parallel until each answers 2xx, or the shared deadline passes.
 * Resolves with each service's wake time; rejects naming every service that did not answer.
 */
export async function wakeServices(services: Service[], options: WakeOptions = {}): Promise<Array<{ service: Service; elapsedMs: number }>> {
  const { timeoutMs = DEFAULT_WARMUP_MS, intervalMs = 2_000, attemptTimeoutMs = 30_000, fetchImpl = fetch, onReady } = options;
  const started = Date.now();
  const deadline = started + timeoutMs;

  const poll = async (service: Service) => {
    let last = "no answer";
    while (Date.now() < deadline) {
      const budget = Math.max(1, Math.min(attemptTimeoutMs, deadline - Date.now()));
      try {
        const res = await fetchImpl(service.url, { cache: "no-store", signal: AbortSignal.timeout(budget) });
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) {
          const elapsedMs = Date.now() - started;
          onReady?.(service, elapsedMs);
          return { service, elapsedMs };
        }
        last = `HTTP ${res.status}`;
      } catch (error) {
        last = error instanceof Error ? (error.name === "TimeoutError" ? "timed out" : error.message) : String(error);
      }
      const wait = Math.min(intervalMs, deadline - Date.now());
      if (wait > 0) await sleep(wait);
    }
    throw new Error(`${service.name} (${service.url}): ${last}`);
  };

  const results = await Promise.allSettled(services.map(poll));
  const failed = results.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
  if (failed.length) {
    throw new Error(`Not every service answered /health within ${Math.round(timeoutMs / 1000)} s, so nothing was signed or paid:\n   ${failed.join("\n   ")}`);
  }
  return results.map((r) => (r as PromiseFulfilledResult<{ service: Service; elapsedMs: number }>).value);
}
