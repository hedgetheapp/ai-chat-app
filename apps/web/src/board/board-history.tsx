import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { MemberIcon } from "../components/member/member-icon";
import { Button } from "../components/ui/button";
import { fetchBoardCards } from "./api";
import {
  type BoardState,
  beginRead,
  cutoff,
  distinct,
  rememberServer,
  rememberTitles,
} from "./store";
import type { Board, Card } from "./types";

export function BoardHistory({
  board,
  state,
  initial,
  back,
  render,
  remember,
}: {
  board: Board;
  state: BoardState;
  initial: string;
  back: () => void;
  render: (card: Card) => ReactNode;
  remember: Set<string>;
}) {
  const [selected, setSelected] = useState(initial);
  const options = new Map(board.columns.map((col) => [col.member_id, col.name]));
  for (const id of state.assignments) {
    const member = state.members.get(id);
    if (!options.has(id) && member) options.set(id, member.name);
  }
  const choices = Array.from(options.entries());
  const member = options.has(selected) ? selected : choices[0]?.[0];

  return (
    <section className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">完了履歴（直近7日より前）</h3>
        <Button size="sm" variant="outline" onClick={back}>
          ボードに戻る
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {choices.map(([id, name]) => (
          <Button
            key={id}
            size="sm"
            variant={member === id ? "default" : "outline"}
            aria-pressed={member === id}
            onClick={() => setSelected(id)}
          >
            <MemberIcon
              name={name}
              size="sm"
              iconPresetId={state.members.get(id)?.icon_preset_id ?? null}
            />
            {name}
          </Button>
        ))}
      </div>
      {member ? (
        <HistoryPages
          key={JSON.stringify([board.project.id, member])}
          member={member}
          project={board.project.id}
          boundary={cutoff(board, member)}
          render={render}
          remember={remember}
        />
      ) : (
        <p>表示できるメンバー列はありません</p>
      )}
    </section>
  );
}

function HistoryPages({
  project,
  member,
  boundary,
  render,
  remember,
}: {
  project: string;
  member: string;
  boundary: number;
  render: (card: Card) => ReactNode;
  remember: Set<string>;
}) {
  const [cards, setCards] = useState<Card[]>([]);
  const [accepted, setAccepted] = useState<number[]>([]);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(true);
  const request = useRef<AbortController | null>(null);
  const cursor = useRef<string | null>(null);
  const used = useRef(new Set<string>());
  // 更新中に7日境界が動いた分も落とさないよう、読み飛ばしたページも保持して再抽出。
  const edge = useRef(boundary);
  useEffect(() => {
    edge.current = boundary;
  }, [boundary]);

  const next = useCallback(async () => {
    if (request.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      for (;;) {
        const version = beginRead();
        const page = await fetchBoardCards(project, member, "completed", cursor.current, signal);
        if (signal.aborted) return;
        if (page.has_more && page.next_cursor && used.current.has(page.next_cursor)) {
          throw new Error("Repeated cursor");
        }
        if (page.next_cursor) used.current.add(page.next_cursor);
        cursor.current = page.next_cursor;
        rememberServer(remember, page.cards);
        rememberTitles(project, page.cards, version);
        setAccepted((prev) => [...prev, version]);
        setCards((prev) => distinct([...prev, ...page.cards]));
        setMore(page.has_more);
        if (!page.has_more || page.cards.some((c) => Date.parse(c.updated_at) < edge.current))
          break;
      }
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        request.current = null;
      }
    }
  }, [member, project, remember]);

  useEffect(() => {
    // Do not issue a request for a mount discarded in the same commit.
    let live = true;
    queueMicrotask(() => {
      if (live) void next();
    });
    return () => {
      live = false;
      request.current?.abort();
      request.current = null;
    };
  }, [next]);

  const older = cards.filter((card) => Date.parse(card.updated_at) < boundary);
  return (
    <div
      className="space-y-2"
      data-history-reads={accepted.join(",")}
      data-history-count={cards.length}
    >
      {older.map(render)}
      {busy && <p role="status">完了履歴を取得中</p>}
      {failed && <p role="alert">続きを取得できませんでした</p>}
      {!busy && !failed && !older.length && <p>完了履歴はありません</p>}
      {!busy && (more || failed) && (
        <Button size="sm" onClick={() => void next()}>
          {failed ? "再取得" : "続きを取得"}
        </Button>
      )}
    </div>
  );
}
