import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { BoardProject } from "../board/pane";
import { beginRead, operationsFor } from "../board/store";
import { useOutboxEngine } from "../frame";
import { cancelJobApi, isExplicitJobRefusal } from "./api";
import { getJobStatusPresentation } from "./labels";
import { conversationSession, type JobOperationOutcome } from "./sync-session";
import type { SyncJobSnapshot } from "./types";

export interface ConversationStopBarProps {
  readonly conversationId: string;
  /** その会話の同期スナップショット全件（セッションが会話単位なので他会話は混ざらない）。 */
  readonly jobs: readonly SyncJobSnapshot[];
  readonly hasCaughtUpToBoundary: boolean;
  readonly hasSyncError: boolean;
  readonly onSyncNow: (options?: { readonly targetTurn?: number }) => Promise<boolean>;
}

function isCancellable(job: SyncJobSnapshot): boolean {
  return (
    (job.status === "queued" || job.status === "running" || job.status === "handoff") &&
    !job.cancel_requested
  );
}

/**
 * 会話全体で1個の共通停止ボタン（正本の共通停止の契約）。
 * 起点投稿ごとのバーには置かず、考え中表示・従来欄のどちらに出ている実行も
 * まとめて対象にする。押下時点でその会話の停止可能な実行キー集合を固定し、
 * 以後はその集合にだけ依頼する（後着の実行・他の会話・確定済みの返信は対象外）。
 * 送信受理は取消確定ではなく、結果は行ごとに各バーの操作フィードバックへ反映される。
 * 操作の受理確認は JobStatusBar と同じ「操作後の置き換えスナップショット」方式で照合する。
 */
export function ConversationStopBar({
  conversationId,
  jobs,
  hasCaughtUpToBoundary,
  hasSyncError,
  onSyncNow,
}: ConversationStopBarProps) {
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
  const channel = conversationSession(engine, conversationId);
  const { pendingOperations, isSyncing } = useSyncExternalStore(
    channel.subscribe,
    channel.snapshot,
  );
  // Only credit a successful, post-action read to a replacement snapshot of that row.
  // A cached row, a join to an earlier GET, or another pane's GET is not such evidence.
  const [proofs, setProofs] = useState<
    ReadonlyMap<string, { previous: SyncJobSnapshot; version: number }>
  >(new Map());
  const syncAction = async (previous: SyncJobSnapshot) => {
    const version = beginRead();
    const owned = !channel.snapshot().isSyncing;
    const ok = await onSyncNow({ targetTurn: previous.turn_seq });
    if (ok && owned) {
      setProofs((prior) => {
        const existing = prior.get(previous.job_id);
        if (existing && existing.version >= version) return prior;
        const next = new Map(prior);
        next.set(previous.job_id, { previous, version });
        return next;
      });
    }
    return ok;
  };
  useEffect(() => {
    if (proofs.size === 0 || hasSyncError || !hasCaughtUpToBoundary || isSyncing) return;
    let changed = false;
    const next = new Map(proofs);
    for (const [jobId, { previous, version }] of proofs) {
      const current = jobs.find(
        (item) =>
          item.job_id === previous.job_id &&
          item.turn_seq === previous.turn_seq &&
          item.message_id === previous.message_id,
      );
      if (current && current !== previous) confirmConversation(current, version);
      next.delete(jobId);
      changed = true;
    }
    if (changed) setProofs(next);
  }, [proofs, jobs, hasSyncError, hasCaughtUpToBoundary, isSyncing, confirmConversation]);

  const [stopBusy, setStopBusy] = useState(false);
  const [stopNote, setStopNote] = useState<string | null>(null);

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

  // 対象が尽きたらボタンは消えるが、押下結果の注記は読み終わるまで残す。
  if (cancellableJobs.length === 0 && !stopNote) return null;

  return (
    <div className="cv-conversation-stop">
      {cancellableJobs.length > 0 ? (
        <button
          type="button"
          className="cv-thinking-stop"
          data-testid={`conversation-stop-${conversationId}`}
          aria-label={`停止（対象${pressTargets.length}件）`}
          disabled={stopBusy || pressTargets.length === 0}
          onClick={() => void handleSharedStop()}
        >
          停止
        </button>
      ) : null}
      {stopNote ? (
        <p className="cv-thinking-note" role="status">
          {stopNote}
        </p>
      ) : null}
    </div>
  );
}
