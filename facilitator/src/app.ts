/**
 * HTTP facilitator for the Concordium `exact` x402 scheme, with a sponsorship policy in front.
 *
 * The facilitator account sponsors (pays the fee for) every payment it settles, so it must not
 * become a free fee-payer for anyone on the internet. Before verifying or settling it checks that:
 *   - the caller holds the facilitator token (our gateway), when one is configured;
 *   - the payment is on our network, in an allowed asset, under the amount cap;
 *   - the recipient is one of our sellers.
 * The x402 Concordium scheme then checks the signed transaction itself (signature, exact amount,
 * recipient, sponsor, expiry, nonce and balance) and, on settle, co-signs, submits and waits for
 * finalization.
 */
import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";

export interface Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  getSupported(): unknown;
}

export interface Policy {
  network: string;
  allowedPayTo: string[];
  /** asset id -> largest amount (smallest units) we will sponsor in one payment */
  maxAmount: Record<string, bigint>;
}

/** "CCD=1000000, EURR=200000" -> caps per asset. CCD always has one (MAX_AMOUNT_MICROCCD, default 1 CCD). */
export function parseMaxAmounts(raw: string | undefined, microCcd: string | undefined): Record<string, bigint> {
  const ccd = microCcd?.trim() || "1000000";
  if (!/^\d+$/.test(ccd)) throw new Error("MAX_AMOUNT_MICROCCD must be a whole number of microCCD.");
  const caps: Record<string, bigint> = { CCD: BigInt(ccd) };
  for (const part of (raw ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9.%-]{1,128})=(\d+)$/.exec(part);
    if (!m || BigInt(m[2]) <= 0n) throw new Error(`MAX_AMOUNTS: "${part}" is not ASSET=<positive smallest-unit amount>.`);
    caps[m[1]] = BigInt(m[2]);
  }
  return caps;
}

export function policyViolation(policy: Policy, payload: PaymentPayload, req: PaymentRequirements): string | null {
  if (req.scheme !== "exact") return "policy_unsupported_scheme";
  if (req.network !== policy.network) return "policy_wrong_network";
  if (!policy.allowedPayTo.includes(req.payTo)) return "policy_recipient_not_allowed";
  const cap = policy.maxAmount[req.asset];
  if (cap === undefined) return "policy_asset_not_allowed";
  if (!/^\d+$/.test(req.amount) || BigInt(req.amount) <= 0n || BigInt(req.amount) > cap) return "policy_amount_out_of_range";
  // The buyer's payload must have been made for these exact requirements.
  const a = payload?.accepted;
  if (!a || a.payTo !== req.payTo || a.amount !== req.amount || a.asset !== req.asset || a.network !== req.network) {
    return "policy_payload_requirements_mismatch";
  }
  return null;
}

function bearer(token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  return (req: Request, res: Response, next: NextFunction) => {
    const given = Buffer.from(req.header("authorization") ?? "");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res.status(401).json({ error: "unauthorized" });
  };
}

/**
 * `token` is required: every settlement costs the sponsor about 6.84 CCD in fees, so an open /settle lets anyone
 * spend the sponsor's balance on payments to our sellers. Only `allowOpen` (local tests) runs without one.
 */
export function createFacilitatorApp({ facilitator, policy, token, allowOpen = false }: { facilitator: Facilitator; policy: Policy; token?: string; allowOpen?: boolean }) {
  if (!token && !allowOpen) throw new Error("FACILITATOR_TOKEN must be set: the facilitator refuses to run open (set FACILITATOR_ALLOW_OPEN=1 for local tests only).");
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));
  const auth = token ? bearer(token) : (_req: Request, _res: Response, next: NextFunction) => next();

  const parse = (req: Request) => {
    const { paymentPayload, paymentRequirements } = (req.body ?? {}) as { paymentPayload?: PaymentPayload; paymentRequirements?: PaymentRequirements };
    return paymentPayload && paymentRequirements ? { paymentPayload, paymentRequirements } : null;
  };

  app.post("/verify", auth, async (req, res) => {
    const body = parse(req);
    if (!body) return void res.status(400).json({ error: "Missing paymentPayload or paymentRequirements" });
    const violation = policyViolation(policy, body.paymentPayload, body.paymentRequirements);
    if (violation) return void res.json({ isValid: false, invalidReason: violation } satisfies VerifyResponse);
    try {
      res.json(await facilitator.verify(body.paymentPayload, body.paymentRequirements));
    } catch (error) {
      console.error("[facilitator] verify error:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : "verify failed" });
    }
  });

  app.post("/settle", auth, async (req, res) => {
    const body = parse(req);
    if (!body) return void res.status(400).json({ error: "Missing paymentPayload or paymentRequirements" });
    const violation = policyViolation(policy, body.paymentPayload, body.paymentRequirements);
    if (violation) {
      return void res.json({ success: false, errorReason: violation, transaction: "", network: body.paymentRequirements.network } as SettleResponse);
    }
    try {
      const result = await facilitator.settle(body.paymentPayload, body.paymentRequirements);
      console.log(`[facilitator] settle ${result.success ? "ok" : "failed"} tx=${result.transaction || "-"} payer=${result.payer ?? "-"} ${result.errorReason ?? ""}`);
      res.json(result);
    } catch (error) {
      console.error("[facilitator] settle error:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : "settle failed" });
    }
  });

  app.get("/supported", (_req, res) => {
    res.json(facilitator.getSupported());
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, network: policy.network, sellers: policy.allowedPayTo.length });
  });

  return app;
}
