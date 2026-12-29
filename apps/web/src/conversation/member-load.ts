/**
 * メンバー取得（全員名簿＋プロジェクト割当）の並列ロード調整。
 *
 * 正式レビュー必須1（PR #203）の修正：全員名簿の反映を割当取得の成功から独立させる。
 * - 2つの GET は同時に開始し、両 Promise の reject ハンドラは起動時点で用意する。
 * - 全員名簿が成功したら、割当の成否・完了を待たずに現所有者ならすぐ onMembers で反映する
 *   （割当だけ失敗／遅延しても発言者名の解決が巻き添えにならない）。
 * - 指名候補・エラー・loading の確定は割当側の完了（および全体の成否）に基づく。
 *   最初に失敗した側のエラーだけを採用し、失敗後に届いた割当成功で候補を復活させない。
 * - signal が abort された旧要求からは、どちらの結果も流さない。
 */
import type { ConversationMember, ProjectMemberAssignment } from "./types";

export interface MemberLoadCallbacks {
  /** 全員名簿の成功を即時反映する（setAllMembers＋スレッド共有への通知）。 */
  onMembers: (members: readonly ConversationMember[]) => void;
  /** 指名候補の確定（setProjectCandidates＋表示メンバー通知）。 */
  onCandidates: (
    projectId: string | null,
    members: readonly ConversationMember[],
  ) => void;
  /** 最初の失敗を反映する（エラー表示・候補を空にする・loading を落とす）。 */
  onError: (err: unknown) => void;
  /** 失敗なく全て完了した時に loading を落とす。 */
  onComplete: () => void;
}

export interface MemberLoadDeps {
  fetchMembers: (signal: AbortSignal) => Promise<readonly ConversationMember[]>;
  fetchProjectMembers: (
    projectId: string,
    signal: AbortSignal,
  ) => Promise<readonly ProjectMemberAssignment[]>;
}

/** 割当一覧から指名候補を作る（対象PJ・有効・member_id一致・非アーカイブ・重複除去）。 */
export function projectRoster(
  assignments: readonly ProjectMemberAssignment[],
  projectId: string,
): ConversationMember[] {
  const seen = new Set<string>();
  const roster: ConversationMember[] = [];
  for (const a of assignments) {
    if (
      a.project_id === projectId &&
      a.is_active &&
      a.member_id === a.member.id &&
      !a.member.is_archived &&
      !seen.has(a.member.id)
    ) {
      seen.add(a.member.id);
      roster.push(a.member);
    }
  }
  return roster;
}

export async function loadMemberRoster(
  projectId: string | null | undefined,
  signal: AbortSignal,
  deps: MemberLoadDeps,
  callbacks: MemberLoadCallbacks,
): Promise<void> {
  const isCurrent = () => !signal.aborted;
  let failed = false;
  const fail = (err: unknown) => {
    if (!isCurrent() || failed) return;
    failed = true;
    callbacks.onError(err);
  };

  // 両 GET を同時に開始し、reject ハンドラをこの時点で両方に付ける
  // （片側の早期失敗で、もう片側の成功を取りこぼしたり未処理 rejection にしない）。
  const membersDone = deps.fetchMembers(signal).then((members) => {
    if (!isCurrent()) return;
    // 全員名簿は割当の成否にかかわらず即時反映する（名前解決用）。
    callbacks.onMembers(members);
    if (!projectId && !failed) {
      const activeMembers = members.filter((m) => !m.is_archived);
      callbacks.onCandidates(null, activeMembers);
    }
  }, fail);

  const assignmentsDone = projectId
    ? deps.fetchProjectMembers(projectId, signal).then((assignments) => {
        if (!isCurrent() || failed) return;
        callbacks.onCandidates(projectId, projectRoster(assignments, projectId));
      }, fail)
    : Promise.resolve();

  await Promise.all([membersDone, assignmentsDone]);
  if (isCurrent() && !failed) {
    callbacks.onComplete();
  }
}
