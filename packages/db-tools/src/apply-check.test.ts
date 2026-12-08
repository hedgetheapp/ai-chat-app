import { describe, expect, it } from "vitest";
import { type ApplyCheckInput, checkApply } from "./apply-check.js";

const revision = "a".repeat(40);
const appInitial = "0001_phase1_initial.sql";
const appNext = "0002_follow_up.sql";
const authInitial = "0001_auth_initial.sql";

const initial: ApplyCheckInput = {
  approval: {
    revision,
    pending: { APP_DB: [appInitial], AUTH_DB: [authInitial] },
  },
  checkoutRevision: revision,
  repository: { APP_DB: [appInitial], AUTH_DB: [authInitial] },
  applied: { APP_DB: [], AUTH_DB: [] },
};

describe("migration apply check", () => {
  it("lists the initial migration for each empty DB and matches the approval", () => {
    expect(checkApply(initial)).toEqual({
      ok: true,
      pending: { APP_DB: [appInitial], AUTH_DB: [authInitial] },
      issues: [],
    });
  });

  it("sorts repository files and computes each DB's pending list independently", () => {
    const result = checkApply({
      ...initial,
      repository: { APP_DB: [appNext, appInitial], AUTH_DB: [authInitial] },
      applied: { APP_DB: [appInitial], AUTH_DB: [authInitial] },
      approval: { revision, pending: { APP_DB: [appNext], AUTH_DB: [] } },
    });
    expect(result).toEqual({
      ok: true,
      pending: { APP_DB: [appNext], AUTH_DB: [] },
      issues: [],
    });
  });

  it("rejects a different checkout SHA and rejects matching abbreviated SHAs", () => {
    expect(checkApply({ ...initial, checkoutRevision: "b".repeat(40) })).toMatchObject({
      ok: false,
      issues: [{ code: "revision_mismatch" }],
    });

    const abbreviated = revision.slice(0, 8);
    expect(
      checkApply({
        ...initial,
        checkoutRevision: abbreviated,
        approval: { ...initial.approval, revision: abbreviated },
      }),
    ).toMatchObject({
      ok: false,
      issues: [
        { code: "invalid_revision", source: "approval" },
        { code: "invalid_revision", source: "checkout" },
      ],
    });
  });

  it("rejects pending files that differ from the approval even at the approved SHA", () => {
    expect(
      checkApply({
        ...initial,
        applied: { APP_DB: [], AUTH_DB: [authInitial] },
      }),
    ).toMatchObject({
      ok: false,
      diagnosticPending: { APP_DB: [appInitial], AUTH_DB: [] },
      issues: [{ code: "pending_mismatch", database: "AUTH_DB" }],
    });
  });

  it("requires the approved pending order to match the calculated order", () => {
    expect(
      checkApply({
        ...initial,
        repository: { APP_DB: [appNext, appInitial], AUTH_DB: [authInitial] },
        approval: { revision, pending: { APP_DB: [appNext, appInitial], AUTH_DB: [authInitial] } },
      }),
    ).toMatchObject({
      ok: false,
      diagnosticPending: { APP_DB: [appInitial, appNext], AUTH_DB: [authInitial] },
      issues: [{ code: "pending_mismatch", database: "APP_DB" }],
    });
  });

  it("reports a record from the wrong DB and a duplicate record", () => {
    const result = checkApply({
      ...initial,
      applied: { APP_DB: [authInitial], AUTH_DB: [authInitial, authInitial] },
      approval: { revision, pending: { APP_DB: [appInitial], AUTH_DB: [] } },
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      { code: "unknown_applied", database: "APP_DB", file: authInitial },
      { code: "applied_not_prefix", database: "APP_DB" },
      { code: "duplicate_applied", database: "AUTH_DB", file: authInitial },
      { code: "applied_not_prefix", database: "AUTH_DB" },
    ]);
  });

  it("rejects reordered history and history with a missing earlier migration", () => {
    for (const applied of [[appNext, appInitial], [appNext]]) {
      const result = checkApply({
        ...initial,
        repository: { APP_DB: [appInitial, appNext], AUTH_DB: [authInitial] },
        applied: { APP_DB: applied, AUTH_DB: [] },
        approval: {
          revision,
          pending: { APP_DB: applied.length === 1 ? [appInitial] : [], AUTH_DB: [authInitial] },
        },
      });
      expect(result.ok).toBe(false);
      expect(result.issues).toEqual([{ code: "applied_not_prefix", database: "APP_DB" }]);
    }
  });

  it("rejects a repository catalog with a duplicate or skipped migration number", () => {
    for (const invalid of ["0001_duplicate.sql", "0003_gap.sql"]) {
      expect(
        checkApply({
          ...initial,
          repository: { APP_DB: [appInitial, invalid], AUTH_DB: [authInitial] },
          approval: {
            revision,
            pending: { APP_DB: [appInitial, invalid], AUTH_DB: [authInitial] },
          },
        }),
      ).toMatchObject({
        ok: false,
        issues: [{ code: "invalid_repository_sequence", database: "APP_DB" }],
      });
    }
  });
});
