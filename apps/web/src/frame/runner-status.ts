import { ONLINE_WINDOW_SEC } from "@ai-chat-app/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PresenceStatus } from "../components/ui/presence-dot";

export const RUNNER_STATUS_POLL_INTERVAL_MS = 30_000;
export const RUNNER_DEFAULT_ONLINE_WINDOW_SEC = ONLINE_WINDOW_SEC;
const RELATIVE_TICK_INTERVAL_MS = 15_000;

export interface RunnerRecord {
  readonly runner_id: string;
  readonly host_label: string;
  readonly last_heartbeat_at: string;
  readonly age_sec: number;
  readonly status: string;
}

export interface RunnerStatusResponse {
  readonly judged_at: string;
  readonly online_window_sec: number;
  readonly runners: readonly RunnerRecord[];
}

export interface RunnerFetchState {
  readonly phase: "loading" | "ok" | "unavailable" | "fetch_failed";
  readonly onlineWindowSec: number;
  readonly representativeRunner: RunnerRecord | null;
  readonly lastFetchedAt: string | null;
  readonly lastJudgedAt: string | null;
  readonly lastFetchedAtMs: number | null;
  readonly lastConfirmedHeartbeatAt: string | null;
  readonly lastConfirmedHostLabel: string | null;
  readonly reportDeadline: {
    readonly runnerId: string;
    readonly heartbeatAt: string;
    readonly deadlineMs: number;
  } | null;
}

export type RunnerStatusKind =
  | "loading"
  | "online"
  | "offline"
  | "no_report"
  | "unavailable"
  | "fetch_failed";

export interface EvaluatedRunnerStatus {
  readonly kind: RunnerStatusKind;
  readonly presenceStatus: PresenceStatus;
  readonly label: string;
  readonly isError: boolean;
  readonly description: string;
  readonly lastHeartbeatAt: string | null;
  readonly lastFetchedAt: string | null;
  readonly elapsedSeconds: number | null;
  readonly nextBoundaryMs: number | null;
  readonly hostLabel: string | null;
}

export const INITIAL_RUNNER_FETCH_STATE: RunnerFetchState = {
  phase: "loading",
  onlineWindowSec: RUNNER_DEFAULT_ONLINE_WINDOW_SEC,
  representativeRunner: null,
  lastFetchedAt: null,
  lastJudgedAt: null,
  lastFetchedAtMs: null,
  lastConfirmedHeartbeatAt: null,
  lastConfirmedHostLabel: null,
  reportDeadline: null,
};

function isFiniteTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

export function parseRunnerStatusResponse(raw: unknown): RunnerStatusResponse | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isFiniteTimestamp(obj.judged_at)) {
    return null;
  }
  if (obj.online_window_sec !== RUNNER_DEFAULT_ONLINE_WINDOW_SEC) {
    return null;
  }
  if (!Array.isArray(obj.runners)) {
    return null;
  }

  const runners: RunnerRecord[] = [];
  for (const item of obj.runners) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const row = item as Record<string, unknown>;
    if (typeof row.runner_id !== "string" || row.runner_id.length === 0) {
      return null;
    }
    if (!isFiniteTimestamp(row.last_heartbeat_at)) {
      return null;
    }
    if (typeof row.age_sec !== "number" || !Number.isFinite(row.age_sec) || row.age_sec < 0) {
      return null;
    }
    runners.push({
      runner_id: row.runner_id,
      host_label: typeof row.host_label === "string" ? row.host_label : row.runner_id,
      last_heartbeat_at: row.last_heartbeat_at,
      age_sec: row.age_sec,
      status: typeof row.status === "string" ? row.status : "unknown",
    });
  }

  return {
    judged_at: obj.judged_at,
    online_window_sec: obj.online_window_sec,
    runners,
  };
}

/**
 * 複数 Runner がある場合は last_heartbeat_at が最新のものを代表とする（設計判断 2）。
 */
export function pickLatestRunner(runners: readonly RunnerRecord[]): RunnerRecord | null {
  let latest: RunnerRecord | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const runner of runners) {
    const ms = Date.parse(runner.last_heartbeat_at);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latest = runner;
    }
  }
  return latest;
}

/**
 * 取得状態と現在時刻から稼働インジケータの表示分類を評価する（設計判断 2・3）。
 * 150 秒未満＝オンライン、150 秒以上＝オフライン。
 */
