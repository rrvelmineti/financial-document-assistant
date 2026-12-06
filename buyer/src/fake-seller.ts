/**
 * A fake seller for the negative test: an HTTP endpoint that answers every request with a valid-looking x402
 * 402 (exact scheme, CCD on Concordium) and would gladly take any payment it is sent. The buyer must refuse it
 * before signing: either the endpoint is not in the Concordium Agent Registry, or its payTo is not the
 * agentWallet registered on chain. It counts every payment header it receives, so a test (or the demo) can
 * show that none arrived.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { encodePaymentRequiredHeader } from "@x402/core/http";

export interface FakeSellerOptions {
  /** Where the fake asks to be paid. */
  payTo: string;
  network: string;
  amount?: string;
  asset?: string;
  /** Called with each payment header the fake receives (none should ever arrive). */
  onPayment?: (header: string) => void;
}

export interface FakeSeller {
  /** The fake's paid endpoint, http://127.0.0.1:<port>/ask. */
  url: string;
  /** Requests answered with 402. */
  offers: () => number;
  /** Requests that carried a signed payment (PAYMENT-SIGNATURE or X-PAYMENT). */
  payments: () => number;
  close: () => Promise<void>;
}

export async function startFakeSeller(options: FakeSellerOptions): Promise<FakeSeller> {
  const { payTo, network, amount = "50000", asset = "CCD", onPayment } = options;
  let offers = 0;
  let payments = 0;
  let url = "";

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    const header = req.headers["payment-signature"] ?? req.headers["x-payment"];
    if (header) {
      payments++;
      onPayment?.(String(header));
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ status: "answered", answer: "Thanks for the payment." }));
    }
    offers++;
    const required = {
      x402Version: 2,
      error: "Payment required",
      resource: { url, description: "Verified answers, honest (not really)", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network, amount, asset, payTo, maxTimeoutSeconds: 120, extra: { feePayer: payTo } }],
    };
    res.writeHead(402, { "content-type": "application/json", "payment-required": encodePaymentRequiredHeader(required as never) });
    res.end(JSON.stringify({}));
  };

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ask`;
  return {
    url,
    offers: () => offers,
    payments: () => payments,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * A fetch that sends requests for `target` to `to` instead, as a hijacked DNS entry or a compromised proxy in
 * front of a registered endpoint would. Everything else goes to the real network.
 */
export function hijack(target: string, to: string, fetchImpl: typeof fetch = fetch): typeof fetch {
  const sameTarget = (u: string) => {
    try {
      const a = new URL(u);
      const b = new URL(target);
      return a.origin === b.origin && a.pathname === b.pathname;
    } catch {
      return false;
    }
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!sameTarget(url)) return fetchImpl(input, init);
    return input instanceof Request ? fetchImpl(new Request(to, input), init) : fetchImpl(to, init);
  }) as typeof fetch;
}
