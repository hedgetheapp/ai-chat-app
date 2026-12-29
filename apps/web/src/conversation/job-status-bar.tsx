import { Link } from "@tanstack/react-router";
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useOpenJobDetail } from "../board";
import {
  consumeOnlineRetry,
  reserveOnlineRetry,
  resolveUnconfirmedApproval,
} from "../board/approval-recovery";
import {
  hasUnresolvedApproval,
  loadUnconfirmedApproval,
  subscribeUnconfirmedApprovals,
  unconfirmedApprovalsVersion,
} from "../board/approval-unconfirmed";
import { BoardProject } from "../board/pane";
import { beginRead, operationsFor } from "../board/store";
import { ActualDuration, OngoingElapsed } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { type ProjectSummary, useOutboxEngine } from "../frame";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import { cancelJobApi, confirmHandoffJobApi, isExplicitJobRefusal, rejectJobApi } from "./api";
import {
  evaluateReplyBodySyncState,
  getJobStatusPresentation,
  parseCrossReferenceProjectId,
  publicJobReason,
  summarizeJobsForOrigin,
} from "./labels";
import { SmallAvatar, StageFields, stageFieldsOf } from "./stage-one";
import { conversationSession, type JobOperationOutcome } from "./sync-session";
import type { ConversationMember, SyncJobSnapshot } from "./types";

export interface JobStatusBarProps {
  readonly stageOne?: boolean;
  readonly stageThread?: boolean;
  /**
   * 会話全体の共通停止（ConversationStopBar）が停止操作を担う文脈では true。
   * この欄の個別停止は出さない（停止操作は会話で1個に保つ）。
   * 連携確認などの専用操作は sharedStop でも維持する。スレッド／ボード側は false。
   */
  readonly sharedStop?: boolean;
  readonly originMessage: ConfirmedMessage;
  readonly jobs: readonly SyncJobSnapshot[];
  readonly confirmedRows: readonly ConversationDisplayRow[];
  readonly membersById: ReadonlyMap<string, ConversationMember>;
  readonly projects: readonly ProjectSummary[];
  readonly isMainConversation: boolean;
  readonly isArchived: boolean;
  readonly hasZeroEnabledProviders: boolean;
  readonly hasCaughtUpToBoundary: boolean;
  readonly hasSyncError: boolean;
  /** 更新失敗で保持表示中の場合、最後に成功したスナップショット取得時刻（経過時計停止用） */
  readonly frozenNowMs: number | null;
  readonly focused?: boolean;
  readonly onSyncNow: (options?: { readonly targetTurn?: number }) => Promise<boolean>;
  readonly onRerunWithProject?: (params: {
    readonly originId: string;
    readonly contentMd: string;
    readonly recipientMemberId: string;
    readonly projectId: string;
  }) => Promise<string | null>;
  readonly onOpenThreadForOrigin?: (rootMessageId: string) => Promise<string | null>;
}

function computeFixedDurationSeconds(startedAt: string, endedAt: string): number | null {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

export function originalRecipient(raw: string | null | undefined) {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !("recipients" in parsed)) return null;
    const rows = parsed.recipients;
    if (!Array.isArray(rows) || rows.length !== 1) return null;
    const only: unknown = rows[0];
    if (!only || typeof only !== "object" || !("member_id" in only)) return null;
    const id = only.member_id;
    return typeof id === "string" && id.length > 0 && id.trim() === id ? id : null;
  } catch {
    return null;
  }
}

/**
 * 起点投稿の直下に置くジョブ現状態欄（判断3・11・13）。
 */
