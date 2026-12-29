import { List, Pin, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { DocumentDetail, type PanelEditorControl } from "../documents/document-detail-screen";
import {
  createDocumentListUpdates,
  type Doc,
  formatNoteDateTime,
  listing,
  visible as visibleNotes,
} from "../documents/documents-api";
import { NoteGrip, useNoteSource } from "../documents/note-move";
import {
  PanelCreateHost,
  usePanelCreateSlot,
  usePanelCreateState,
} from "../frame/panel-create-host";
import { Refusal } from "../tasks/api";
import type { NoteScope } from "./thread-workspace";
import "./companion-notes.css";

type Summary = Pick<
  Doc,
  "id" | "title" | "updated_at" | "is_favorite" | "is_pinned_context" | "doc_status" | "revision"
>;
type ListState =
  | { seq: number; rows: readonly Summary[]; detailRevision: number }
  | { seq: number; reason: "reading" | "unknown" | "forbidden" };
type EditorRecord = { id: string; floor: number; detailRevision: number; generation?: string };
function sameEditor(a: EditorRecord | null, b: EditorRecord) {
  return (
    a?.id === b.id &&
    a.floor === b.floor &&
    a.detailRevision === b.detailRevision &&
    a.generation === b.generation
  );
}
type Incoming = {
  id: string;
  project: string | null;
  t: string;
  adopted: boolean;
  minimumRevision?: number;
};
type Props = {
  visible?: boolean;
  incoming?: Incoming | null;
  ready?: (t: string) => void;
  refuse?: (t: string) => void;
  consume?: () => void;
  scope: NoteScope | null;
  choices: Map<string, string>;
};

export function CompanionNotes({ scope, choices, ...move }: Props) {
  const slot = usePanelCreateSlot();
  if (!scope)
    return <p role="status">現在の会話と所属を確認できません。ノートは取得していません。</p>;
  const scopeKey = JSON.stringify([scope.project, scope.conversation]);
  if (!slot)
    return (
      <PanelCreateHost scope={scope}>
        <CompanionNotes scope={scope} choices={choices} {...move} />
      </PanelCreateHost>
    );
  if (slot.scope !== scopeKey) return null;
  return (
    <BoundNotes
      slot={slot}
      key={scopeKey}
      scopeKey={scopeKey}
      scope={scope}
      {...move}
      choices={choices}
    />
  );
}

function BoundNotes({
  slot,
  scopeKey,
  scope,
  choices,
  visible = true,
  incoming,
  ready,
  refuse,
  consume,
}: Omit<Props, "scope"> & {
  scope: NoteScope;
  scopeKey: string;
  slot: NonNullable<ReturnType<typeof usePanelCreateSlot>>;
}) {
  const source = useNoteSource();
  const [seq, reload] = useState(0);
  const [updates] = useState(createDocumentListUpdates);
  const pendingDetailRevision = useRef(0);
  // Invalidation is immediate, even while the shared list reader coalesces notifications.
  // Only the already-mounted editor may use previous proof during a named refresh.
  const noticeEpoch = useRef(0);
  const [changedIds, setChangedIds] = useState<ReadonlySet<string> | null>(null);
  // Selection and transfer records prove intent, not a confirmed, mounted input.
  // Scope changes remount BoundNotes. No proof crosses scopes.
  const verifiedDisplay = useRef<EditorRecord | null>(null);
  const visiblePanel = useRef<HTMLDivElement>(null);
  const renderEpoch = noticeEpoch.current;
  const readOwner = useRef<string | undefined>(undefined);
  const { form, opened, refusals } = usePanelCreateState(slot);
  const [readState, settle] = useState<ListState & { refusals: number }>({
    seq: 0,
    reason: "reading",
    refusals,
  });
  // A denial observed by the other reader invalidates cached and in-flight
  // evidence immediately. Only a subsequently started read can restore it.
  const state: ListState =
    readState.refusals === refusals ? readState : { seq, reason: "forbidden" };
  const [wanted, want] = useState(() => choices.get(scopeKey));
  const [held, retain] = useState<EditorRecord | null>(null);
  const [heldTarget, retainTarget] = useState<EditorRecord | null>(null);
  const controls = useRef(new Map<string, PanelEditorControl>());
  const [, bumpControl] = useState(0);
  const registerPanelControl = useCallback((id: string, value: PanelEditorControl | null) => {
    const prior = controls.current.get(id);
    if (value) controls.current.set(id, value);
    else controls.current.delete(id);
    if (prior?.movable !== value?.movable) bumpControl((n) => n + 1);
  }, []);
  const [replaceBlocked, blockReplace] = useState(false);
  const [failedDetails, setFailedDetails] = useState<ReadonlySet<string>>(() => new Set());
  const markDetail = (id: string, failed: boolean) =>
    setFailedDetails((prior) => {
      if (prior.has(id) === failed) return prior;
      const next = new Set(prior);
      if (failed) next.add(id);
      else next.delete(id);
      return next;
    });
  const [floors, setFloors] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [drawer, draw] = useState<"closed" | "open" | "closing">("closed");
  const creating = form !== 0;
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [openNotice, setOpenNotice] = useState("");
  const focusCreated = useRef<string | null>(null);
  const [query, search] = useState("");
  const trigger = useRef<HTMLButtonElement>(null),
    dialog = useRef<HTMLDivElement>(null);
  const focusOnClose = useRef(false);
  const close = () => {
    focusOnClose.current = true;
    draw((s) => (s === "closed" ? s : "closing"));
  };
  useModalDialog({ open: visible && drawer !== "closed", containerRef: dialog, onClose: close });
  useEffect(() => {
    if (drawer !== "closing") return;
    const timer = window.setTimeout(() => {
      draw("closed");
      search("");
    }, 140);
    return () => window.clearTimeout(timer);
  }, [drawer]);
  useLayoutEffect(() => {
    if (!visible || drawer !== "closed" || !focusOnClose.current) return;
    focusOnClose.current = false;
    trigger.current?.focus();
  }, [drawer, visible]);

  useEffect(() => {
    const ctl = new AbortController();
    const detailRevision = pendingDetailRevision.current;
    const startedAt = noticeEpoch.current;
    const readRefusals = slot.read().refusals;
    void updates
      .read(() => listing(scope.project, false, ctl.signal))
      .then(
        (docs) => {
          if (ctl.signal.aborted) return;
          if (startedAt === noticeEpoch.current) setChangedIds(null);
          if (docs.some((d) => d.project_id !== scope.project)) {
            settle({ refusals: readRefusals, seq, reason: "unknown" });
            return;
          }
          if (new Set(docs.map((d) => d.id)).size !== docs.length) {
            settle({ refusals: readRefusals, seq, reason: "unknown" });
            return;
          }
          const rows = visibleNotes(
            docs.filter(
              (d) =>
                d.doc_kind === (scope.project === null ? "standalone" : "project_note") &&
                (d.doc_status === "draft" || d.doc_status === "canonical"),
            ),
            { archived: false, query: "" },
          ).map(
            ({ id, title, updated_at, is_favorite, is_pinned_context, doc_status, revision }) => ({
              id,
              title,
              updated_at,
              is_favorite,
              is_pinned_context,
              doc_status,
              revision,
            }),
          );
          settle({ refusals: readRefusals, seq, rows, detailRevision });
        },
        (error) => {
          if (!ctl.signal.aborted)
            settle({
              refusals: readRefusals,
              seq,
              reason:
                error instanceof Refusal && (error.status === 403 || error.status === 401)
                  ? "forbidden"
                  : "unknown",
            });
        },
      );
    return () => ctl.abort();
  }, [scope.project, seq, updates, slot]);

  const rows = !changedIds && state.seq === seq && "rows" in state ? state.rows : null;
  const requested = incoming && incoming.project === scope.project ? incoming : null;
  const detailRevision = "rows" in state ? state.detailRevision : 0;
  const cachedRows = "rows" in state ? state.rows : null;
  const activeId =
    wanted === ""
      ? undefined
      : wanted && (held?.id === wanted || cachedRows?.some((r) => r.id === wanted))
        ? wanted
        : (cachedRows?.[0]?.id ?? wanted);
  const baseRow = cachedRows?.find((r) => r.id === activeId);
  const record = (row: Summary): EditorRecord => ({
    id: row.id,
    floor: Math.max(
      row.revision,
      floors.get(row.id) ?? row.revision,
      held?.id === row.id ? held.floor : row.revision,
    ),
    detailRevision,
    generation: held?.id === row.id ? held.generation : undefined,
  });
  // If a previously confirmed selection disappears or a read fails, keep the
  // editor instance/draft but make its display and mutation gate false.
  const base = baseRow ? record(baseRow) : held?.id === activeId ? held : null;
  const nextRow = requested ? rows?.find((r) => r.id === requested.id) : undefined;
  const target = nextRow
    ? {
        ...record(nextRow),
        generation: requested?.t,
        floor: Math.max(
          record(nextRow).floor,
          requested?.minimumRevision ?? nextRow.revision,
          heldTarget?.id === nextRow.id && heldTarget.generation === requested?.t
            ? heldTarget.floor
            : nextRow.revision,
        ),
      }
    : requested && heldTarget?.id === requested.id && heldTarget.generation === requested.t
      ? heldTarget
      : null;
  const replaceable = () => !base || controls.current.get(base.id)?.canReplace() === true;
  const replacementAllowed = !creating && !opened && !createdId && replaceable();
  // Stage a different final editor alongside the existing one. Do not dispose
  // the latter before adoption. Same-ID target uses its existing instance.
  const staged = requested && !requested.adopted;
  const showTarget = !!requested && !!target && (requested.adopted || replacementAllowed);
  const selected = requested?.adopted && target ? target : base;
  const selectedId = selected?.id;

  useEffect(() => {
    if (!focusCreated.current) return;
    if (!visible || scope.locked || requested || drawer !== "closed") {
      focusCreated.current = null;
      return;
    }
    if (!selected || selected.id !== focusCreated.current || !rows) return;
    const panel = visiblePanel.current;
    if (!panel) return;
    const tryFocus = () => {
      if (
        focusCreated.current !== selected.id ||
        renderEpoch !== noticeEpoch.current ||
        !sameEditor(verifiedDisplay.current, selected) ||
        !panel.isConnected ||
        panel.hidden
      )
        return;
      const input = panel.querySelector<HTMLInputElement>(
        "input.s18-heading-title:not([disabled]):not([readonly])",
      );
      if (input) {
        focusCreated.current = null;
        input.focus();
      }
    };
    tryFocus();
    if (!focusCreated.current) return;
    const observer = new MutationObserver(tryFocus);
    observer.observe(panel, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["readonly", "disabled"],
    });
    return () => observer.disconnect();
  }, [selected, rows, visible, scope.locked, requested, drawer, renderEpoch]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: replaceable は呼び出し時点の現在値（ref と base）を読むプローブで、依存に入れると毎 render の再実行が createdId の一度きりの消費と競合するため、消費に必要な値だけを依存に固定する
  useLayoutEffect(() => {
    if (!createdId || createdId !== opened || !visible) return;
    if (
      scope.locked ||
      requested?.adopted ||
      (state.seq === seq && "reason" in state && state.reason === "forbidden")
    ) {
      if (!slot.takeOpen(createdId)) return;
      setCreatedId(null);
      setOpenNotice("保存済みです。表示できる状態を確認して一覧から開いてください。");
      return;
    }
    // A staged (not adopted) drop is refused by the transfer effect below.
    // Leave the durable ID alone, even if list confirmation arrives in this commit.
    if (requested) return;
    if (!rows || noticeEpoch.current !== renderEpoch || !slot.takeOpen(createdId)) return;
    setCreatedId(null);
    if (
      !rows.some((row) => row.id === createdId) ||
      failedDetails.has(createdId) ||
      !replaceable()
    ) {
      setOpenNotice("保存済みですが、所属または編集状態を確認できず、選択を変更していません。");
      return;
    }
    verifiedDisplay.current = null;
    focusCreated.current = createdId;
    choices.set(scopeKey, createdId);
    retain(null);
    want(createdId);
  }, [
    createdId,
    opened,
    slot,
    renderEpoch,
    rows,
    visible,
    scope.locked,
    requested,
    choices,
    scopeKey,
    state,
    seq,
    failedDetails,
    replacementAllowed,
  ]);
  useLayoutEffect(() => {
    if (!requested) {
      if (heldTarget) retainTarget(null);
      if (rows && !opened && !createdId && baseRow && wanted !== baseRow.id) {
        choices.set(scopeKey, baseRow.id);
        want(baseRow.id);
      }
      if (base)
        retain((old) =>
          old?.id === base.id &&
          old.floor === base.floor &&
          old.detailRevision === base.detailRevision &&
          old.generation === base.generation
            ? old
            : base,
        );
      return;
    }
    if (target)
      retainTarget((old) =>
        old?.id === target.id &&
        old.floor === target.floor &&
        old.detailRevision === target.detailRevision &&
        old.generation === target.generation
          ? old
          : target,
      );
    if (requested.adopted && target) {
      setFloors((prior) =>
        prior.get(target.id) === target.floor ? prior : new Map(prior).set(target.id, target.floor),
      );
      retain(target);
      choices.set(scopeKey, target.id);
      want(target.id);
      consume?.();
      return;
    }
    if (
      !requested.adopted &&
      (!visible ||
        scope.locked ||
        !replacementAllowed ||
        (rows && !nextRow) ||
        (state.seq === seq && "reason" in state && state.reason !== "reading"))
    )
      refuse?.(requested.t);
  }, [
    requested,
    choices,
    scopeKey,
    consume,
    rows,
    baseRow,
    base,
    target,
    wanted,
    state,
    seq,
    refuse,
    visible,
    scope.locked,
    replacementAllowed,
    nextRow,
    heldTarget,
    opened,
    createdId,
  ]);
  useLayoutEffect(() => {
    if (rows || (state.seq === seq && "reason" in state && state.reason !== "reading"))
      readOwner.current = selectedId;
  }, [rows, state, seq, selectedId]);
  useLayoutEffect(() => {
    if (
      !visible ||
      scope.locked ||
      requested ||
      !selected ||
      !sameEditor(verifiedDisplay.current, selected) ||
      !cachedRows?.some((r) => r.id === selected.id)
    )
      verifiedDisplay.current = null;
  });
  useEffect(() => {
    const changed = (event: Event) => {
      const id: unknown = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== "string") return;
      // An unrelated notice may preserve an input that already exists; it
      // cannot authorize first mount (or resurrect an input since withdrawn).
      if (
        id === "" ||
        id === verifiedDisplay.current?.id ||
        !visiblePanel.current?.querySelector("input.s18-heading-title")
      )
        verifiedDisplay.current = null;
      noticeEpoch.current++;
      setChangedIds((ids) => new Set(ids).add(id));
      if (id === readOwner.current) pendingDetailRevision.current++;
    };
    // A note title or icon can change even when it is not selected. Reuse the
    // central list's invalidation coalescer; only the matching detail is re-read.
    window.addEventListener("notes:document-updated", changed);
    const stop = updates.listen(window, () => reload((n) => n + 1));
    return () => {
      stop();
      window.removeEventListener("notes:document-updated", changed);
    };
  }, [updates]);

  const attrs = (id: string, fromDetail = false) =>
    source({
      id,
      project: scope.project,
      pane: "panel",
      valid: () =>
        visible &&
        !requested &&
        !scope.locked &&
        !opened &&
        !createdId &&
        !creating &&
        !failedDetails.has(id) &&
        replaceable() &&
        !!rows?.some((r) => r.id === id) &&
        (selectedId === id ? controls.current.get(id)?.canMove() === true : !fromDetail),
      permit: (fn) => fn(),
      release: () => {
        // createMove already checked valid immediately before commit.
        if (selectedId === id) {
          verifiedDisplay.current = null;
          choices.set(scopeKey, "");
          want("");
          retain(null);
        }
        if (drawer === "open") close();
      },
    });
  const safeRows = rows?.map((row) =>
    failedDetails.has(row.id)
      ? {
          ...row,
          title: "ノートの確認が必要です",
          is_favorite: 0 as const,
          is_pinned_context: 0 as const,
        }
      : row,
  );
  const reason = state.seq === seq && "reason" in state ? state.reason : "reading";
  const locked = !visible || scope.locked || !rows || !!requested;
  useLayoutEffect(() => {
    slot.access(locked, !visible, !!requested);
    if (reason === "forbidden") slot.revoke();
  }, [slot, locked, reason, visible, requested]);
  useLayoutEffect(() => {
    if (!opened || !visible) {
      if (createdId) setCreatedId(null);
      return;
    }
    if (createdId === opened || reason === "forbidden") return;
    // Only this read cycle belongs to this mount. The durable intent stays in
    // the membership slot until a settled decision or revocation.
    setCreatedId(opened);
    reload((n) => n + 1);
  }, [opened, visible, reason, createdId]);

  const feedback = rows
    ? rows.length === 0
      ? "この所属に通常ノートはありません"
      : null
    : reason === "reading"
      ? "ノート一覧を読み込み中…"
      : reason === "forbidden"
        ? "この所属のノートは閲覧できません"
        : "ノート一覧を確認できません";
  return (
    <section className="u21-notes" aria-label="ノート">
      <header className="u21-note-bar">
        <button
          type="button"
          ref={trigger}
          aria-expanded={drawer !== "closed"}
          aria-haspopup="dialog"
          aria-label="ノート一覧を開く"
          disabled={creating || !!opened || !!createdId}
          onClick={() => {
            focusCreated.current = null;
            draw("open");
          }}
        >
          <List size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        {rows && selected && <NoteGrip attrs={attrs(selected.id, true)} />}
        <span>ノート</span>
      </header>
      {feedback && <p role="status">{feedback}</p>}
      {openNotice && <p role="status">{openNotice}</p>}
      <div ref={slot.attach} style={{ display: "contents" }} />
      {!rows && reason !== "reading" && (
        <button type="button" onClick={() => reload((n) => n + 1)}>
          一覧を再確認
        </button>
      )}
      {replaceBlocked && (
        <p role="status">保存・入力の確認が済んでから別のノートを選んでください。</p>
      )}
      {[base && (!showTarget || base.id !== target?.id) ? base : null, showTarget ? target : null]
        .filter((item): item is EditorRecord => !!item)
        .map((item) => {
          const isTarget = showTarget && item.id === target?.id;
          const isStaged = !!(isTarget && staged);
          const display = !creating && selectedId === item.id && !isStaged;
          return (
            <div
              key={item.id}
              ref={display ? visiblePanel : undefined}
              hidden={!display}
              inert={!display}
            >
              <DocumentDetail
                key={item.id}
                id={item.id}
                surface="panel"
                chrome="panel"
                registerPanelControl={registerPanelControl}
                panelProof={{
                  ready: () => {
                    markDetail(item.id, false);
                    // Only a settled, already-visible base surface can earn this
                    // proof; late ready effects from before a notice cannot.
                    if (
                      display &&
                      visible &&
                      !scope.locked &&
                      !requested &&
                      rows?.some((r) => r.id === item.id) &&
                      renderEpoch === noticeEpoch.current
                    ) {
                      verifiedDisplay.current = item;
                      if (drawer === "closed" && focusCreated.current === item.id) {
                        const input = visiblePanel.current?.querySelector<HTMLInputElement>(
                          "input.s18-heading-title:not([disabled]):not([readonly])",
                        );
                        if (input) {
                          focusCreated.current = null;
                          input.focus();
                        }
                      }
                    }
                    if (isTarget && requested && !requested.adopted) {
                      if (
                        visible &&
                        !scope.locked &&
                        rows?.some((r) => r.id === item.id) &&
                        replaceable()
                      )
                        ready?.(requested.t);
                      else refuse?.(requested.t);
                    }
                  },
                  fail: () => {
                    if (verifiedDisplay.current?.id === item.id) verifiedDisplay.current = null;
                    markDetail(item.id, true);
                    if (isTarget && requested && !requested.adopted) refuse?.(requested.t);
                  },
                }}
                readScope={{
                  project: scope.project,
                  conversation: scope.conversation,
                  revision: item.detailRevision,
                  minimumRevision: item.floor,
                  displayAllowed:
                    !!rows?.some((r) => r.id === item.id) ||
                    (!!changedIds &&
                      !changedIds.has("") &&
                      !changedIds.has(item.id) &&
                      !requested &&
                      display &&
                      visible &&
                      !scope.locked &&
                      sameEditor(verifiedDisplay.current, item) &&
                      !!cachedRows?.some((r) => r.id === item.id)),
                  locked: scope.locked,
                  staged: isStaged,
                  generation: item.generation,
                }}
              />
            </div>
          );
        })}
      {drawer !== "closed" && (
        // biome-ignore lint/a11y/noStaticElementInteractions: 背景スクリム自体のクリックで閉じるのはモーダルの定型で、操作対象は内側の dialog とその閉じるボタン（キーボード経路は Escape／閉じるボタン）にあり、背景へ role を与えると支援技術へ誤って伝わるため
        <div
          role="presentation"
          className="u21-scrim"
          data-closing={drawer === "closing"}
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
        >
          <div
            ref={dialog}
            role="dialog"
            aria-modal="true"
            aria-label="ノート一覧"
            className="u21-drawer"
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              }
            }}
          >
            <button type="button" onClick={close}>
              閉じる
            </button>
            <label>
              タイトルを検索
              <input value={query} onChange={(e) => search(e.target.value)} />
            </label>
            {feedback && <p role="status">{feedback}</p>}
            {safeRows &&
              visibleNotes(safeRows, { archived: false, query }).map((row) => (
                <button
                  type="button"
                  className="u21-row"
                  {...attrs(row.id)}
                  key={row.id}
                  aria-pressed={row.id === selectedId}
                  onClick={() => {
                    if (requested || (selectedId !== row.id && !replaceable())) {
                      blockReplace(true);
                      return;
                    }
                    blockReplace(false);
                    choices.set(scopeKey, row.id);
                    want(row.id);
                    if (selectedId !== row.id) {
                      verifiedDisplay.current = null;
                      retain(null);
                    }
                    close();
                  }}
                >
                  <span className="u21-row-title">
                    <span>{row.title}</span>
                    {row.is_favorite === 1 && <Pin size={12} aria-label="ピン留め" />}
                    {row.is_pinned_context === 1 && <Sparkles size={12} aria-label="AI参照" />}
                  </span>
                  <small>更新者：不明 · {formatNoteDateTime(row.updated_at)}</small>
                </button>
              ))}
            {safeRows &&
              safeRows.length > 0 &&
              visibleNotes(safeRows, { archived: false, query }).length === 0 && (
                <p>条件に一致するノートはありません</p>
              )}
            {rows && !scope.locked && (
              <button
                type="button"
                onClick={() => {
                  if (!visible || requested || !rows || scope.locked || !replaceable()) {
                    blockReplace(true);
                    return;
                  }
                  blockReplace(false);
                  focusOnClose.current = false;
                  draw("closed");
                  search("");
                  setOpenNotice("");
                  slot.start();
                }}
              >
                ＋ 新規ノート
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
