import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useProjects, useProvidersStatus } from "../frame";
import type { ConfirmedMessage } from "../lib/outbox";
import {
  fetchConversationDetail,
  fetchMembers,
  fetchProjectMembers,
  fetchThreadOrigin,
} from "./api";
import { InlineThread } from "./inline-thread";
import { matchesThread } from "./landing";
import { conversationSessionStore } from "./store";
import type { ThreadRef } from "./thread-index-model";
import type { ConversationDetail, ConversationMember, ProjectMemberAssignment } from "./types";

// プロジェクトの配属一覧から送信候補を導出する（通常会話と同じ条件）。
function rosterFromAssignments(
  projectId: string,
  assign: readonly ProjectMemberAssignment[],
): ConversationMember[] {
  return assign
    .filter(
      (a) =>
        a.project_id === projectId &&
        a.is_active &&
        a.member_id === a.member.id &&
        !a.member.is_archived,
    )
    .map((a) => a.member);
}

type Model = {
  thread: ConversationDetail;
  parent: ConversationDetail;
  root: ConfirmedMessage;
  roster: ConversationMember[];
  all: ReadonlyMap<string, ConversationMember>;
};
export function ThreadCardDetail({
  target,
  onClose,
  visible,
}: {
  target: ThreadRef;
  onClose: () => void;
  visible: boolean;
}) {
  const { id, parent_id, root_id, project_id } = target;
  const [model, setModel] = useState<Model | null>(null),
    [fail, setFail] = useState(false),
    [seq, retry] = useState(0);
  const { projects } = useProjects(),
    { hasZeroEnabledProviders } = useProvidersStatus(parent_id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（統合では追加しない）
  useLayoutEffect(() => {
    const c = new AbortController(),
      s = c.signal;
    setModel(null);
    setFail(false);
    void (async () => {
      const [th, pa] = await Promise.all([
        fetchConversationDetail(id, s),
        fetchConversationDetail(parent_id, s),
      ]);
      if (
        th.id !== id ||
        !matchesThread(th, parent_id, project_id, root_id) ||
        pa.id !== parent_id ||
        pa.project_id !== project_id ||
        pa.scope_type !== (project_id === null ? "main" : "project_stream")
      )
        throw Error();
      const [root, members, assign] = await Promise.all([
        fetchThreadOrigin(parent_id, root_id, project_id, s),
        fetchMembers(true, s),
        project_id === null ? Promise.resolve(null) : fetchProjectMembers(project_id, s),
      ]);
      if (!s.aborted)
        setModel({
          thread: th,
          parent: pa,
          root,
          all: new Map(members.map((m) => [m.id, m])),
          roster:
            assign === null || project_id === null
              ? members.filter((m) => !m.is_archived)
              : rosterFromAssignments(project_id, assign),
        });
    })().catch(() => {
      if (!s.aborted) setFail(true);
    });
    return () => c.abort();
  }, [id, parent_id, root_id, project_id, seq]);
  // U-23 R3 必須6: 一覧から開いたスレッドも通常会話と同じく編成変更の通知を
  // 購読し、開いたままのスレッドの送信候補を取り直す（独自に保持した
  // model.roster が古い配属のまま残ると、追加メンバーへ届かず解除済み
  // メンバーを含む投稿が Worker に拒否される）。
  const rosterReloadOwner = useRef<AbortController | null>(null);
  useEffect(() => {
    if (project_id === null) return;
    return conversationSessionStore.subscribeProjectRoster(project_id, () => {
      rosterReloadOwner.current?.abort();
      const owner = new AbortController();
      rosterReloadOwner.current = owner;
      const signal = owner.signal;
      void (async () => {
        const [members, assign] = await Promise.all([
          fetchMembers(true, signal),
          fetchProjectMembers(project_id, signal),
        ]);
        if (signal.aborted) return;
        setModel((prev) =>
          prev && prev.thread.id === id
            ? {
                ...prev,
                all: new Map(members.map((m) => [m.id, m])),
                roster: rosterFromAssignments(project_id, assign),
              }
            : prev,
        );
      })().catch(() => {
        // 再取得に失敗した場合は現在の表示を維持する（次回の通知で再試行される）
      });
    });
  }, [id, project_id]);
  useEffect(
    () => () => {
      rosterReloadOwner.current?.abort();
    },
    [],
  );
  if (!model || model.thread.id !== id)
    return fail ? (
      <p role="alert">
        宛先または分岐元を確認できません。
        <button type="button" onClick={() => retry((x) => x + 1)}>
          再取得
        </button>
        <button type="button" onClick={onClose}>
          一覧に戻る
        </button>
      </p>
    ) : (
      <p>スレッドを確認中…</p>
    );
  return (
    <div className="g3-detail" data-g3-parent={parent_id} data-g3-thread={id}>
      <InlineThread
        key={id}
        threadConversationId={id}
        title={model.thread.title}
        rootMessage={model.root}
        threadIsArchived={model.thread.is_archived === 1}
        parentIsArchived={
          model.parent.is_archived === 1 ||
          model.parent.project_is_archived ||
          (!!project_id && projects.find((p) => p.id === project_id)?.status !== "active")
        }
        isMainConversation={project_id === null}
        viewProjectId={project_id}
        membersById={model.all}
        candidateMembers={model.roster}
        projects={projects}
        hasZeroEnabledProviders={hasZeroEnabledProviders}
        visible={visible}
        verifiedParent
        stageOne
        onClose={onClose}
      />
    </div>
  );
}
