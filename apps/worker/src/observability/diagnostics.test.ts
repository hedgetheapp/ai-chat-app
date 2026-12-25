import { FAILURE_REASON_CODES, FAILURE_REASONS } from "@ai-chat-app/shared";
import { describe, expect, it } from "vitest";
import { explanation, knownCode } from "./diagnostics";

describe("diagnostics explanations draw from the shared table (W-2)", () => {
  it("explanation() matches the shared wording for every code", () => {
    for (const code of FAILURE_REASON_CODES) {
      expect(knownCode(code)).toBe(true);
      expect(explanation(code)).toBe(FAILURE_REASONS[code]);
    }
  });

  it("falls back to the shared RUNNER_ERROR wording for unknown codes", () => {
    expect(explanation("E_UNKNOWN")).toBe(FAILURE_REASONS.RUNNER_ERROR);
    expect(explanation(null)).toBe(FAILURE_REASONS.RUNNER_ERROR);
  });
});
