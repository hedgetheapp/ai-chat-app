import { useCallback, useEffect, useRef, useState } from "react";
import { fetchProvidersList, postConnectionCheck, postEnableProvider } from "./providers-api";
import type {
  ConnectionCheckConfirmedState,
  ConnectionCheckState,
  EnableActionFeedback,
  ProviderItem,
} from "./types";

export type ProvidersLoadState = "loading" | "loaded" | "initial_error";

export interface UseProvidersOptions {
  readonly fetchFn?: typeof fetch;
}

export interface UseProvidersResult {
  readonly loadState: ProvidersLoadState;
  readonly providers: readonly ProviderItem[];
  readonly lastFetchedAt: Date | null;
  readonly isRefreshing: boolean;
  readonly refreshError: boolean;
  readonly connectionChecks: Readonly<Record<string, ConnectionCheckState>>;
  readonly enableFeedback: Readonly<Record<string, EnableActionFeedback>>;
  readonly refetch: () => Promise<boolean>;
  readonly runConnectionCheck: (providerId: string) => Promise<void>;
  readonly enableProvider: (provider: ProviderItem) => Promise<"ok" | "stale" | "unknown">;
  readonly refreshAfterUnknown: (providerId: string) => Promise<void>;
}

const STALE_STATE_MESSAGE = "別の操作で状態が変更されました。最新の内容を確認してください";
const UNKNOWN_OUTCOME_MESSAGE = "変更が反映されたか確認できません。最新の状態を確認してください";

/**
 * S2 / S3 共用の AI 接続先一覧取得・接続確認・有効化フック。
 * - 一覧取得は AbortController と厳格検証つき（判断 11）
 * - 接続確認結果は画面セッション内で保持し、一覧再取得でも消さない（判断 5）
 * - 有効化は明示的な目標状態指定・楽観表示なし・409 陳腐化時は再取得（判断 7）
 * - 一覧取得と有効化は直列化し、応答の到着順で保存済み状態を巻き戻さない（I-1）。
 *   あわせて、一覧応答の行がローカルの適用済み行より古い updated_at を持つ場合は
 *   その行の is_enabled／updated_at を巻き戻さない（worker の updated_at は
 *   nextTimestamp で単調増加することが実契約）。
 * - 「結果不明」の解消は、その不明が記録された後に開始した一覧取得が成功し、
 *   対象行の最新状態が取得できた場合に限る（I-1）。手動再読込・409 の再取得・
 *   結果不明からの再取得はすべて同じ規則を通る。再取得は POST を再送しない。
 * - 接続確認は対象 ID の一致まで含めて確定結果とし、取得できない場合は
 *   サーバー側の確認失敗と分けて表示する（I-2）。
 */
