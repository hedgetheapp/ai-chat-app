import { expRequiredForLevel, getJobStatusMeta } from "@ai-chat-app/shared";
import { Link } from "@tanstack/react-router";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { MemberIcon } from "../components/member/member-icon";
import { MemberStatusSummary } from "../components/member/member-status-summary";
import { ActualDuration, StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { useOutboxSnapshot } from "../frame/outbox-context";
import type { OutboxEntry } from "../lib/outbox/types";
import { BoardHistory } from "./board-history";
import { useGoToConversation } from "./landing";
import { useOpenJobDetail } from "./open-job-detail";
import { CompactClock, FetchFailure, Records, Status } from "./parts";
import {
  type BoardState,
  type BoardStore,
  badge,
  cardTime,
  mergeWaiting,
  type Operations,
  omitted,
  pending,
  selectedIndex,
} from "./store";
import { type Board, type Card, type Column, type Group, groups } from "./types";

const titles: Record<Group, string> = {
  awaiting_action: "あなたの承認待ち",
  failed: "失敗",
  working: "実行中 / バトン引き継ぎ",
  waiting: "待機中",
  completed: "完了（直近7日）",
};
const cardClass =
  "space-y-2 rounded-[var(--radius-card)] border border-border bg-background p-[var(--board-card-padding)] text-xs [overflow-wrap:anywhere]";

export function Commander({ value }: { value: Board["commander"] }) {
  if (!value) return null;
  const { commander_level: level, commander_exp: exp } = value;
  const left =
    level !== null && level > 0 && exp !== null ? expRequiredForLevel(level + 1) - exp : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
      <strong>指揮官 {value.display_name}</strong>
      {level !== null && <span>Lv {level}</span>}
      {exp !== null && <span>累計 EXP {exp}</span>}
      {left !== null && Number.isSafeInteger(left) && left >= 0 && (
        <span>次の Lv まで {left} EXP</span>
      )}
    </div>
  );
}

export function levelProgress(level: number | null, exp: number | null) {
  if (
    level === null ||
    exp === null ||
    level < 1 ||
    !Number.isSafeInteger(level) ||
    !Number.isSafeInteger(exp)
  )
    return null;
  const floor = expRequiredForLevel(level),
    next = expRequiredForLevel(level + 1);
  if (
    !Number.isSafeInteger(floor) ||
    !Number.isSafeInteger(next) ||
    next <= floor ||
    exp < floor ||
    exp >= next
  )
    return null;
  return { value: exp - floor, max: next - floor };
}
export function ColumnHead({ col, icon }: { col: Column; icon: string | null }) {
  const settings = col.effective_settings;
  const stats = col.growth;
  const bar = levelProgress(stats.rpg_level, stats.rpg_exp);
  return (
    <header className="space-y-2 border-b border-border pb-3 text-xs">
      <div className="flex items-center gap-[var(--member-icon-gap)]">
        <MemberIcon iconPresetId={icon} name={col.name} size="sm" />
        <h3 className="text-sm font-semibold">
          {col.name}
          {col.is_history_column && "（履歴）"}
        </h3>
      </div>
      {col.role_title && <p>役割：{col.role_title}</p>}
      {settings.model && <p>モデル：{settings.model}</p>}
      <p>
        Lv {stats.rpg_level ?? "未確認"} ・ 累計 {stats.rpg_exp ?? "未確認"} EXP
      </p>
      {bar ? (
        <progress
          aria-label="次のレベルまでのEXP進捗"
          className="block w-full accent-primary"
          style={{ height: "var(--board-exp-gauge-height)" }}
          value={bar.value}
          max={bar.max}
        />
      ) : (
        <p>EXP進捗：未確認</p>
      )}
      <details>
        <summary className="cursor-pointer">詳細 ▾</summary>
        {settings.effort && <p>推論レベル：{settings.effort}</p>}
        <MemberStatusSummary
          textSize="xs"
          level={stats.rpg_level}
          totalExp={stats.rpg_exp}
          frameTier={stats.rpg_frame_tier}
          totalActiveSec={stats.total_active_sec}
          completedTaskCount={stats.completed_tasks_count}
          createdDocumentCount={stats.created_docs_count}
        />
      </details>
    </header>
  );
}

