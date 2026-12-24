import { useLayoutEffect, useState } from "react";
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
import type { ThreadRef } from "./thread-index-model";
import type { ConversationDetail, ConversationMember } from "./types";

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
            assign === null
              ? members.filter((m) => !m.is_archived)
              : assign
                  .filter(
                    (a) =>
                      a.project_id === project_id &&
                      a.is_active &&
                      a.member_id === a.member.id &&
                      !a.member.is_archived,
                  )
                  .map((a) => a.member),
        });
    })().catch(() => {
      if (!s.aborted) setFail(true);
    });
    return () => c.abort();
  }, [id, parent_id, root_id, project_id, seq]);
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