export function useProviders(options?: UseProvidersOptions): UseProvidersResult {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;

  const [loadState, setLoadState] = useState<ProvidersLoadState>("loading");
  const [providers, setProviders] = useState<readonly ProviderItem[]>([]);
  const [lastFetchedAt, setLastFetchedAt] = useState<Date | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState(false);

  const [connectionChecks, setConnectionChecks] = useState<Record<string, ConnectionCheckState>>(
    {},
  );
  const [enableFeedback, setEnableFeedback] = useState<Record<string, EnableActionFeedback>>({});

  const fetchFnRef = useRef(fetchFn);
  fetchFnRef.current = fetchFn;

  const hasLoadedRef = useRef(false);
  const listAbortRef = useRef<AbortController | null>(null);
  const checkAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const enableAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);

  // 一覧取得と有効化 POST の直列化キュー（I-1）
  const opChainRef = useRef<Promise<unknown>>(Promise.resolve());
  // 操作の通し番号（呼び出し順に採番）。結果不明の解消可否の判定に使う
  const opSeqRef = useRef(0);
  // 行ごとに「結果不明」を記録した操作番号
  const unknownSeqRef = useRef<Map<string, number>>(new Map());
  // 最新の providers のミラー（直列化された操作が実行時点の最新行を参照するため）
  const providersRef = useRef<readonly ProviderItem[]>([]);
  // 接続確認の前回確定結果（取得不能時に「前回」として併記するため）
  const lastConfirmedCheckRef = useRef<Map<string, ConnectionCheckConfirmedState>>(new Map());

  const enqueueOp = useCallback(<T>(op: () => Promise<T>): Promise<T> => {
    const run = opChainRef.current.then(op, op);
    // チェーン自体は失敗で止めない
    opChainRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const doFetchList = useCallback(async (seq: number): Promise<boolean> => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    if (hasLoadedRef.current) {
      setIsRefreshing(true);
    } else {
      setLoadState("loading");
    }

    const result = await fetchProvidersList(controller.signal, fetchFnRef.current);
    if (!mountedRef.current || controller.signal.aborted) {
      return false;
    }

    if (listAbortRef.current === controller) {
      listAbortRef.current = null;
    }

    if (result.ok) {
      hasLoadedRef.current = true;
      // updated_at の巻き戻し防止（I-1）：ローカル行の方が新しい場合は、
      // その行の is_enabled／updated_at を古い応答で巻き戻さない
      const merged = result.providers.map((fetchedRow) => {
        const local = providersRef.current.find((item) => item.id === fetchedRow.id);
        if (local && local.updated_at > fetchedRow.updated_at) {
          return { ...fetchedRow, is_enabled: local.is_enabled, updated_at: local.updated_at };
        }
        return fetchedRow;
      });
      providersRef.current = merged;
      setProviders(merged);
      setLastFetchedAt(new Date());
      setLoadState("loaded");
      setRefreshError(false);
      setIsRefreshing(false);
      // 結果不明の解消（I-1）：この取得より前に記録された unknown のうち、
      // 対象行の最新状態が取得できたものだけを idle に戻す。
      // 取得開始後に始まった保存の「更新中」や結果は消さない
      setEnableFeedback((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, feedback] of Object.entries(next)) {
          if (feedback.status !== "unknown") {
            continue;
          }
          const recordedSeq = unknownSeqRef.current.get(id);
          if (
            recordedSeq !== undefined &&
            recordedSeq < seq &&
            merged.some((item) => item.id === id)
          ) {
            next[id] = { status: "idle" };
            unknownSeqRef.current.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      return true;
    }

    if (hasLoadedRef.current) {
      setRefreshError(true);
      setIsRefreshing(false);
    } else {
      setLoadState("initial_error");
    }
    return false;
  }, []);

  const doEnable = useCallback(
    async (seq: number, providerId: string): Promise<"ok" | "stale" | "unknown"> => {
      // 実行時点の最新行を使う（待ち時間の間に一覧取得で updated_at が更新され得る）
      const provider = providersRef.current.find((item) => item.id === providerId);
      if (!provider) {
        unknownSeqRef.current.set(providerId, seq);
        setEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "unknown", message: UNKNOWN_OUTCOME_MESSAGE },
        }));
        return "unknown";
      }

      enableAbortsRef.current.get(providerId)?.abort();
      const controller = new AbortController();
      enableAbortsRef.current.set(providerId, controller);

      const result = await postEnableProvider(provider, controller.signal, fetchFnRef.current);
      if (!mountedRef.current || controller.signal.aborted) {
        return "unknown";
      }

      if (enableAbortsRef.current.get(providerId) === controller) {
        enableAbortsRef.current.delete(providerId);
      }

      if (result.kind === "ok") {
        const next = providersRef.current.map((item) =>
          item.id === providerId
            ? { ...item, is_enabled: result.data.is_enabled, updated_at: result.data.updated_at }
            : item,
        );
        providersRef.current = next;
        setProviders(next);
        unknownSeqRef.current.delete(providerId);
        setEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "idle" },
        }));
        return "ok";
      }

      if (result.kind === "stale") {
        setEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "stale", message: STALE_STATE_MESSAGE },
        }));
        // 409 の再取得も同じ直列区間・同じ規則で最新化する（I-1）。POST は再送しない
        opSeqRef.current += 1;
        await doFetchList(opSeqRef.current);
        return "stale";
      }

      unknownSeqRef.current.set(providerId, seq);
      setEnableFeedback((prev) => ({
        ...prev,
        [providerId]: { status: "unknown", message: UNKNOWN_OUTCOME_MESSAGE },
      }));
      return "unknown";
    },
    [doFetchList],
  );

  const refetch = useCallback((): Promise<boolean> => {
    opSeqRef.current += 1;
    const seq = opSeqRef.current;
    return enqueueOp(() => doFetchList(seq));
  }, [enqueueOp, doFetchList]);

  useEffect(() => {
    mountedRef.current = true;
    void refetch();

    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      for (const controller of checkAbortsRef.current.values()) {
        controller.abort();
      }
      checkAbortsRef.current.clear();
      for (const controller of enableAbortsRef.current.values()) {
        controller.abort();
      }
      enableAbortsRef.current.clear();
    };
  }, [refetch]);

  const runConnectionCheck = useCallback(async (providerId: string): Promise<void> => {
    checkAbortsRef.current.get(providerId)?.abort();
    const controller = new AbortController();
    checkAbortsRef.current.set(providerId, controller);

    setConnectionChecks((prev) => ({
      ...prev,
      [providerId]: { status: "checking" },
    }));

    const result = await postConnectionCheck(providerId, controller.signal, fetchFnRef.current);
    if (!mountedRef.current || controller.signal.aborted) {
      return;
    }

    if (checkAbortsRef.current.get(providerId) === controller) {
      checkAbortsRef.current.delete(providerId);
    }

    // 対象 ID の一致まで含めて確定結果とする（I-2）。取得できない・対象違いの場合は
    // サーバー側の確認失敗として扱わず、端末時刻も確認時刻にしない
    if (!result || result.provider_id !== providerId) {
      const previous = lastConfirmedCheckRef.current.get(providerId);
      setConnectionChecks((prev) => ({
        ...prev,
        [providerId]: previous ? { status: "unavailable", previous } : { status: "unavailable" },
      }));
      return;
    }

    const confirmed: ConnectionCheckConfirmedState =
      result.outcome === "ok"
        ? { status: "ok", checkedAt: result.checked_at }
        : {
            status: "failed",
            reason: result.reason === "ok" ? "internal_error" : result.reason,
            checkedAt: result.checked_at,
          };
    lastConfirmedCheckRef.current.set(providerId, confirmed);
    setConnectionChecks((prev) => ({
      ...prev,
      [providerId]: confirmed,
    }));
  }, []);

  const enableProvider = useCallback(
    (provider: ProviderItem): Promise<"ok" | "stale" | "unknown"> => {
      // 送信中表示はクリック時点で即時に出す（直列化の待ち時間も含め二重送信を防ぐ）
      setEnableFeedback((prev) => ({
        ...prev,
        [provider.id]: { status: "submitting" },
      }));
      opSeqRef.current += 1;
      const seq = opSeqRef.current;
      return enqueueOp(() => doEnable(seq, provider.id));
    },
    [enqueueOp, doEnable],
  );

  const refreshAfterUnknown = useCallback(
    async (_providerId: string): Promise<void> => {
      // 解消は doFetchList 内の規則（記録順と対象行の確認）で一元的に行う（I-1）
      await refetch();
    },
    [refetch],
  );

  return {
    loadState,
    providers,
    lastFetchedAt,
    isRefreshing,
    refreshError,
    connectionChecks,
    enableFeedback,
    refetch,
    runConnectionCheck,
    enableProvider,
    refreshAfterUnknown,
  };
}
