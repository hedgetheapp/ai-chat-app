import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { BoardProject } from "../board/pane";
import { beginRead, operationsFor } from "../board/store";
import { MemberIcon } from "../components/member/member-icon";
import { memberThemeColor } from "../components/member/member-theme-color";
import { useOutboxEngine } from "../frame";
import type { ConfirmedMessage } from "../lib/outbox";
import { cancelJobApi, isExplicitJobRefusal } from "./api";
import { originalRecipient } from "./job-status-bar";
import { getJobStatusPresentation } from "./labels";
import { conversationSession, type JobOperationOutcome } from "./sync-session";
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

function isCancellable(job: SyncJobSnapshot): boolean {
  return (
    (job.status === "queued" || job.status === "running" || job.status === "handoff") &&
    !job.cancel_requested
  );
}

/**
 * 会話の返信待ち行の考え中表示（パッケージ形）。
 * 停止は共通ボタン1個で、押下時点の対象キー集合を固定して依頼する。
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
  const project = useContext(BoardProject);
  const { beginCancel, finishCancel, permits, subscribeOperation, confirmConversation } =
    operationsFor(engine);
  const guarded = (job: SyncJobSnapshot) => !permits(job.job_id, job.status, job);
  useSyncExternalStore(
    subscribeOperation,
    () => jobs.map((job) => Number(guarded(job))).join(""),
    () => "",
  );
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

  const [stopBusy, setStopBusy] = useState(false);
  const [stopNote, setStopNote] = useState<string | null>(null);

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

  // 実行席はスナップショットに無いため、起点の単一指名先で代表する。
  const recipientId = originalRecipient(originMessage.structured_actions_json);
  const recipientMember = recipientId ? membersById.get(recipientId) : undefined;
  const memberName = recipientMember?.name ?? "AIメンバー";
  const color = memberThemeColor(recipientMember?.id ?? originMessage.id);

  const cancellableJobs = displayedJobs.filter(isCancellable);
  const pressTargets = cancellableJobs.filter(
    (job) => !pendingOperations.has(job.job_id) && !guarded(job),
  );

  const runCancel = async (job: SyncJobSnapshot): Promise<boolean> => {
    const operation = channel.beginOperation(job, "cancel");
    if (!operation) return false;
    beginCancel(job.job_id, job.status);
    let outcome: JobOperationOutcome;
    try {
      outcome = { kind: "accepted", cancellation: await cancelJobApi(job.job_id) };
    } catch (error) {
      outcome = isExplicitJobRefusal(error)
        ? { kind: "refused", reason: error.message }
        : { kind: "unknown" };
    }
    operation.finish(outcome);
    finishCancel(
      project,
      job.job_id,
      job.status,
      outcome.kind === "accepted" ? (outcome.cancellation ?? "unknown") : outcome.kind,
    );
    try {
      if (!(await syncAction(job))) operation.syncFailed();
    } catch {
      operation.syncFailed();
    }
    return outcome.kind === "accepted";
  };

  const handleSharedStop = async () => {
    if (stopBusy) return;
    // 押下時点の対象集合を固定し、以後はその集合にだけ依頼する。
    const targets = pressTargets;
    if (targets.length === 0) return;
    setStopBusy(true);
    setStopNote(null);
    let accepted = 0;
    for (const job of targets) {
      if (await runCancel(job)) accepted++;
    }
    setStopNote(
      accepted === targets.length
        ? "停止を受け付けました"
        : "一部の停止結果を確認できませんでした。再同期して確認してください",
    );
    setStopBusy(false);
  };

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
          return (
            <li
              key={job.job_id}
              className="cv-thinking-row"
              data-color={color}
              data-testid={`thinking-item-${job.job_id}`}
            >
              <span className="cv-thinking-avatar" aria-hidden="true">
                <MemberIcon
                  iconPresetId={recipientMember?.icon_preset_id ?? null}
                  name={memberName}
                  size="sm"
                />
              </span>
              <div className="cv-thinking-main">
                <div className="cv-thinking-head">
                  <strong className="cv-name">{memberName}</strong>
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
      {cancellableJobs.length > 0 ? (
        <div className="cv-thinking-actions">
          <button
            type="button"
            className="cv-thinking-stop"
            data-testid={`thinking-stop-${originMessage.id}`}
            aria-label={`停止（対象${pressTargets.length}件）`}
            disabled={stopBusy || pressTargets.length === 0}
            onClick={() => void handleSharedStop()}
          >
            停止
          </button>
        </div>
      ) : null}
      {stopNote ? (
        <p className="cv-thinking-note" role="status">
          {stopNote}
        </p>
      ) : null}
    </div>
  );
}
