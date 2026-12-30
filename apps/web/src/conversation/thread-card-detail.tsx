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
  // U-23 R4 必須6: 再取得中・失敗中は旧配属で送信させない。通知時点で
  // rosterValid を落とし、最新の取得が成功するまでコンポーザを止める。
  const [rosterValid, setRosterValid] = useState(false),
    [rosterReloading, setRosterReloading] = useState(false),
    [rosterError, setRosterError] = useState<string | null>(null);
  // 初回取得と再取得で共有する世代番号。古い取得結果は新しい結果を
  // 上書きしない (世代が進んでいたら自分の roster は採用しない)。
  const rosterGenRef = useRef(0);
  const latestRosterRef = useRef<{
    gen: number;
    roster: ConversationMember[];
    all: ReadonlyMap<string, ConversationMember>;
  } | null>(null);
  const { projects } = useProjects(),
    { hasZeroEnabledProviders } = useProvidersStatus(parent_id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（統合では追加しない）
  useLayoutEffect(() => {
    const c = new AbortController(),
      s = c.signal;
    const gen = ++rosterGenRef.current;
    setModel(null);
    setFail(false);
    setRosterValid(false);
    setRosterReloading(false);
    setRosterError(null);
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
      if (s.aborted) return;
      const ownRoster =
        assign === null || project_id === null
          ? members.filter((m) => !m.is_archived)
          : rosterFromAssignments(project_id, assign);
      const ownAll = new Map(members.map((m) => [m.id, m]));
      // より新しい取得 (再取得) が始まっている場合、その結果を優先する。
      // まだ完了していなければ roster は空のまま無効とし、完了済みなら
      // その最新結果を使う。自分の古い roster は決して採用しない。
      const newer = latestRosterRef.current;
      const superseded = gen < rosterGenRef.current;
      if (!superseded) {
        latestRosterRef.current = { gen, roster: ownRoster, all: ownAll };
        setRosterValid(true);
        setModel({ thread: th, parent: pa, root, all: ownAll, roster: ownRoster });
      } else {
        setModel({
          thread: th,
          parent: pa,
          root,
          all: newer && newer.gen > gen ? newer.all : ownAll,
          roster: newer && newer.gen > gen ? newer.roster : [],
        });
      }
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
      const gen = ++rosterGenRef.current;
      // 通知時点で送信候補を無効化する (旧配属のまま送信できる窓を閉じる)。
      setRosterValid(false);
      setRosterReloading(true);
      setRosterError(null);
      setModel((prev) => (prev ? { ...prev, roster: [] } : prev));
      void (async () => {
        const [members, assign] = await Promise.all([
          fetchMembers(true, signal),
          fetchProjectMembers(project_id, signal),
        ]);
        if (signal.aborted || gen !== rosterGenRef.current) return;
        const roster = rosterFromAssignments(project_id, assign);
        const all = new Map(members.map((m) => [m.id, m]));
        latestRosterRef.current = { gen, roster, all };
        setModel((prev) => (prev && prev.thread.id === id ? { ...prev, all, roster } : prev));
        setRosterValid(true);
        setRosterReloading(false);
      })().catch(() => {
        if (signal.aborted || gen !== rosterGenRef.current) return;
        // 失敗時も旧配属には戻さない。最新取得が成功するまで送信禁止。
        setRosterReloading(false);
        setRosterError("メンバー編成を取得できませんでした");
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
        candidateMembers={rosterValid ? model.roster : []}
        membersLoading={rosterReloading}
        membersError={rosterError}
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
