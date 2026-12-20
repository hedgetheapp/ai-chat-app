import { expRequiredForLevel, getJobStatusMeta } from "@ai-chat-app/shared";
import { Link } from "@tanstack/react-router";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { MemberIcon } from "../components/member/member-icon";
import { MemberStatusSummary } from "../components/member/member-status-summary";
import { CumulativeActiveDuration } from "../components/time";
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
  BoardJobTime,
  BoardJobTimeDetails,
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
  type Operations,
  omitted,
  pending,
  selectedIndex,
} from "./store";
import { type Board, type Card, type Column, type Detail, type Group, groups } from "./types";

const titles: Record<Group, string> = {
  awaiting_action: "要対応",
  failed: "失敗",
  working: "実行中",
  waiting: "待機中",
  completed: "完了（直近7日）",
};
// 完了履歴だけは §4.3 により旧カードの見た目を維持する。
const historyCardClass =
  "space-y-2 rounded-[var(--radius-md)] border border-border bg-background p-[var(--board-card-padding)] text-xs [overflow-wrap:anywhere]";
// D3: ボード行だけの block 方向。inline 方向は共通 main の余白を重ねない。
const boardRowClass = "min-w-0 border-b border-border py-[7px]";
const boardTextRowClass = `${boardRowClass} space-y-1 text-xs [overflow-wrap:anywhere]`;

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
  return getJobStatusMeta("queued_local").displayLabel;
}

