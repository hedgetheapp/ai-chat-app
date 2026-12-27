import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { DocumentDetail } from "../documents/document-detail-screen";
import { type Doc, formatNoteDateTime, listing } from "../documents/documents-api";
import { NoteGrip, useNoteSource } from "../documents/note-move";
import { Refusal } from "../tasks/api";
import type { NoteScope } from "./thread-workspace";
import "./companion-notes.css";

type Summary = Pick<Doc, "id" | "title" | "updated_at">;
type ListState =
  | { seq: number; rows: readonly Summary[] }
  | { seq: number; reason: "reading" | "unknown" | "forbidden" };
type Incoming = { id: string; project: string | null; t: string; adopted: boolean };
type Props = {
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
  incoming,
  ready,
  refuse,
  consume,
}: Omit<Props, "scope"> & { scope: NoteScope; scopeKey: string }) {
  const source = useNoteSource();
  const [seq, reload] = useState(0);
  const [state, settle] = useState<ListState>({ seq: 0, reason: "reading" });
  const [wanted, want] = useState(() => choices.get(scopeKey));
  const [drawer, draw] = useState<"closed" | "open" | "closing">("closed");
  const [query, search] = useState("");
  const trigger = useRef<HTMLButtonElement>(null),
    dialog = useRef<HTMLDivElement>(null);
  const focusOnClose = useRef(false);
  const close = () => {
    focusOnClose.current = true;
    draw((s) => (s === "closed" ? s : "closing"));
  };
  useModalDialog({ open: drawer !== "closed", containerRef: dialog, onClose: close });
  useEffect(() => {
    if (drawer !== "closing") return;
    const timer = window.setTimeout(() => {
      draw("closed");
      search("");
    }, 140);
    return () => window.clearTimeout(timer);
  }, [drawer]);
  useLayoutEffect(() => {
    if (drawer !== "closed" || !focusOnClose.current) return;
    focusOnClose.current = false;
    trigger.current?.focus();
  }, [drawer]);

  useEffect(() => {
    const ctl = new AbortController();
    void listing(scope.project, false, ctl.signal).then(
      (docs) => {
        if (ctl.signal.aborted) return;
        if (docs.some((d) => d.project_id !== scope.project)) {
          settle({ seq, reason: "unknown" });
          return;
        }
        const rows = docs
          .filter(
            (d) =>
              d.doc_kind === (scope.project === null ? "standalone" : "project_note") &&
              (d.doc_status === "draft" || d.doc_status === "canonical"),
          )
          .map(({ id, title, updated_at }) => ({ id, title, updated_at }))
          .sort((a, b) => {
            const aa = Date.parse(a.updated_at),
              bb = Date.parse(b.updated_at);
            return (
              (Number.isFinite(bb) ? bb : -Infinity) - (Number.isFinite(aa) ? aa : -Infinity) ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
            );
          });
        settle({ seq, rows });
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
  }, [scope.project, seq]);

  const rows = state.seq === seq && "rows" in state ? state.rows : null;
  const requested = incoming && incoming.project === scope.project ? incoming : null;
  const selected = requested
    ? rows?.find((r) => r.id === requested.id)
    : wanted === ""
      ? undefined
      : (rows?.find((row) => row.id === wanted) ?? rows?.[0]);
  useLayoutEffect(() => {
    if (!requested) return;
    if (requested.adopted) {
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
  }, [requested, choices, scopeKey, consume, rows, selected, state, seq, refuse]);
  const selectedId = selected?.id;
  const detailStamp = JSON.stringify([seq, selectedId]);
  const [verifiedStamp, verifyStamp] = useState<string | null>(null);
  // Keep listening to the last in-flight ID while refreshing; never use an event as read or save proof.
  const readOwner = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (rows || (state.seq === seq && "reason" in state && state.reason !== "reading"))
      readOwner.current = selectedId;
  }, [rows, state, seq, selectedId]);
  useEffect(() => {
    const changed = (event: Event) => {
      const id: unknown = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id === "string" && id === readOwner.current) reload((n) => n + 1);
    };
    window.addEventListener("notes:document-updated", changed);
    return () => window.removeEventListener("notes:document-updated", changed);
  }, []);

  const attrs = (id: string, fromDetail = false) =>
    source({
      id,
      project: scope.project,
      pane: "panel",
      valid: () =>
        !requested &&
        !scope.locked &&
        !!rows?.some((r) => r.id === id) &&
        (!fromDetail || (selectedId === id && verifiedStamp === detailStamp)),
      permit: (fn) => fn(),
      release: () => {
        choices.set(scopeKey, "");
        want("");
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
        {selected && <NoteGrip attrs={attrs(selected.id, true)} />}
        <span>{selected?.title ?? "ノート"}</span>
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
              if (requested && !requested.adopted) ready?.(requested.t);
            },
            fail: () => {
              verifyStamp(null);
              if (requested && !requested.adopted) refuse?.(requested.t);
            },
          }}
          readScope={{ project: scope.project, revision: seq }}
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
            {rows
              ?.filter((row) =>
                row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
              )
              .map((row) => (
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
                  <span>{row.title}</span>
                  <small>更新者：不明 · {formatNoteDateTime(row.updated_at)}</small>
                </button>
              ))}
            {rows &&
              rows.length > 0 &&
              !rows.some((row) =>
                row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
              ) && <p>条件に一致するノートはありません</p>}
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
