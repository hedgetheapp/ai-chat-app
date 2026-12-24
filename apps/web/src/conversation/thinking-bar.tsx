import { useEffect, useState, useSyncExternalStore } from "react";
import { beginRead, operationsFor } from "../board/store";
import { MemberIcon } from "../components/member/member-icon";
import { memberThemeColor } from "../components/member/member-theme-color";
import { useOutboxEngine } from "../frame";
import type { ConfirmedMessage } from "../lib/outbox";
import { getJobStatusPresentation } from "./labels";
import { conversationSession } from "./sync-session";
import type { ConversationMember, SyncJobSnapshot } from "./types";

export interface ThinkingBarProps {
  readonly originMessage: ConfirmedMessage;
  readonly jobs: readonly SyncJobSnapshot[];
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  readonly hasCaughtUpToBoundary: boolean;
  readonly hasSyncError: boolean;
  readonly onSyncNow: (options?: { readonly targetTurn?: number }) => Promise<boolean>;
}

type ThinkingRowState = {
  readonly label: string;
  readonly liveText: string | null;
  readonly animated: boolean;
  readonly showDots: boolean;
};

/**
 * 状態表（設計レビュー1件目）に基づく行の表示状態。
 * 工程・要約は根拠のある時だけ出し、部分本文は進捗に見せない。
 */
function thinkingRowState(
  job: SyncJobSnapshot,
  hasSyncError: boolean,
  operationInFlight: boolean,
): ThinkingRowState {
  if (hasSyncError) {
    return { label: "状態を確認できません", liveText: null, animated: false, showDots: false };
  }
  if (operationInFlight || job.cancel_requested) {
    return {
      label: "停止要求中",
      liveText: null,
      animated: false,
      showDots: job.status === "running" || job.status === "handoff",
    };
  }
  switch (job.status) {
    case "queued":
      return { label: "待機中", liveText: null, animated: false, showDots: true };
    case "running":
    case "handoff":
      return {
        label: job.live_phase ?? (job.status === "handoff" ? "連携中..." : "考え中..."),
        liveText: job.live_summary ?? null,
        animated: true,
        showDots: true,
      };
    case "completed":
      // 成功終端が先着し、本文との対応が未確認の間だけここに来る。
      return { label: "回答の反映待ち", liveText: null, animated: false, showDots: false };
    default:
      return {
        label: getJobStatusPresentation(job.status).label,
        liveText: null,
        animated: false,
        showDots: false,
      };
  }
}

type JobMemberIdentity = {
  readonly name: string;
  readonly iconPresetId: string | null;
  readonly color: string;
};

/**
 * 行の担当は実行席（ジョブの target_member_id）で決める。起点投稿の指名先で
 * 代表させない。同定できない行は他席を割り当てず「担当未確認」と区別する。
 */
function jobMemberIdentity(
  job: SyncJobSnapshot,
  membersById: ReadonlyMap<string, ConversationMember>,
): JobMemberIdentity {
  const member = job.target_member_id ? membersById.get(job.target_member_id) : undefined;
  if (member) {
    return {
      name: member.name,
      iconPresetId: member.icon_preset_id,
      color: memberThemeColor(member.id),
    };
  }
  return { name: "担当未確認", iconPresetId: null, color: "unknown" };
}

/**
 * 会話の返信待ち行の考え中表示（パッケージ形）。行の表示専用で、停止操作は
 * 会話全体で1個の ConversationStopBar が担う（起点ごとに置かない）。
 * 操作の受理確認は JobStatusBar と同じ「操作後の置き換えスナップショット」方式で照合する。
 * スレッド／ボード側の JobStatusBar は変更しない（呼び出し側で出し分ける）。
 */
