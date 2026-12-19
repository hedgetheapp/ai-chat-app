import { useCallback, useEffect, useRef, useState } from "react";
import { FullDateTime } from "../components/time";
import { useOnlineStatus } from "../frame/online-status";
export function useResource<T>(load: (s: AbortSignal) => Promise<T>) {
  type View = {
    owner: typeof load;
    value: T | null;
    time: string;
    error: unknown;
    loading: boolean;
  };
  const empty = useCallback(
    (): View => ({ owner: load, value: null, time: "", error: null, loading: true }),
    [load],
  );
  const [view, set] = useState<View>(empty);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    current.current?.abort();
    const c = new AbortController();
    current.current = c;
    set((v) => ({ ...(v.owner === load ? v : empty()), loading: true }));
    try {
      const value = await load(c.signal);
      if (c.signal.aborted) return;
      set({ owner: load, value, time: new Date().toISOString(), error: null, loading: false });
      return value;
    } catch (error) {
      if (!c.signal.aborted)
        set((v) => ({ ...(v.owner === load ? v : empty()), error, loading: false }));
    }
  }, [load, empty]);
  const adopt = (value: T) => {
    current.current?.abort();
    set({ owner: load, value, time: new Date().toISOString(), error: null, loading: false });
  };
  useEffect(() => {
    void refresh();
    const ready = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", ready);
    window.addEventListener("online", ready);
    return () => {
      current.current?.abort();
      document.removeEventListener("visibilitychange", ready);
      window.removeEventListener("online", ready);
    };
  }, [refresh]);
  return { ...(view.owner === load ? view : empty()), refresh, adopt };
}
export { useOnlineStatus as useOnline };
export function LocalFailure({
  error,
  loading,
  label,
  retry,
}: {
  error: unknown;
  loading: boolean;
  label: string;
  retry: () => void;
}) {
  if (!error) return loading ? <p>{label}を読み込み中…</p> : null;
  return (
    <p role="alert">
      {label}を取得できませんでした。{" "}
      <button type="button" disabled={loading} onClick={retry}>
        再取得
      </button>
    </p>
  );
}
export const offlineReason = "接続が切れています。オンライン復帰後にもう一度操作してください。";
export function Feedback({
  error,
  loading,
  time,
  retry,
}: {
  error: unknown;
  loading: boolean;
  time: string;
  retry: () => void;
}) {
  const online = useOnlineStatus();
  return (
    <div role="status">
      {!online ? "オフライン。" : null}
      {error || !online ? (
        <>
          {time ? (
            <>
              {online ? "最新の情報を取得できません" : "前回取得した内容を表示中"}。最終取得{" "}
              <FullDateTime value={time} />
            </>
          ) : (
            "取得できませんでした"
          )}{" "}
          <button type="button" disabled={loading} onClick={retry}>
            再取得
          </button>
        </>
      ) : loading ? (
        "読み込み中…"
      ) : null}
    </div>
  );
}
