import { describe, expect, it } from "vitest";
import { FactoryEvidenceInputSchema, FactoryEvidenceResponseSchema } from "./index.js";

const sample = {
  case_id: "example-case",
  task_id: "example-task",
  head_sha: "a".repeat(40),
  verdict: "PASS",
  ci_status: "green",
  summary_lines: ["Example"],
};

describe("factory evidence contract", () => {
  it("defaults the retry round and accepts five lines and two choices", () => {
    const parsed = FactoryEvidenceInputSchema.parse({
      ...sample,
      summary_lines: Array(5).fill("Example"),
      decision_options: [
        { label: "A", description: "First" },
        { label: "B", description: "Second" },
      ],
    });
    expect(parsed.round).toBe(1);
  });

  it("keeps an explicit round on registration input", () => {
    expect(FactoryEvidenceInputSchema.parse({ ...sample, round: 2 }).round).toBe(2);
  });

  it.each([
    { verdict: undefined },
    { verdict: "unknown" },
    { ci_status: "unknown" },
    { round: 0 },
    { pr_number: -1 },
    { head_sha: "not-a-commit" },
    { summary_lines: Array(6).fill("Example") },
    { summary_lines: ["one\ntwo"] },
    { decision_options: [{ label: "A", description: "First" }] },
  ])("rejects an invalid submission: %o", (change) => {
    expect(FactoryEvidenceInputSchema.safeParse({ ...sample, ...change }).success).toBe(false);
  });

  it("requires generated fields in a registration response", () => {
    expect(FactoryEvidenceResponseSchema.safeParse(sample).success).toBe(false);
    const time = "2027-01-01T00:00:00Z";
    expect(
      FactoryEvidenceResponseSchema.safeParse({
        ...sample,
        round: 2,
        id: "example-id",
        created_at: time,
        updated_at: time,
      }).success,
    ).toBe(true);
  });

  it("requires the recorded round in a response instead of defaulting it", () => {
    const time = "2027-01-01T00:00:00Z";
    const stored = { ...sample, id: "example-id", created_at: time, updated_at: time };
    for (const round of [1, 2]) {
      expect(FactoryEvidenceResponseSchema.parse({ ...stored, round }).round).toBe(round);
    }
    for (const round of [undefined, null, 0, 1.5]) {
      expect(FactoryEvidenceResponseSchema.safeParse({ ...stored, round }).success).toBe(false);
    }
  });
});
