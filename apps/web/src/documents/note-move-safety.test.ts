import { describe, expect, it, vi } from "vitest";
import { createMove, type Pane } from "./note-move-core";

function trial() {
  let scope: string | null = "known-owner";
  let clean = true;
  let finalSurfaceReady = false;
  const release = vi.fn(),
    commit = vi.fn();
  const cancel = vi.fn(),
    reject = vi.fn();
  const s = {
    pane: "panel" as Pane,
    id: "fixture-note",
    project: "fixture-project",
    valid: () => clean,
    permit: (f: () => void) => f(),
    release,
  };
  const moves = createMove({
    scope: () => scope,
    token: () => "token",
    check: async () => true,
    stage: vi.fn(),
    cancel,
    changed: vi.fn(),
    commit: (p: Pane, src: typeof s, t: string) => {
      expect(finalSurfaceReady).toBe(true);
      commit(p, src, t);
    },
    reject,
  });
  return {
    s,
    moves,
    release,
    commit,
    cancel,
    reject,
    finalProof: () => {
      finalSurfaceReady = true;
      moves.ready("token");
    },
    loseScope: () => {
      scope = null;
    },
    edit: () => {
      clean = false;
    },
  };
}
describe("moving a note: preflight is not destination proof", () => {
  it("final read failure preserves the source, clears only the destination", async () => {
    const x = trial();
    x.moves.start(x.s);
    await x.moves.drop("center", "token");
    expect(x.release).not.toHaveBeenCalled();
    x.moves.refused("token");
    expect(x.cancel).toHaveBeenCalledWith("token");
    x.finalProof(); // late result from cancelled target
    expect(x.release).not.toHaveBeenCalled();
    expect(x.commit).not.toHaveBeenCalled();
  });
  it("release follows proof for the final target, exactly once", async () => {
    const x = trial();
    x.moves.start(x.s);
    await x.moves.drop("center", "token");
    expect(x.release).not.toHaveBeenCalled();
    x.finalProof();
    x.finalProof();
    expect(x.commit).toHaveBeenCalledTimes(1);
    expect(x.release).toHaveBeenCalledTimes(1);
    const commitOrder = x.commit.mock.invocationCallOrder[0];
    const releaseOrder = x.release.mock.invocationCallOrder[0];
    if (commitOrder === undefined || releaseOrder === undefined)
      throw new Error("both mocks must have been called");
    expect(commitOrder).toBeLessThan(releaseOrder);
  });
  it.each(["scope", "edit"])("recheck source state at final readiness: %s", async (kind) => {
    const x = trial();
    x.moves.start(x.s);
    await x.moves.drop("center", "token");
    if (kind === "scope") x.loseScope();
    else x.edit();
    x.finalProof();
    expect(x.release).not.toHaveBeenCalled();
    expect(x.commit).not.toHaveBeenCalled();
    expect(x.reject).toHaveBeenCalledTimes(1);
  });
});
