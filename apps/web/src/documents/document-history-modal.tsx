import { History, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Refusal } from "../tasks/api";
import { type DiffPart, diffLines } from "./diff";
import {
  type Detail,
  detail,
  formatNoteDateTime,
  historyPage,
  type RevisionPage,
  type RevisionText,
  restoreRevision,
  revisionText,
} from "./documents-api";

export const conflictNotice = "他の更新があったため最新を読み込みました";
export function historyParts(before: string, after: string): DiffPart[] {
  const rows = diffLines(before, after);
  const result: DiffPart[] = [];
  for (let start = 0; start < rows.length; ) {
    const unchanged = rows[start]?.kind === "same";
    let end = start + 1;
    while (end < rows.length && (rows[end]?.kind === "same") === unchanged) end++;
    result.push({
      kind: unchanged && end - start > 5 ? "collapsed" : "lines",
      start,
      lines: rows.slice(start, end),
    });
    start = end;
  }
  return result;
}
export function historyPair(current: number, selected: number, previous?: number) {
  return selected === current
    ? { left: previous, right: current }
    : { left: selected, right: current };
}
const style = `
dialog.note-history {position:fixed;inset:0;margin:auto;width:min(860px,96vw);max-width:860px;padding:0;border:0;border-radius:16px;background:white;color:#202124;box-shadow:0 12px 50px #20334d40}
.note-history::backdrop{background:#17202c40}
.note-history header,.note-history footer{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;gap:8px;border-bottom:1px solid #dadce0}
.note-history h2,.note-history h3{margin:0;font-size:16px}
.note-history .nh-panes{display:grid;grid-template-columns:224px minmax(0,1fr);height:min(56vh,530px)}
.note-history .nh-list,.note-history .nh-reading{overflow:auto;min-height:0}
.note-history .nh-list{border-right:1px solid #dadce0}
.note-history .nh-row{display:block;width:100%;padding:10px 14px;text-align:left;border:0;border-bottom:1px solid #edf0f4;background:white}
.note-history .nh-row[aria-pressed=true]{background:#e8f0fe;box-shadow:inset 3px 0 #1a73e8}
.note-history .nh-row small{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.note-history .nh-avatar,.note-history .nh-current{background:#e8f0fe;color:#135db7;border-radius:99px;padding:1px 6px}
.note-history .nh-row small.nh-current{display:inline-flex}
.note-history .nh-reading{padding:14px;background:#fafbfc}
.note-history .nh-title-change del,.note-history .nh-title-change ins{padding:2px 6px}
.note-history .nh-title-change del{background:#fce8e6}
.note-history .nh-title-change ins{background:#e6f4ea}
.note-history .nh-segments button[aria-pressed=true]{color:#185abc;background:#e8f0fe}
.note-history pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;padding:2px 8px;font:13px/1.5 monospace}
.note-history footer{border-top:1px solid #dadce0;border-bottom:0}
.note-history .nh-restore{height:34px;padding:0 17px;border-radius:99px;background:#1a73e8;border:0;color:white;font-weight:600}
.note-history .nh-restore:disabled{background:#d8dce2;color:#555}
@media(max-width:640px){.note-history .nh-panes{grid-template-columns:minmax(95px,32%) minmax(0,1fr)}}
`;
function Delta({ before, after }: { before: string; after: string }) {
  const parts = useMemo(() => historyParts(before, after), [before, after]);
  return (
    <>
      {parts.map((part) => {
        const seen = new Map<string, number>();
        const lines = part.lines.map((line) => {
          const key = `${line.kind}:${line.text}`;
          const occurrence = (seen.get(key) ?? 0) + 1;
          seen.set(key, occurrence);
          return (
            <pre
              key={JSON.stringify([key, occurrence])}
              style={{
                background:
                  line.kind === "remove" ? "#fce8e6" : line.kind === "add" ? "#e6f4ea" : undefined,
              }}
            >
              {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "} {line.text}
            </pre>
          );
        });
        return part.kind === "collapsed" ? (
          <details key={part.start}>
            <summary>⋯ {part.lines.length} 行を省略</summary>
            {lines}
          </details>
        ) : (
          <div key={part.start}>{lines}</div>
        );
      })}
    </>
  );
}
type Pair = { selected: RevisionText; before?: RevisionText; current: RevisionText };
type Props = {
  id: string;
  readOnly: boolean;
  close: () => void;
  // Only the original, still-verified editor may adopt a read or mutation result.
  accept: (d: Detail) => boolean;
  canWrite: () => boolean;
  restored: () => void;
};
export function DocumentHistoryModal({ id, readOnly, close, accept, canWrite, restored }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<RevisionPage | null>(null);
  const [selected, select] = useState(0);
  const [pair, setPair] = useState<Pair | null>(null);
  const [full, setFull] = useState(false);
  const [epoch, reload] = useState(0);
  const generation = useRef(0);
  const [error, fail] = useState("");
  const [banner, notify] = useState("");
  const conflicted = useRef(false);
  const [busy, setBusy] = useState(false);
  const writeLock = useRef(false);
  const live = useRef(false);
  const observed = useRef<Detail | null>(null);
  const owner = useRef(accept);
  owner.current = accept;
  useEffect(() => {
    const d = dialog.current;
    live.current = true;
    d?.showModal();
    return () => {
      live.current = false;
      d?.close();
    };
  }, []);
  function restart() {
    setPage(null);
    setPair(null);
    select(0);
    fail("");
    notify("");
    reload(++generation.current);
  }
  useEffect(() => {
    const c = new AbortController();
    async function fetchHead() {
      const [first, doc] = await Promise.all([
        historyPage(id, undefined, c.signal),
        detail(id, c.signal),
      ]);
      let head = first;
      if (first.revisions.length === 1 && first.next_before_revision !== null) {
        const next = await historyPage(id, first.next_before_revision, c.signal);
        if (next.current_revision !== first.current_revision) throw Error();
        head = { ...next, revisions: [...first.revisions, ...next.revisions] };
      }
      if (c.signal.aborted || epoch !== generation.current) return;
      if (head.current_revision !== doc.revision || !owner.current(doc)) throw Error();
      observed.current = doc;
      setPage(head);
      select(head.current_revision);
      setFull(false);
    }
    void fetchHead().catch(() => {
      if (!c.signal.aborted) fail("履歴を取得できませんでした");
    });
    return () => c.abort();
  }, [id, epoch]);
  const current = page?.current_revision;
  const previous = page?.revisions[1]?.revision;
  useEffect(() => {
    if (!selected || !current) return;
    const c = new AbortController();
    const { left, right } = historyPair(current, selected, previous);
    void Promise.all([
      revisionText(id, right, c.signal),
      left ? revisionText(id, left, c.signal) : Promise.resolve(undefined),
    ]).then(
      ([head, prior]) => {
        if (c.signal.aborted) return;
        const doc = observed.current;
        if (
          !doc ||
          head.revision !== doc.revision ||
          head.title !== doc.title ||
          head.content_md !== doc.content_md
        ) {
          fail("現在版を確認できませんでした");
          return;
        }
        setPair({
          selected: selected === current || !prior ? head : prior,
          before: prior,
          current: head,
        });
        if (conflicted.current) {
          notify(conflictNotice);
          conflicted.current = false;
        }
      },
      () => {
        if (!c.signal.aborted) fail("版を取得できませんでした");
      },
    );
    return () => c.abort();
  }, [id, selected, current, previous]);
  async function more() {
    if (!page?.next_before_revision || error || writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    try {
      const next = await historyPage(id, page.next_before_revision);
      if (!live.current) return;
      if (next.current_revision !== page.current_revision) {
        restart();
        return;
      }
      setPage({ ...next, revisions: [...page.revisions, ...next.revisions] });
    } catch {
      if (live.current) fail("次の履歴を取得できませんでした");
    } finally {
      writeLock.current = false;
      if (live.current) setBusy(false);
    }
  }
  const ready =
    pair && pair.selected.revision === selected && pair.current.revision === current && !error
      ? pair
      : null;
  async function restore() {
    if (!ready || !page || readOnly || writeLock.current || !canWrite() || selected === current)
      return;
    if (
      !window.confirm(
        `v${selected} の内容で新しい版（v${page.current_revision + 1}）を作成して復元しますか？`,
      )
    )
      return;
    writeLock.current = true;
    setBusy(true);
    notify("");
    try {
      const saved = await restoreRevision(id, ready.selected, page.current_revision);
      if (!live.current) return;
      if (!owner.current(saved)) throw Error();
      restored();
    } catch (e) {
      if (!live.current) return;
      if (e instanceof Refusal && e.status === 409) {
        conflicted.current = true;
        restart();
      } else {
        setPair(null);
        fail("復元結果を確認できません。履歴を再取得してください");
      }
    } finally {
      writeLock.current = false;
      if (live.current) setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="note-history"
      aria-label="変更履歴"
      onCancel={(e) => {
        e.preventDefault();
        if (!writeLock.current) close();
      }}
    >
      <style>{style}</style>
      <header>
        <h2>
          <History size={16} aria-hidden="true" /> 変更履歴
        </h2>
        <span className="nh-segments">
          <button
            type="button"
            disabled={!ready?.before}
            aria-pressed={!!ready?.before && !full}
            onClick={() => setFull(false)}
          >
            差分
          </button>
          <button type="button" aria-pressed={full || !ready?.before} onClick={() => setFull(true)}>
            全文
          </button>
        </span>
        <button type="button" aria-label="閉じる" disabled={busy} onClick={close}>
          <X size={18} />
        </button>
      </header>
      {error && (
        <div role="alert">
          {error}{" "}
          <button type="button" disabled={busy} onClick={restart}>
            再取得
          </button>
        </div>
      )}
      {banner && <p role="status">{banner}</p>}
      <div className="nh-panes">
        <nav className="nh-list" aria-label="版一覧">
          {page?.revisions.map((row) => {
            const name =
              row.author.display_name || (row.author.type === "user" ? "ユーザー" : "AI メンバー");
            const date = formatNoteDateTime(row.created_at);
            return (
              <button
                className="nh-row"
                key={row.revision}
                type="button"
                disabled={busy || !!error}
                aria-label={`v${row.revision}`}
                aria-pressed={row.revision === selected}
                onClick={() => {
                  if (selected !== row.revision) {
                    setPair(null);
                    fail("");
                    select(row.revision);
                    setFull(false);
                  }
                }}
              >
                <strong>v{row.revision}</strong>{" "}
                {row.revision === current && <small className="nh-current">現在</small>}
                <small>
                  <span className="nh-avatar" aria-hidden="true">
                    {name.slice(0, 1)}
                  </span>
                  {name}
                </small>
                <small>
                  {date.includes("/") ? date.slice(5) : date}{" "}
                  <span style={{ color: "#137333" }}>+{row.added_lines}</span>{" "}
                  <span style={{ color: "#a50e0e" }}>-{row.removed_lines}</span>
                </small>
              </button>
            );
          })}
          {page?.next_before_revision && (
            <button type="button" disabled={busy || !!error} onClick={() => void more()}>
              さらに表示
            </button>
          )}
        </nav>
        <section className="nh-reading" aria-label="版の内容">
          {ready ? (
            <>
              <h3>{ready.selected.title}</h3>
              <small>{formatNoteDateTime(ready.selected.created_at)}</small>
              {!full && ready.before && ready.before.title !== ready.current.title && (
                <section aria-label="タイトルの差分">
                  <p className="nh-title-change">
                    <del>{ready.before.title}</del>
                    {" → "}
                    <ins>{ready.current.title}</ins>
                  </p>
                </section>
              )}
              {full || !ready.before ? (
                <pre>{ready.selected.content_md}</pre>
              ) : (
                <Delta
                  key={selected}
                  before={ready.before.content_md}
                  after={ready.current.content_md}
                />
              )}
            </>
          ) : (
            !error && <p role="status">読み込み中…</p>
          )}
        </section>
      </div>
      <footer>
        <span>
          {ready?.before && !full
            ? `v${ready.before.revision} → v${current}（現在）の差分`
            : ready && `v${selected} の全文`}
        </span>
        {selected !== current && ready && (
          <button
            type="button"
            className="nh-restore"
            disabled={busy || readOnly}
            onClick={() => void restore()}
          >
            v{selected} へ復元
          </button>
        )}
      </footer>
    </dialog>
  );
}