// queued_local は送信箱の表示専用。サーバー JobStatus として POST しない。
export function localStatusLabel() {
  return getJobStatusMeta("queued_local").displayLabel;
}

function LocalCard({ entry }: { entry: OutboxEntry }) {
  return (
    <article className={cardClass} data-testid={`local-card-${entry.message_id}`}>
      <h5 className="font-semibold">
        {Array.from(entry.request.content_md).slice(0, 64).join("")}
      </h5>
      <StateBadge state="idle" label={localStatusLabel()} />
      <Link className="block underline" to="/outbox">
        送信箱を開く
      </Link>
    </article>
  );
}

// Only publicly visible board data. The raw provider session id is never rendered,
// shortened, copied or fetched merely for a board tile.
function BoardCard({
  card,
  state,
  operations,
  project,
}: {
  card: Card;
  state: BoardState;
  operations: Operations;
  project: string;
}) {
  const open = useOpenJobDetail();
  const go = useGoToConversation();
  const job = card.card_type === "job";
  const taskConv = card.linked_conversation_id ?? card.conversation_id;
  const working =
    card.status === "running" || card.status === "handoff" || card.status === "in_progress";
  const held = state.error || state.pages.has(JSON.stringify([card.member_id, card.group]));
  const tone =
    card.status === "waiting_approval"
      ? "var(--color-state-awaiting-background)"
      : working
        ? "var(--color-state-working-background)"
        : undefined;
  return (
    <article
      data-card={card.card_key}
      data-tone={card.status === "waiting_approval" ? "awaiting" : working ? "working" : "other"}
      data-testid={`board-card-${card.card_key}`}
      className={`${cardClass} relative`}
      style={{ backgroundColor: tone }}
    >
      <h5 className="text-sm font-semibold">
        {job ? (
          <button
            type="button"
            className="text-left after:absolute after:inset-0 focus-visible:outline"
            aria-label={`ジョブ詳細：${card.title}`}
            onClick={(event) => open(card.card_key, card.title, event.currentTarget)}
          >
            {card.title}
          </button>
        ) : (
          <Link to="/tasks" className="underline">
            {card.title}
          </Link>
        )}
      </h5>
      <Status item={card} operations={operations} compact />
      <div className="flex flex-wrap gap-2">
        <span>
          更新 <StandardDateTime value={card.updated_at} />
        </span>
        {working && card.elapsed_sec !== null ? (
          <span>
            経過{" "}
            <CompactClock
              base={card.elapsed_sec}
              received={cardTime(card, state.received)}
              ticking={!held && !!card.started_at && !card.ended_at}
            />
          </span>
        ) : card.actual_sec !== null ? (
          <span>
            実績 <ActualDuration seconds={card.actual_sec} />
          </span>
        ) : null}
      </div>
      {!job && (
        <>
          {taskConv && (
            <button
              type="button"
              className="underline"
              onClick={() => go({ projectId: project, conversationId: taskConv, messageId: null })}
            >
              会話を開く
            </button>
          )}
          <Records tasks={card.linked_tasks} notes={card.related_notes} />
        </>
      )}
    </article>
  );
}

/** The server's omission/count/cursor is group-wide; it does not identify the missing statuses. */
function hasUnseen(bucket: Column["groups"][Group]) {
  return bucket.omitted_count > 0 || bucket.has_more || bucket.total_count > bucket.cards.length;
}

