import { describe, expect, it } from "vitest";
import {
  ALLOWED_LESSON_TRANSITIONS,
  assertAllowedLessonTransition,
  deriveIsActive,
  isAllowedLessonTransition,
  isLessonRecord,
} from "./state";
import { LESSON_STATUSES, LessonDataError, type LessonStatus } from "./types";

describe("lessons state machine", () => {
  it("derives is_active solely from status (1 only for approved)", () => {
    expect(deriveIsActive("draft")).toBe(0);
    expect(deriveIsActive("approved")).toBe(1);
    expect(deriveIsActive("rejected")).toBe(0);
    expect(deriveIsActive("inactive")).toBe(0);
    expect(deriveIsActive("superseded")).toBe(0);
  });

  it("permits only the exact v0.9 §7 transition matrix", () => {
    const allowedPairs = new Set([
      "draft->approved",
      "draft->rejected",
      "draft->superseded",
      "approved->inactive",
      "approved->superseded",
    ]);

    for (const from of LESSON_STATUSES) {
      for (const to of LESSON_STATUSES) {
        const expected = allowedPairs.has(`${from}->${to}`);
        expect(isAllowedLessonTransition(from, to)).toBe(expected);
        if (expected) {
          expect(() => assertAllowedLessonTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertAllowedLessonTransition(from, to)).toThrowError(LessonDataError);
        }
      }
    }
  });

  it("forbids direct re-adoption transitions back to approved", () => {
    for (const terminal of ["rejected", "inactive", "superseded"] as LessonStatus[]) {
      expect(ALLOWED_LESSON_TRANSITIONS[terminal]).toEqual([]);
      expect(isAllowedLessonTransition(terminal, "approved")).toBe(false);
    }
  });

  it("identifies lesson records via status + memory/rule category + non-null source_type (obligation 8)", () => {
    expect(isLessonRecord({ status: "draft", category: "memory", source_type: "review" })).toBe(
      true,
    );
    expect(
      isLessonRecord({ status: "approved", category: "rule", source_type: "user_correction" }),
    ).toBe(true);
    expect(
      isLessonRecord({ status: "approved", category: "glossary", source_type: "review" }),
    ).toBe(false);
    expect(isLessonRecord({ status: "approved", category: "memory", source_type: null })).toBe(
      false,
    );
  });
});
