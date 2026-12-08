/**
 * The fault-injection demo, clearly labelled: the buyer asks the gateway (which must run with
 * DEMO_FAULT_INJECTION=1) to have one figure in the model's answer altered before the verifier runs.
 * It passes only if the verifier withholds the answer and nothing is charged:
 *   - verdict "unverified", no answer, billable false, charge 0;
 *   - no settlement transaction, and the buyer's balance did not move;
 *   - the audit record carries fault_injection: true (in its public, hashed half).
 */

/** Command-line flags of `npm run demo`. */
export interface DemoArgs {
  negative: boolean;
  negativeOnly: boolean;
  fault: boolean;
  /** The question after --ask, or null for the demo questions. */
  ask: string | null;
}

export function parseDemoArgs(args: string[], env: Record<string, string | undefined> = {}): DemoArgs {
  const flags = new Set(["--negative", "--negative-only", "--fault"]);
  const rest = args.filter((a) => !flags.has(a));
  const askIndex = rest.indexOf("--ask");
  return {
    negative: args.includes("--negative") || args.includes("--negative-only") || env.NEGATIVE_TEST === "1",
    negativeOnly: args.includes("--negative-only"),
    fault: args.includes("--fault"),
    ask: askIndex >= 0 ? rest.slice(askIndex + 1).join(" ") || null : null,
  };
}

export interface FaultCheck {
  name: string;
  ok: boolean;
}

/** Judge one fault-injected request from what the buyer saw. */
export function faultOutcome(o: {
  httpStatus: number;
  body: any;
  transaction: string | null | undefined;
  balanceBefore: bigint | null;
  balanceAfter: bigint | null;
  /** fault_injection from the record's public half, or null if the record could not be read. */
  auditFlag: boolean | null;
}): { ok: boolean; checks: FaultCheck[] } {
  const b = o.body ?? {};
  const checks: FaultCheck[] = [
    { name: "the gateway applied the fault (one figure altered before verification)", ok: o.httpStatus === 200 && b.fault_injection?.applied === true },
    { name: 'the verifier withheld the answer (verdict "unverified", no answer)', ok: b.status === "unverified" && b.answer == null },
    { name: "free: billable false, charge 0", ok: b.billable === false && String(b.charge?.amount) === "0" },
    { name: "the signed transfer was never submitted (no settlement transaction)", ok: !o.transaction },
    { name: "balance unchanged", ok: o.balanceBefore !== null && o.balanceBefore === o.balanceAfter },
    { name: "the audit record carries fault_injection: true", ok: o.auditFlag === true },
  ];
  return { ok: checks.every((c) => c.ok), checks };
}
