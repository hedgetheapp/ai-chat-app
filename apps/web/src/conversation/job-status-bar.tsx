import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ActualDuration, OngoingElapsed } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import type { ProjectSummary } from "../frame";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import { DemoJobContent, useWindows } from "../windows";
import {
  approveJobApi,
  ConversationApiError,
  cancelJobApi,
  confirmHandoffJobApi,
  rejectJobApi,
} from "./api";
import {
  evaluateReplyBodySyncState,
  getJobStatusPresentation,
  parseCrossReferenceProjectId,
  summarizeJobsForOrigin,
} from "./labels";
import type { ConversationMember, SyncJobSnapshot } from "./types";

export interface JobStatusBarProps {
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
  readonly onSyncNow: () => Promise<boolean>;
  readonly onRerunWithProject?: (params: {
    readonly contentMd: string;
    readonly recipientMemberId: string;
    readonly projectId: string;
  }) => Promise<string | null>;
  readonly onOpenThreadForOrigin?: (rootMessageId: string) => Promise<string | null>;
}

function generateOperationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function computeFixedDurationSeconds(startedAt: string, endedAt: string): number | null {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / 1000));
}

function resolveJobRecipientMemberId(
  originMessage: ConfirmedMessage,
  membersById: ReadonlyMap<string, ConversationMember>,
): string {
  if (originMessage.structured_actions_json) {
    try {
      const parsed: unknown = JSON.parse(originMessage.structured_actions_json);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.recipients) && obj.recipients.length > 0) {
          const first = obj.recipients[0];
          if (typeof first === "object" && first !== null && "member_id" in first) {
            const id = (first as { member_id?: unknown }).member_id;
            if (typeof id === "string" && id.length > 0) return id;
          }
        }
      }
    } catch {
      // ignore
    }
  }
  for (const member of membersById.values()) {
    if (!member.is_archived) return member.id;
  }
  return "";
}

/**
 * 起点投稿の直下に置くジョブ現状態欄（判断3・11・13）。
 */
