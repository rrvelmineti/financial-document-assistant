import { describe, expect, it } from "vitest";
import { citationLines, verificationLine } from "../src/format.js";

describe("answer formatting", () => {
  it("prints the document, page, quote and the official source link", () => {
    expect(citationLines({ title: "FDIC 2024 Annual Report", page: 2, quote: "Total assets", source_url: "https://fdic.gov/r.pdf#page=2" }))
      .toEqual(['↳ FDIC 2024 Annual Report, p. 2: "Total assets"', "  official source: https://fdic.gov/r.pdf#page=2"]);
    expect(citationLines({ filename: "upload.pdf", page: 1, quote: "q", source_url: null })).toEqual(['↳ upload.pdf, p. 1: "q"']);
  });

  it("summarises what the verifier checked", () => {
    expect(verificationLine({ verifier_version: "quote-and-figure/2", citations_checked: 2, citations_verified: 2, figures_checked: 1, figures_verified: 1 }))
      .toBe("verifier quote-and-figure/2: 2 of 2 citations verified, 1 of 1 figure verified");
  });
});
