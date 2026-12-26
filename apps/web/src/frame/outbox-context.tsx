import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getSharedWebSyncClient,
  subscribeSharedWebSyncClient,
  type WebSyncClient,
} from "../conversation/web-sync-client";
import {
  createFetchOutboxSyncClient,
  createFetchOutboxTransport,
  OutboxEngine,
  type OutboxSnapshot,
  type PendingCountState,
} from "../lib/outbox";

export type OutboxPendingViewState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly state: PendingCountState };

interface OutboxContextValue {
  readonly engine: OutboxEngine;
  readonly snapshot: OutboxSnapshot;
  readonly pendingCount: OutboxPendingViewState;
  readonly webSyncClient: WebSyncClient;
}

const OutboxContext = createContext<OutboxContextValue | null>(null);

export interface OutboxProviderProps {
  /** テスト用のエンジン注入（省略時はアプリ全体で 1 つの OutboxEngine を生成） */
  readonly engine?: OutboxEngine;
  /** テスト用の WebSyncClient 注入（省略時はタブ全体で 1 つの WebSyncClient を生成） */
  readonly webSyncClient?: WebSyncClient;
  readonly children: ReactNode;
}

function createDefaultOutboxEngine(): OutboxEngine {
  return new OutboxEngine({
    transport: createFetchOutboxTransport(),
    syncClient: createFetchOutboxSyncClient(),
  });
}

const noopSubscribe = () => () => {};
const getNullWebSyncClient = () => null;

export function OutboxProvider({
  engine: injectedEngine,
  webSyncClient: injectedWebSyncClient,
  children,
}: OutboxProviderProps) {
  const ownedEngineRef = useRef<OutboxEngine | null>(null);
  if (!injectedEngine && !ownedEngineRef.current) {
    ownedEngineRef.current = createDefaultOutboxEngine();
  }
  const ownedEngine = injectedEngine ? null : ownedEngineRef.current;
  const engine = injectedEngine ?? ownedEngine;
  if (!engine) {
    throw new Error("OutboxEngine initialization failed.");
  }

  // タブ内で共有する WebSyncClient（配下の Session 群と同一実体）。
  // 世代交代（disconnect による保持解除と再生成）に追随して供給実体を常に一致させる。
  const usesSharedWebSyncClient = !injectedWebSyncClient;
  const sharedWebSyncClient = useSyncExternalStore(
    usesSharedWebSyncClient ? subscribeSharedWebSyncClient : noopSubscribe,
    usesSharedWebSyncClient ? getSharedWebSyncClient : getNullWebSyncClient,
  );
  const webSyncClient = injectedWebSyncClient ?? sharedWebSyncClient;
  if (!webSyncClient) {
    throw new Error("WebSyncClient initialization failed.");
  }

  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [snapshot, setSnapshot] = useState<OutboxSnapshot>(() => engine.getSnapshot());
  const [pendingState, setPendingState] = useState<PendingCountState>(() =>
    engine.getPendingCount(),
  );
  const [isReady, setIsReady] = useState<boolean>(() => engine.getSnapshot().snapshotSeq > 0);

  useEffect(() => {
    if (stopTimerRef.current !== null) {
      clearTimeout(stopTimerRef.current);
      stopTimerRef.current = null;
    }

    setSnapshot(engine.getSnapshot());
    setPendingState(engine.getPendingCount());
    setIsReady(engine.getSnapshot().snapshotSeq > 0);

    const unsubSnapshot = engine.subscribeSnapshot((next) => {
      setSnapshot(next);
      if (next.snapshotSeq > 0) {
        setIsReady(true);
      }
    });
    const unsubPending = engine.subscribePendingCount((next) => {
      setPendingState(next);
    });

    let active = true;
    void engine.start().finally(() => {
      if (!active) return;
      setSnapshot(engine.getSnapshot());
      setPendingState(engine.getPendingCount());
      setIsReady(true);
    });

    return () => {
      active = false;
      unsubSnapshot();
      unsubPending();
      if (ownedEngine && engine === ownedEngine) {
        stopTimerRef.current = setTimeout(() => {
          stopTimerRef.current = null;
          ownedEngine.stop();
        }, 0);
      }
    };
  }, [engine, ownedEngine]);

  // 破棄（アンマウント）時にホルダの現世代クライアントを閉じる。StrictMode の仮アンマウントで
  // 閉じてしまわないよう、エンジンと同じく次のマクロタスクまで遅らせる。
  const closeClientTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (closeClientTimerRef.current !== null) {
      clearTimeout(closeClientTimerRef.current);
      closeClientTimerRef.current = null;
    }

    return () => {
      if (usesSharedWebSyncClient) {
        const current = getSharedWebSyncClient();
        closeClientTimerRef.current = setTimeout(() => {
          closeClientTimerRef.current = null;
          current.disconnect();
        }, 0);
      }
    };
  }, [usesSharedWebSyncClient]);

  const value = useMemo<OutboxContextValue>(
    () => ({
      engine,
      snapshot,
      pendingCount: isReady ? { status: "ready", state: pendingState } : { status: "loading" },
      webSyncClient,
    }),
    [engine, snapshot, isReady, pendingState, webSyncClient],
  );

  return <OutboxContext.Provider value={value}>{children}</OutboxContext.Provider>;
}

function useOutboxContext(): OutboxContextValue {
  const ctx = useContext(OutboxContext);
  if (!ctx) {
    throw new Error("useOutbox* hooks must be used inside OutboxProvider.");
  }
  return ctx;
}

export function useOutboxEngine(): OutboxEngine {
  return useOutboxContext().engine;
}

export function useOutboxSnapshot(): OutboxSnapshot {
  return useOutboxContext().snapshot;
}

export function useOutboxPendingCount(): OutboxPendingViewState {
  return useOutboxContext().pendingCount;
}

/** タブに 1 つだけ生成された WebSyncClient（購読側の Session 群で共有する）。 */
export function useWebSyncClient(): WebSyncClient {
  return useOutboxContext().webSyncClient;
}
