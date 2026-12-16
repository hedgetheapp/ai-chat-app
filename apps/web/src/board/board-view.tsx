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
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { useOutboxSnapshot } from "../frame/outbox-context";
import type { OutboxEntry } from "../lib/outbox/types";
import { fetchJobDetail } from "./api";
import { BoardHistory } from "./board-history";
import { useGoToConversation } from "./landing";
import { useOpenJobDetail } from "./open-job-detail";
import {
  actionLabel,
  BatonView,
  CancelControl,
  FetchFailure,
  Records,
  Settings,
  Status,
  Times,
} from "./parts";
import {
  type BoardState,
  type BoardStore,
  badge,
  cardTime,
  mergeWaiting,
  omitted,
  pending,
  selectedIndex,
} from "./store";
import { type Board, type Card, type Column, type Detail, type Group, groups } from "./types";

const titles: Record<Group, string> = {
  awaiting_action: "要対応（入力・承認待ち）",
  failed: "失敗",
  working: "作業中",
  waiting: "待機中",
  completed: "完了（直近7日）",
};
const cardClass =
  "space-y-2 rounded-[var(--radius-md)] border border-border bg-background p-[var(--board-card-padding)] text-xs [overflow-wrap:anywhere]";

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

export function ColumnHead({ col, icon }: { col: Column; icon: string | null }) {
  const settings = col.effective_settings;
  const stats = col.growth;
  return (
    <header className="space-y-2 border-b border-border pb-3 text-xs">
      <div className="flex items-center gap-[var(--member-icon-gap)]">
        <MemberIcon iconPresetId={icon} name={col.name} size="sm" />
        <h3 className="text-sm font-semibold">
          {col.name}
          {col.is_history_column && "（履歴）"}
        </h3>
      </div>
      {settings.model && <p>モデル：{settings.model}</p>}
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
    </header>
  );
}

// queued_local は送信箱の表示専用。サーバー JobStatus として POST しない。
export function localStatusLabel() {
  const fallback = "送信待ち（送信箱）";
  try {
    const meta: unknown = Reflect.apply(getJobStatusMeta, undefined, ["queued_local"]);
    if (
      meta &&
      typeof meta === "object" &&
      "displayLabel" in meta &&
      meta.displayLabel === fallback
    ) {
      return meta.displayLabel;
    }
  } catch {
    // shared の版がサーバー状態のみを受け付ける場合は判断5の表記。
  }
  return fallback;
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

function SessionSummary({ card, project }: { card: Card; project: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState(false);
  const [loaded, setLoaded] = useState<{ card: Card; detail: Detail | null }>();
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setShown(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => setShown(!!entry?.isIntersecting));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!shown || !card.execution_session?.has_session) return;
    const owner = new AbortController();
    const done = (detail: Detail | null) => {
      if (!owner.signal.aborted) setLoaded({ card, detail });
    };
    void fetchJobDetail(card.card_key, owner.signal).then(
      (detail) => {
        const same =
          detail.job.project_id === project &&
          detail.execution_session?.id === card.execution_session?.id &&
          detail.execution_session?.provider_session_id ===
            card.execution_session?.provider_session_id;
        done(same ? detail : null);
      },
      () => done(null),
    );
    return () => owner.abort();
  }, [card, project, shown]);
  const detail = loaded?.card === card ? loaded.detail : undefined;
  const session = detail?.execution_session;
  return (
    <div ref={ref}>
      {session?.session_state_label ? (
        <p>セッション状態：{session.session_state_label}</p>
      ) : detail === undefined ? (
        <p>セッション状態を取得中</p>
      ) : (
        <p>セッション状態を取得できませんでした</p>
      )}
      {session?.session_state_reason && <p>{session.session_state_reason}</p>}
      {detail && (
        <Settings
          item={{
            accepted_settings: detail.job.accepted_settings,
            execution_session: detail.execution_session,
          }}
        />
      )}
    </div>
  );
}

