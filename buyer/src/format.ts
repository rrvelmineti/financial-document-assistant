/** Shared console formatting for answers from VerifiedAnswers (HTTP /ask and the MCP tool). */

export interface Verification {
  verifier_version: string | null;
  citations_checked: number;
  citations_verified: number;
  figures_checked: number;
  figures_verified: number;
}

export interface CitedSource {
  title?: string | null;
  filename?: string;
  page: number;
  quote: string;
  source_url?: string | null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "verifier quote-and-figure/2: 1 of 1 citation verified, 2 of 2 figures verified" */
export function verificationLine(v: Verification): string {
  return `verifier ${v.verifier_version ?? "unknown"}: ${v.citations_verified} of ${plural(v.citations_checked, "citation")} verified, ` +
    `${v.figures_verified} of ${plural(v.figures_checked, "figure")} verified`;
}

/** Two lines per citation: where the quote is, then the official source at that page (when there is one). */
export function citationLines(c: CitedSource): string[] {
  const lines = [`↳ ${c.title ?? c.filename}, p. ${c.page}: "${c.quote}"`];
  if (c.source_url) lines.push(`  official source: ${c.source_url}`);
  return lines;
}
