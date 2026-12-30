import { expRequiredForLevel, getJobStatusMeta } from "@ai-chat-app/shared";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { MemberIcon } from "../components/member/member-icon";
import { ActualDuration, StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { StateBadge } from "../components/ui/state-badge";
import { useOutboxSnapshot } from "../frame/outbox-context";
import { formatDateTime } from "../lib/datetime";
import type { OutboxEntry } from "../lib/outbox/types";
import { BoardHistory } from "./board-history";
import {
  activity,
  columnsFor,
  hasRows,
  type Lane,
  lanes,
  linkedTask,
  pageSize,
  showLane,
} from "./board-layout";
import { CaseBoard } from "./case-board";
import { useGoToConversation } from "./landing";
import { useOpenJobDetail } from "./open-job-detail";
import { CancelControl, CompactClock, FetchFailure, Records, Status } from "./parts";
import {
  type BoardState,
  type BoardStore,
  cardTime,
  completedPrefix,
  mergeWaiting,
  pending,
} from "./store";
import { type Board, type Card, type Column, type Group, groups } from "./types";
import "./board-view.css";

// The central frame already contributes its density padding. Outside that
// frame (including the right companion) the board uses only its own 12px.
const boardInset =
  "px-[12px] [.v2-center>main_&]:-mx-[var(--density-frame-padding)] [.v2-center>main_&]:w-[calc(100%+2*var(--density-frame-padding))]";

const pill =
  "inline-flex min-h-7 items-center justify-center rounded-full border border-[#E3E7ED] bg-white px-3 text-xs text-slate-800 focus-visible:outline disabled:opacity-50";
const bluePill =
  "inline-flex min-h-7 items-center justify-center rounded-full bg-blue-700 px-3 text-xs text-white focus-visible:outline disabled:opacity-50";
const cardBase =
  "relative isolate min-w-0 text-slate-900 space-y-2 rounded-[12px] border p-3 text-xs [overflow-wrap:anywhere]";
const skin = {
  check: "border-[#E3E7ED] bg-white",
  work: "border-[#A8DAB5] bg-[#F7FCF8]",
  done: "border-[#E3E7ED] bg-white",
} as const;
type Tone = keyof typeof skin;

export function localStatusLabel() {
  return getJobStatusMeta("queued_local").displayLabel;
}

// Explicit no-op for legacy consumers: S14 no longer presents a Commander.
export function Commander(_props: { value: Board["commander"] }) {
  return null;
}

// Retain the old named exports for callers outside the supplied panel.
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

export function ColumnHead({
  col,
  icon,
  held = false,
}: {
  col: Column;
  icon: string | null;
  held?: boolean;
}) {
  return (
    <aside
      aria-label="メンバー状態"
      className="space-y-1 rounded-xl border border-[#E3E7ED] bg-white p-3 text-xs"
    >
      <div className="flex items-center gap-2">
        <MemberIcon iconPresetId={icon} name={col.name} size="sm" />
        <strong>
          {col.name}
          {col.is_history_column && "（履歴）"}
        </strong>
        <span className="ml-auto">{activity(col, held)}</span>
      </div>
      <p>役割：{col.role_title || "未確認"}</p>
      <p>
        接続先：{col.connection_label || "未確認"} ／ モデル：
        {col.effective_settings.model || "未確認"}
      </p>
    </aside>
  );
}

function LocalCard({ entry, name }: { entry: OutboxEntry; name: string }) {
  return (
    <article className={cardBase + " " + skin.work} data-testid={`local-card-${entry.message_id}`}>
      <p>{name}</p>
      <h4 className="font-semibold">
        {Array.from(entry.request.content_md).slice(0, 64).join("")}
      </h4>
      <StateBadge state="idle" label={localStatusLabel()} />
      <Link className="block underline" to="/outbox">
        送信箱を開く
      </Link>
    </article>
  );
}

function BoardCard({
  card,
  name,
  tone,
  state,
  store,
}: {
  card: Card;
  name: string;
  tone: Tone;
  state: BoardState;
  store: BoardStore;
}) {
  const open = useOpenJobDetail();
  const go = useGoToConversation();
  const job = card.card_type === "job";
  const moving =
    card.status === "running" || card.status === "handoff" || card.status === "in_progress";
  const conv = job ? card.conversation_id : (card.linked_conversation_id ?? card.conversation_id);
  const held = state.error || !!store.pageState(card.member_id, card.group);
  const conversation = () => {
    if (!conv) return;
    go({
      projectId: store.project,
      conversationId: conv,
      messageId: job ? card.message_id : null,
      ...(job ? { jobId: card.card_key, statusLabel: card.status_label } : {}),
    });
  };
  return (
    <article
      data-card={card.card_key}
      data-member={card.member_id}
      data-tone={tone}
      data-testid={`board-card-${card.card_key}`}
      className={cardBase + " " + skin[tone]}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0">{name}</span>
        {job && tone === "work" && moving && (
          <div className="relative z-[2] shrink-0">
            {held ? (
              <button
                type="button"
                className={pill}
                disabled
                title="最新の状態を取得してから停止できます"
              >
                停止
              </button>
            ) : (
              <CancelControl
                item={card}
                project={store.project}
                operations={store.operations}
                confirmStop
                label="停止"
                className="rounded-full"
              />
            )}
          </div>
        )}
      </div>
      <h4 className="text-sm font-semibold">
        {job ? (
          <button
            type="button"
            aria-label={`ジョブ詳細：${card.title}`}
            className="text-left underline-offset-2 after:absolute after:inset-0 after:z-[1] hover:underline"
            onClick={(e) => open(card.card_key, card.title, e.currentTarget)}
          >
            {card.title}
          </button>
        ) : (
          <Link to="/tasks" className="underline">
            {card.title}
          </Link>
        )}
      </h4>
      <div className="flex flex-wrap items-center gap-2">
        {tone === "check" && card.status !== "waiting_approval" && (
          <span className="rounded-full border border-amber-300 bg-amber-50 px-2 text-amber-900">
            確認
          </span>
        )}
        <Status item={card} operations={store.operations} compact />
      </div>
      {tone === "work" && (
        <p className="truncate" title={card.current_stage ?? undefined}>
          現在工程：{card.current_stage || "工程未確認"}
        </p>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {moving && (
          <span style={{ fontFamily: "var(--font-mono, monospace)" }}>
            経過{" "}
            {card.elapsed_sec === null ? (
              "未確認"
            ) : (
              <CompactClock
                base={card.elapsed_sec}
                received={cardTime(card, state.received)}
                ticking={!held && !!card.started_at && !card.ended_at}
              />
            )}
          </span>
        )}
        {!moving && card.actual_sec !== null && (
          <span>
            実績 <ActualDuration seconds={card.actual_sec} />
          </span>
        )}
        <span>
          更新 <StandardDateTime value={card.updated_at} />
        </span>
      </div>
      {tone === "check" ? (
        <div className="relative z-[2] flex flex-wrap justify-end gap-2">
          {job ? (
            <button
              type="button"
              className={pill}
              onClick={(e) => open(card.card_key, card.title, e.currentTarget)}
            >
              詳細
            </button>
          ) : (
            <Link to="/tasks" className={pill}>
              詳細
            </Link>
          )}
          <button type="button" className={bluePill} disabled={!conv} onClick={conversation}>
            会話で確認 <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      ) : (
        !job &&
        conv && (
          <button type="button" className="underline" onClick={conversation}>
            会話を開く
          </button>
        )
      )}
      {!job && (card.linked_tasks.length > 0 || card.related_notes.length > 0) && (
        <Records tasks={card.linked_tasks} notes={card.related_notes} />
      )}
    </article>
  );
}

function BucketMore({
  col,
  group,
  state,
  store,
}: {
  col: Column;
  group: Group;
  state: BoardState;
  store: BoardStore;
}) {
  const phase = store.pageState(col.member_id, group);
  const bucket = col.groups[group];
  const hasUnshown = bucket.omitted_count > 0 || bucket.has_more;
  if (!phase && !hasUnshown) return null;
  const label = {
    awaiting_action: "要対応",
    failed: "失敗",
    working: "実行",
    waiting: "待機",
    completed: "完了",
  }[group];
  // more() needs a positive omitted_count to append. If only the cursor signal
  // remains, offer a head refresh rather than a pagination button that does nothing.
  const recheckHead = !phase && bucket.has_more && bucket.omitted_count === 0;
  return (
    <div className="space-y-1 text-xs">
      {hasUnshown && (
        <p>
          {col.name} · {label}：未表示のカードは状態別の内訳が不明です。
        </p>
      )}
      {(phase === "failed" || phase === "retry") && (
        <p role="alert">
          {col.name} · {label}
          ：続きを取得できませんでした。表示済みのカードはそのまま保持しています。
        </p>
      )}
      <button
        type="button"
        className={pill}
        disabled={state.loading || phase === "busy"}
        onClick={() => void (recheckHead ? store.refresh() : store.more(col.member_id, group))}
      >
        {col.name} · {label}：
        {phase === "busy"
          ? "取得中…"
          : phase
            ? "続きを再取得"
            : recheckHead
              ? "続きを確認（一覧を再取得）"
              : "続きを取得"}
      </button>
    </div>
  );
}

function LaneSection({
  lane,
  columns,
  locals,
  state,
  store,
}: {
  lane: Lane;
  columns: Column[];
  locals: Map<string, OutboxEntry[]>;
  state: BoardState;
  store: BoardStore;
}) {
  if (!showLane(lane, columns, locals)) return null;
  return (
    <section aria-label={lane.title} className="space-y-2">
      <h3 className="text-sm font-semibold">{lane.title}</h3>
      {lane.groups.map((group) =>
        columns.map((col) => {
          const bucket = col.groups[group];
          const rows =
            group === "waiting"
              ? mergeWaiting(bucket.cards, locals.get(col.member_id) ?? [])
              : bucket.cards;
          return (
            <Fragment key={JSON.stringify([col.member_id, group])}>
              {rows.map((row) =>
                "card_key" in row ? (
                  <BoardCard
                    key={row.card_key}
                    card={row}
                    name={col.name}
                    tone={lane.title === "確認" ? "check" : "work"}
                    state={state}
                    store={store}
                  />
                ) : (
                  <LocalCard key={`local:${row.message_id}`} entry={row} name={col.name} />
                ),
              )}
              <BucketMore col={col} group={group} state={state} store={store} />
            </Fragment>
          );
        }),
      )}
    </section>
  );
}

function CompletedSection({
  data,
  member,
  state,
  store,
  open,
  toggle,
  limit,
  advance,
  visible,
  openHistory,
}: {
  data: Board;
  member: string | null;
  state: BoardState;
  store: BoardStore;
  open: boolean;
  toggle: () => void;
  limit: number;
  advance: () => void;
  visible: boolean;
  openHistory: (initial: string) => void;
}) {
  const panel = useId();
  const [keepOnExit, setKeepOnExit] = useState(open);
  useEffect(() => {
    if (open) {
      setKeepOnExit(true);
      return;
    }
    const timer = setTimeout(() => setKeepOnExit(false), 140);
    return () => clearTimeout(timer);
  }, [open]);
  const prefix = completedPrefix(data, member, open || keepOnExit ? limit : 0);
  const names = new Map(data.columns.map((c) => [c.member_id, c.name]));
  const scoped = columnsFor(data, member);
  const historyMember = member ?? scoped[0]?.member_id;
  const hasOlder = scoped.some((col) => (col.groups.completed.older_count ?? 0) > 0);
  const besideMore = prefix.hasMore && prefix.needMoreFrom.length === 0;
  const need = JSON.stringify(prefix.needMoreFrom);
  // Ask precisely the owners of unsafe boundaries. Recompute after each page;
  // never present an older loaded card in front of an unknown newer one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ページ読込のたびに再計算する起動条件として state.pages と data を依存に意図的に含める
  useEffect(() => {
    if (!visible || !open || state.loading || state.error) return;
    for (const id of JSON.parse(need) as string[]) {
      if (store.pageState(id, "completed") === undefined) void store.more(id, "completed");
    }
  }, [visible, open, state.loading, state.error, state.pages, data, store, need]);
  if (prefix.total === 0) return null;
  const retry = prefix.needMoreFrom.filter((id) => {
    const phase = store.pageState(id, "completed");
    return phase === "retry" || phase === "failed";
  });
  const busy = prefix.needMoreFrom.some((id) => store.pageState(id, "completed") === "busy");
  return (
    <section aria-label="完了">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panel}
          onClick={toggle}
          className="flex min-h-8 w-full items-center gap-2 text-left text-sm font-semibold"
        >
          <span className="bt4-chevron" data-open={open} aria-hidden="true">
            <ChevronRight size={14} aria-hidden="true" />
          </span>
          完了
        </button>
      </h3>
      <div
        id={panel}
        aria-hidden={!open}
        className="bt4-fold"
        data-open={open}
        ref={(el) => {
          if (el) el.inert = !open;
        }}
      >
        <div className="min-h-0 overflow-hidden">
          {(open || keepOnExit) && (
            <div className="space-y-2 pt-2">
              {prefix.cards.map((row) => (
                <BoardCard
                  key={row.card_key}
                  card={row}
                  name={names.get(row.member_id) ?? row.member_id}
                  tone="done"
                  state={state}
                  store={store}
                />
              ))}
              {retry.length > 0 && (
                <p role="alert">
                  完了カードの続きを取得できませんでした。表示済みの範囲を保持しています。
                </p>
              )}
              {prefix.hasMore && prefix.needMoreFrom.length > 0 && (
                <button
                  type="button"
                  className={pill}
                  disabled={!retry.length || busy || state.loading}
                  onClick={() => {
                    for (const id of retry) void store.more(id, "completed");
                  }}
                >
                  {retry.length ? "続きを再取得" : state.error ? "取得を保留中" : "取得中…"}
                </button>
              )}
              {(besideMore || (open && hasOlder && historyMember !== undefined)) && (
                <div className="bt-h-actions">
                  {besideMore && (
                    <button type="button" className={pill} onClick={advance}>
                      もっと見る
                    </button>
                  )}
                  {open && hasOlder && historyMember !== undefined && (
                    <button
                      type="button"
                      className={besideMore ? "bt-h-link" : "bt-h-pill"}
                      onClick={() => openHistory(historyMember)}
                    >
                      過去の履歴を見る
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

type BoardProps = { store: BoardStore; visible: boolean; taskLandingHash?: string };
export function BoardView(props: BoardProps) {
  return <BoardSurface key={props.store.project} {...props} />;
}

function BoardSurface({ store, visible, taskLandingHash }: BoardProps) {
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const { entries } = useOutboxSnapshot();
  const previousEntries = useRef(entries);
  const previousVisible = useRef(visible);
  const data = state.data;
  const [history, setHistory] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [limit, setLimit] = useState(pageSize);
  const [override, setOverride] = useState<boolean | null>(null);
  const root = useRef<HTMLElement>(null);
  const lastLanding = useRef("");
  const selected = data?.columns.find((c) => c.member_id === chosen);
  const memberId = selected?.member_id ?? null;
  const openHistory = (id: string) => {
    // Explicit navigation supersedes an unresolved landing for the same hash.
    lastLanding.current = taskLandingHash ?? "";
    setHistory(id);
  };
  const choose = (id: string | null) => {
    lastLanding.current = taskLandingHash ?? "";
    setChosen(id);
    setOverride(null);
    setLimit(pageSize);
    if (root.current) root.current.scrollTop = 0;
  };
  useEffect(() => {
    if (data && chosen !== null && !selected) {
      setChosen(null);
      setLimit(pageSize);
      setOverride(null);
    }
  }, [data, selected, chosen]);

  const target = linkedTask(taskLandingHash);
  const targetMember = target?.member;
  const targetKey = target?.key;
  const targetColumn = targetMember && data?.columns.find((c) => c.member_id === targetMember);
  const targetCard = targetColumn
    ? groups
        .flatMap((g) => targetColumn.groups[g].cards)
        .find((c) => c.card_type === "task" && c.card_key === targetKey)
    : undefined;
  const landingPending = !!taskLandingHash && lastLanding.current !== taskLandingHash;
  useEffect(() => {
    if (!taskLandingHash || !targetKey) {
      lastLanding.current = "";
      return;
    }
    if (!visible || !data || !targetColumn || !landingPending) return;
    if (history !== null) {
      setHistory(null);
      return;
    }
    if (memberId !== targetColumn.member_id) {
      setChosen(targetColumn.member_id);
      setLimit(pageSize);
      setOverride(null);
      return;
    }
    if (!targetCard) return;
    if (targetCard.group === "completed") {
      const rank = targetColumn.groups.completed.cards.findIndex((c) => c.card_key === targetKey);
      const needed = pageSize * Math.ceil((rank + 1) / pageSize);
      if (limit < needed || override !== true) {
        setLimit(Math.max(limit, needed));
        setOverride(true);
        return;
      }
    }
    const node = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-card]") ?? []).find(
      (el) => el.dataset.card === targetKey && el.dataset.member === targetColumn.member_id,
    );
    if (!node) return;
    node.tabIndex = -1;
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
    node.focus({ preventScroll: true });
    lastLanding.current = taskLandingHash;
  }, [
    taskLandingHash,
    targetKey,
    visible,
    data,
    targetColumn,
    targetCard,
    landingPending,
    memberId,
    limit,
    override,
    history,
  ]);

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

  if (!data)
    return (
      <div data-testid="s14-board" className={`${boardInset} box-border py-3 text-sm`}>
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
  if (data.sections && !target)
    return (
      <CaseBoard
        project={data}
        store={store}
        stale={state.error}
        visible={visible}
        memberHead={(col) => (
          <ColumnHead
            col={col}
            icon={state.members.get(col.member_id)?.icon_preset_id ?? null}
            held={state.error}
          />
        )}
        pendingRows={(member, self, all) =>
          self
            ? null
            : entries
                .filter((e) => {
                  const pj = state.conversations.get(e.conversation_id)?.project_id,
                    mid = e.request.recipients[0]?.member_id;
                  return (
                    !!mid &&
                    !!pj &&
                    (all || pj === store.project) &&
                    (!member || member === mid) &&
                    pending([e], pj, state.conversations, mid, store.position.seen).length > 0
                  );
                })
                .map((e) => (
                  <LocalCard
                    key={e.message_id}
                    entry={e}
                    name={state.members.get(e.request.recipients[0]!.member_id)?.name ?? "担当"}
                  />
                ))
        }
      />
    );
  const columns = columnsFor(data, memberId);
  const locals = new Map(
    columns.map((col) => [
      col.member_id,
      pending(entries, store.project, state.conversations, col.member_id, store.position.seen),
    ]),
  );
  const active = lanes.some((lane) => showLane(lane, columns, locals));
  const done = columns.some((col) => hasRows(col, "completed"));
  const expanded = override ?? !active;
  return (
    <>
      <section
        ref={root}
        hidden={history !== null}
        data-testid="s14-board"
        className={`${boardInset} box-border h-full min-h-0 w-full min-w-0 space-y-3 overflow-y-auto overscroll-contain py-3 text-sm`}
      >
        {state.error && <FetchFailure received={state.received} retry={store.refresh} />}
        {target && landingPending && !targetCard && (
          <p role="status">
            対象タスクは表示範囲にありません。該当メンバーの一覧の続きを取得してください。
          </p>
        )}

        {state.missingDirectory && (
          <div
            role={
              Object.values(state.freshness).some((source) => source.failed) ? "alert" : "status"
            }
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
                    : `前回の情報（${formatDateTime(new Date(info.at))}）を表示中`}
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

        <div className="bt4-filters">
          <nav aria-label="表示するメンバー">
            <button type="button" aria-pressed={!selected} onClick={() => choose(null)}>
              全員
            </button>
            {data.columns.map((col) => (
              <button
                type="button"
                key={col.member_id}
                aria-pressed={memberId === col.member_id}
                onClick={() => choose(col.member_id)}
              >
                {col.name}
                {col.is_history_column && "（履歴）"}
              </button>
            ))}
          </nav>
        </div>
        {selected && (
          <ColumnHead
            col={selected}
            icon={state.members.get(selected.member_id)?.icon_preset_id ?? null}
            held={state.error}
          />
        )}
        {!data.columns.length ? (
          <p>表示できるメンバーはいません</p>
        ) : (
          !active &&
          !done &&
          !state.missingDirectory && (
            <p data-testid="board-empty">
              {selected
                ? "このメンバーに表示できるカードはありません"
                : "このプロジェクトに表示できるカードはありません"}
            </p>
          )
        )}
        {lanes.map((lane) => (
          <LaneSection
            key={lane.title}
            lane={lane}
            columns={columns}
            locals={locals}
            state={state}
            store={store}
          />
        ))}
        <CompletedSection
          key={JSON.stringify(memberId)}
          data={data}
          member={memberId}
          store={store}
          state={state}
          visible={visible && history === null}
          openHistory={openHistory}
          open={expanded}
          toggle={() => setOverride(!expanded)}
          limit={limit}
          advance={() => setLimit((n) => n + pageSize)}
        />
      </section>
      {history !== null && (
        <BoardHistory
          board={data}
          state={state}
          initial={history}
          back={() => setHistory(null)}
          remember={store.position.seen}
          render={(card) => (
            <BoardCard
              key={card.card_key}
              card={card}
              tone="done"
              state={state}
              store={store}
              name={
                data.columns.find((col) => col.member_id === card.member_id)?.name ??
                state.members.get(card.member_id)?.name ??
                card.member_id
              }
            />
          )}
        />
      )}
    </>
  );
}
