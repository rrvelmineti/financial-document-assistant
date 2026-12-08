import { describe, expect, it } from "vitest";
import { uploadHint } from "./components/DocumentPanel";

describe("uploadHint", () => {
  it("shows the limit the server reports", () => {
    expect(uploadHint({ max_upload_mb: 40 })).toBe("PDF, TXT or MD, up to 40 MB. Or drop files here.");
  });

  it("names no limit until the server has said one", () => {
    expect(uploadHint(null)).toBe("PDF, TXT or MD. Or drop files here.");
    expect(uploadHint({})).toBe("PDF, TXT or MD. Or drop files here.");
  });
});
