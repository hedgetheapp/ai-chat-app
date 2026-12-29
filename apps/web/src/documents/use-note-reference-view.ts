import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConversationDisplayRow, OutboxEngine, OutboxSnapshot } from "../lib/outbox";
import { type NoteIndex, readNoteIndex } from "./note-index";
import { current, type NoteScope } from "./note-reference";

type Source = Pick<OutboxEngine, "getSnapshot" | "subscribeSnapshot">;
type ViewSnapshot = {
  readonly syncError: unknown;
  readonly hasCaughtUpToBoundary: boolean;
  readonly displayState: {
    readonly conversation_id: string;
    readonly rows: readonly ConversationDisplayRow[];
  };
};

/** Existing sync facts are negative/unknown guards, not a grant of document access. */
export function noteConversationKnown(snapshot: ViewSnapshot, conversationId: string): boolean {
  return (
    snapshot.displayState.conversation_id === conversationId &&
    snapshot.hasCaughtUpToBoundary === true &&
    snapshot.syncError === null &&
    !snapshot.displayState.rows.some(
      (row) =>
        row.kind === "local" &&
        row.entry.conversation_id === conversationId &&
        row.entry.state === "paused_auth",
    )
  );
}

function generation(s: OutboxSnapshot): number | null {
  const m = s.meta;
  if (
    s.storageStatus !== "ready" ||
    !m ||
    m.logged_out !== false ||
    m.auth_paused !== false ||
    !Number.isSafeInteger(m.auth_generation) ||
    m.auth_generation < 1
  )
    return null;
  return m.auth_generation;
}

function safeKnown(read: () => boolean): boolean {
  try {
    return read() === true;
  } catch {
    return false;
  }
}

/** One revocable incarnation per mounted conversation/project/engine binding.
 * Once revoked, no old or newly fetched title can become visible by restoring equal values.
 * A new incarnation needs the existing conversation/project lifecycle (not an auth retry). */
export function createNoteScopeBinding(
  conversationId: string,
  projectId: string,
  readGeneration: () => number | null,
  readKnown: () => boolean,
) {
  let expected: number | null = null;
  let scope: NoteScope | undefined;
  let revoked = false;
  let notified = false;
  const listeners = new Set<() => void>();
  const revoke = () => {
    revoked = true;
    if (!notified) {
      notified = true;
      for (const notify of [...listeners]) notify();
    }
  };
  // getSnapshot/click/read may run before React's layout effect; validity is a direct,
  // negative-only live check. Subscription/effect handles notification at the observed change.
  const isCurrent = () => {
    if (!scope || revoked) return false;
    if (readGeneration() !== expected || !safeKnown(readKnown)) {
      revoked = true;
      return false;
    }
    return true;
  };
  const observe = (observed: number | null): NoteScope | undefined => {
    if (revoked) {
      revoke();
      return undefined;
    }
    const now = readGeneration();
    // The event snapshot matters too (e.g. pause->resume in one React batch).
    if (expected !== null && (observed !== expected || now !== expected)) {
      revoke();
      return undefined;
    }
    // A first unknown observation is not permission; no listing is performed.
    if (expected === null && observed !== null && observed === now) expected = observed;
    const known = safeKnown(readKnown);
    if (scope && !known) {
      revoke();
      return undefined;
    }
    if (!scope && expected !== null && now === expected && observed === expected && known) {
      scope = {
        conversationId,
        projectId,
        revision: JSON.stringify([conversationId, projectId, expected]),
        isCurrent,
        subscribe: (onChange) => {
          listeners.add(onChange);
          return () => {
            listeners.delete(onChange);
          };
        },
      };
    }
    if (scope && !scope.isCurrent()) {
      revoke();
      return undefined;
    }
    return scope;
  };
  return { observe, revoke };
}

type SurfaceState = {
  readonly engine: Source;
  readonly conversationId: string;
  readonly projectId: string | null;
  readonly scope: NoteScope | undefined;
};

/** Only display-side binding and title-list read; no authentication, send, or server changes. */
export function useNoteReferenceView(
  engine: Source,
  conversationId: string,
  projectId: string | null,
  viewKnown: boolean,
  readLiveConversation: () => boolean,
) {
  const [state, setState] = useState<SurfaceState | null>(null);
  const [index, setIndex] = useState<NoteIndex | null>(null);
  const committedView = useRef(false);
  const refreshRef = useRef<((known: boolean) => void) | null>(null);
  const rejectRef = useRef<((owner: NoteScope) => void) | null>(null);
  useLayoutEffect(() => {
    committedView.current = viewKnown;
  }, [viewKnown]);
  useLayoutEffect(() => {
    if (!projectId || !projectId.trim() || !conversationId) {
      setState(null);
      return;
    }
    let disposed = false;
    const readGeneration = () => {
      try {
        return generation(engine.getSnapshot());
      } catch {
        return null;
      }
    };
    const binding = createNoteScopeBinding(
      conversationId,
      projectId,
      readGeneration,
      () => committedView.current && safeKnown(readLiveConversation),
    );
    let bound: NoteScope | undefined;
    const observe = (observed: number | null) => {
      if (disposed) return;
      const scope = binding.observe(observed);
      bound = scope;
      setState((prev) =>
        prev?.engine === engine &&
        prev.conversationId === conversationId &&
        prev.projectId === projectId &&
        prev.scope === scope
          ? prev
          : { engine, conversationId, projectId, scope },
      );
    };
    const refresh = () => observe(readGeneration());
    refreshRef.current = (known) => {
      // Observe the supplied committed view, not a stale notification.
      if (committedView.current === known) refresh();
    };
    rejectRef.current = (owner) => {
      if (disposed || bound !== owner) return;
      binding.revoke();
      refresh();
    };
    // Listen directly to every existing engine snapshot, not only to batched React props.
    const unsubscribe = engine.subscribeSnapshot((next) => observe(generation(next)));
    refresh();
    return () => {
      disposed = true;
      refreshRef.current = null;
      rejectRef.current = null;
      unsubscribe();
      binding.revoke();
    };
  }, [engine, conversationId, projectId, readLiveConversation]);

  // React observes project-list/sync changes through the ordinary conversation surface.
  useLayoutEffect(() => {
    refreshRef.current?.(viewKnown);
  }, [viewKnown]);
  const noteScope =
    viewKnown &&
    state?.engine === engine &&
    state.conversationId === conversationId &&
    state.projectId === projectId &&
    current(state.scope, conversationId)
      ? state.scope
      : undefined;

  useEffect(() => {
    setIndex(null);
    if (!noteScope || !current(noteScope, conversationId)) return;
    const controller = new AbortController();
    const clearThis = () => {
      setIndex((prev) => (prev?.scope === noteScope ? null : prev));
    };
    const unsubscribe = noteScope.subscribe(() => {
      if (!noteScope.isCurrent()) {
        controller.abort();
        clearThis();
      }
    });
    // No retry, no other access route; failure is just an empty display index.
    void readNoteIndex(noteScope, conversationId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted && current(noteScope, conversationId)) {
          setIndex(next?.scope === noteScope ? next : null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && current(noteScope, conversationId)) {
          clearThis();
          // Failure cannot establish viewing eligibility. Do not expose a second read
          // path from this incarnation while the existing listing is uncertain.
          rejectRef.current?.(noteScope);
        }
      });
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [noteScope, conversationId]);

  const noteView =
    noteScope && index?.scope === noteScope && current(noteScope, conversationId)
      ? { conversationId, scope: noteScope, index }
      : undefined;
  return { noteScope, noteView };
}
