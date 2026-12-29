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
}));

vi.mock("./inline-thread", () => ({
  InlineThread: (props: { candidateMembers: readonly { id: string }[] }) => {
    captured.candidateMembers = props.candidateMembers.map((m) => m.id);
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
});