export function evaluateRunnerStatus(
  state: RunnerFetchState,
  nowMs: number,
): EvaluatedRunnerStatus {
  if (state.phase === "loading") {
    return {
      kind: "loading",
      presenceStatus: "unavailable",
      label: "確認中",
      isError: false,
      description: "実行側 VM の稼働状態を確認しています。",
      lastHeartbeatAt: null,
      lastFetchedAt: null,
      elapsedSeconds: null,
      nextBoundaryMs: null,
      hostLabel: null,
    };
  }

  if (state.phase === "unavailable") {
    return {
      kind: "unavailable",
      presenceStatus: "unavailable",
      label: "取得不可",
      isError: false,
      description: "稼働状態の元データが提供されていません。",
      lastHeartbeatAt: null,
      lastFetchedAt: state.lastFetchedAt,
      elapsedSeconds: null,
      nextBoundaryMs: null,
      hostLabel: null,
    };
  }

  if (state.phase === "fetch_failed") {
    return {
      kind: "fetch_failed",
      presenceStatus: "unavailable",
      label: "接続状態を取得できません",
      isError: true,
      description:
        "稼働状態の取得に失敗しました。直近に確認できた最終応答がある場合は履歴として表示しています。",
      lastHeartbeatAt: state.lastConfirmedHeartbeatAt,
      lastFetchedAt: state.lastFetchedAt,
      elapsedSeconds: null,
      nextBoundaryMs: null,
      hostLabel: state.lastConfirmedHostLabel,
    };
  }

  if (!state.representativeRunner) {
    return {
      kind: "no_report",
      presenceStatus: "stale",
      label: "報告未受信",
      isError: false,
      description: "実行側 VM からの報告はまだ受信していません。",
      lastHeartbeatAt: null,
      lastFetchedAt: state.lastFetchedAt,
      elapsedSeconds: null,
      nextBoundaryMs: null,
      hostLabel: null,
    };
  }

  const heartbeatMs = Date.parse(state.representativeRunner.last_heartbeat_at);
  const windowMs = state.onlineWindowSec * 1000;
  const matchedDeadline =
    state.reportDeadline !== null &&
    state.reportDeadline !== undefined &&
    state.reportDeadline.runnerId === state.representativeRunner.runner_id &&
    state.reportDeadline.heartbeatAt === state.representativeRunner.last_heartbeat_at
      ? state.reportDeadline
      : null;
  const judgedMs = state.lastJudgedAt !== null ? Date.parse(state.lastJudgedAt) : Number.NaN;
  const hasOffsetFreeAnchor = Number.isFinite(judgedMs) && state.lastFetchedAtMs !== null;

  let elapsedMs: number;
  let onlineBoundaryMs: number;
  if (matchedDeadline !== null) {
    onlineBoundaryMs = matchedDeadline.deadlineMs;
    elapsedMs = nowMs - matchedDeadline.deadlineMs + windowMs;
  } else if (hasOffsetFreeAnchor && state.lastFetchedAtMs !== null) {
    const serverAgeMs = Math.max(0, judgedMs - heartbeatMs);
    const sinceFetchMs = Math.max(0, nowMs - state.lastFetchedAtMs);
    elapsedMs = serverAgeMs + sinceFetchMs;
    onlineBoundaryMs = state.lastFetchedAtMs + (windowMs - serverAgeMs);
  } else {
    elapsedMs = nowMs - heartbeatMs;
    onlineBoundaryMs = heartbeatMs + windowMs;
  }
  const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1000));

  if (elapsedMs < windowMs) {
    return {
      kind: "online",
      presenceStatus: "connected",
      label: "オンライン",
      isError: false,
      description: `実行側 VM からの最終報告が ${state.onlineWindowSec} 秒未満です。`,
      lastHeartbeatAt: state.representativeRunner.last_heartbeat_at,
      lastFetchedAt: state.lastFetchedAt,
      elapsedSeconds,
      nextBoundaryMs: onlineBoundaryMs,
      hostLabel: state.representativeRunner.host_label,
    };
  }

  return {
    kind: "offline",
    presenceStatus: "stale",
    label: "オフライン",
    isError: false,
    description: `実行側 VM からの最終報告から ${state.onlineWindowSec} 秒以上経過しています。`,
    lastHeartbeatAt: state.representativeRunner.last_heartbeat_at,
    lastFetchedAt: state.lastFetchedAt,
    elapsedSeconds,
    nextBoundaryMs: null,
    hostLabel: state.representativeRunner.host_label,
  };
}

