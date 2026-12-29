import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Markdown } from "../components/markdown";
import { useOutboxEngine, useOutboxSnapshot } from "../frame";
import { ConversationApiError, createOrOpenThread } from "./api";
import { ComposerSurface, explicitRecipients, storageBlocked } from "./composer";
import { localComposerController } from "./composer-controller-local";
import { matchesThread } from "./landing";
import type { PendingOriginDisplay } from "./pending-thread-origin";
import {
  connectedPendingHost,
  type PendingOriginGrant,
  pendingEditorReady,
} from "./pending-thread-presentation";
import type { BoundThread, PendingThreadSlot } from "./pending-thread-slot";
import { conversationSessionStore as store } from "./store";
import type { ConversationMember } from "./types";

type Props = {
  slot: PendingThreadSlot;
  state: NonNullable<ReturnType<PendingThreadSlot["get"]>>;
  portal: HTMLElement;
  /** A dedicated workspace attaches its portal after selecting the target.
   * A caller supplying its own connected portal need not supply this host. */
  host?: HTMLElement | null;
  preparing?: boolean;
  visible: boolean;
  eligibleRoot: () => boolean;
  revalidateOrigin?: () => boolean;
  /** Presentation-only read, never a send prerequisite or source of recipients. */
  readOrigin?: () => PendingOriginDisplay | null;
  readInitialRecipient?: () => string | null;
  members: readonly ConversationMember[];
  blocked: boolean;
  close: () => void;
  onSent: () => void;
};
/** Guard only the new display; the existing sending/ownership code remains separate. */
function originGeneration(snapshot: ReturnType<typeof useOutboxSnapshot>): number | null {
  const meta = snapshot.meta;
  if (
    storageBlocked(snapshot) ||
    !meta ||
    meta.auth_paused !== false ||
    meta.logged_out !== false ||
    !Number.isSafeInteger(meta.auth_generation) ||
    meta.auth_generation < 1
  )
    return null;
  return meta.auth_generation;
}

function readOrigin(props: Props): PendingOriginDisplay | null {
  try {
    return props.eligibleRoot() ? (props.readOrigin?.() ?? null) : null;
  } catch {
    return null;
  }
}

function PendingOriginCard({ props, authorized }: { props: Props; authorized: () => boolean }) {
  const grantValid = () =>
    authorized() &&
    props.visible &&
    !props.blocked &&
    props.state.phase !== "unknown-create" &&
    props.state.phase !== "unknown-save" &&
    props.slot.get() === props.state;

  // Seed only an untouched edit. Display itself remains available during a
  // guarded create; no draft content is ever used as the source.
  useLayoutEffect(() => {
    if (!props.readInitialRecipient || props.state.phase !== "edit" || !grantValid()) return;
    let id: string | null;
    try {
      id = props.eligibleRoot() ? props.readInitialRecipient() : null;
    } catch {
      return;
    }
    if (id && grantValid()) props.slot.applyInitialRecipient(props.state, id);
  });
  if (!grantValid()) return null;
  const origin = readOrigin(props);
  if (!origin) return null;
  return (
    <section
      aria-label="分岐元"
      data-testid={`thread-origin-${props.state.local.binding.rootMessageId}`}
      className="min-w-0 border-b border-border bg-surface px-3 py-2.5 text-xs"
    >
      <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
        <span>分岐元：</span>
        <strong className="font-medium text-foreground">{origin.speaker}</strong>
      </p>
      {/* Use the existing body renderer, not raw Markdown syntax or a new note access route. */}
      <div className="mt-1.5 max-h-48 overflow-auto break-words">
        <Markdown content={origin.content} />
      </div>
      {origin.candidateHint && props.state.local.draft.recipientMemberIds.length === 0 && (
        <p className="mt-1 text-muted-foreground">
          起点メンバー（選択候補・未選択）：{origin.candidateHint}
        </p>
      )}
    </section>
  );
}

