/**
 * PR #203 正式レビュー必須1の回帰テスト：全員名簿の反映を割当取得の成功から独立させる。
 *
 * 閉鎖条件：
 * (i) 全員先着・割当保留中に名前が解決される（onMembers が割当完了前に呼ばれる）
 * (ii) 割当だけ失敗しても名前表示は維持され、指名候補は空＋再試行可能（エラー確定）
 * (iii) 割当が先に失敗して全員が遅着しても同じ最終状態
 * (iv) 旧プロジェクト（abort 済み）の遅着で新しい状態を書き換えない
 * 併せて両方成功・プロジェクトなしの既存経路も保つ。
 */
import { describe, expect, it, vi } from "vitest";
import { loadMemberRoster, type MemberLoadCallbacks } from "./member-load";
import type { ConversationMember, ProjectMemberAssignment } from "./types";

function member(id: string, overrides: Partial<ConversationMember> = {}): ConversationMember {
  return {
    id,
    name: `名前-${id}`,
    role_title: "member",
    icon_preset_id: null,
    is_archived: false,
    ...overrides,
  };
}

function assignment(
  projectId: string,
  m: ConversationMember,
  overrides: Partial<ProjectMemberAssignment> = {},
): ProjectMemberAssignment {
  return {
    id: `asg-${m.id}`,
    project_id: projectId,
    member_id: m.id,
    is_active: true,
    member: m,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function recorder() {
  const calls: {
    members: (readonly ConversationMember[])[];
    candidates: { projectId: string | null; members: readonly ConversationMember[] }[];
    errors: unknown[];
    completes: number;
  } = { members: [], candidates: [], errors: [], completes: 0 };
  const callbacks: MemberLoadCallbacks = {
    onMembers: (members) => calls.members.push(members),
    onCandidates: (projectId, members) => calls.candidates.push({ projectId, members }),
    onError: (err) => calls.errors.push(err),
    onComplete: () => {
      calls.completes += 1;
    },
  };
  return { calls, callbacks };
}

/** マイクロタスクを数回回して .then ハンドラを進める。 */
async function flush(times = 5) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

const MEM1 = member("mem-1");
const MEMBERS = [MEM1, member("mem-2", { is_archived: true })];

describe("loadMemberRoster (PR #203 必須1)", () => {
  it("(i) reflects all members as soon as they arrive while assignments are still pending", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const assignments = deferred<readonly ProjectMemberAssignment[]>();
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      "proj-1",
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers: () => assignments.promise,
      },
      callbacks,
    );

    members.resolve(MEMBERS);
    await flush();

    // 割当が保留中でも名簿は反映され、候補・完了はまだ確定しない
    expect(calls.members).toEqual([MEMBERS]);
    expect(calls.candidates).toEqual([]);
    expect(calls.completes).toBe(0);
    expect(calls.errors).toEqual([]);

    assignments.resolve([assignment("proj-1", MEM1)]);
    await done;
    expect(calls.candidates).toEqual([{ projectId: "proj-1", members: [MEM1] }]);
    expect(calls.completes).toBe(1);
  });

  it("(ii) keeps member names when only the assignment fetch fails; candidates stay empty with an error", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const assignments = deferred<readonly ProjectMemberAssignment[]>();
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      "proj-1",
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers: () => assignments.promise,
      },
      callbacks,
    );

    members.resolve(MEMBERS);
    await flush();
    const boom = new Error("assignment 500");
    assignments.reject(boom);
    await done;

    expect(calls.members).toEqual([MEMBERS]);
    expect(calls.errors).toEqual([boom]);
    expect(calls.candidates).toEqual([]);
    expect(calls.completes).toBe(0);
  });

  it("(iii) reaches the same final state when the assignment fails first and members arrive late", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const assignments = deferred<readonly ProjectMemberAssignment[]>();
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      "proj-1",
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers: () => assignments.promise,
      },
      callbacks,
    );

    const boom = new Error("assignment 500");
    assignments.reject(boom);
    await flush();
    expect(calls.errors).toEqual([boom]);

    // 割当の早期失敗でも、遅れて届いた全員名簿は取りこぼさない
    members.resolve(MEMBERS);
    await done;

    expect(calls.members).toEqual([MEMBERS]);
    expect(calls.errors).toEqual([boom]);
    expect(calls.candidates).toEqual([]);
    expect(calls.completes).toBe(0);
  });

  it("(iv) ignores late results from an aborted (superseded) load", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const assignments = deferred<readonly ProjectMemberAssignment[]>();
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      "proj-old",
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers: () => assignments.promise,
      },
      callbacks,
    );

    controller.abort();
    members.resolve(MEMBERS);
    assignments.resolve([assignment("proj-old", MEM1)]);
    await done;

    expect(calls.members).toEqual([]);
    expect(calls.candidates).toEqual([]);
    expect(calls.errors).toEqual([]);
    expect(calls.completes).toBe(0);
  });

  it("does not resurrect candidates when assignments succeed after the members fetch failed", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const assignments = deferred<readonly ProjectMemberAssignment[]>();
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      "proj-1",
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers: () => assignments.promise,
      },
      callbacks,
    );

    const boom = new Error("members 500");
    members.reject(boom);
    await flush();
    assignments.resolve([assignment("proj-1", MEM1)]);
    await done;

    expect(calls.errors).toEqual([boom]);
    expect(calls.candidates).toEqual([]);
    expect(calls.completes).toBe(0);
  });

  it("keeps the no-project path: candidates are the non-archived members and no assignment fetch runs", async () => {
    const members = deferred<readonly ConversationMember[]>();
    const fetchProjectMembers = vi.fn(() => {
      throw new Error("must not be called");
    });
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    const done = loadMemberRoster(
      null,
      controller.signal,
      {
        fetchMembers: () => members.promise,
        fetchProjectMembers,
      },
      callbacks,
    );

    members.resolve(MEMBERS);
    await done;

    expect(fetchProjectMembers).not.toHaveBeenCalled();
    expect(calls.members).toEqual([MEMBERS]);
    expect(calls.candidates).toEqual([{ projectId: null, members: [MEM1] }]);
    expect(calls.completes).toBe(1);
    expect(calls.errors).toEqual([]);
  });

  it("filters the project roster (other project / inactive / archived / duplicates excluded)", async () => {
    const { calls, callbacks } = recorder();
    const controller = new AbortController();

    await loadMemberRoster(
      "proj-1",
      controller.signal,
      {
        fetchMembers: () => Promise.resolve(MEMBERS),
        fetchProjectMembers: () =>
          Promise.resolve([
            assignment("proj-1", MEM1),
            assignment("proj-1", MEM1),
            assignment("proj-2", member("mem-9")),
            assignment("proj-1", member("mem-3"), { is_active: false }),
            assignment("proj-1", member("mem-4", { is_archived: true })),
          ]),
      },
      callbacks,
    );

    expect(calls.candidates).toEqual([{ projectId: "proj-1", members: [MEM1] }]);
    expect(calls.completes).toBe(1);
  });
});
