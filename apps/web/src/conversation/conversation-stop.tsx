import { useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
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

// 表示用の状態のみ。取消要求や受理状態は保持しない。
const STOP_EXIT_MS = 180;
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
const noReducedMotion = () => false;

function readReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(reducedMotionQuery).matches
    : false;
}

function subscribeReducedMotion(notify: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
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

  // 戻り値：accepted＝この押下で受理、settled＝最新行で終局または取消要求済みが
  // 実際に確認できたため重ねなかった、unconfirmed＝未送信・未確認（最新行で
  // 確認できない変化・保護・別操作の占有など。取消の受理を証明しないため、
  // 受理にも意図達成にも数えない）、failed＝送信後の拒否・不明。
  const runCancel = async (
    pressJob: SyncJobSnapshot,
  ): Promise<"accepted" | "settled" | "unconfirmed" | "failed"> => {
    // 押下時に固定したのは実行キーの集合だけ。スナップショットのオブジェクトは
    // 同期のたびに置き換わるため、各対象の開始判定にはセッションの最新行を使う
    // （押下時の参照を掴んだままでは、1件目の停止後の同期で置換が起きた時点で
    // beginOperation の参照同一性の保護に弾かれ、2件目以降が未送信になる）。
    // 読み込み済みでないセッションでは beginOperation の保護自体が働かないため、
    // 押下時の行をそのまま使う。
    const state = channel.snapshot();
    const latest = state.hasLoadedOnce
      ? state.jobSnapshots.find((item) => item.job_id === pressJob.job_id)
      : pressJob;
    if (!latest) return "unconfirmed";
    // 終局・取消要求済みが最新行で実際に確認できた場合だけ、重ねずに済んだとする。
    // 一覧から見つからない・取消可能でない別状態への変化・保護・別操作の占有は、
    // いずれも取消の受理を証明しないため未確認として分ける。
    if (latest.cancel_requested || getJobStatusPresentation(latest.status).isTerminal) {
      return "settled";
    }
    if (state.hasLoadedOnce && !isCancellable(latest)) return "unconfirmed";
    if (guarded(latest)) return "unconfirmed";
    const operation = channel.beginOperation(latest, "cancel");
    if (!operation) return "unconfirmed";
    beginCancel(latest.job_id, latest.status);
    let outcome: JobOperationOutcome;
    try {
      outcome = { kind: "accepted", cancellation: await cancelJobApi(latest.job_id) };
    } catch (error) {
      outcome = isExplicitJobRefusal(error)
        ? { kind: "refused", reason: error.message }
        : { kind: "unknown" };
    }
    operation.finish(outcome);
    finishCancel(
      project,
      latest.job_id,
      latest.status,
      outcome.kind === "accepted" ? (outcome.cancellation ?? "unknown") : outcome.kind,
    );
    try {
      if (!(await syncAction(latest))) operation.syncFailed();
    } catch {
      operation.syncFailed();
    }
    return outcome.kind === "accepted" ? "accepted" : "failed";
  };

  const handleSharedStop = async () => {
    if (stopBusy) return;
    // 押下時点の対象集合（実行キー）を固定し、以後はその集合にだけ依頼する。
    const targets = pressTargets;
    if (targets.length === 0) return;
    setStopBusy(true);
    setStopNote(null);
    let failed = 0;
    let unconfirmed = 0;
    for (const job of targets) {
      const result = await runCancel(job);
      if (result === "failed") failed++;
      else if (result === "unconfirmed") unconfirmed++;
    }
    // 成功注記は、全対象が受理または確認済みの決着だった場合だけ出す。
    // 未送信（unconfirmed）と送信後の拒否・不明（failed）は分けて伝える。
    setStopNote(
      failed === 0 && unconfirmed === 0
        ? "停止を受け付けました"
        : failed > 0 && unconfirmed > 0
          ? "一部の停止結果を確認できず、一部の実行には停止を送れませんでした。再同期して確認してください"
          : unconfirmed > 0
            ? "一部の実行には停止を送れませんでした。再同期して確認してください"
            : "一部の停止結果を確認できませんでした。再同期して確認してください",
    );
    setStopBusy(false);
  };

  const hasTargets = cancellableJobs.length > 0;
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    readReducedMotion,
    noReducedMotion,
  );
  // Keep only a display marker for the last committed, visible conversation.
  // Never retain jobs, callbacks, or a past click target.
  const [visibleIn, setVisibleIn] = useState<string | null>(null);
  const exiting = !hasTargets && visibleIn === conversationId && !reducedMotion;
  useLayoutEffect(() => {
    if (hasTargets) {
      if (visibleIn !== conversationId) setVisibleIn(conversationId);
      return;
    }
    if (visibleIn === null) return;
    if (visibleIn !== conversationId || reducedMotion) {
      setVisibleIn(null);
      return;
    }
    const timer = window.setTimeout(() => setVisibleIn(null), STOP_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [conversationId, hasTargets, reducedMotion, visibleIn]);

  if (!hasTargets && !exiting && !stopNote) return null;

  return (
    <div className="cv-conversation-stop">
      {hasTargets || exiting ? (
        <button
          type="button"
          className="cv-thinking-stop"
          data-exiting={exiting || undefined}
          data-testid={exiting ? undefined : `conversation-stop-${conversationId}`}
          aria-label={exiting ? undefined : `停止（対象${pressTargets.length}件）`}
          aria-hidden={exiting || undefined}
          disabled={exiting || stopBusy || pressTargets.length === 0}
          onClick={exiting ? undefined : () => void handleSharedStop()}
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
