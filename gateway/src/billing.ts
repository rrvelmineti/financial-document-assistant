/**
 * The billing rule: a buyer pays only for an answer that passed the quote-and-figure verifier.
 *
 * The engine's statuses are answered | unverified (withheld) | not_found | no_ai | error.
 * Only `answered` is billable, and only when no citation was rejected: if the model made up even
 * one quote, the answer is still shown (its other evidence checked out) but it is not charged.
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
  documents?: Array<{ id: number; sha256: string }>;
  passages?: Array<Record<string, unknown>>;
  latency_ms?: number;
}

export function isBillable(result: EngineResult): boolean {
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