function BoardCard({ card, state, project }: { card: Card; state: BoardState; project: string }) {
  const open = useOpenJobDetail();
  const go = useGoToConversation();
  const job = card.card_type === "job";
  const conv = job ? card.conversation_id : (card.linked_conversation_id ?? card.conversation_id);
  const label = conv ? state.conversations.get(conv)?.title : null;
  const origin = job ? card.message_id : null;
  const visit = () => {
    if (!conv) return;
    go({
      projectId: project,
      conversationId: conv,
      messageId: origin,
      ...(job ? { jobId: card.card_key, statusLabel: card.status_label } : {}),
    });
  };
  const show = (el: HTMLElement) => open(card.card_key, card.title, el);
  const session = card.execution_session;
  const source = card.baton?.source_member_id;
  const predecessor =
    state.data?.columns.find((col) => col.member_id === source)?.name ??
    (source ? state.members.get(source)?.name : undefined);
  return (
    <article
      data-card={card.card_key}
      data-testid={`board-card-${card.card_key}`}
      className={cardClass}
    >
      <h5 className="text-sm font-semibold">{card.title}</h5>
      <Status item={card} />
      {job && conv && (
        <Button
          variant={origin && card.status === "waiting_approval" ? "default" : "outline"}
          size="sm"
          onClick={visit}
        >
          {actionLabel(card.status, origin)}
        </Button>
      )}
      <Times
        timing={card}
        running={job && (card.status === "running" || card.status === "handoff")}
        received={cardTime(card, state.received)}
        held={state.error || state.pages.has(JSON.stringify([card.member_id, card.group]))}
      />
      {job && (
        <BatonView baton={card.baton} name={predecessor} onOpen={(id, el) => open(id, "", el)} />
      )}
      {conv && (
        <div>
          会話セッション：
          {label && origin ? (
            <button type="button" onClick={visit} className="text-left underline">
              {label}
            </button>
          ) : (
            label || (!job ? null : "会話")
          )}
          {!job && (
            <button type="button" onClick={visit} className="underline">
              会話を開く
            </button>
          )}
        </div>
      )}
      {job && session?.has_session && (
        <div className="space-y-1">
          <h6 className="font-medium">AI 実行セッション</h6>
          {session?.provider_session_id && (
            <p className="truncate font-mono">{session.provider_session_id}</p>
          )}
          <SessionSummary card={card} project={project} />
          <Button size="sm" variant="ghost" onClick={(e) => show(e.currentTarget)}>
            詳細
          </Button>
        </div>
      )}
      <Records tasks={card.linked_tasks} notes={card.related_notes} />
      {job ? (
        <div className="flex flex-wrap items-center gap-2">
          <CancelControl project={project} item={card} />
          <Button size="sm" variant="outline" onClick={(e) => show(e.currentTarget)}>
            {card.status === "unresumable" ? "ジョブ詳細で続け方を確認" : "ジョブ詳細"}
          </Button>
        </div>
      ) : (
        <Link to="/tasks" className="block underline">
          タスクを開く
        </Link>
      )}
    </article>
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
    if (!rows.length && !phase) return null;
    return (
      <section key={key} data-group={key} className="space-y-[var(--board-group-heading-gap)]">
        <h4 className="text-xs font-semibold">
          {titles[key]}　表示 {group.cards.length} 件・省略 {remaining} 件
        </h4>
        <div className="space-y-[var(--board-card-gap)]">
          {rows.map((item) =>
            "card_key" in item ? (
              render(item)
            ) : (
              <LocalCard key={`local:${item.message_id}`} entry={item} />
            ),
          )}
        </div>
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
      style={{ width: narrow ? "100%" : "var(--board-column-width)" }}
      className="h-full min-w-0 shrink-0 space-y-[var(--board-group-gap)] overflow-y-auto overscroll-contain p-1 [overflow-wrap:anywhere]"
    >
      <ColumnHead col={col} icon={state.members.get(id)?.icon_preset_id ?? null} />
      {!hasCards && !state.missingDirectory && (
        <p className="text-sm">表示できるカードはありません</p>
      )}
      {groups.map(groupRows)}
      {col.groups.completed.older_count > 0 && (
        <Button variant="outline" size="sm" onClick={history}>
          完了履歴を開く
        </Button>
      )}
    </section>
  );
}

function widthQuery() {
  return window.matchMedia?.("(min-width: 768px)");
}

function watchWidth(listener: () => void) {
  const query = widthQuery();
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
}

export function BoardView({ store, visible }: { store: BoardStore; visible: boolean }) {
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
    <BoardCard key={card.card_key} card={card} state={state} project={store.project} />
  );
  const topHistory = (
    <Button size="sm" variant="outline" onClick={() => setHistory(columns[0]?.member_id ?? "")}>
      完了履歴を開く
    </Button>
  );
  return (
    <section
      data-testid="s14-board"
      className="flex h-full min-h-0 flex-col gap-2 rounded-[var(--radius-lg)] border border-border bg-surface py-3 text-sm"
    >
      {state.error && <FetchFailure received={state.received} retry={store.refresh} />}
      {state.missingDirectory && (
        <div role="alert" className="text-xs">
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
        <div className="flex flex-wrap items-center justify-between gap-2 px-4">
          <Commander value={data.commander} />
          {topHistory}
        </div>
        {!columns.length && <p className="px-4">表示できるメンバー列はありません</p>}
        {empty && (
          <div className="space-y-2 px-4">
            <p>このプロジェクトに表示できるカードはありません</p>
            {topHistory}
          </div>
        )}
        {narrow && selected && (
          <div className="flex flex-wrap items-center justify-between gap-1 px-2 text-xs">
            <Button size="sm" variant="outline" disabled={index === 0} onClick={() => move(-1)}>
              前のメンバー
            </Button>
            <span aria-live="polite">
              {selected.name}
              {selected.is_history_column && "（履歴）"}　{index + 1} / {columns.length}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={index === columns.length - 1}
              onClick={() => move(1)}
            >
              次のメンバー
            </Button>
            {badge(state) !== undefined && (
              <>
                <span>要対応 {selected.action_required_count} 件</span>
                {selected.action_required_count > 0 && (
                  <Button
                    size="sm"
                    onClick={() =>
                      rail.current
                        ?.querySelector("[data-group]")
                        ?.scrollIntoView({ block: "start" })
                    }
                  >
                    要対応を表示
                  </Button>
                )}
              </>
            )}
          </div>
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
