import { useCallback, useEffect, useRef, useState } from "react";
import {
  compareUpdatedAt,
  fetchProvidersList,
  postConnectionCheck,
  postEnableProvider,
} from "./providers-api";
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
  readonly enableProvider: (
    provider: ProviderItem,
  ) => Promise<"ok" | "stale" | "unknown" | "auth" | "rejected">;
  readonly refreshAfterUnknown: (providerId: string) => Promise<void>;
}

const STALE_STATE_MESSAGE = "別の操作で状態が変更されました。最新の内容を確認してください";
const UNKNOWN_OUTCOME_MESSAGE = "変更が反映されたか確認できません。最新の状態を確認してください";
const AUTH_EXPIRED_MESSAGE = "ログインの有効期限が切れています。再度ログインしてください";
const FORBIDDEN_MESSAGE = "この操作を行う権限が確認できませんでした。再度ログインしてください";
const VALIDATION_REJECTED_MESSAGE = "入力内容に問題があるため、変更は受け付けられませんでした";
const NOT_FOUND_MESSAGE = "対象の接続が見つからないため、変更は受け付けられませんでした";

/**
 * S2 / S3 共用の AI 接続先一覧取得・接続確認・有効化フック。
 * - 一覧取得は AbortController と厳格検証つき（判断 11）
 * - 接続確認結果は画面セッション内で保持し、一覧再取得でも消さない（判断 5）
 * - 有効化は明示的な目標状態指定・楽観表示なし・409 陳腐化時は再取得（判断 7）
 * - 一覧取得と有効化は直列化し、応答の到着順で保存済み状態を巻き戻さない（I-1）。
 *   あわせて、一覧応答の各行について「その行の版を採用できたか」を判定し（R2-1）、
 *   採用できない行（古い版・比較不能・同版で状態矛盾）は is_enabled／updated_at を
 *   巻き戻さない。版の比較は文字列順ではなく解釈した時刻値で行う（worker の
 *   updated_at は nextTimestamp＝toISOString 形式で単調増加することが実契約）。
 * - 「結果不明」の解消は、その不明が記録された後に開始した一覧取得が成功し、
 *   対象行の版を採用できた場合に限る（I-1／R2-1）。不採用・欠落・比較不能の行では
 *   解消しない。手動再読込・409 の再取得・結果不明からの再取得はすべて同じ規則を
 *   通る。再取得は POST を再送しない。
 * - 最終取得時刻は、全行を採用できた取得でのみ進める（R2-1）。一部行を採用
 *   できない取得では時刻を維持し、更新失敗表示で再取得を案内する（行ごとの
 *   未確認は結果不明の表示で分けて示す）。
 * - 待機中の操作は画面の世代に結び、破棄済み・旧世代なら実行開始前に無効化する
 *   （R2-2）。既に送出した処理の中断だけで未反映とは判定しない。
 * - 有効化の応答区分は、409 陳腐化・認証切れ／認可拒否（401／403）・確定拒否
 *   （400／404）・成否不明を分ける（I-6／R2-3）。自動再送はしない。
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
  // enableFeedback のミラー（解消判定を状態更新の外で確定させるため。R2-1）
  const enableFeedbackRef = useRef<Record<string, EnableActionFeedback>>({});
  // 画面の世代（R2-2）。破棄時に進め、待機中の操作は開始前に世代を照合する
  const generationRef = useRef(0);
  // 接続確認の前回確定結果（取得不能時に「前回」として併記するため）
  const lastConfirmedCheckRef = useRef<Map<string, ConnectionCheckConfirmedState>>(new Map());

  /**
   * enableFeedback の更新を一元化する。次の値はミラーから同期的に計算して
   * 確定させるため、React の状態更新関数の再評価で副作用や結論が変わらない。
   * unknownSeqRef の変更は、この関数の外（呼び出し側の処理本体）で行う（R2-1）。
   */
  const applyEnableFeedback = useCallback(
    (
      update: (prev: Record<string, EnableActionFeedback>) => Record<string, EnableActionFeedback>,
    ) => {
      const next = update(enableFeedbackRef.current);
      enableFeedbackRef.current = next;
      setEnableFeedback(next);
    },
    [],
  );

  const enqueueOp = useCallback(<T>(op: () => Promise<T>, cancelledValue: T): Promise<T> => {
    // 予約時点の世代を記録し、実行開始前に照合する（R2-2）。
    // 破棄済み・旧世代の操作は、GET・POST のどちらも送出前に無効化する
    const generation = generationRef.current;
    const runIfCurrent = (): Promise<T> =>
      generation === generationRef.current ? op() : Promise.resolve(cancelledValue);
    const run = opChainRef.current.then(runIfCurrent, runIfCurrent);
    // チェーン自体は失敗で止めない
    opChainRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);

  const doFetchList = useCallback(
    async (seq: number): Promise<boolean> => {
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
        // 行ごとの採用判定（R2-1）：生の応答の各行について、その行の版を採用
        // できたかを判定する。新しい版、または同版で状態が一致する行だけを
        // 採用し、古い版・比較不能・同版で状態が矛盾する行は is_enabled／
        // updated_at を手元の値に維持して確定材料にしない（I-1 の巻き戻し
        // 防止の一般化）
        const localById = new Map(providersRef.current.map((item) => [item.id, item]));
        const adoptedIds = new Set<string>();
        const merged = result.providers.map((fetchedRow) => {
          const local = localById.get(fetchedRow.id);
          if (!local) {
            adoptedIds.add(fetchedRow.id);
            return fetchedRow;
          }
          const comparison = compareUpdatedAt(fetchedRow.updated_at, local.updated_at);
          if (
            comparison === "newer" ||
            (comparison === "equal" && fetchedRow.is_enabled === local.is_enabled)
          ) {
            adoptedIds.add(fetchedRow.id);
            return fetchedRow;
          }
          return { ...fetchedRow, is_enabled: local.is_enabled, updated_at: local.updated_at };
        });
        providersRef.current = merged;
        setProviders(merged);
        setLoadState("loaded");
        setIsRefreshing(false);

        // 結果不明の解消（I-1／R2-1）：この取得より前に記録された unknown のうち、
        // 対象行の版を採用できたものだけを idle に戻す。解消の判定と
        // unknownSeqRef の削除は状態更新の外で確定させる（更新の再評価で
        // 結論が変わらないようにする）。取得開始後に始まった保存の「更新中」や
        // 結果は消さない
        const unknownIds = Object.entries(enableFeedbackRef.current)
          .filter(([, feedback]) => feedback.status === "unknown")
          .map(([id]) => id);
        const resolvingIds = unknownIds.filter((id) => {
          const recordedSeq = unknownSeqRef.current.get(id);
          return recordedSeq !== undefined && recordedSeq < seq && adoptedIds.has(id);
        });
        for (const id of resolvingIds) {
          unknownSeqRef.current.delete(id);
        }
        if (resolvingIds.length > 0) {
          applyEnableFeedback((prev) => {
            const next = { ...prev };
            for (const id of resolvingIds) {
              next[id] = { status: "idle" };
            }
            return next;
          });
        }

        // 最終取得時刻は、全行を採用でき、未解消の結果不明も残らない場合に
        // だけ進める（R2-1）。一部でも採用できない行がある取得では時刻を
        // 維持し、更新失敗表示で再取得を案内する
        const allAdopted =
          adoptedIds.size === result.providers.length &&
          unknownIds.every((id) => adoptedIds.has(id));
        if (allAdopted) {
          setLastFetchedAt(new Date());
          setRefreshError(false);
        } else {
          setRefreshError(true);
        }
        return true;
      }

      if (hasLoadedRef.current) {
        setRefreshError(true);
        setIsRefreshing(false);
      } else {
        setLoadState("initial_error");
      }
      return false;
    },
    [applyEnableFeedback],
  );

  const doEnable = useCallback(
    async (
      seq: number,
      providerId: string,
    ): Promise<"ok" | "stale" | "unknown" | "auth" | "rejected"> => {
      // 実行時点の最新行を使う（待ち時間の間に一覧取得で updated_at が更新され得る）
      const provider = providersRef.current.find((item) => item.id === providerId);
      if (!provider) {
        unknownSeqRef.current.set(providerId, seq);
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "unknown", message: UNKNOWN_OUTCOME_MESSAGE },
        }));
        return "unknown";
      }

      // 実行時点の最新行が既に有効なら、目標状態に到達済みのため POST は
      // 送出しない（R2-5）。結果不明が残っていれば、あわせて解消する
      if (provider.is_enabled === 1) {
        unknownSeqRef.current.delete(providerId);
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "idle" },
        }));
        return "ok";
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
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "idle" },
        }));
        return "ok";
      }

      if (result.kind === "stale") {
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: { status: "stale", message: STALE_STATE_MESSAGE },
        }));
        // 409 の再取得も同じ直列区間・同じ規則で最新化する（I-1）。POST は再送しない
        opSeqRef.current += 1;
        await doFetchList(opSeqRef.current);
        return "stale";
      }

      // 認証切れ・認可拒否は成否不明と分けて案内する（R2-3）。変更の成否は
      // 不明ではないため、結果不明としては記録しない。自動再送もしない
      if (result.kind === "auth") {
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: {
            status: "auth",
            message: result.status === 401 ? AUTH_EXPIRED_MESSAGE : FORBIDDEN_MESSAGE,
          },
        }));
        return "auth";
      }

      // 入力・対象に対する確定拒否も成否不明と分けて案内する（R2-3）
      if (result.kind === "rejected") {
        applyEnableFeedback((prev) => ({
          ...prev,
          [providerId]: {
            status: "rejected",
            message: result.status === 404 ? NOT_FOUND_MESSAGE : VALIDATION_REJECTED_MESSAGE,
          },
        }));
        return "rejected";
      }

      unknownSeqRef.current.set(providerId, seq);
      applyEnableFeedback((prev) => ({
        ...prev,
        [providerId]: { status: "unknown", message: UNKNOWN_OUTCOME_MESSAGE },
      }));
      return "unknown";
    },
    [applyEnableFeedback, doFetchList],
  );

  const refetch = useCallback((): Promise<boolean> => {
    opSeqRef.current += 1;
    const seq = opSeqRef.current;
    return enqueueOp(() => doFetchList(seq), false);
  }, [enqueueOp, doFetchList]);

  useEffect(() => {
    mountedRef.current = true;
    void refetch();

    return () => {
      mountedRef.current = false;
      // 世代を進め、待機中の操作を実行開始前に無効化する（R2-2）
      generationRef.current += 1;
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
    (provider: ProviderItem): Promise<"ok" | "stale" | "unknown" | "auth" | "rejected"> => {
      // 送信中表示はクリック時点で即時に出す（直列化の待ち時間も含め二重送信を防ぐ）
      applyEnableFeedback((prev) => ({
        ...prev,
        [provider.id]: { status: "submitting" },
      }));
      opSeqRef.current += 1;
      const seq = opSeqRef.current;
      // 世代が変わって実行されなかった場合は "unknown" で解決する
      // （画面は破棄済みで、戻り値を使う表示は残っていない）
      return enqueueOp(() => doEnable(seq, provider.id), "unknown");
    },
    [applyEnableFeedback, enqueueOp, doEnable],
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
