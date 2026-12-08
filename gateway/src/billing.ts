/**
 * The billing rule: a buyer pays only for an answer that passed the quote-and-figure verifier.
 *
 * The engine's statuses are answered | unverified (withheld) | not_found | no_ai | error.
 * Only `answered` is billable, and only when no citation was rejected: if the model made up even
 * one quote, the answer is not charged, and (like every free outcome) it is returned without its text or
 * quotes, so a free outcome never carries the figure a verified answer is charged for (gateway/src/ask.ts).
 */
export interface EngineResult {
  status: string;
  answer: string | null;
  citations?: Array<Record<string, unknown>>;
  rejected_citations?: string[];
  reason?: string | null;
  model?: string;
  question_id?: number;
  verifier_version?: string;
  verification?: {
    verifier_version: string | null;
    citations_checked: number;
    citations_verified: number;
    figures_checked: number;
    figures_verified: number;
  };
  release?: string | null;
  /** Present when the fault-injection demo was asked for: what the engine altered, if anything. */
  fault_injection?: FaultInjection;
  documents?: Array<{ id: number; sha256: string }>;
  passages?: Array<Record<string, unknown>>;
  latency_ms?: number;
}

export interface FaultInjection {
  applied: boolean;
  original: string | null;
  injected: string | null;
  reason?: string;
}

export const FAULT_NOTICE =
  "FAULT INJECTION DEMO: on the buyer's request, the engine altered one figure in the model's answer before the verifier ran. " +
  "The verifier must withhold it, and a fault-injected request is never charged.";

/**
 * A fault-injected request is never billable, whatever the engine says. If the engine still returned an
 * answer (it did not alter a figure, e.g. its own DEMO_FAULT_INJECTION is off), the answer is withheld here.
 */
export function guardFaultInjection(result: EngineResult): EngineResult {
  const fault: FaultInjection = result.fault_injection ?? { applied: false, original: null, injected: null, reason: "The engine did not report a fault." };
  const base = { ...result, fault_injection: fault };
  if (result.status !== "answered") return base;
  return {
    ...base,
    status: "unverified",
    answer: null,
    reason: `Fault-injection demo: ${fault.applied ? "the verifier passed an altered answer" : fault.reason ?? "no figure was altered"}, so the gateway withholds it. Not charged.`,
  };
}

export function isBillable(result: EngineResult): boolean {
  if (result.fault_injection) return false;
  return (
    result.status === "answered" &&
    typeof result.answer === "string" &&
    result.answer.trim().length > 0 &&
    (result.citations?.length ?? 0) > 0 &&
    (result.rejected_citations?.length ?? 0) === 0
  );
}

/** Why an answer was or wasn't charged, in plain words for the buyer and the audit record. */
export function billingReason(result: EngineResult): string {
  if (isBillable(result)) return "Every quote and figure was found in the cited source passages.";
  switch (result.status) {
    case "answered":
      return "Answered, but at least one citation could not be verified, so it is free.";
    case "unverified":
      return "Answer withheld: its evidence did not check out. Withheld answers are free.";
    case "not_found":
      return "The documents do not contain the answer. Not-found answers are free.";
    case "no_ai":
      return "The answering model is not configured; passages only. Free.";
    default:
      return "The answer could not be produced. Free.";
  }
}