export function JobStatusBar({
  originMessage,
  stageOne = false,
  sharedStop = false,
  stageThread = false,
  jobs,
  confirmedRows,
  membersById,
  projects,
  isMainConversation,
  isArchived,
  hasZeroEnabledProviders,
  hasCaughtUpToBoundary,
  hasSyncError,
  frozenNowMs,
  focused = false,
  onSyncNow,
  onRerunWithProject,
  onOpenThreadForOrigin,
}: JobStatusBarProps) {
  const openJob = useOpenJobDetail();
  const project = useContext(BoardProject);
  const engine = useOutboxEngine();
  const {
    beginCancel,
    finishCancel,
    permits,
    subscribeOperation,
    verifyOperation,
    recheck,
    confirmConversation,
  } = operationsFor(engine);
  const guarded = (job: SyncJobSnapshot) => !permits(job.job_id, job.status, job);
  useSyncExternalStore(
    subscribeOperation,
    () => jobs.map((job) => Number(guarded(job))).join(""),
    () => "",
  );
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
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
  // U-28 §5: an unconfirmed instant-approval record for a job in this
  // conversation is recovered from here too — reopening the conversation or
  // regaining connectivity resends the same operation_id — and while the
  // record exists the competing reject action below is suppressed. The
  // version subscription re-renders this bar when a record is saved or
  // cleared anywhere (detail screen, another tab), so suppression lifts as
  // soon as the outcome is confirmed.
  const unconfirmedVersion = useSyncExternalStore(
    subscribeUnconfirmedApprovals,
    unconfirmedApprovalsVersion,
    () => 0,
  );
  void unconfirmedVersion;
  const approvalAttempted = useRef(new Map<string, string>());
  const approvalInFlight = useRef(new Set<string>());
  const recoverApproval = async (job: SyncJobSnapshot, viaOnline = false) => {
    const rec = loadUnconfirmedApproval(job.job_id);
    if (!rec) return;
    if (approvalInFlight.current.has(job.job_id)) {
      // An "online" that arrives mid-attempt must not be swallowed by the
      // in-flight dedupe: reserve one shared retry (per job+operation, across
      // screens) that fires once the current attempt settles.
      if (viaOnline) reserveOnlineRetry(rec);
      return;
    }
    approvalInFlight.current.add(job.job_id);
    try {
      await resolveUnconfirmedApproval(rec);
      recheck(project, job.job_id);
      try {
        await syncAction(job);
      } catch {
        // The record state already reflects the outcome; a failed re-sync only
        // leaves the displayed snapshot stale, as with other job actions.
      }
    } finally {
      approvalInFlight.current.delete(job.job_id);
      if (consumeOnlineRetry(rec)) {
        const current = jobsRef.current.find((item) => item.job_id === job.job_id);
        if (current && loadUnconfirmedApproval(job.job_id)) {
          void recoverApprovalRef.current(current);
        }
      }
    }
  };
  const recoverApprovalRef = useRef(recoverApproval);
  useEffect(() => {
    recoverApprovalRef.current = recoverApproval;
  });
  const jobsRef = useRef(jobs);
  useEffect(() => {
    jobsRef.current = jobs;
  });
  // §5 (review item 2): recovery is NOT limited to jobs still shown as
  // waiting_approval. If the approval already landed (completed) or the job
  // was rejected elsewhere (cancelled) while the response was lost, the
  // record can only be resolved by resending the same operation_id here —
  // the resend replays the stored success or ends via invalid_state plus
  // the confirmed terminal state.
  useEffect(() => {
    for (const job of jobs) {
      const rec = loadUnconfirmedApproval(job.job_id);
      if (!rec || approvalAttempted.current.get(job.job_id) === rec.operation_id) continue;
      approvalAttempted.current.set(job.job_id, rec.operation_id);
      void recoverApprovalRef.current(job);
    }
  }, [jobs, unconfirmedVersion]);
  useEffect(() => {
    const onOnline = () => {
      for (const job of jobsRef.current) {
        if (loadUnconfirmedApproval(job.job_id)) {
          void recoverApprovalRef.current(job, true);
        }
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);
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

  const [selectedRerunProjectId, setSelectedRerunProjectId] = useState<string>("");
  const [rerunBusy, setRerunBusy] = useState(false);
  const [rerunFeedback, setRerunFeedback] = useState<string | null>(null);
  const [threadFeedback, setThreadFeedback] = useState<string | null>(null);

  const hasActiveClock =
    !hasSyncError &&
    jobs.some(
      (job) =>
        job.started_at !== null &&
        (job.status === "running" || (job.status === "handoff" && job.ended_at === null)),
    );

  // 進行中かつ正常取得中のみ 1 秒ごとに経過時計を更新（保持表示中は停止・判断3）
  useEffect(() => {
    if (!hasActiveClock) return;
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [hasActiveClock]);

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

  // 段1では全件の返信本文が反映済みなら、起点側の完了表示を省く。
  if (
    stageOne &&
    !focused &&
    !hasSyncError &&
    displayedJobs.every(
      (job, index) =>
        job.status === "completed" &&
        !pendingOperations.has(job.job_id) &&
        !jobRefusals.has(job.job_id) &&
        evaluateReplyBodySyncState({
          job: jobs[index] ?? job,
          confirmedRows,
          hasCaughtUpToBoundary,
          hasSyncError,
        }) === "resolved",
    )
  ) {
    return null;
  }

  const partialBodyJobIds = new Set<string>();
  for (const row of confirmedRows) {
    if (
      row.kind === "confirmed" &&
      row.display_category === "partial_cancelled" &&
      row.message.job_id
    ) {
      partialBodyJobIds.add(row.message.job_id);
    }
  }

  const summary = summarizeJobsForOrigin(displayedJobs, partialBodyJobIds);
  if (!summary) return null;

  const effectiveNowMs = hasSyncError && frozenNowMs !== null ? frozenNowMs : liveNowMs;
  const crossRefProjectId = parseCrossReferenceProjectId(originMessage.structured_actions_json);
  const crossRefProject = crossRefProjectId
    ? (projects.find((p) => p.id === crossRefProjectId) ?? null)
    : null;
  const activeProjects = projects.filter((p) => p.status === "active");

  const recipient = originalRecipient(originMessage.structured_actions_json);
  const member = recipient ? membersById.get(recipient) : undefined;
  const selectedIsActive = activeProjects.some((p) => p.id === selectedRerunProjectId);
  const reason = !recipient
    ? "元の指名が1件に確定しないため再実行できません"
    : !member || member.is_archived
      ? "元の指名先が現在有効と確認できないため再実行できません"
      : selectedRerunProjectId && !selectedIsActive
        ? "対象プロジェクトが無効です。選び直してください"
        : null;

  const runJobAction = async (jobId: string, action: "cancel" | "reject" | "confirm-handoff") => {
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job || (action === "cancel" && guarded(job))) return;
    // §5: while an instant approval for this job is unconfirmed, the reject
    // must not race it; suppression lifts when the record is resolved.
    // Review round 4, item 8: a record that survived only because its
    // clear failed is already confirmed — it must not keep suppressing.
    if (action === "reject" && hasUnresolvedApproval(jobId)) return;
    const operation = channel.beginOperation(job, action);
    if (!operation) return;

    if (action === "cancel") beginCancel(jobId, job.status);
    let outcome: JobOperationOutcome;
    try {
      if (action === "cancel")
        outcome = { kind: "accepted", cancellation: await cancelJobApi(jobId) };
      else {
        if (action === "reject") {
          // 照会は読取のみ。同じ一操作を新しい ID で再送する経路を作らない。
          await rejectJobApi(jobId, { operationId: crypto.randomUUID() });
        } else {
          await confirmHandoffJobApi(jobId);
        }
        outcome = { kind: "accepted" };
      }
    } catch (error) {
      outcome = isExplicitJobRefusal(error)
        ? { kind: "refused", reason: error.message }
        : { kind: "unknown" };
    }
    operation.finish(outcome);
    if (action === "cancel") {
      finishCancel(
        project,
        jobId,
        job.status,
        outcome.kind === "accepted" ? (outcome.cancellation ?? "unknown") : outcome.kind,
      );
    } else {
      recheck(project, jobId);
    }
    try {
      if (!(await syncAction(job))) operation.syncFailed();
    } catch {
      operation.syncFailed();
    }
  };

  const handleRerun = async () => {
    if (!onRerunWithProject || !selectedRerunProjectId || rerunBusy) return;
    if (!recipient || reason || !selectedIsActive || isArchived || hasZeroEnabledProviders) return;
    const recipientMemberId = recipient;
    setRerunBusy(true);
    setRerunFeedback(null);
    try {
      const errMsg = await onRerunWithProject({
        originId: originMessage.id,
        contentMd: originMessage.content_md,
        recipientMemberId,
        projectId: selectedRerunProjectId,
      });
      if (errMsg) {
        setRerunFeedback(errMsg);
      }
    } catch {
      setRerunFeedback("再実行の送信に失敗しました");
    } finally {
      setRerunBusy(false);
    }
  };

  const handleContinueInThread = async () => {
    if (!onOpenThreadForOrigin) return;
    setThreadFeedback(null);
    const errMsg = await onOpenThreadForOrigin(originMessage.id);
    if (errMsg) {
      setThreadFeedback(errMsg);
    }
  };

  const showStrip = (job: SyncJobSnapshot) =>
    (stageOne || stageThread) &&
    (job.status === "running" || (job.status === "handoff" && !job.ended_at));
  return (
    <>
      {displayedJobs.filter(showStrip).map((job) => (
        <section key={job.job_id} data-cv-running="true" data-testid={`public-run-${job.job_id}`}>
          <span className="cv-run-title">
            <i aria-hidden="true" />
            <SmallAvatar member={membersById.get(job.target_member_id ?? "")} />
            {getJobStatusPresentation(job.status, { cancelRequested: job.cancel_requested }).label}
            {hasSyncError && "（最終取得時）"}
          </span>
          {job.started_at && !job.ended_at && (!hasSyncError || frozenNowMs !== null) && (
            <span data-testid={`job-elapsed-${job.job_id}`}>
              実行経過 <OngoingElapsed startedAt={job.started_at} now={effectiveNowMs} />
            </span>
          )}
          {!hasSyncError && hasCaughtUpToBoundary && <StageFields {...stageFieldsOf(job)} />}
        </section>
      ))}
      <div
        data-testid={`job-status-bar-${originMessage.id}`}
        tabIndex={focused ? -1 : undefined}
        className="mt-2 rounded-[var(--radius-md)] border border-border bg-background px-3 py-2 text-xs text-foreground"
      >
        {/* 代表状態と内訳 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <StateBadge
              state={summary.representative.badgeState}
              label={summary.representative.label}
            />
            {jobs.length > 1 ? (
              <span className="text-muted-foreground">
                全 {jobs.length}件
                {summary.allTerminal
                  ? `（完了 ${summary.completedCount}・中断 ${summary.cancelledCount}${
                      summary.failedCount > 0 ? `・失敗等 ${summary.failedCount}` : ""
                    }）`
                  : summary.attentionJobs.length > 1
                    ? `（要対応 ${summary.attentionJobs.length}件）`
                    : ""}
              </span>
            ) : null}
            {isMainConversation && crossRefProjectId ? (
              <span className="text-muted-foreground">
                横断参照対象：
                {crossRefProject ? crossRefProject.name : crossRefProjectId}
              </span>
            ) : null}
          </div>
        </div>

        {/* 各ジョブの詳細行 */}
        <ul className="mt-1.5 space-y-2">
          {displayedJobs.map((job, index) => {
            const hasPartialBody = partialBodyJobIds.has(job.job_id);
            const pres = getJobStatusPresentation(job.status, {
              cancelRequested: job.cancel_requested,
              hasPartialBody,
            });
            const bodySyncState = evaluateReplyBodySyncState({
              job: jobs[index] ?? job,
              confirmedRows,
              hasCaughtUpToBoundary,
              hasSyncError,
            });
            const fixedDurationSec =
              job.status === "handoff" && job.started_at && job.ended_at
                ? computeFixedDurationSeconds(job.started_at, job.ended_at)
                : null;
            const showOngoingElapsed =
              job.started_at !== null &&
              fixedDurationSec === null &&
              (job.status === "running" || job.status === "handoff");

            const canCancel =
              !job.cancel_requested &&
              (job.status === "queued" || job.status === "running" || job.status === "handoff");
            const canApproveReject = job.status === "waiting_approval";
            const canConfirmHandoff = job.status === "handoff" || job.status === "manual_review";
            const jobReason = publicJobReason(job);
            const jobFeedback = pendingOperations.get(job.job_id);
            const approvalUnconfirmed = canApproveReject && hasUnresolvedApproval(job.job_id);
            const outcome = jobFeedback?.outcome;
            const refusal = jobRefusals.get(job.job_id);
            const sourceMember = job.baton_source_member_id
              ? (membersById.get(job.baton_source_member_id)?.name ?? job.baton_source_member_id)
              : null;

            return (
              <li
                key={job.job_id}
                data-testid={`job-status-item-${job.job_id}`}
                tabIndex={-1}
                data-board-job={job.job_id}
                data-board-origin={originMessage.id}
                data-board-conversation={originMessage.conversation_id}
                data-current-label={pres.label}
                data-stale={hasSyncError}
                data-synced={hasCaughtUpToBoundary && !isSyncing}
                className="flex flex-col gap-1.5 border-t border-border pt-1.5 first:border-t-0 first:pt-0"
              >
                <span data-board-notice="" className="empty:hidden" />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {jobs.length > 1 || canApproveReject ? (
                      <span className="break-all text-muted-foreground">
                        ジョブ：{job.job_id}
                        {sourceMember ? `／指示元：${sourceMember}` : ""}
                      </span>
                    ) : null}
                    {jobs.length > 1 ? (
                      <StateBadge state={pres.badgeState} label={pres.label} />
                    ) : null}

                    {!showStrip(job) && showOngoingElapsed && job.started_at ? (
                      <span
                        data-testid={`job-elapsed-${job.job_id}`}
                        className="text-muted-foreground"
                      >
                        実行経過 <OngoingElapsed startedAt={job.started_at} now={effectiveNowMs} />
                      </span>
                    ) : null}

                    {fixedDurationSec !== null ? (
                      <span className="text-muted-foreground">
                        実績 <ActualDuration seconds={fixedDurationSec} />
                      </span>
                    ) : null}

                    {stageThread ? (
                      bodySyncState === "waiting_reply" ||
                      bodySyncState === "syncing_body" ||
                      job.status === "queued" ? (
                        <div
                          className="cv-body-wait"
                          data-testid={`public-body-wait-${job.job_id}`}
                        >
                          <SmallAvatar member={membersById.get(job.target_member_id ?? "")} />
                          {bodySyncState === "syncing_body"
                            ? isSyncing
                              ? "返答待ち…（本文を同期中）"
                              : "本文未取得"
                            : job.status === "queued"
                              ? "返答待ち…（着手待ち）"
                              : "返答待ち…（本文待ち）"}
                          {hasSyncError && "（状態未確認）"}
                          {!showStrip(job) &&
                            bodySyncState !== "syncing_body" &&
                            !hasSyncError &&
                            hasCaughtUpToBoundary && <StageFields {...stageFieldsOf(job)} />}
                        </div>
                      ) : bodySyncState === "confirmed_no_body" ? (
                        <span className="text-muted-foreground">本文なし</span>
                      ) : null
                    ) : bodySyncState === "waiting_reply" ? (
                      <span className="text-muted-foreground">返答待ち</span>
                    ) : bodySyncState === "syncing_body" ? (
                      <span className="text-muted-foreground">
                        {isSyncing ? "返答待ち（本文を同期中）" : "本文未取得"}
                      </span>
                    ) : bodySyncState === "confirmed_no_body" ? (
                      <span className="text-muted-foreground">本文なし</span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canApproveReject ? (
                      <>
                        <Button
                          variant="default"
                          size="sm"
                          disabled
                          data-testid={`job-approve-${job.job_id}`}
                          aria-describedby={`job-approval-unverified-${job.job_id}`}
                        >
                          承認
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!!jobFeedback || !!approvalUnconfirmed}
                          data-testid={`job-reject-${job.job_id}`}
                          onClick={() => void runJobAction(job.job_id, "reject")}
                        >
                          却下
                        </Button>
                      </>
                    ) : null}

                    {canConfirmHandoff ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!jobFeedback}
                        data-testid={`job-confirm-handoff-${job.job_id}`}
                        onClick={() => void runJobAction(job.job_id, "confirm-handoff")}
                      >
                        連携確認
                      </Button>
                    ) : null}

                    {canCancel && !jobFeedback && guarded(jobs[index] ?? job) && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          void verifyOperation(project, job.job_id);
                          void syncAction(jobs[index] ?? job).catch(() => false);
                        }}
                      >
                        状態を再確認
                      </Button>
                    )}
                    {canCancel && !sharedStop ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!!jobFeedback || guarded(jobs[index] ?? job)}
                        data-testid={`job-cancel-${job.job_id}`}
                        onClick={() => void runJobAction(job.job_id, "cancel")}
                      >
                        停止
                      </Button>
                    ) : null}

                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`job-detail-open-${job.job_id}`}
                      onClick={(event) => openJob(job.job_id, "", event.currentTarget)}
                    >
                      ジョブ詳細
                    </Button>
                  </div>
                </div>

                {/* 段階情報（L/S/I）は現行契約から取得できない。取得できた値だけを渡す。 */}

                {jobReason ? (
                  <p className="text-foreground [overflow-wrap:anywhere]">理由：{jobReason}</p>
                ) : null}

                {canApproveReject ? (
                  // 横断参照先や自由文から、書込の対象・理由を推定しない。
                  <p id={`job-approval-unverified-${job.job_id}`} className="text-muted-foreground">
                    書き込みの対象と理由を確認できないため、承認できません。
                  </p>
                ) : null}

                {approvalUnconfirmed ? (
                  <p role="status" className="text-muted-foreground">
                    承認結果が未確認のため、結果が確定するまで却下はできません。
                  </p>
                ) : null}

                {refusal ? (
                  <p role="status" className="[overflow-wrap:anywhere]">
                    操作は拒否されました：{refusal}
                  </p>
                ) : null}
                {jobFeedback ? (
                  <div className="space-y-1">
                    {!outcome ? (
                      <p role="status">操作中…</p>
                    ) : (
                      <>
                        {outcome.kind === "accepted" ? (
                          <p role="status">操作は受理されました</p>
                        ) : null}
                        <p role="alert" className="font-medium text-state-failed-foreground">
                          {outcome.kind === "refused"
                            ? "最新の状態を再同期して確認してください"
                            : "操作後の状態は結果不明です。再同期して確認してください"}
                          {jobFeedback.syncFailed ? "（同期に失敗しました）" : ""}
                        </p>
                      </>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void syncAction(jobs[index] ?? job).catch(() => false)}
                    >
                      操作結果を再照会
                    </Button>
                  </div>
                ) : null}

                {/* S8 unresumable 時の導線（判断13：絞り込み再実行・対象プロジェクト S9 移動・スレッド継続） */}
                {isMainConversation && job.status === "unresumable" ? (
                  <div
                    data-testid={`s8-unresumable-actions-${job.job_id}`}
                    className="mt-1 space-y-2 rounded-[var(--radius-sm)] border border-border bg-surface p-2"
                  >
                    <p className="text-muted-foreground">
                      横断参照パックの内訳は取得できません。対象を絞った再実行は元の指名先への新規投稿です。
                    </p>
                    {reason ? <p role="alert">{reason}</p> : <p>元の指名先：{member?.name}</p>}
                    {activeProjects.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          disabled={rerunBusy}
                          aria-label="絞り込み対象プロジェクト"
                          value={selectedIsActive ? selectedRerunProjectId : ""}
                          onChange={(e) => setSelectedRerunProjectId(e.target.value)}
                          className="min-h-8 rounded-[var(--radius-md)] border border-input bg-surface px-2 py-1 text-xs text-foreground"
                        >
                          <option value="">対象プロジェクトを選択</option>
                          {activeProjects.map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                        </select>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={
                            reason !== null ||
                            !selectedIsActive ||
                            rerunBusy ||
                            !!jobFeedback ||
                            isArchived ||
                            hasZeroEnabledProviders ||
                            !onRerunWithProject
                          }
                          onClick={() => void handleRerun()}
                        >
                          {rerunBusy ? "送信中…" : "対象を絞って再実行"}
                        </Button>
                        {selectedIsActive ? (
                          <Button variant="ghost" size="sm" asChild>
                            <Link
                              to="/projects/$projectId"
                              params={{ projectId: selectedRerunProjectId }}
                            >
                              対象プロジェクトを開く
                            </Link>
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                    {!isArchived && onOpenThreadForOrigin ? (
                      <div>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void handleContinueInThread()}
                        >
                          スレッドで続ける
                        </Button>
                      </div>
                    ) : null}
                    {rerunFeedback ? (
                      <p
                        role="alert"
                        className="font-medium text-state-failed-foreground [overflow-wrap:anywhere]"
                      >
                        {rerunFeedback}
                      </p>
                    ) : null}
                    {threadFeedback ? (
                      <p
                        role="alert"
                        className="font-medium text-state-failed-foreground [overflow-wrap:anywhere]"
                      >
                        {threadFeedback}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}
