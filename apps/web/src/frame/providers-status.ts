import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson } from "../lib/api-client";

export function parseEnabledProvidersCount(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.providers)) {
    return null;
  }
  let enabled = 0;
  for (const item of obj.providers) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const row = item as Record<string, unknown>;
    if (row.is_enabled !== 0 && row.is_enabled !== 1) {
      return null;
    }
    if (row.is_enabled === 1) {
      enabled += 1;
    }
  }
  return enabled;
}

export interface UseProvidersStatusOptions {
  readonly fetchFn?: typeof fetch;
}

export interface ProvidersStatusResult {
  /** GET /api/v1/providers 成功かつ is_enabled=1 が 0 件のときだけ true（取得失敗時は false） */
  readonly hasZeroEnabledProviders: boolean;
  readonly refetch: () => Promise<void>;
}

/**
 * 有効な AI 接続先が 0 件か判定する（設計判断 8・P11 原則 1）。
 * 再取得の契機は画面遷移時（locationKey 変化）と表示復帰時・通信回復時。
 */
export function useProvidersStatus(
  locationKey: string,
  options?: UseProvidersStatusOptions,
): ProvidersStatusResult {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const [hasZeroEnabledProviders, setHasZeroEnabledProviders] = useState(false);
  const inFlightRef = useRef<AbortController | null>(null);

  const fetchProviders = useCallback(async () => {
    inFlightRef.current?.abort();
    const controller = new AbortController();
    inFlightRef.current = controller;

    try {
      // Keep this request independent: its previous request is explicitly
      // cancelled on refetch, and provider write generation wiring is untouched.
      const response = await fetchJson("/api/v1/providers", {
        method: "GET",
        fetchFn,
        signal: controller.signal,
        readBody: (info) => info.ok && !controller.signal.aborted,
      });

      if (controller.signal.aborted) return;

      if (!response.ok) {
        // 取得失敗時は 0 件と取り違えず帯を出さない（P11 原則 1）
        setHasZeroEnabledProviders(false);
        return;
      }

      const enabledCount = parseEnabledProvidersCount(response.raw);
      setHasZeroEnabledProviders(enabledCount === 0);
    } catch {
      if (controller.signal.aborted) return;
      setHasZeroEnabledProviders(false);
    } finally {
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
      }
    }
  }, [fetchFn]);

  // 画面遷移時（locationKey）ごとに再取得
  useEffect(() => {
    void locationKey;
    void fetchProviders();
  }, [locationKey, fetchProviders]);

  // 表示復帰時・通信回復時に再取得
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void fetchProviders();
      }
    };
    const handleOnline = () => {
      void fetchProviders();
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      inFlightRef.current?.abort();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
    };
  }, [fetchProviders]);

  return {
    hasZeroEnabledProviders,
    refetch: fetchProviders,
  };
}
export type OpenAiHttpStateName =
  | "unobserved"
  | "connected_unverified"
  | "active"
  | "suspended_quota"
  | "stopped_intervention";

const stateLabels = {
  unobserved: "未観測（状態・残枠未確認）",
  connected_unverified: "未観測（接続確認済み・推論未確認）",
  active: "稼働中（無料枠上限：未確認）",
  suspended_quota: "一時停止（枠切れ・回復待ち）",
  stopped_intervention: "停止（要確認）",
} as const satisfies Record<OpenAiHttpStateName, string>;

function isStateName(state: unknown): state is OpenAiHttpStateName {
  return typeof state === "string" && Object.hasOwn(stateLabels, state);
}

export function openAiHttpStateLabel(
  health: Record<string, unknown> | null | undefined,
): string | null {
  if (!health || !isStateName(health.state)) return null;
  const label = stateLabels[health.state];
  const details: string[] = [];
  if (health.window === "rolling_5h" || health.window === "weekly") {
    details.push(`window=${health.window}`);
  }
  const retry = health.retry_after_sec;
  if (typeof retry === "number" && Number.isFinite(retry) && retry >= 0) {
    details.push(`retry_after_sec=${retry}`);
  }
  return details.length === 0 ? label : `${label} [${details.join(", ")}]`;
}
