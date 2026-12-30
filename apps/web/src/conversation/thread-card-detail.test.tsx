/**
 * U-23 R3 必須6: スレッド一覧から開いた ThreadCardDetail も、通常会話と同様に
 * プロジェクトの編成変更通知を購読し、開いたままのスレッドの送信候補
 * (candidateMembers) を取り直すことの回帰テスト。
 *
 * InlineThread は候補一覧の受け取りだけを記録するモックに置き換え、
 * api と frame フックもモック化して ThreadCardDetail 自体の購読を検証する。
 */
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  fetchConversationDetail: vi.fn(),
  fetchMembers: vi.fn(),
  fetchProjectMembers: vi.fn(),
  fetchThreadOrigin: vi.fn(),
}));

vi.mock("./api", () => apiMocks);

vi.mock("../frame", () => ({
  useProjects: () => ({
    projects: [{ id: "proj-1", name: "プロジェクト", status: "active", sort_order: 1 }],
  }),
  useProvidersStatus: () => ({ hasZeroEnabledProviders: false }),
}));

const captured = vi.hoisted(() => ({
  candidateMembers: [] as string[],
  membersLoading: false as boolean | undefined,
  membersError: null as string | null | undefined,
}));

vi.mock("./inline-thread", () => ({
  InlineThread: (props: {
    candidateMembers: readonly { id: string }[];
    membersLoading?: boolean;
    membersError?: string | null;
  }) => {
    captured.candidateMembers = props.candidateMembers.map((m) => m.id);
    captured.membersLoading = props.membersLoading;
    captured.membersError = props.membersError;
    return <div data-testid="inline-thread" />;
  },
}));

import { conversationSessionStore } from "./store";
import { ThreadCardDetail } from "./thread-card-detail";

const memberA = {
  id: "mem-a",
  name: "A",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
};
const memberB = {
  id: "mem-b",
  name: "B",
  role_title: "",
  icon_preset_id: null,
  is_archived: false,
};

function assignment(member: typeof memberA) {
  return {
    id: `as-${member.id}`,
    project_id: "proj-1",
    member_id: member.id,
    is_active: true,
    member,
  };
}

const threadDetail = {
  id: "th-1",
  scope_type: "thread",
  parent_conversation_id: "conv-p",
  project_id: "proj-1",
  root_message_id: "root-1",
  title: "スレッド",
  is_archived: 0,
};
const parentDetail = {
  id: "conv-p",
  scope_type: "project_stream",
  project_id: "proj-1",
  is_archived: 0,
  project_is_archived: false,
};

describe("ThreadCardDetail roster refresh (U-23 R3 必須6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    captured.candidateMembers = [];
    captured.membersLoading = false;
    captured.membersError = null;
    apiMocks.fetchConversationDetail.mockImplementation(async (id: string) =>
      id === "th-1" ? threadDetail : parentDetail,
    );
    apiMocks.fetchMembers.mockResolvedValue([memberA, memberB]);
    apiMocks.fetchThreadOrigin.mockResolvedValue({ id: "root-1" });
  });

  it("編成変更の通知で開いたままのスレッドの送信候補が新しい配属に追随する", async () => {
    let assignments = [assignment(memberA)];
    apiMocks.fetchProjectMembers.mockImplementation(async () => assignments);

    render(
      <ThreadCardDetail
        target={{ id: "th-1", parent_id: "conv-p", root_id: "root-1", project_id: "proj-1" }}
        onClose={() => {}}
        visible
      />,
    );
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-a"]));

    // B を追加して完了 → 通知で B が候補に入る
    assignments = [assignment(memberA), assignment(memberB)];
    act(() => {
      conversationSessionStore.notifyProjectMembersChanged("proj-1");
    });
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-a", "mem-b"]));

    // A を解除して完了 → 通知で解除済みの A が候補から消える
    assignments = [assignment(memberB)];
    act(() => {
      conversationSessionStore.notifyProjectMembersChanged("proj-1");
    });
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-b"]));
  });
  it("R4必須6: 再取得中は旧配属を候補から外し、完了まで送信候補を無効化する", async () => {
    let assignments = [assignment(memberA)];
    let resolveReload: ((v: unknown) => void) | null = null;
    let calls = 0;
    apiMocks.fetchProjectMembers.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return assignments;
      return new Promise((resolve) => {
        resolveReload = resolve as (v: unknown) => void;
      });
    });
    render(
      <ThreadCardDetail
        target={{ id: "th-1", parent_id: "conv-p", root_id: "root-1", project_id: "proj-1" }}
        onClose={() => {}}
        visible
      />,
    );
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-a"]));
    assignments = [assignment(memberB)];
    act(() => {
      conversationSessionStore.notifyProjectMembersChanged("proj-1");
    });
    // 再取得中: 旧配属 A は候補から消え、loading で送信が止まる
    await waitFor(() => expect(captured.candidateMembers).toEqual([]));
    expect(captured.membersLoading).toBe(true);
    await act(async () => {
      resolveReload?.(assignments);
    });
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-b"]));
    expect(captured.membersLoading).toBe(false);
  });

  it("R4必須6: 再取得が失敗したら旧配属に戻さず送信を禁止し続ける", async () => {
    let calls = 0;
    apiMocks.fetchProjectMembers.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return [assignment(memberA)];
      throw new Error("network");
    });
    render(
      <ThreadCardDetail
        target={{ id: "th-1", parent_id: "conv-p", root_id: "root-1", project_id: "proj-1" }}
        onClose={() => {}}
        visible
      />,
    );
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-a"]));
    act(() => {
      conversationSessionStore.notifyProjectMembersChanged("proj-1");
    });
    await waitFor(() => expect(captured.membersError).toBeTruthy());
    expect(captured.candidateMembers).toEqual([]);
    expect(captured.membersLoading).toBe(false);
  });

  it("R4必須6: 初回取得が新しい再取得より後に完了しても旧配属で上書きしない", async () => {
    let resolveInitial: ((v: unknown) => void) | null = null;
    let calls = 0;
    apiMocks.fetchProjectMembers.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveInitial = resolve as (v: unknown) => void;
        });
      }
      return [assignment(memberB)];
    });
    render(
      <ThreadCardDetail
        target={{ id: "th-1", parent_id: "conv-p", root_id: "root-1", project_id: "proj-1" }}
        onClose={() => {}}
        visible
      />,
    );
    // 初回取得 (fetchProjectMembers の1回目) が始まって遅れている間に、
    // 通知が来て再取得 (B) が先に完了する
    await waitFor(() => expect(apiMocks.fetchProjectMembers).toHaveBeenCalledTimes(1));
    act(() => {
      conversationSessionStore.notifyProjectMembersChanged("proj-1");
    });
    await act(async () => {});
    // その後に初回取得 (旧配属 A) が完了しても B のまま
    await act(async () => {
      resolveInitial?.([assignment(memberA)]);
    });
    await waitFor(() => expect(captured.candidateMembers).toEqual(["mem-b"]));
  });
});