function LocalCard({ entry }: { entry: OutboxEntry }) {
  return (
    <article className={boardTextRowClass} data-testid={`local-card-${entry.message_id}`}>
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

// Share work by semantic identity, not the object returned by each poll.
type Summary = { key: string; detail: Detail | null; at: number; refreshing: boolean };
type SummarySink = (result: Summary) => void;
type SummaryEntry = {
  read: (signal: AbortSignal) => Promise<Detail | null>;
  sinks: Set<SummarySink>;
  controller?: AbortController;
  result?: Summary;
  timer?: ReturnType<typeof setTimeout>;
};
const summaries = new Map<string, SummaryEntry>();
const waiting = new Set<string>();
let reading = 0;

function pump() {
  while (reading < 3 && waiting.size && !document.hidden) {
    const key = waiting.values().next().value;
    if (!key) break;
    waiting.delete(key);
    const entry = summaries.get(key);
    if (!entry || entry.controller || !entry.sinks.size) continue;
    const owner = new AbortController();
    entry.controller = owner;
    reading++;
    if (entry.result) {
      entry.result = { ...entry.result, refreshing: true };
      for (const sink of entry.sinks) sink(entry.result);
    }
    const expired = new Promise<null>((resolve) =>
      owner.signal.addEventListener("abort", () => resolve(null), { once: true }),
    );
    const limit = setTimeout(() => owner.abort(), 20_000);
    void Promise.race([entry.read(owner.signal).catch(() => null), expired])
      .then((detail) => {
        if (summaries.get(key) !== entry) return;
        const result = { key, detail, at: Date.now(), refreshing: false };
        entry.result = result;
        for (const sink of entry.sinks) sink(result);
        entry.timer = setTimeout(
          () => {
            if (summaries.get(key) !== entry) return;
            waiting.add(key);
            pump();
          },
          detail ? 30_000 : 5_000,
        );
      })
      .finally(() => {
        clearTimeout(limit);
        reading--;
        delete entry.controller;
        pump();
      });
  }
}

function observeSummary(key: string, read: SummaryEntry["read"], sink: SummarySink) {
  let entry = summaries.get(key);
  if (!entry) {
    entry = { read, sinks: new Set() };
    summaries.set(key, entry);
    waiting.add(key);
  }
  entry.sinks.add(sink);
  if (entry.result) sink(entry.result);
  pump();
  const subscription = entry;
  return () => {
    subscription.sinks.delete(sink);
    if (subscription.sinks.size) return;
    summaries.delete(key);
    waiting.delete(key);
    clearTimeout(subscription.timer);
    subscription.controller?.abort();
  };
}

function SessionSummary({
  card,
  project,
  active,
}: {
  card: Card;
  project: string;
  active: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState(false);
  const [loaded, setLoaded] = useState<Summary>();
  const job = card.card_key;
  const internal = card.execution_session?.id;
  const provider = card.execution_session?.provider_session_id;
  const continuity = card.execution_session?.continuity_state;
  const key = JSON.stringify([project, job, internal, provider, continuity, card.status]);
  useEffect(() => {
    const node = ref.current;
    if (!node || !active) {
      setShown(false);
      return;
    }
    let intersects = typeof IntersectionObserver === "undefined";
    const update = () => setShown(!document.hidden && intersects);
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            intersects = !!entry?.isIntersecting;
            update();
          });
    document.addEventListener("visibilitychange", update);
    observer?.observe(node);
    update();
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [active]);
  useEffect(() => {
    setLoaded(undefined);
    if (!shown || !active || !internal || document.hidden) return;
    return observeSummary(
      key,
      async (signal) => {
        const detail = await fetchJobDetail(job, signal);
        const match =
          detail.job.id === job &&
          detail.job.project_id === project &&
          detail.execution_session?.id === internal &&
          detail.execution_session?.provider_session_id === provider;
        return match ? detail : null;
      },
      setLoaded,
    );
  }, [active, key, project, job, internal, provider, shown]);
  const value = loaded?.key === key ? loaded : undefined;
  const detail = value?.detail;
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
      {value && detail && (
        <p>
          詳細取得：{new Date(value.at).toLocaleTimeString()}
          {value.refreshing && "（再確認中）"}
        </p>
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

function LegacyBoardCard({
  card,
  state,
  project,
  active,
  operations,
  history,
}: {
  card: Card;
  state: BoardState;
  project: string;
  active: boolean;
  operations: Operations;
  history: boolean;
}) {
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
      className={history ? historyCardClass : boardTextRowClass}
    >
      <h5 className="text-sm font-semibold">{card.title}</h5>
      <Status item={card} operations={operations} />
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
          <SessionSummary card={card} project={project} active={active} />
          <Button size="sm" variant="ghost" onClick={(e) => show(e.currentTarget)}>
            詳細
          </Button>
        </div>
      )}
      <Records tasks={card.linked_tasks} notes={card.related_notes} />
      {job ? (
        <div className="flex flex-wrap items-center gap-2">
          <CancelControl operations={operations} project={project} item={card} />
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

type PageStep = -1 | 1;

export function pagerFocusDirection(
  step: PageStep,
  previousEnabled: boolean,
  nextEnabled: boolean,
): PageStep | null {
  if (step === -1) return previousEnabled ? -1 : nextEnabled ? 1 : null;
  return nextEnabled ? 1 : previousEnabled ? -1 : null;
}

type PageControls = {
  index: number;
  count: number;
  previousButton: RefObject<HTMLButtonElement | null>;
  nextButton: RefObject<HTMLButtonElement | null>;
  heading: RefObject<HTMLHeadingElement | null>;
  move: (step: PageStep, source?: HTMLButtonElement) => void;
};

function CompactColumnHead({
  col,
  icon,
  commander,
  projectName,
  pager,
  history,
  jumpToAction,
}: {
  col: Column;
  icon: string | null;
  commander: Board["commander"];
  projectName: string;
  pager: PageControls | undefined;
  history: () => void;
  jumpToAction: (() => void) | undefined;
}) {
  // MemberColumn は member_id で key 付け。ページ切替では別状態を描画し、
  // 戻った時にも別メンバーの展開を持ち越さない。
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const stats = col.growth;
  const settings = col.effective_settings;
  const next =
    stats.rpg_level !== null && stats.rpg_level >= 1 && stats.rpg_exp !== null
      ? expRequiredForLevel(stats.rpg_level + 1) - stats.rpg_exp
      : null;
  return (
    <header className="min-w-0 space-y-1 border-b border-border pb-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <div className="flex size-8 shrink-0 items-center justify-center [&>*]:size-8">
          <MemberIcon iconPresetId={icon} name={col.name} size="sm" />
        </div>
        <h3
          ref={pager?.heading}
          tabIndex={pager ? -1 : undefined}
          className="min-w-0 flex-1 truncate text-sm font-semibold"
          title={col.name}
        >
          {col.name}
          {col.is_history_column && "（履歴）"}
        </h3>
        {pager && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              ref={pager.previousButton}
              aria-label="前のメンバー"
              disabled={pager.index === 0}
              onClick={(event) =>
                pager.move(
                  -1,
                  event.detail === 0 &&
                    event.currentTarget.ownerDocument.activeElement === event.currentTarget
                    ? event.currentTarget
                    : undefined,
                )
              }
              className="inline-flex min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] items-center justify-center text-lg disabled:opacity-50"
            >
              <span aria-hidden="true">‹</span>
            </button>
            <span aria-live="polite" className="whitespace-nowrap tabular-nums">
              {pager.index + 1} / {pager.count}
            </span>
            <button
              type="button"
              ref={pager.nextButton}
              aria-label="次のメンバー"
              disabled={pager.index === pager.count - 1}
              onClick={(event) =>
                pager.move(
                  1,
                  event.detail === 0 &&
                    event.currentTarget.ownerDocument.activeElement === event.currentTarget
                    ? event.currentTarget
                    : undefined,
                )
              }
              className="inline-flex min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] items-center justify-center text-lg disabled:opacity-50"
            >
              <span aria-hidden="true">›</span>
            </button>
          </div>
        )}
      </div>
      <div className="flex min-w-0 items-baseline justify-between gap-x-2 text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1 tabular-nums">
          {stats.rpg_level !== null && <span>Lv {stats.rpg_level}</span>}
          {stats.rpg_exp !== null && (
            <span>
              {stats.rpg_level !== null && "・"}累計 EXP {stats.rpg_exp}
            </span>
          )}
          {(stats.rpg_level !== null || stats.rpg_exp !== null) && (
            <span aria-hidden="true">・</span>
          )}
          {jumpToAction ? (
            <button
              type="button"
              aria-label="要対応を表示"
              className="whitespace-nowrap underline"
              onClick={jumpToAction}
            >
              要対応 {col.action_required_count} 件
            </button>
          ) : (
            <span className="whitespace-nowrap">要対応 {col.action_required_count} 件</span>
          )}
        </div>
        <button
          type="button"
          className="shrink-0 whitespace-nowrap text-foreground underline"
          onClick={history}
        >
          完了履歴を開く
        </button>
      </div>
      <button
        type="button"
        aria-controls={detailsId}
        aria-expanded={expanded}
        className="text-left underline"
        onClick={() => setExpanded((previous) => !previous)}
      >
        詳細
      </button>
      <div id={detailsId} hidden={!expanded}>
        {expanded && (
          <div className="space-y-1 border-t border-border pt-2 text-muted-foreground">
            {settings.model && <p>モデル：{settings.model}</p>}
            {settings.effort && <p>推論レベル：{settings.effort}</p>}
            <p>
              {col.is_active_assignment ? "担当プロジェクト" : "表示元プロジェクト"}：{projectName}
            </p>
            {col.role_title && <p>役割：{col.role_title}</p>}
            <Commander value={commander} />
            {stats.rpg_frame_tier !== null && <p>フレーム帯 {stats.rpg_frame_tier}</p>}
            {next !== null && Number.isSafeInteger(next) && next >= 0 && (
              <p>次の Lv まで {next} EXP</p>
            )}
            {stats.total_active_sec !== null && (
              <p>
                累計稼働（経過）時間{" "}
                <CumulativeActiveDuration
                  seconds={stats.total_active_sec}
                  className="text-foreground"
                />
              </p>
            )}
            {stats.completed_tasks_count !== null && (
              <p>完了タスク数 {stats.completed_tasks_count}件</p>
            )}
            {stats.created_docs_count !== null && <p>作成文書数 {stats.created_docs_count}件</p>}
            {Object.values(stats).every((value) => value === null) && (
              <p>育成・戦歴を取得できません</p>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

function BoardJobRow({
  card,
  project,
  operations,
}: {
  card: Card;
  project: string;
  operations: Operations;
}) {
  const open = useOpenJobDetail();
  const go = useGoToConversation();
  const titleId = useId();
  const conv = card.conversation_id;
  const origin = card.message_id;
  const primaryLabel = actionLabel(card.status, origin);
  const detailLabel = card.status === "unresumable" ? "ジョブ詳細で続け方を確認" : "ジョブ詳細";
  const primary = (
    <>
      <span
        id={titleId}
        data-board-job-title="true"
        className="block truncate text-sm font-semibold"
        title={card.title}
      >
        {card.title}
      </span>
      <div className="flex min-w-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
        <div className="max-w-full shrink-0 overflow-hidden">
          <Status item={card} operations={operations} compact />
        </div>
        <span className="min-w-0 truncate">
          <BoardJobTime timing={card} />
        </span>
      </div>
    </>
  );
  return (
    <article
      data-card={card.card_key}
      data-testid={`board-card-${card.card_key}`}
      className={`${boardRowClass} flex items-center gap-x-1`}
    >
      <div className="relative flex min-h-[var(--size-touch-target-min)] min-w-0 flex-1 flex-col justify-center">
        {primary}
        {conv && (
          <button
            type="button"
            aria-label={primaryLabel}
            aria-describedby={titleId}
            className="absolute inset-0 m-0 border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
            onClick={() =>
              go({
                projectId: project,
                conversationId: conv,
                messageId: origin,
                jobId: card.card_key,
                statusLabel: card.status_label,
              })
            }
          />
        )}
      </div>
      <BoardJobTimeDetails
        timing={card}
        title={card.title}
        titleId={titleId}
        status={<Status item={card} operations={operations} compact />}
      />
      <div className="empty:hidden min-w-0 max-w-[6rem] shrink-0 text-xs [&_button]:whitespace-normal">
        <CancelControl operations={operations} project={project} item={card} />
      </div>
      <button
        type="button"
        aria-label={detailLabel}
        aria-describedby={titleId}
        data-testid={`board-job-chevron-${card.card_key}`}
        data-board-job-chevron="true"
        className="m-0 inline-flex min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] shrink-0 items-center justify-end gap-1 border-0 p-0 text-xs"
        onClick={(event) => open(card.card_key, card.title, event.currentTarget)}
      >
        ジョブ詳細
        <span aria-hidden="true" className="text-base">
          ›
        </span>
      </button>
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
  pager,
  commander,
  projectName,
  jumpToAction,
}: {
  col: Column;
  store: BoardStore;
  state: BoardState;
  local: OutboxEntry[];
  history: () => void;
  narrow: boolean;
  render: (card: Card) => ReactNode;
  shown: boolean;
  pager: PageControls | undefined;
  commander: Board["commander"];
  projectName: string;
  jumpToAction: (() => void) | undefined;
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
    const localShown = key === "waiting" ? rows.filter((item) => !("card_key" in item)).length : 0;
    const remaining = omitted(col, key);
    const phase = store.pageState(id, key);
    if (!rows.length && !phase) return null;
    return (
      <section key={key} data-group={key} className="space-y-[var(--board-group-heading-gap)]">
        <h4 className="text-xs font-semibold">
          {titles[key]} <span className="tabular-nums">{group.total_count} 件</span>
          {localShown > 0 && (
            <span className="font-normal text-muted-foreground">・端末 {localShown} 件</span>
          )}
          <span className="font-normal text-muted-foreground">
            {" "}
            （表示 {group.cards.length} 件・省略 {remaining} 件）
          </span>
        </h4>
        <div className="min-w-0">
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
      className={`h-full min-w-0 shrink-0 space-y-[var(--board-group-gap)] overflow-y-auto overscroll-contain [overflow-wrap:anywhere] ${narrow ? "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden" : ""}`}
    >
      <CompactColumnHead
        col={col}
        icon={state.members.get(id)?.icon_preset_id ?? null}
        commander={commander}
        projectName={projectName}
        pager={pager}
        history={history}
        jumpToAction={jumpToAction}
      />
      {!hasCards && !state.missingDirectory && (
        <p className="text-sm">表示できるカードはありません</p>
      )}
      {groups.map(groupRows)}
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
  const suppressSwipeClick = useRef(false);
  const previousVisible = useRef(visible);
  const pos = store.position;
  const data = state.data;
  const index = data ? selectedIndex(data.columns, pos.id, pos.index) : 0;
  const selected = data?.columns[index];
  const selectedMemberId = selected?.member_id;
  const previousPage = useRef<HTMLButtonElement | null>(null);
  const nextPage = useRef<HTMLButtonElement | null>(null);
  const pageHeading = useRef<HTMLHeadingElement | null>(null);
  const pendingPageFocus = useRef<{
    memberId: string;
    step: PageStep;
    source: HTMLButtonElement;
  } | null>(null);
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

  useLayoutEffect(() => {
    const request = pendingPageFocus.current;
    if (!request) return;
    pendingPageFocus.current = null;
    if (!shown || !narrow || selectedMemberId !== request.memberId) return;
    const doc = request.source.ownerDocument;
    const active = doc.activeElement;
    // Do not take focus if a different live control has received it in the meantime.
    if (
      active &&
      active !== request.source &&
      active !== doc.body &&
      active !== doc.documentElement
    ) {
      return;
    }
    const previous = previousPage.current;
    const next = nextPage.current;
    const direction = pagerFocusDirection(
      request.step,
      !!previous?.isConnected && !previous.disabled,
      !!next?.isConnected && !next.disabled,
    );
    // Make the active controls visible for a keyboard user. Pointer and swipe
    // do not request focus or alter the scroll restoration for this purpose.
    const target = direction === -1 ? previous : direction === 1 ? next : pageHeading.current;
    target?.focus();
  }, [shown, narrow, selectedMemberId]);

  if (!data) {
    return (
      <div data-testid="s14-board" className="h-full py-2 text-sm">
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
  const move = (step: PageStep, source?: HTMLButtonElement) => {
    const next = columns[index + step];
    if (!next) return;
    pendingPageFocus.current = source ? { memberId: next.member_id, step, source } : null;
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
  const render = (card: Card, active = shown, forHistory = false) =>
    !forHistory && card.card_type === "job" ? (
      <BoardJobRow
        key={card.card_key}
        operations={store.operations}
        card={card}
        project={store.project}
      />
    ) : (
      <LegacyBoardCard
        key={card.card_key}
        operations={store.operations}
        card={card}
        state={state}
        project={store.project}
        active={active}
        history={forHistory}
      />
    );
  const fallbackHistory = (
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
      className={
        history === null
          ? "flex h-full min-h-0 flex-col gap-2 py-2 text-sm"
          : "flex h-full min-h-0 flex-col gap-2 rounded-[var(--radius-lg)] border border-border bg-surface py-3 text-sm"
      }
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
          render={(card) => render(card, visible, true)}
          remember={pos.seen}
        />
      )}
      <div className={history === null ? "flex min-h-0 flex-1 flex-col gap-2" : "hidden"}>
        {!columns.length && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>表示できるメンバー列はありません</p>
            {fallbackHistory}
          </div>
        )}
        {empty && <p data-testid="board-empty">このプロジェクトに表示できるカードはありません</p>}
        <div
          ref={rail}
          className={`flex min-h-0 min-w-0 flex-1 gap-[var(--board-column-gap)] ${narrow ? "overflow-x-hidden" : "overflow-x-auto"}`}
          style={{ touchAction: narrow ? "pan-y pinch-zoom" : undefined }}
          onScroll={(e) => {
            if (shown && !narrow && e.currentTarget.clientWidth)
              pos.left = e.currentTarget.scrollLeft;
          }}
          onPointerDownCapture={() => {
            // 次に押した操作は抑止しない。下で止めるのはスワイプの合成クリックだけ。
            suppressSwipeClick.current = false;
          }}
          onClickCapture={(event) => {
            if (!suppressSwipeClick.current || event.detail === 0) return;
            suppressSwipeClick.current = false;
            event.preventDefault();
            event.stopPropagation();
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
              suppressSwipeClick.current = true;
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
                  commander={data.commander}
                  projectName={data.project.name}
                  pager={
                    narrow
                      ? {
                          index,
                          count: columns.length,
                          previousButton: previousPage,
                          nextButton: nextPage,
                          heading: pageHeading,
                          move,
                        }
                      : undefined
                  }
                  jumpToAction={
                    narrow && badge(state) !== undefined && col.action_required_count > 0
                      ? () =>
                          rail.current
                            ?.querySelector("[data-group]")
                            ?.scrollIntoView({ block: "start" })
                      : undefined
                  }
                />
              ),
          )}
        </div>
      </div>
    </section>
  );
}
