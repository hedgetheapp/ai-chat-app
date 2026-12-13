import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
}

const OutboxContext = createContext<OutboxContextValue | null>(null);

export interface OutboxProviderProps {
  /** テスト用のエンジン注入（省略時はアプリ全体で 1 つの OutboxEngine を生成） */
  readonly engine?: OutboxEngine;
  readonly children: ReactNode;
}

function createDefaultOutboxEngine(): OutboxEngine {
  return new OutboxEngine({
    transport: createFetchOutboxTransport(),
    syncClient: createFetchOutboxSyncClient(),
  });
}

export function OutboxProvider({ engine: injectedEngine, children }: OutboxProviderProps) {
  const ownedEngineRef = useRef<OutboxEngine | null>(null);
  if (!injectedEngine && !ownedEngineRef.current) {
    ownedEngineRef.current = createDefaultOutboxEngine();
  }
  const ownedEngine = injectedEngine ? null : ownedEngineRef.current;
  const engine = injectedEngine ?? ownedEngine;
  if (!engine) {
    throw new Error("OutboxEngine initialization failed.");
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

  const value = useMemo<OutboxContextValue>(
    () => ({
      engine,
      snapshot,
      pendingCount: isReady ? { status: "ready", state: pendingState } : { status: "loading" },
    }),
    [engine, snapshot, isReady, pendingState],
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