export interface UseRunnerStatusOptions {
  readonly fetchFn?: typeof fetch;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

export interface UseRunnerStatusResult {
  readonly status: EvaluatedRunnerStatus;
  readonly isSyncing: boolean;
  readonly refetch: () => Promise<void>;
}

export function useRunnerStatus(options?: UseRunnerStatusOptions): UseRunnerStatusResult {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const pollIntervalMs = options?.pollIntervalMs ?? RUNNER_STATUS_POLL_INTERVAL_MS;
  const nowFn = options?.now ?? Date.now;

  const [fetchState, setFetchState] = useState<RunnerFetchState>(INITIAL_RUNNER_FETCH_STATE);
  const [nowMs, setNowMs] = useState<number>(() => nowFn());
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [isVisible, setIsVisible] = useState<boolean>(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const inFlightRef = useRef<AbortController | null>(null);

  const fetchStatus = useCallback(async () => {
    inFlightRef.current?.abort();
    const controller = new AbortController();
    inFlightRef.current = controller;
    setIsSyncing(true);

    try {
      const response = await fetchFn("/api/v1/runner/status", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      const currentNow = nowFn();
      setNowMs(currentNow);

      if (response.status === 404) {
        setFetchState((prev) => ({
          ...prev,
          phase: "unavailable",
          representativeRunner: null,
        }));
        return;
      }

      if (!response.ok) {
        setFetchState((prev) => ({
          ...prev,
          phase: "fetch_failed",
        }));
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof SyntaxError) {
          setFetchState((prev) => ({
            ...prev,
            phase: "unavailable",
            representativeRunner: null,
          }));
        } else {
          setFetchState((prev) => ({
            ...prev,
            phase: "fetch_failed",
          }));
        }
        return;
      }

      if (controller.signal.aborted) return;

      const parsed = parseRunnerStatusResponse(rawJson);
      if (!parsed) {
        setFetchState((prev) => ({
          ...prev,
          phase: "unavailable",
          representativeRunner: null,
        }));
        return;
      }

      const latestRunner = pickLatestRunner(parsed.runners);
      const fetchedIso = new Date(currentNow).toISOString();
      const judgedMs = Date.parse(parsed.judged_at);
      const windowMs = parsed.online_window_sec * 1000;
      setFetchState((prev) => {
        let nextReportDeadline = prev.reportDeadline;
        if (latestRunner) {
          const heartbeatMs = Date.parse(latestRunner.last_heartbeat_at);
          const serverAgeMs = Math.max(0, judgedMs - heartbeatMs);
          const candidateDeadlineMs = currentNow + (windowMs - serverAgeMs);
          const isSameReport =
            prev.reportDeadline !== null &&
            prev.reportDeadline.runnerId === latestRunner.runner_id &&
            prev.reportDeadline.heartbeatAt === latestRunner.last_heartbeat_at;
          const deadlineMs = isSameReport
            ? Math.min(candidateDeadlineMs, prev.reportDeadline.deadlineMs)
            : candidateDeadlineMs;
          nextReportDeadline = {
            runnerId: latestRunner.runner_id,
            heartbeatAt: latestRunner.last_heartbeat_at,
            deadlineMs,
          };
        }
        return {
          phase: "ok",
          onlineWindowSec: parsed.online_window_sec,
          representativeRunner: latestRunner,
          lastFetchedAt: fetchedIso,
          lastJudgedAt: parsed.judged_at,
          lastFetchedAtMs: currentNow,
          lastConfirmedHeartbeatAt:
            latestRunner?.last_heartbeat_at ?? prev.lastConfirmedHeartbeatAt,
          lastConfirmedHostLabel: latestRunner?.host_label ?? prev.lastConfirmedHostLabel,
          reportDeadline: nextReportDeadline,
        };
      });
    } catch {
      if (controller.signal.aborted) return;
      setNowMs(nowFn());
      setFetchState((prev) => ({
        ...prev,
        phase: "fetch_failed",
      }));
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
        setIsSyncing(false);
      }
    }
  }, [fetchFn, nowFn]);

  // 表示中 30 秒間隔ポーリング、非表示中は停止、復帰時に即照会＋再評価（設計判断 3）
  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const startPolling = () => {
      if (pollTimer !== null) return;
      pollTimer = setInterval(() => {
        void fetchStatus();
      }, pollIntervalMs);
    };

    const stopPolling = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const checkVisible = () =>
      typeof document === "undefined" || document.visibilityState !== "hidden";

    if (checkVisible()) {
      void fetchStatus();
      startPolling();
    }

    const handleVisibilityChange = () => {
      const visible = checkVisible();
      setIsVisible(visible);
      if (visible) {
        setNowMs(nowFn());
        void fetchStatus();
        startPolling();
      } else {
        stopPolling();
      }
    };

    const handleOnline = () => {
      if (checkVisible()) {
        setNowMs(nowFn());
        void fetchStatus();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      stopPolling();
      inFlightRef.current?.abort();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
    };
  }, [fetchStatus, pollIntervalMs, nowFn]);

  const evaluated = useMemo(() => evaluateRunnerStatus(fetchState, nowMs), [fetchState, nowMs]);

  // 150 秒境界のタイマー再評価（次の照会を待たずにオンライン→オフラインへ切替）
  useEffect(() => {
    if (!isVisible) return;
    if (evaluated.nextBoundaryMs === null) return;

    const delayMs = Math.max(0, evaluated.nextBoundaryMs - nowFn());
    const timer = setTimeout(() => {
      setNowMs(nowFn());
    }, delayMs);

    return () => clearTimeout(timer);
  }, [evaluated.nextBoundaryMs, isVisible, nowFn]);

  // 表示中の相対経過時刻の定期更新
  useEffect(() => {
    if (!isVisible) return;
    if (evaluated.kind !== "online" && evaluated.kind !== "offline") return;

    const timer = setInterval(() => {
      setNowMs(nowFn());
    }, RELATIVE_TICK_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [evaluated.kind, isVisible, nowFn]);

  return {
    status: evaluated,
    isSyncing,
    refetch: fetchStatus,
  };
}