export function PendingThreadPanel(props: Props) {
  const engine = useOutboxEngine(),
    snap = useOutboxSnapshot(),
    live = useRef<Props | null>(null),
    ime = useRef(false);
  useLayoutEffect(() => {
    live.current = props;
    return () => {
      live.current = null;
    };
  }, [props]);
  const { slot, state, portal, members, visible } = props;
  const { binding: b, draft } = state.local;
  const surfaceId = `pending-${b.rootMessageId}`;
  const requiresOriginGrant = props.readOrigin !== undefined;
  const [, publishGrant] = useState<PendingOriginGrant | null>(null);
  useLayoutEffect(() => {
    const activation = b.activation;
    let active = true;
    const observe = (next: ReturnType<typeof useOutboxSnapshot>) => {
      if (!active) return;
      const generation = originGeneration(next);
      const stopped = next.meta?.auth_paused === true || next.meta?.logged_out === true;
      // Keep this presentation lease across temporary React unmounts of the
      // same store session/activation. Unmount must not undo a revocation.
      const previous = slot.getOriginGrant(activation, engine);
      const grant = slot.observeOriginGrant(activation, engine, generation, stopped);
      if (grant !== previous) publishGrant(grant);
    };
    const unsub = engine.subscribeSnapshot?.(observe);
    observe(engine.getSnapshot());
    return () => {
      active = false;
      unsub?.();
    };
  }, [b.activation, engine, slot]);

  // Only a grant for this activation and this exact generation authorizes
  // source display. Observe both the render snapshot and the live snapshot.
  const authorized = () => {
    const grant = slot.getOriginGrant(b.activation, engine);
    return (
      grant?.kind === "granted" &&
      grant.generation === originGeneration(snap) &&
      grant.generation === originGeneration(engine.getSnapshot())
    );
  };

  // ThreadPanels may connect this portal after the pending target is selected.
  // Mount the actual editor only after its first connected, verified paint,
  // not into the detached portal. Subsequent host/tab handoff retains the
  // same mounted controller and the authorization state of this activation.
  const [presented, setPresented] = useState<symbol | null>(null);
  const dedicatedHost = props.host !== undefined;
  const connected = dedicatedHost ? connectedPendingHost(portal, props.host) : portal.isConnected;
  useLayoutEffect(() => {
    if (!dedicatedHost || presented === b.activation) return;
    if (
      pendingEditorReady({
        connected,
        visible,
        preparing: props.preparing === true,
        authorized: authorized(),
        originVerified: readOrigin(props) !== null,
      })
    )
      setPresented(b.activation);
  });
  const showEditor = !dedicatedHost || presented === b.activation;
  const isEligible = (real: BoundThread | null) => {
    const v = live.current;
    if (
      !v ||
      !v.visible ||
      !showEditor ||
      v.blocked ||
      v.slot !== slot ||
      slot.get()?.local.binding !== b ||
      !v.eligibleRoot() ||
      !explicitRecipients(draft.recipientMemberIds, v.members) ||
      storageBlocked(engine.getSnapshot()) ||
      ime.current
    )
      return false;
    if (real?.archived) return false;
    if (real && !slot.usesStore(store)) {
      const existing = store.getViewState(real.id).composerDraft;
      if (
        existing.saveOutcomeUnknown ||
        existing.content !== "" ||
        existing.quote != null ||
        existing.recipientMemberIds.length !== 0 ||
        existing.saveError !== null
      )
        return false;
    }
    return true;
  };
  const send = async () => {
    const first = engine.getSnapshot();
    const generation = first.meta?.auth_generation;
    // Never convert a revoked authentication context into permission to retry.
    // Standalone adapters with no origin evidence cannot infer access from a
    // generation value; their supplied eligibility guard remains authoritative.
    let valid = requiresOriginGrant
      ? authorized()
      : !storageBlocked(first) && first.meta?.logged_out !== true;
    const check = () => {
      const snap = engine.getSnapshot();
      return (
        valid &&
        !storageBlocked(snap) &&
        snap.meta?.logged_out !== true &&
        snap.meta?.auth_generation === generation &&
        !ime.current
      );
    };
    const unsub = engine.subscribeSnapshot?.((next) => {
      if (
        next.meta?.auth_generation !== generation ||
        storageBlocked(next) ||
        next.meta?.logged_out === true
      )
        valid = false;
    });
    try {
      if (!check()) return;
      await slot.send(state, {
        eligible: (real) => check() && isEligible(real),
        preflight: (real) => check() && isEligible(real),
        canSave: () => check() && (props.revalidateOrigin?.() ?? true),
        create: async () => {
          const t = await createOrOpenThread(b.parentId, b.rootMessageId);
          if (!matchesThread(t, b.parentId, b.projectId, b.rootMessageId))
            throw Error("unverified result");
          return {
            id: t.id,
            title: t.title,
            archived:
              t.is_archived === 1 ||
              t.project_status === "archived" ||
              t.project_is_archived === true,
          };
        },
        refused: (error) => {
          if (!(error instanceof ConversationApiError)) return false;
          if (
            (error.status === 500 && error.code === "internal_error") ||
            (error.status >= 400 &&
              error.status < 500 &&
              (error.code === "root_not_branchable" || error.code === "conversation_archived"))
          )
            return error.message;
          return false;
        },
        remember: (t) => {
          // An independently supplied workspace publishes the confirmed entrance
          // to its host; the application singleton publishes on promotion itself.
          if (!slot.usesStore(store))
            store.expandThread(b.parentId, {
              verifiedParent: true,
              threadConversationId: t.id,
              rootMessageId: b.rootMessageId,
              title: t.title,
              isArchived: t.archived,
            });
        },
        lock: (id) => store.beginSend(id),
        enqueue: (id, content, member, quoteMessageId) =>
          engine.enqueue({
            conversation_id: id,
            content_md: content,
            recipients: [{ member_id: member }],
            ...(quoteMessageId === undefined ? {} : { quote_message_id: quoteMessageId }),
          }),
        markUnknown: (id) =>
          store.setComposerDraft(id, {
            saveOutcomeUnknown: true,
            saveError: "保存結果未確認。送信箱で確認してください。",
          }),
        complete: props.onSent,
      });
    } finally {
      unsub?.();
    }
  };
  const busy = slot.busy();
  const controller = localComposerController(
    slot,
    state,
    send,
    () => live.current?.slot === slot && live.current.state === state && live.current.visible,
  );
  if (!showEditor) {
    if (!connected || !visible) return null;
    return createPortal(
      <section aria-label="スレッドの準備" className="g3-detail min-w-0 px-3 py-2">
        <p role="status">分岐元と投稿先を確認しています。入力は保持されます。</p>
        <button type="button" disabled={busy} onClick={props.close}>
          閉じる
        </button>
        <button type="button" disabled={busy} onClick={() => slot.discard(state)}>
          スレッドを閉じる
        </button>
      </section>,
      portal,
    );
  }
  return createPortal(
    <section
      hidden={!visible || (dedicatedHost && !connected)}
      data-testid={`inline-thread-pending-${b.rootMessageId}`}
      data-cv-thread=""
      data-g3-parent={b.parentId}
      data-g3-root={b.rootMessageId}
      data-g3-verified="false"
      aria-label="スレッドの最初の投稿"
      className="g3-detail min-w-0 rounded-[var(--radius-md)] border border-border-strong bg-background"
    >
      <h3 className="border-b border-border px-3 py-2 text-sm font-semibold">
        {state.real?.title || "未確定のスレッド"}
      </h3>
      {(props.readOrigin || props.readInitialRecipient) && (
        <PendingOriginCard props={props} authorized={authorized} />
      )}
      <ComposerSurface
        controller={controller}
        preferExplicitSingleRecipient
        recipientIntentScope={state.sessionId}
        pendingQuoteProjection={{
          quote: state.quote,
          clear: () => {
            slot.clearQuote(state);
          },
        }}
        knownPendingThread={
          state.real
            ? {
                title: state.real.title,
                threadConversationId: state.real.id,
              }
            : undefined
        }
        surfaceId={surfaceId}
        compositionRef={ime}
        targetLabel="スレッド"
        candidateMembers={members}
        membersLoading={props.blocked || !visible}
        isArchived={!!state.real?.archived}
        hasZeroEnabledProviders={false}
        stageOne
        thread
        compact
      />
      {(state.phase === "unknown-create" || state.phase === "unknown-save") && state.error && (
        <p role="alert" className="px-3 py-2 text-xs font-medium text-state-failed-foreground">
          {state.error}
        </p>
      )}
      <button type="button" disabled={busy} onClick={props.close}>
        閉じる
      </button>
      <button type="button" disabled={busy} onClick={() => slot.discard(state)}>
        スレッドを閉じる
      </button>
      {!busy && slot.dirty() && (
        <button
          type="button"
          onClick={() => {
            if (window.confirm("この下書きを破棄しますか？")) slot.discard(state);
          }}
        >
          下書きを破棄
        </button>
      )}
    </section>,
    portal,
  );
}