function MemberChips({
  columns,
  selected,
  choose,
  fresh,
  state,
}: {
  columns: Column[];
  selected: string;
  choose: (index: number) => void;
  fresh: boolean;
  state: BoardState;
}) {
  return (
    <nav aria-label="表示するメンバー" className="flex shrink-0 gap-2 overflow-x-auto px-2">
      {columns.map((col, index) => {
        const approvals = col.groups.awaiting_action;
        const count = approvals.cards.filter((row) => row.status === "waiting_approval").length;
        const incomplete = hasUnseen(approvals);
        const running = col.groups.working.cards.find(
          (row) => row.status === "running" || row.status === "handoff",
        );
        return (
          <button
            type="button"
            key={col.member_id}
            aria-pressed={selected === col.member_id}
            className="min-h-[44px] shrink-0 rounded-full border px-3 text-xs aria-pressed:border-primary"
            onClick={() => choose(index)}
          >
            {col.name}
            {col.is_history_column && "（履歴）"}
            {fresh && count > 0 && (
              <span>
                {" "}
                承認{count}
                {incomplete ? "件以上" : "件"}
              </span>
            )}
            {fresh && col.action_required_count > 0 && count === 0 && (
              <span> 要対応{col.action_required_count}件</span>
            )}
            {running && (
              <span>
                {" "}
                実行中{" "}
                {running.elapsed_sec !== null ? (
                  <CompactClock
                    base={running.elapsed_sec}
                    received={cardTime(running, state.received)}
                    ticking={
                      !state.error &&
                      !!running.started_at &&
                      !running.ended_at &&
                      !state.pages.has(JSON.stringify([col.member_id, "working"]))
                    }
                  />
                ) : (
                  "経過未確認"
                )}
              </span>
            )}
            {!fresh && <span> 状態未確認</span>}
          </button>
        );
      })}
    </nav>
  );
}

