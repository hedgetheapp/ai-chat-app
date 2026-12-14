import { useCallback, useEffect, useRef, useState } from "react";
import { fetchProvidersList, postConnectionCheck, postEnableProvider } from "./providers-api";
import type { ConnectionCheckState, EnableActionFeedback, ProviderItem } from "./types";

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

  const hasLoadedRef = useRef(false);
  const listAbortRef = useRef<AbortController | null>(null);
  const checkAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const enableAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);

  const refetch = useCallback(async (): Promise<boolean> => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    if (hasLoadedRef.current) {
      setIsRefreshing(true);
    } else {
      setLoadState("loading");
    }

    const result = await fetchProvidersList(controller.signal, fetchFn);
    if (!mountedRef.current || controller.signal.aborted) {
      return false;
    }

    if (listAbortRef.current === controller) {
      listAbortRef.current = null;
    }

    if (result.ok) {
      hasLoadedRef.current = true;
      setProviders(result.providers);
      setLastFetchedAt(new Date());
      setLoadState("loaded");
      setRefreshError(false);
      setIsRefreshing(false);
      return true;
    }

    if (hasLoadedRef.current) {
      setRefreshError(true);
      setIsRefreshing(false);
    } else {
      setLoadState("initial_error");
    }
    return false;
  }, [fetchFn]);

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

  const runConnectionCheck = useCallback(
    async (providerId: string): Promise<void> => {
      checkAbortsRef.current.get(providerId)?.abort();
      const controller = new AbortController();
      checkAbortsRef.current.set(providerId, controller);

      setConnectionChecks((prev) => ({
        ...prev,
        [providerId]: { status: "checking" },
      }));

      const result = await postConnectionCheck(providerId, controller.signal, fetchFn);
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (checkAbortsRef.current.get(providerId) === controller) {
        checkAbortsRef.current.delete(providerId);
      }

      if (!result) {
        setConnectionChecks((prev) => ({
          ...prev,
          [providerId]: {
            status: "failed",
            reason: "internal_error",
            checkedAt: new Date().toISOString(),
          },
        }));
        return;
      }

      if (result.outcome === "ok") {
        setConnectionChecks((prev) => ({
          ...prev,
          [providerId]: {
            status: "ok",
            checkedAt: result.checked_at,
          },
        }));
        return;
      }

      setConnectionChecks((prev) => ({
        ...prev,
        [providerId]: {
          status: "failed",
          reason: result.reason === "ok" ? "internal_error" : result.reason,
          checkedAt: result.checked_at,
        },
      }));
    },
    [fetchFn],
  );

  const enableProvider = useCallback(
    async (provider: ProviderItem): Promise<"ok" | "stale" | "unknown"> => {
      enableAbortsRef.current.get(provider.id)?.abort();
      const controller = new AbortController();
      enableAbortsRef.current.set(provider.id, controller);

      setEnableFeedback((prev) => ({
        ...prev,
        [provider.id]: { status: "submitting" },
      }));

      const result = await postEnableProvider(provider, controller.signal, fetchFn);
      if (!mountedRef.current || controller.signal.aborted) {
        return "unknown";
      }

      if (enableAbortsRef.current.get(provider.id) === controller) {
        enableAbortsRef.current.delete(provider.id);
      }

      if (result.kind === "ok") {
        setProviders((prev) =>
          prev.map((item) =>
            item.id === provider.id
              ? {
                  ...item,
                  is_enabled: result.data.is_enabled,
                  updated_at: result.data.updated_at,
                }
              : item,
          ),
        );
        setEnableFeedback((prev) => ({
          ...prev,
          [provider.id]: { status: "idle" },
        }));
        return "ok";
      }

      if (result.kind === "stale") {
        setEnableFeedback((prev) => ({
          ...prev,
          [provider.id]: { status: "stale", message: STALE_STATE_MESSAGE },
        }));
        await refetch();
        return "stale";
      }

      setEnableFeedback((prev) => ({
        ...prev,
        [provider.id]: { status: "unknown", message: UNKNOWN_OUTCOME_MESSAGE },
      }));
      return "unknown";
    },
    [fetchFn, refetch],
  );

  const refreshAfterUnknown = useCallback(
    async (providerId: string): Promise<void> => {
      const ok = await refetch();
      if (ok && mountedRef.current) {
        setEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "idle" },
        }));
      }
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
