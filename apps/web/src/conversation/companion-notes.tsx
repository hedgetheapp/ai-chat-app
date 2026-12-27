import { Pin, Sparkles } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { DocumentDetail } from "../documents/document-detail-screen";
import {
  createDocumentListUpdates,
  type Doc,
  formatNoteDateTime,
  listing,
  visible as visibleNotes,
} from "../documents/documents-api";
import { NoteGrip, useNoteSource } from "../documents/note-move";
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
  onOpenCreateArea: () => void;
};

export function CompanionNotes({ scope, choices, onOpenCreateArea, ...move }: Props) {
  if (!scope)
    return <p role="status">現在の会話と所属を確認できません。ノートは取得していません。</p>;
  const scopeKey = JSON.stringify([scope.project, scope.conversation]);
  return (
    <BoundNotes
      key={scopeKey}
      scopeKey={scopeKey}
      scope={scope}
      {...move}
      choices={choices}
      onOpenCreateArea={onOpenCreateArea}
    />
  );
}

function BoundNotes({
  scopeKey,
  scope,
  choices,
  onOpenCreateArea,
  visible = true,
  incoming,
  ready,
  refuse,
  consume,
}: Omit<Props, "scope"> & { scope: NoteScope; scopeKey: string }) {
  const source = useNoteSource();
  const [seq, reload] = useState(0);
  const [updates] = useState(createDocumentListUpdates);
  const pendingDetailRevision = useRef(0);
  const readOwner = useRef<string | undefined>(undefined);
  const [state, settle] = useState<ListState>({ seq: 0, reason: "reading" });
  const [wanted, want] = useState(() => choices.get(scopeKey));
  const [floors, setFloors] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [drawer, draw] = useState<"closed" | "open" | "closing">("closed");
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
    void updates
      .read(() => listing(scope.project, false, ctl.signal))
      .then(
        (docs) => {
          if (ctl.signal.aborted) return;
          if (docs.some((d) => d.project_id !== scope.project)) {
            settle({ seq, reason: "unknown" });
            return;
          }
          if (new Set(docs.map((d) => d.id)).size !== docs.length) {
            settle({ seq, reason: "unknown" });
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
          settle({ seq, rows, detailRevision });
        },
        (error) => {
          if (!ctl.signal.aborted)
            settle({
              seq,
              reason:
                error instanceof Refusal && (error.status === 403 || error.status === 401)
                  ? "forbidden"
                  : "unknown",
            });
        },
      );
    return () => ctl.abort();
  }, [scope.project, seq, updates]);

  const rows = state.seq === seq && "rows" in state ? state.rows : null;
  const requested = incoming && incoming.project === scope.project ? incoming : null;
  // Preserve only the existing instance while list verification is pending; the
  // list and its stale detail are not visible and cannot give move proof then.
  const cachedRows = "rows" in state ? state.rows : null;
  const selected = requested
    ? rows?.find((r) => r.id === requested.id)
    : wanted === ""
      ? undefined
      : (cachedRows?.find((row) => row.id === wanted) ?? cachedRows?.[0]);
  const selectedId = selected?.id;
  const detailRevision = "rows" in state ? state.detailRevision : 0;
  const minimumRevision = selected
    ? Math.max(
        selected.revision,
        floors.get(selected.id) ?? selected.revision,
        requested?.minimumRevision ?? selected.revision,
      )
    : undefined;
  const detailStamp = JSON.stringify([detailRevision, selectedId, minimumRevision]);
  const [verifiedStamp, verifyStamp] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!requested) {
      // An update to an unselected row must not switch an already visible note.
      if (rows && selectedId && wanted !== selectedId) {
        choices.set(scopeKey, selectedId);
        want(selectedId);
      }
      return;
    }
    if (requested.adopted) {
      // Keep the revision floor as the incoming handle is consumed. Lowering it
      // would remount the verified final instance after release.
      if (minimumRevision !== undefined)
        setFloors((prior) =>
          prior.get(requested.id) === minimumRevision
            ? prior
            : new Map(prior).set(requested.id, minimumRevision),
        );
      choices.set(scopeKey, requested.id);
      want(requested.id);
      consume?.();
      return;
    }
    if (
      (rows && !selected) ||
      (state.seq === seq && "reason" in state && state.reason !== "reading")
    )
      refuse?.(requested.t);
  }, [
    requested,
    choices,
    scopeKey,
    consume,
    rows,
    selected,
    selectedId,
    wanted,
    state,
    seq,
    refuse,
    minimumRevision,
  ]);
  useLayoutEffect(() => {
    if (rows || (state.seq === seq && "reason" in state && state.reason !== "reading"))
      readOwner.current = selectedId;
  }, [rows, state, seq, selectedId]);
  useEffect(() => {
    const changed = (event: Event) => {
      const id: unknown = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id === "string" && id === readOwner.current) pendingDetailRevision.current++;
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
        !!rows?.some((r) => r.id === id) &&
        (!fromDetail || (selectedId === id && verifiedStamp === detailStamp)),
      permit: (fn) => fn(),
      release: () => {
        if (selectedId === id) {
          choices.set(scopeKey, "");
          want("");
        }
        if (drawer === "open") close();
      },
    });
  const reason = state.seq === seq && "reason" in state ? state.reason : "reading";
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
    <section className="u21-notes" aria-label="コンパニオンのノート">
      <header className="u21-note-bar">
        <button
          type="button"
          ref={trigger}
          aria-expanded={drawer !== "closed"}
          aria-haspopup="dialog"
          aria-label="ノート一覧を開く"
          onClick={() => draw("open")}
        >
          ≡
        </button>
        {rows && selected && <NoteGrip attrs={attrs(selected.id, true)} />}
        <span>{rows ? (selected?.title ?? "ノート") : "ノート"}</span>
      </header>
      {feedback && <p role="status">{feedback}</p>}
      {!rows && reason !== "reading" && (
        <button type="button" onClick={() => reload((n) => n + 1)}>
          一覧を再確認
        </button>
      )}
      {selected && (
        <DocumentDetail
          key={selected.id}
          id={selected.id}
          chrome="panel"
          panelProof={{
            ready: () => {
              verifyStamp(detailStamp);
              if (requested && !requested.adopted) {
                if (visible && !scope.locked && rows) ready?.(requested.t);
                else refuse?.(requested.t);
              }
            },
            fail: () => {
              verifyStamp(null);
              if (requested && !requested.adopted) refuse?.(requested.t);
            },
          }}
          readScope={{
            project: scope.project,
            revision: detailRevision,
            minimumRevision,
            displayAllowed: !!rows,
          }}
        />
      )}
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
            {rows &&
              visibleNotes(rows, { archived: false, query }).map((row) => (
                <button
                  type="button"
                  className="u21-row"
                  {...attrs(row.id)}
                  key={row.id}
                  aria-pressed={row.id === selected?.id}
                  onClick={() => {
                    choices.set(scopeKey, row.id);
                    want(row.id);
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
            {rows &&
              rows.length > 0 &&
              visibleNotes(rows, { archived: false, query }).length === 0 && (
                <p>条件に一致するノートはありません</p>
              )}
            {rows && !scope.locked && (
              <button
                type="button"
                onClick={() => {
                  close();
                  onOpenCreateArea();
                }}
              >
                ＋ 新規（既存のノート一覧で作成）
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