function MemberColumn({
  col,
  store,
  state,
  local,
  history,
  narrow,
  render,
  shown,
}: {
  col: Column;
  store: BoardStore;
  state: BoardState;
  local: OutboxEntry[];
  history: () => void;
  narrow: boolean;
  render: (card: Card) => ReactNode;
  shown: boolean;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const id = col.member_id;
  const anchor = useRef<{ key: string; offset: number } | null>(null);
  const tops = store.position.tops;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !shown || !node.clientHeight) return;
    const saved = anchor.current;
    const row =
      saved &&
      Array.from(node.querySelectorAll<HTMLElement>("[data-card]")).find(
        (item) => item.dataset.card === saved.key,
      );
    node.scrollTop =
      row && saved
        ? node.scrollTop +
          row.getBoundingClientRect().top -
          node.getBoundingClientRect().top -
          saved.offset
        : (tops.get(col.member_id) ?? 0);
  }, [shown, tops, col]);
  const hasCards = groups.some((key) => col.groups[key].cards.length) || !!local.length;
  const groupRows = (key: Group) => {
    const group = col.groups[key];
    const rows = key === "waiting" ? mergeWaiting(group.cards, local) : group.cards;
    const remaining = omitted(col, key);
    const phase = store.pageState(id, key);
    if (!rows.length && !phase && !remaining && (key === "failed" || key === "waiting"))
      return null;
    const renderRows = (items: readonly (Card | OutboxEntry)[]) => (
      <div className="space-y-[var(--board-card-gap)]">
        {items.map((item) =>
          "card_key" in item ? (
            render(item)
          ) : (
            <LocalCard key={`local:${item.message_id}`} entry={item} />
          ),
        )}
      </div>
    );
    // Both directions are projections of the same group snapshot. Do not allocate
    // omitted cards by status or split its fetch cursor and failure state.
    const approvalRows =
      key === "awaiting_action"
        ? group.cards.filter((card) => card.status === "waiting_approval")
        : [];
    const otherActionRows =
      key === "awaiting_action"
        ? group.cards.filter((card) => card.status !== "waiting_approval")
        : [];
    const countNote = (n: number) =>
      `表示 ${n} 件${remaining > 0 || hasUnseen(group) ? "（省略分は状態未確認）" : ""}`;
    return (
      <section key={key} data-group={key} className="space-y-[var(--board-group-heading-gap)]">
        {key === "awaiting_action" ? (
          <>
            <section
              aria-label="あなたの承認待ち"
              className="space-y-[var(--board-group-heading-gap)]"
            >
              <h4 className="text-xs font-semibold">
                {titles[key]}　{countNote(approvalRows.length)}
              </h4>
              {renderRows(approvalRows)}
            </section>
            <section
              aria-label="その他の要対応（承認以外）"
              className="space-y-[var(--board-group-heading-gap)]"
            >
              <h4 className="text-xs font-semibold">
                その他の要対応（承認以外）　{countNote(otherActionRows.length)}
              </h4>
              {renderRows(otherActionRows)}
            </section>
          </>
        ) : (
          <>
            <h4 className="text-xs font-semibold">
              {titles[key]}　表示 {group.cards.length} 件・省略 {remaining} 件
            </h4>
            {renderRows(rows)}
          </>
        )}
        {(phase === "failed" || phase === "retry") && (
          <p role="alert">続きを取得できませんでした。前回の表示を保持しています。</p>
        )}
        {(remaining > 0 || phase) && (
          <Button
            variant="outline"
            size="sm"
            disabled={phase === "busy" || state.loading}
            onClick={() => void store.more(id, key)}
          >
            {phase === "busy" ? "取得中…" : phase ? "続きを再取得" : "続きを取得"}
          </Button>
        )}
      </section>
    );
  };
  return (
    <section
      ref={ref}
      aria-label={col.name}
      data-member-column={id}
      onScroll={(event) => {
        const node = event.currentTarget;
        if (!node.clientHeight) return;
        tops.set(id, node.scrollTop);
        const y = node.getBoundingClientRect().top;
        const row = Array.from(node.querySelectorAll<HTMLElement>("[data-card]")).find(
          (item) => item.getBoundingClientRect().bottom > y,
        );
        anchor.current =
          row?.dataset.card && node.scrollTop > 0
            ? { key: row.dataset.card, offset: row.getBoundingClientRect().top - y }
            : null;
      }}
      style={narrow ? { width: "100%" } : { flex: "1 0 var(--board-column-width)" }}
      className="h-full min-w-0 shrink-0 space-y-[var(--board-group-gap)] overflow-y-auto overscroll-contain p-1 [overflow-wrap:anywhere]"
    >
      <ColumnHead col={col} icon={state.members.get(id)?.icon_preset_id ?? null} />
      {!hasCards && !state.missingDirectory && (
        <p className="text-sm">表示できるカードはありません</p>
      )}
      {(["awaiting_action", "working", "completed"] as const).map(groupRows)}
      {(col.groups.failed.cards.length > 0 ||
        col.groups.waiting.cards.length > 0 ||
        local.length > 0 ||
        store.pageState(id, "failed") ||
        store.pageState(id, "waiting") ||
        omitted(col, "failed") > 0 ||
        omitted(col, "waiting") > 0) && (
        <section aria-label="その他の状態（既存の分類）" className="space-y-2">
          {groupRows("failed")}
          {groupRows("waiting")}
        </section>
      )}
      {col.groups.completed.older_count > 0 && (
        <Button variant="outline" size="sm" onClick={history}>
          完了履歴を開く
        </Button>
      )}
    </section>
  );
}

function widthQuery() {
  return window.matchMedia?.("(min-width: 960px)");
}

function watchWidth(listener: () => void) {
  const query = widthQuery();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}