export function ThinkingBar({
  originMessage,
  jobs,
  membersById,
  hasCaughtUpToBoundary,
  hasSyncError,
  onSyncNow,
}: ThinkingBarProps) {
  const engine = useOutboxEngine();
  const { confirmConversation } = operationsFor(engine);
  const channel = conversationSession(engine, originMessage.conversation_id);
  const { pendingOperations, jobRefusals, isSyncing } = useSyncExternalStore(
    channel.subscribe,
    channel.snapshot,
  );
  // Only credit a successful, post-action read to a replacement snapshot of that row.
  // A cached row, a join to an earlier GET, or another pane's GET is not such evidence.
  const [proof, setProof] = useState<{
    previous: SyncJobSnapshot;
    version: number;
  }>();
  const syncAction = async (previous: SyncJobSnapshot) => {
    const version = beginRead();
    const owned = !channel.snapshot().isSyncing;
    const ok = await onSyncNow({ targetTurn: previous.turn_seq });
    if (ok && owned) {
      setProof((prior) => (!prior || prior.version < version ? { previous, version } : prior));
    }
    return ok;
  };
  useEffect(() => {
    if (!proof || hasSyncError || !hasCaughtUpToBoundary || isSyncing) return;
    const { previous, version } = proof;
    const current = jobs.find(
      (item) =>
        item.job_id === previous.job_id &&
        item.turn_seq === previous.turn_seq &&
        item.message_id === previous.message_id,
    );
    if (current && current !== previous) confirmConversation(current, version);
    setProof(undefined);
  }, [proof, jobs, hasSyncError, hasCaughtUpToBoundary, isSyncing, confirmConversation]);

  if (jobs.length === 0) return null;

  const displayedJobs = jobs.map((job) => {
    const receipt = pendingOperations.get(job.job_id)?.outcome;
    if (receipt?.kind !== "accepted" || !receipt.cancellation) return job;
    // POST 受理の事実を GET の遅着で消さない。ただし新しい終端状態を戻さない。
    if (getJobStatusPresentation(job.status).isTerminal) return job;
    return {
      ...job,
      status: receipt.cancellation.status,
      cancel_requested: receipt.cancellation.cancel_requested ?? job.cancel_requested,
    };
  });

  return (
    <div className="cv-thinking" data-testid={`thinking-bar-${originMessage.id}`}>
      <ul className="cv-thinking-list">
        {displayedJobs.map((job) => {
          const operation = pendingOperations.get(job.job_id);
          const state = thinkingRowState(
            job,
            hasSyncError,
            operation !== undefined && operation.outcome === undefined,
          );
          const refusal = jobRefusals.get(job.job_id);
          const identity = jobMemberIdentity(job, membersById);
          return (
            <li
              key={job.job_id}
              className="cv-thinking-row"
              data-color={identity.color}
              data-testid={`thinking-item-${job.job_id}`}
            >
              <span className="cv-thinking-avatar" aria-hidden="true">
                <MemberIcon iconPresetId={identity.iconPresetId} name={identity.name} size="sm" />
              </span>
              <div className="cv-thinking-main">
                <div className="cv-thinking-head">
                  <strong className="cv-name">{identity.name}</strong>
                  {state.showDots ? (
                    <span
                      className="cv-dots"
                      data-animated={state.animated || undefined}
                      aria-hidden="true"
                    >
                      <span />
                      <span />
                      <span />
                    </span>
                  ) : null}
                  <span className="cv-thinking-status">{state.label}</span>
                </div>
                {state.liveText ? <p className="cv-thinking-live">{state.liveText}</p> : null}
                {refusal ? (
                  <p className="cv-thinking-note" role="status">
                    操作は拒否されました：{refusal}
                  </p>
                ) : operation?.outcome && operation.outcome.kind !== "accepted" ? (
                  <p className="cv-thinking-note" role="alert">
                    操作後の状態は結果不明です。再同期して確認してください
                  </p>
                ) : null}
                {operation ? (
                  <button
                    type="button"
                    className="cv-thinking-requery"
                    onClick={() => void syncAction(job).catch(() => false)}
                  >
                    操作結果を再照会
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
