import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

interface UnsavedChangesContextValue {
  readonly hasUnsavedChanges: boolean;
  readonly dirtyIds: ReadonlySet<string>;
  /** Action-time guard: do not wait for the next React render to observe a registration. */
  hasUnsavedChangesNow(): boolean;
  setDirty(id: string, dirty: boolean): void;
  register(id: string): () => void;
}

const UnsavedChangesContext = createContext<UnsavedChangesContextValue | null>(null);

export interface UnsavedChangesProviderProps {
  readonly children: ReactNode;
}

/**
 * 未保存フォーム・編集内容の登録基盤（設計判断 7）。
 * 認証停止帯の「再ログイン」押下時に未保存確認ダイアログを出すために使用する。
 */
export function UnsavedChangesProvider({ children }: UnsavedChangesProviderProps) {
  // The ref is the same registered set, not an independent second source of truth.
  // Publish immutable snapshots for rendering, but use the current set for an action
  // that would lose a draft. A pending state render must not allow that action.
  const live = useRef<ReadonlySet<string>>(new Set());
  const [dirtyIds, setDirtyIds] = useState<ReadonlySet<string>>(() => live.current);

  const setDirty = useCallback((id: string, dirty: boolean) => {
    const prev = live.current;
    const exists = prev.has(id);
    if (dirty === exists) return;
    const next = new Set(prev);
    if (dirty) next.add(id);
    else next.delete(id);
    live.current = next;
    setDirtyIds(next);
  }, []);
  const hasUnsavedChangesNow = useCallback(() => live.current.size > 0, []);

  const register = useCallback(
    (id: string) => {
      setDirty(id, true);
      return () => {
        setDirty(id, false);
      };
    },
    [setDirty],
  );

  const value = useMemo<UnsavedChangesContextValue>(
    () => ({
      hasUnsavedChanges: dirtyIds.size > 0,
      dirtyIds,
      hasUnsavedChangesNow,
      setDirty,
      register,
    }),
    [dirtyIds, hasUnsavedChangesNow, setDirty, register],
  );

  return <UnsavedChangesContext.Provider value={value}>{children}</UnsavedChangesContext.Provider>;
}

export function useUnsavedChanges(): UnsavedChangesContextValue {
  const ctx = useContext(UnsavedChangesContext);
  if (!ctx) {
    throw new Error("useUnsavedChanges must be used inside UnsavedChangesProvider.");
  }
  return ctx;
}

/**
 * 各フォーム・編集画面が自身の未保存状態を C1 フレームへ登録するためのフック。
 */
export function useRegisterUnsavedChanges(id: string, isDirty: boolean): void {
  const { setDirty } = useUnsavedChanges();

  // Register in the commit that mounts/updates the form, before its visible controls
  // can be used. Passive effects can leave a newly rendered dirty form unregistered.
  useLayoutEffect(() => {
    setDirty(id, isDirty);
    return () => {
      setDirty(id, false);
    };
  }, [id, isDirty, setDirty]);
}