export function BoardView({
  store,
  visible,
  taskLandingHash,
}: {
  store: BoardStore;
  visible: boolean;
  taskLandingHash?: string;
}) {
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const { entries } = useOutboxSnapshot();
  const [history, setHistory] = useState<string | null>(null);
  const [, redraw] = useState(0);
  const narrow = useSyncExternalStore(
    watchWidth,
    () => !(widthQuery()?.matches ?? true),
    () => false,
  );
  const rail = useRef<HTMLDivElement | null>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const previousVisible = useRef(visible);
  const pos = store.position;
  const data = state.data;
  const previousEntries = useRef(entries);
  const lastLanding = useRef("");
  const [landingUnavailable, setLandingUnavailable] = useState(false);
  useEffect(() => {
    if (!visible || !data || !taskLandingHash || taskLandingHash === lastLanding.current) return;
    const match = /^#?linked-task:([^:]+):([^:]+)$/.exec(taskLandingHash);
    if (!match?.[1] || !match[2]) return;
    let member: string, id: string;
    try {
      member = decodeURIComponent(match[1]);
      id = decodeURIComponent(match[2]);
    } catch {
      return;
    }
    const index = data.columns.findIndex((col) => col.member_id === member);
    const column = data.columns[index];
    if (!column) {
      setLandingUnavailable(true);
      return;
    }
    const memberChanged = pos.id !== member;
    pos.index = index;
    pos.id = member;
    setHistory(null);
    const available = groups.some((key) =>
      column.groups[key].cards.some((card) => card.card_type === "task" && card.card_key === id),
    );
    setLandingUnavailable(!available);
    if (!available) {
      if (memberChanged) redraw((x) => x + 1);
      return;
    }
    lastLanding.current = taskLandingHash;
    redraw((x) => x + 1);
    const handle = requestAnimationFrame(() => {
      const element = Array.from(
        rail.current?.querySelectorAll<HTMLElement>("[data-card]") ?? [],
      ).find(
        (n) =>
          n.dataset.card === id &&
          n.closest<HTMLElement>("[data-member-column]")?.dataset.memberColumn === member,
      );
      if (element) {
        element.tabIndex = -1;
        element.scrollIntoView({ block: "nearest", inline: "nearest" });
        element.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(handle);
  }, [data, pos, taskLandingHash, visible]);

  useEffect(() => {
    if (entries === previousEntries.current) return;
    const before = previousEntries.current;
    previousEntries.current = entries;
    if (
      entries.some((e) => !state.conversations.has(e.conversation_id)) &&
      entries.some((e) => !before.some((b) => b.message_id === e.message_id))
    ) {
      void store.loadDirectory();
    }
    if (
      before.some(
        (old) =>
          old.state !== "acked" &&
          !entries.some((e) => e.message_id === old.message_id && e.state !== "acked"),
      )
    ) {
      void store.refresh();
    }
  }, [entries, store, state.conversations]);

  useEffect(() => {
    if (!previousVisible.current && visible) {
      void store.refresh();
      void store.loadDirectory();
    }
    previousVisible.current = visible;
  }, [visible, store]);

  const shown = visible && history === null;
  useLayoutEffect(() => {
    if (shown && data && !narrow && rail.current) rail.current.scrollLeft = pos.left;
  }, [shown, data, narrow, pos]);

  if (!data) {
    return (
      <div data-testid="s14-board" className="h-full p-4 text-sm">
        {state.error ? (
          <div role="alert">
            ボードを取得できませんでした
            <Button size="sm" onClick={() => void store.refresh()}>
              再取得
            </Button>
          </div>
        ) : (
          "ボードを取得中"
        )}
      </div>
    );
  }

  const columns = data.columns;
  const index = selectedIndex(columns, pos.id, pos.index);
  const selected = columns[index];
  const move = (step: number) => {
    const next = columns[index + step];
    if (!next) return;
    pos.index = index + step;
    pos.id = next.member_id;
    redraw((old) => old + 1);
  };
  const locals = new Map(
    columns.map((col) => [
      col.member_id,
      pending(entries, store.project, state.conversations, col.member_id, pos.seen),
    ]),
  );
  const empty =
    !state.missingDirectory &&
    columns.length > 0 &&
    !columns.some(
      (col) =>
        locals.get(col.member_id)?.length || groups.some((key) => col.groups[key].cards.length),
    );
  const render = (card: Card) => (
    <BoardCard
      key={card.card_key}
      operations={store.operations}
      project={store.project}
      card={card}
      state={state}
    />
  );
  const topHistory = (
    <Button
      data-testid="history-top"
      size="sm"
      variant="outline"
      onClick={() => setHistory(columns[0]?.member_id ?? "")}
    >
      完了履歴を開く
    </Button>
  );
  return (
    <section
      data-testid="s14-board"
      className="flex h-full min-h-0 flex-col gap-2 rounded-[var(--radius-lg)] border border-border bg-surface py-3 text-sm"
    >
      {state.error && <FetchFailure received={state.received} retry={store.refresh} />}
      {taskLandingHash?.includes("linked-task:") && landingUnavailable && (
        <p role="status">
          対象タスクは表示範囲にありません。該当メンバーの一覧の続きを取得してください。
        </p>
      )}
      {state.missingDirectory && (
        <div
          role={Object.values(state.freshness).some((source) => source.failed) ? "alert" : "status"}
          className="text-xs"
        >
          {(["conversations", "members", "assignments"] as const).map((source) => {
            const info = state.freshness[source];
            const name = { conversations: "会話一覧", members: "メンバー", assignments: "配属" }[
              source
            ];
            return info.failed ? (
              <p key={source}>
                {name}を取得できませんでした。
                {info.at === null
                  ? "未取得"
                  : `前回の情報（${new Date(info.at).toLocaleString()}）を表示中`}
              </p>
            ) : info.at === null ? (
              <p key={source}>{name}を取得中</p>
            ) : null;
          })}
          <Button size="sm" variant="ghost" onClick={() => void store.loadDirectory()}>
            再取得
          </Button>
        </div>
      )}
      {history !== null && (
        <BoardHistory
          board={data}
          state={state}
          initial={history}
          back={() => setHistory(null)}
          render={render}
          remember={pos.seen}
        />
      )}
      <div className={history === null ? "flex min-h-0 flex-1 flex-col gap-2" : "hidden"}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4">{topHistory}</div>
        {!columns.length && <p className="px-4">表示できるメンバー列はありません</p>}
        {empty && (
          <div data-testid="board-empty" className="space-y-2 px-4">
            <p>このプロジェクトに表示できるカードはありません</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setHistory(columns[0]?.member_id ?? "")}
            >
              完了履歴を開く
            </Button>
          </div>
        )}
        {narrow && selected && (
          <MemberChips
            columns={columns}
            selected={selected.member_id}
            fresh={!state.error && badge(state) !== undefined}
            state={state}
            choose={(target) => move(target - index)}
          />
        )}
        <div
          ref={rail}
          className="flex min-h-0 min-w-0 flex-1 gap-[var(--board-column-gap)] overflow-x-auto px-4"
          style={{ touchAction: narrow ? "pan-y pinch-zoom" : undefined }}
          onScroll={(e) => {
            if (shown && !narrow && e.currentTarget.clientWidth)
              pos.left = e.currentTarget.scrollLeft;
          }}
          onTouchStart={(e) => {
            const point = e.touches[0];
            touch.current =
              point &&
              e.touches.length === 1 &&
              point.clientX > 20 &&
              point.clientX < window.innerWidth - 20
                ? { x: point.clientX, y: point.clientY }
                : null;
          }}
          onTouchCancel={() => {
            touch.current = null;
          }}
          onTouchEnd={(e) => {
            const begin = touch.current;
            touch.current = null;
            const end = e.changedTouches[0];
            if (!narrow || !begin || !end) return;
            const dx = end.clientX - begin.x;
            if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(end.clientY - begin.y) * 1.5) {
              move(dx < 0 ? 1 : -1);
            }
          }}
        >
          {columns.map(
            (col) =>
              (!narrow || col === selected) && (
                <MemberColumn
                  key={col.member_id}
                  col={col}
                  store={store}
                  state={state}
                  local={locals.get(col.member_id) ?? []}
                  history={() => setHistory(col.member_id)}
                  narrow={narrow}
                  render={render}
                  shown={shown}
                />
              ),
          )}
        </div>
      </div>
    </section>
  );
}