export function JobStatusBar({
  originMessage,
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
  const { open: openWindow } = useWindows();
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [actionFeedbackByJob, setActionFeedbackByJob] = useState<Readonly<Record<string, string>>>(
    {},
  );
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

  const summary = summarizeJobsForOrigin(jobs, partialBodyJobIds);
  if (!summary) return null;

  const effectiveNowMs = hasSyncError && frozenNowMs !== null ? frozenNowMs : liveNowMs;
  const crossRefProjectId = parseCrossReferenceProjectId(originMessage.structured_actions_json);
  const crossRefProject = crossRefProjectId
    ? (projects.find((p) => p.id === crossRefProjectId) ?? null)
    : null;
  const activeProjects = projects.filter((p) => p.status === "active");

  const runJobAction = async (
    jobId: string,
    fn: () => Promise<unknown>,
    uncertainMessage: string,
  ) => {
    if (busyJobId !== null) return;
    setBusyJobId(jobId);
    setActionFeedbackByJob((prev) => {
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
    try {
      await fn();
      await onSyncNow();
    } catch (err) {
      const detail = err instanceof ConversationApiError ? err.message : uncertainMessage;
      setActionFeedbackByJob((prev) => ({
        ...prev,
        [jobId]: `${detail}（最新の状態を再同期して確認してください）`,
      }));
      void onSyncNow();
    } finally {
      setBusyJobId(null);
    }
  };

  const handleRerun = async () => {
    if (!onRerunWithProject || !selectedRerunProjectId || rerunBusy) return;
    const recipientMemberId = resolveJobRecipientMemberId(originMessage, membersById);
    if (!recipientMemberId) {
      setRerunFeedback("指名先メンバーを特定できないため再実行できませんでした");
      return;
    }
    setRerunBusy(true);
    setRerunFeedback(null);
    try {
      const errMsg = await onRerunWithProject({
        contentMd: originMessage.content_md,
        recipientMemberId,
        projectId: selectedRerunProjectId,
      });
      if (errMsg) {
        setRerunFeedback(errMsg);
      }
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

  return (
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
              横断参照対象：{crossRefProject ? crossRefProject.name : crossRefProjectId}
            </span>
          ) : null}
        </div>
      </div>

      {/* 各ジョブの詳細行 */}
      <ul className="mt-1.5 space-y-2">
        {jobs.map((job) => {
          const hasPartialBody = partialBodyJobIds.has(job.job_id);
          const pres = getJobStatusPresentation(job.status, {
            cancelRequested: job.cancel_requested,
            hasPartialBody,
          });
          const bodySyncState = evaluateReplyBodySyncState({
            job,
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
          const jobFeedback = actionFeedbackByJob[job.job_id] ?? null;

          return (
            <li
              key={job.job_id}
              data-testid={`job-status-item-${job.job_id}`}
              className="flex flex-col gap-1.5 border-t border-border pt-1.5 first:border-t-0 first:pt-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {jobs.length > 1 ? (
                    <StateBadge state={pres.badgeState} label={pres.label} />
                  ) : null}

                  {showOngoingElapsed && job.started_at ? (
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

                  {bodySyncState === "waiting_reply" ? (
                    <span className="text-muted-foreground">返答待ち</span>
                  ) : bodySyncState === "syncing_body" ? (
                    <span className="text-muted-foreground">返答待ち（本文を同期中）</span>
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
                        disabled={busyJobId !== null}
                        data-testid={`job-approve-${job.job_id}`}
                        onClick={() =>
                          void runJobAction(
                            job.job_id,
                            () =>
                              approveJobApi(job.job_id, {
                                operationId: generateOperationId(),
                                approvalMessageId: originMessage.id,
                              }),
                            "承認結果を確認できませんでした",
                          )
                        }
                      >
                        承認
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyJobId !== null}
                        data-testid={`job-reject-${job.job_id}`}
                        onClick={() =>
                          void runJobAction(
                            job.job_id,
                            () =>
                              rejectJobApi(job.job_id, {
                                operationId: generateOperationId(),
                              }),
                            "却下結果を確認できませんでした",
                          )
                        }
                      >
                        却下
                      </Button>
                    </>
                  ) : null}

                  {canConfirmHandoff ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyJobId !== null}
                      data-testid={`job-confirm-handoff-${job.job_id}`}
                      onClick={() =>
                        void runJobAction(
                          job.job_id,
                          () => confirmHandoffJobApi(job.job_id),
                          "連携確認の結果を確認できませんでした",
                        )
                      }
                    >
                      連携確認
                    </Button>
                  ) : null}

                  {canCancel ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyJobId !== null}
                      data-testid={`job-cancel-${job.job_id}`}
                      onClick={() =>
                        void runJobAction(
                          job.job_id,
                          () => cancelJobApi(job.job_id),
                          "停止要求の結果を確認できませんでした",
                        )
                      }
                    >
                      停止
                    </Button>
                  ) : null}

                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid={`job-detail-open-${job.job_id}`}
                    onClick={(event) =>
                      openWindow({
                        target: { kind: "job", id: job.job_id },
                        title: `ジョブ詳細（${pres.label}）`,
                        triggerElement: event.currentTarget,
                        renderContent: (props) => (
                          <DemoJobContent
                            contentProps={props}
                            jobLabel={`ジョブ ${job.job_id.slice(0, 8)}（${pres.label}）`}
                          />
                        ),
                      })
                    }
                  >
                    ジョブ詳細
                  </Button>
                </div>
              </div>

              {job.error_message || job.error_code ? (
                <p className="text-foreground">理由：{job.error_message ?? job.error_code}</p>
              ) : null}

              {jobFeedback ? (
                <p role="alert" className="font-medium text-state-failed-foreground">
                  {jobFeedback}
                </p>
              ) : null}

              {/* S8 unresumable 時の導線（判断13：絞り込み再実行・対象プロジェクト S9 移動・スレッド継続） */}
              {isMainConversation && job.status === "unresumable" ? (
                <div
                  data-testid={`s8-unresumable-actions-${job.job_id}`}
                  className="mt-1 space-y-2 rounded-[var(--radius-sm)] border border-border bg-surface p-2"
                >
                  <p className="text-muted-foreground">
                    対象プロジェクトを絞って再実行するか、該当プロジェクトの会話・スレッドで続けられます。
                  </p>
                  {activeProjects.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="絞り込み対象プロジェクト"
                        value={selectedRerunProjectId}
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
                          !selectedRerunProjectId ||
                          rerunBusy ||
                          isArchived ||
                          hasZeroEnabledProviders ||
                          !onRerunWithProject
                        }
                        onClick={() => void handleRerun()}
                      >
                        {rerunBusy ? "送信中…" : "対象を絞って再実行"}
                      </Button>
                      {selectedRerunProjectId ? (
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
                    <p role="alert" className="font-medium text-state-failed-foreground">
                      {rerunFeedback}
                    </p>
                  ) : null}
                  {threadFeedback ? (
                    <p role="alert" className="font-medium text-state-failed-foreground">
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
  );
}
