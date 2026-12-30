import { fetchMembers, fetchProjectMembers, isExplicitJobRefusal } from "../conversation/api";
import type { ConversationDetail, ConversationMember } from "../conversation/types";
import type { OutboxEntry } from "../lib/outbox/types";
import {
  blockedQueue,
  cancelJob,
  fetchBoard,
  fetchBoardCards,
  fetchJobDetail,
  listConversations,
  PageConflict,
} from "./api";
import {
  clearPendingBoardRefresh,
  currentOrderSeq,
  loadAllApprovalResolutions,
  loadPendingBoardRefreshes,
  subscribeUnconfirmedApprovals,
} from "./approval-unconfirmed";
import {
  type Board,
  type Card,
  type Column,
  type Group,
  groups,
  type Job,
  type Page,
} from "./types";

export const POLL_MS = 5_000;
export const isMoving = (status: string) =>
  status === "queued" || status === "running" || status === "handoff";

export function cardsOf(board: Board) {
  return board.columns.flatMap((col) => groups.flatMap((key) => col.groups[key].cards));
}

// Same key order as the Worker's completed cursor (updated_at DESC, card_key ASC).
function compareCompleted(a: Card, b: Card) {
  if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
  return a.card_key < b.card_key ? -1 : a.card_key > b.card_key ? 1 : 0;
}

// Merge the *known prefix* only: a slow member page must not let an older card
// jump ahead of still-unknown newer cards. No cursor is shared across members.
// After raising limit, call store.more(member, "completed") for needMoreFrom,
// then recompute. If more cards are already loaded no request is necessary.
export function completedPrefix(board: Board, member: string | null = null, limit = 20) {
  const columns = board.columns.filter((col) => member === null || col.member_id === member);
  const groups = columns.map((col) => col.groups.completed);
  const loaded = groups.flatMap((g) => g.cards).sort(compareCompleted);
  const total = groups.reduce((sum, g) => sum + g.total_count, 0);
  const target = Math.min(total, Math.max(0, Math.floor(limit)));
  const boundary = target > 0 ? loaded[target - 1] : undefined;
  let safeLength = Math.min(target, loaded.length);
  const needMoreFrom: string[] = [];
  for (const col of columns) {
    const group = col.groups.completed;
    if (!target || !group.has_more) continue;
    const last = group.cards.at(-1);
    if (boundary && last && compareCompleted(last, boundary) >= 0) continue;
    needMoreFrom.push(col.member_id);
    safeLength = Math.min(safeLength, last ? loaded.indexOf(last) + 1 : 0);
  }
  const cards = loaded.slice(0, safeLength);
  return { cards, total, hasMore: cards.length < total, needMoreFrom };
}

// 件数未確認の範囲があれば、先頭ページだけで閉塞とは判定しない。
export function shouldPoll(board: Board, visible: boolean, blocked = new Set<string>()) {
  if (!visible) return false;
  return board.columns.some(({ groups: bucket }) =>
    [bucket.working, bucket.waiting].some(
      (part) =>
        part.omitted_count > 0 ||
        part.has_more ||
        part.total_count > part.cards.length ||
        part.cards.some(
          (card) =>
            card.card_type === "job" &&
            isMoving(card.status) &&
            (card.status !== "queued" || !blocked.has(card.card_key)),
        ),
    ),
  );
}

export function elapsed(base: number, received: number, now: number, held: boolean) {
  return base + (held ? 0 : Math.max(0, Math.floor((now - received) / 1000)));
}

export function omitted(col: Column, key: Group) {
  return col.groups[key].omitted_count;
}

// Only the separate legacy history screen uses an age boundary.
export function cutoff(board: Board, member: string) {
  const col = board.columns.find((c) => c.member_id === member);
  const days = (col ?? board.columns[0])?.groups.completed.window_days ?? 7;
  return Date.parse(board.generated_at) - days * 86_400_000;
}

export function distinct(cards: Card[], seen = new Set<string>()) {
  return cards.filter((card) => {
    if (seen.has(card.card_key)) return false;
    seen.add(card.card_key);
    return true;
  });
}

function pageKey(member: string, group: Group) {
  return JSON.stringify([member, group]);
}

export function appendPage(board: Board, page: Page): Board {
  const { group, member_id: member } = page;
  const seen = new Set(cardsOf(board).map((card) => card.card_key));
  const extra = distinct(page.cards, seen);
  return {
    ...board,
    columns: board.columns.map((column) => {
      if (column.member_id !== member) return column;
      const current = column.groups[group];
      const add = extra.slice(0, omitted(column, group));
      return {
        ...column,
        groups: {
          ...column.groups,
          [group]: {
            ...current,
            cards: [...current.cards, ...add],
            omitted_count: current.omitted_count - add.length,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
          },
        },
      };
    }),
  };
}

export function rememberServer(seen: Set<string>, cards: Card[]) {
  for (const card of cards) {
    if (card.card_type === "job" && card.message_id) seen.add(card.message_id);
  }
}

export function pending(
  entries: readonly OutboxEntry[],
  projectId: string,
  conversations: ReadonlyMap<string, ConversationDetail>,
  member: string,
  seen: ReadonlySet<string>,
) {
  return entries.filter(
    (entry) =>
      (entry.state === "queued" || entry.state === "sending" || entry.state === "paused_auth") &&
      conversations.get(entry.conversation_id)?.project_id === projectId &&
      entry.request.recipients.length === 1 &&
      entry.request.recipients[0]?.member_id === member &&
      !seen.has(entry.message_id),
  );
}

// サーバー側の順序を崩さない。仮カードは見出し件数には加えない。
export function mergeWaiting(cards: Card[], entries: OutboxEntry[]) {
  const result: (Card | OutboxEntry)[] = [...cards];
  for (const entry of entries) {
    const index = result.findIndex((item) => {
      const [time, key] =
        "card_key" in item
          ? ([Date.parse(item.created_at), item.card_key] as const)
          : ([item.enqueued_at, item.message_id] as const);
      return time > entry.enqueued_at || (time === entry.enqueued_at && key > entry.message_id);
    });
    result.splice(index < 0 ? result.length : index, 0, entry);
  }
  return result;
}

export function selectedIndex(columns: Column[], id: string | null, previous: number) {
  const index = columns.findIndex((column) => column.member_id === id);
  return index >= 0 ? index : Math.max(0, Math.min(previous, columns.length - 1));
}

export type Operation = {
  state: "sending" | "requested" | "unknown" | "refused" | "reported" | "verified";
  floor: number;
  observed: number;
  status: string;
};

// GET 発行時点の通番を表示オブジェクトに対応させる。古い表示は別の GET で解禁しない。
let sequence = 0;
export const beginRead = () => ++sequence;
const observedAt = new WeakMap<Card, number>();
export const cardTime = (card: Card, fallback: number) => observedAt.get(card) ?? fallback;
type Listener = () => void;

// The same owner as conversationSession: panes/windows share a guard, independent apps do not.
export function createOperations() {
  const versions = new WeakMap<object, number>();
  function recordRead(item: Card | Job, version: number, received: number) {
    versions.set(item, version);
    if ("card_key" in item) {
      observedAt.set(item, received);
      if (item.card_type === "job") reconcile(item.card_key, item.status, undefined, version);
    } else {
      reconcile(item.id, item.status, item.cancel_requested, version);
    }
  }

  const operations = new Map<string, Operation>();
  const listeners = new Set<Listener>();
  type Refresh = (project: string | null, jobId: string, boardOnly?: boolean) => void;
  const observers = new Set<Refresh>();

  function subscribeOperation(listener: Listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function observeResults(refresh: Refresh) {
    observers.add(refresh);
    return () => {
      observers.delete(refresh);
    };
  }

  function recheck(project: string | null, id: string, boardOnly = false) {
    for (const refresh of observers) refresh(project, id, boardOnly);
  }

  async function verifyOperation(project: string | null, id: string) {
    const owner = operations.get(id);
    if (!owner || owner.state === "sending") return;
    recheck(project, id);
    if (owner.state === "verified") return;
    const version = beginRead();
    try {
      const { job } = await fetchJobDetail(id, new AbortController().signal);
      if (operations.get(id) === owner) recordRead(job, version, Date.now());
    } catch {
      // 応答不明のまま再照会を残す。
    }
  }

  function operationFor(id: string) {
    return operations.get(id);
  }

  function mark(id: string, value: Operation) {
    operations.set(id, value);
    for (const listener of listeners) listener();
  }

  function result(id: string, state: Operation["state"], status: string) {
    const floor = ++sequence;
    mark(id, { state, status, floor, observed: floor });
  }

  function reconcile(id: string, status: string, requested?: boolean, version = beginRead()) {
    const op = operations.get(id);
    if (!op || op.state === "sending" || version <= op.floor) return;
    if (version <= op.observed && !["cancelled", "completed", "failed"].includes(status)) return;
    const known = op.state !== "unknown" && op.state !== "refused";
    if (known && op.status !== status) {
      // 取消確定を古い GET で巻き戻さない。claim 後に同一ジョブの queued も復活させない。
      if (["completed", "cancelled", "failed"].includes(op.status) || status === "queued") return;
    }
    if (op.state === "unknown" && requested === undefined && isMoving(status)) return;
    const keep = op.state === "requested" && op.status === status;
    const state = isMoving(status) && (requested || keep) ? "requested" : "verified";
    mark(id, {
      status,
      state,
      observed: Math.max(version, op.observed),
      floor: status !== op.status ? version : op.floor,
    });
  }

  function permits(id: string, status: string, item?: object) {
    const op = operations.get(id);
    return (
      isMoving(status) &&
      (!op ||
        (op.state === "verified" &&
          op.status === status &&
          !!item &&
          (versions.get(item) ?? -1) >= op.floor))
    );
  }

  function beginCancel(id: string, status: string) {
    result(id, "sending", status);
  }

  function finishCancel(
    project: string | null,
    id: string,
    status: string,
    receipt: { status: string; cancel_requested?: boolean | null } | "refused" | "unknown",
  ) {
    if (typeof receipt === "string") result(id, receipt, status);
    else
      result(
        id,
        receipt.cancel_requested && isMoving(receipt.status) ? "requested" : "reported",
        receipt.status,
      );
    recheck(project, id);
  }

  async function cancel(project: string | null, id: string, status: string, item?: Card | Job) {
    if (!permits(id, status, item)) return;
    beginCancel(id, status);
    let receipt: Parameters<typeof finishCancel>[3];
    try {
      receipt = await cancelJob(id);
    } catch (error) {
      receipt = isExplicitJobRefusal(error) ? "refused" : "unknown";
    }
    finishCancel(project, id, status, receipt);
  }

  function confirmConversation(
    snapshot: {
      job_id: string;
      status: string;
      cancel_requested: boolean;
    },
    version: number,
  ) {
    versions.set(snapshot, version);
    const uncertain = operations.get(snapshot.job_id)?.state === "unknown";
    if (!uncertain || snapshot.cancel_requested || !isMoving(snapshot.status)) {
      reconcile(snapshot.job_id, snapshot.status, snapshot.cancel_requested, version);
    }
    for (const listener of listeners) listener();
  }

  return {
    recordRead,
    observeResults,
    recheck,
    operationFor,
    subscribeOperation,
    verifyOperation,
    reconcile,
    permits,
    beginCancel,
    finishCancel,
    cancel,
    confirmConversation,
  };
}

export type Operations = ReturnType<typeof createOperations>;
const sessions = new WeakMap<object, Operations>();
export function operationsFor(engine: object) {
  let scope = sessions.get(engine);
  if (!scope) {
    scope = createOperations();
    sessions.set(engine, scope);
  }
  return scope;
}

// Isolated store consumers without an application provider (pure unit tests).
export const standalone = createOperations();
export const {
  recordRead,
  observeResults,
  recheck,
  operationFor,
  subscribeOperation,
  verifyOperation,
  reconcile,
  permits,
  beginCancel,
  finishCancel,
  cancel,
} = standalone;

const titles = new Map<string, { version: number; title: string }>();
const titleObservers = new Set<Listener>();
const titleKey = (project: string, id: string) => JSON.stringify([project, id]);

export function subscribeTitles(listener: Listener) {
  titleObservers.add(listener);
  return () => {
    titleObservers.delete(listener);
  };
}

export function titleFor(project: string | null, id: string) {
  return project ? titles.get(titleKey(project, id))?.title : undefined;
}

export function rememberTitles(project: string, cards: Card[], version: number) {
  let changed = false;
  for (const card of cards) {
    if (card.card_type !== "job") continue;
    const key = titleKey(project, card.card_key);
    const prior = titles.get(key);
    if (prior && prior.version > version) continue;
    if (prior?.title !== card.title) changed = true;
    titles.set(key, { title: card.title, version });
  }
  if (changed) for (const notify of titleObservers) notify();
}

// 詳細には代表名がない。ボード未取得時は該当列・群だけを不透明カーソルで辿る。
export async function findTitle(job: Job, signal: AbortSignal) {
  const { id, target_member_id: member, project_id: project, status } = job;
  if (!project || !member) return;
  const group: Group | undefined =
    status === "queued"
      ? "waiting"
      : status === "running" || status === "handoff"
        ? "working"
        : status === "failed"
          ? "failed"
          : status === "completed" || status === "cancelled"
            ? "completed"
            : ["waiting_approval", "manual_review", "unresumable"].includes(status)
              ? "awaiting_action"
              : undefined;
  if (!group) return;
  const used = new Set<string>();
  let cursor: string | null = null;
  do {
    const version = beginRead();
    const page = await fetchBoardCards(project, member, group, cursor, signal);
    if (signal.aborted) return;
    const card = page.cards.find((row) => row.card_type === "job" && row.card_key === id);
    if (card) return rememberTitles(project, [card], version);
    cursor = page.next_cursor;
    if (!cursor || used.has(cursor)) return;
    used.add(cursor);
  } while (!signal.aborted);
}

type Position = {
  id: string | null;
  index: number;
  left: number;
  tops: Map<string, number>;
  seen: Set<string>;
};
const positions = new Map<string, Position>();

type Source = "conversations" | "members" | "assignments";
type Freshness = { at: number | null; failed: boolean };
type PageState = "busy" | "failed" | "retry";

export interface BoardState {
  data: Board | null;
  received: number;
  error: boolean;
  loading: boolean;
  pages: Map<string, PageState>;
  freshness: Record<Source, Freshness>;
  conversations: Map<string, ConversationDetail>;
  members: Map<string, ConversationMember>;
  assignments: string[];
  missingDirectory: boolean;
}

export function badge(state: BoardState) {
  return state.error ? undefined : state.data?.action_required_total;
}

// One chain owns its own signal, independently of the five-second head read.
type Chain = {
  owner: AbortController;
  base: string;
  target: number;
  restarts: number;
};

function basis(col: Column, group: Group) {
  const part = col.groups[group];
  return JSON.stringify([
    col.member_id,
    group,
    part.next_cursor,
    part.total_count,
    part.omitted_count,
    group === "completed"
      ? [col.groups.completed.window_days, col.groups.completed.older_count]
      : null,
    part.cards.map((c) => [
      c.card_key,
      c.card_type,
      c.status,
      c.created_at,
      c.started_at,
      group === "completed" || group === "failed" || group === "awaiting_action"
        ? c.updated_at
        : null,
    ]),
  ]);
}

export class BoardStore {
  readonly project: string;
  readonly position: Position;
  private state: BoardState = {
    data: null,
    received: 0,
    error: false,
    loading: false,
    pages: new Map(),
    conversations: new Map(),
    members: new Map(),
    assignments: [],
    missingDirectory: true,
    freshness: {
      conversations: { at: null, failed: false },
      members: { at: null, failed: false },
      assignments: { at: null, failed: false },
    },
  };
  private readonly subscribers = new Set<Listener>();
  private generation = new AbortController();
  private directory: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private readonly depths = new Map<string, number>();
  private readonly inflight = new Map<string, Chain>();
  private readonly manual = new Set<string>();
  private readonly wanted = new Map<string, number>();
  private readonly sources = {
    members: new Map<string, ConversationMember>(),
    assignments: new Map<string, ConversationMember>(),
  };
  private readonly blocked = new Set<string>();
  private head: Board | null = null;
  // When the most recent head load *started* (review round 4, item 7-A).
  // A response is only known to reflect events up to its start, never up
  // to its arrival: a load that started before a confirmed approval
  // success may still carry the pre-approval state whenever it lands.
  private loadStartedAt = 0;
  // Causal counterpart of loadStartedAt (review round 5, item 7-A): the
  // shared monotonic counter's value when the most recent head load
  // started. A debt/resolution created after that point carries a larger
  // seq and can never be discharged by this load, even if the device
  // clock moved backwards in between (timestamps alone misjudge that).
  private loadStartOrder = 0;
  // Start order/time of the most recent load whose data was actually
  // ACCEPTED by this board (round 6, item 7-A). Coverage of debts and
  // shared resolutions is judged against this — never against a load
  // that merely *started*: a load still in flight (or one that goes on
  // to fail) proves nothing about the data this board displays, and
  // discharging a debt/resolution at issuance loses the refresh when
  // that load then fails.
  private coveredOrder = 0;
  private coveredAt = 0;
  // Number of head loads this store has started; used to tell whether a
  // landed load started after a debt/resolution was first observed.
  private loadsStarted = 0;
  // Shared approval successes already *covered* by a load of this board
  // (item 7-B), the ones still waiting for a covering load, and the
  // coalesced refresh they may have scheduled. A resolution is marked
  // handled only once a load that started after it has landed — marking
  // it at first sight would lose the refresh when the ordering check
  // itself was fooled (round 5, item 7-A).
  private readonly handledResolutions = new Set<string>();
  private readonly pendingResolutions = new Map<
    string,
    { seq: number; at: number; observedLoads: number }
  >();
  private resolutionTimer: ReturnType<typeof setTimeout> | undefined;
  // Debts this store has already triggered a refresh for, keyed by the
  // debt's causal identity: a debt is removed from storage only by a
  // load that covers it, never by the store that merely observed it, so
  // one board paying/clearing cannot silently discharge another board's
  // still-unpaid debt (round 5, item 7-C). The map value is the load
  // counter at first trigger, for the landed-load backstop below. A
  // failed load releases the trigger (round 6, item 7-C), so a later
  // notification can trigger the paying refresh again.
  private readonly triggeredDebts = new Map<string, number>();

  readonly operations: Operations;
  constructor(projectId: string, operations = standalone) {
    this.operations = operations;
    this.project = projectId;
    this.position = positions.get(projectId) ?? {
      id: null,
      index: 0,
      left: 0,
      tops: new Map(),
      seen: new Set(),
    };
    positions.set(projectId, this.position);
  }

  snapshot = () => this.state;
  subscribe = (listener: Listener) => {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  };
  private update(patch: Partial<BoardState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.subscribers) listener();
  }

  start = () => {
    this.running = true;
    const restore = () => {
      clearTimeout(this.timer);
      if (!document.hidden) {
        void this.loadDirectory();
        void this.refresh();
      }
    };
    const unsubscribe = this.operations.observeResults((project) => {
      if (project === this.project && !document.hidden) void this.refresh();
    });
    // §4-3 (review item 7): a confirmed approval success whose project was
    // unknown (old record, detail already closed) leaves a persisted board
    // refresh debt. Pay it from the board's own loaded data — independent
    // of the detail component's lifetime.
    // Review round 4, item 7-B: the board also watches the shared
    // resolutions themselves, so a success confirmed by another tab is
    // detected even when no detail for the job is open on this board.
    const unsubscribeDebts = subscribeUnconfirmedApprovals(() => {
      this.payBoardRefreshDebts();
      this.checkSharedResolutions();
    });
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("online", restore);
    restore();
    return () => {
      this.running = false;
      clearTimeout(this.timer);
      clearTimeout(this.resolutionTimer);
      this.generation.abort();
      for (const chain of this.inflight.values()) chain.owner.abort();
      this.inflight.clear();
      this.directory?.abort();
      unsubscribe();
      unsubscribeDebts();
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("online", restore);
    };
  };

  // Discharges persisted board-refresh debts for jobs this board displays.
  // A load *started* at/after the success already reflects it (or a later
  // state), so the debt simply ends; data from a load started earlier is
  // refreshed — its arrival time proves nothing, because the request may
  // have been issued before the success landed (round 4, item 7-A).
  // `pageArrivals` (item 7-C) carries the fetch start of cards an extra
  // page just delivered: a job that only became visible through that page
  // is judged against the page's start, not the head load's.
  private payBoardRefreshDebts(
    pageArrivals?: Array<{ cards: Card[]; startedAt: number; startedOrder?: number }>,
  ) {
    const data = this.state.data;
    if (!data || !this.running) return;
    const jobs = new Set(
      cardsOf(data)
        .filter((card) => card.card_type === "job")
        .map((card) => card.card_key),
    );
    // Round 7, item 7-C: whether this board has APPROVAL-WAITING
    // content it has not loaded yet (an unloaded page the debt's job
    // may sit on — approval debts only ever concern that group, and
    // scoping the check to it keeps unrelated pagination, e.g. the
    // completed history, from making every stray debt this board's
    // business).
    const hasUnloaded = data.columns.some((col) => {
      const part = col.groups.awaiting_action;
      return part.omitted_count > 0 || part.has_more || part.total_count > part.cards.length;
    });
    let needed = false;
    for (const debt of loadPendingBoardRefreshes()) {
      const arrival = pageArrivals?.find((entry) =>
        entry.cards.some((card) => card.card_type === "job" && card.card_key === debt.job_id),
      );
      // Coverage is judged causally when the debt carries a seq (round 5,
      // item 7-A): a load/page that started before the debt was created
      // does not cover it, whatever the wall clock says. For head data
      // the comparison is against the latest load that has actually
      // LANDED (coveredOrder/coveredAt), not the latest one started —
      // an in-flight or failed load discharges nothing (round 6, 7-A).
      // Debts written before seq existed fall back to the start-time
      // comparison against that same landed load.
      // Round 8, item 7-C: the connection/project check comes FIRST,
      // before any discharge. A load of a DIFFERENT project (Q) never
      // covers project P's debt — it does not reflect P's approval
      // result — so it must neither discharge the debt nor be treated
      // as its payment, however its start order compares. (Round 7 put
      // the covered check first, and a Q load landing after P's debt
      // was created silently erased it.)
      if (!jobs.has(debt.job_id) && !arrival) {
        const addressed = loadAllApprovalResolutions().find((r) => r.job_id === debt.job_id);
        if (addressed?.project_id) {
          if (addressed.project_id !== this.project) continue;
        } else if (!hasUnloaded) {
          continue;
        }
      }
      const covered =
        debt.seq !== undefined
          ? (arrival ? (arrival.startedOrder ?? 0) : this.coveredOrder) >= debt.seq
          : (arrival ? arrival.startedAt : this.coveredAt) >= debt.at;
      const key = `${debt.job_id}:${debt.seq ?? debt.at}`;
      if (covered) {
        // Round 9, item 7-C: "covered" by a load of THIS board is not
        // enough on its own — the load must cover the debt's TARGET
        // project. When the target project is known (from the shared
        // resolution), only this board's loads count if it IS that
        // project; a different project's board — even one that also has
        // unloaded awaiting-action cards — never discharges the debt.
        // When the project is still unknown, discharge requires proof
        // the job belongs to this board at all: its card is among this
        // board's loaded cards (head data or the arriving page). An
        // unknown-project debt may still TRIGGER a refresh above (the
        // job might sit on an unloaded page here), but triggering is
        // not discharging: the trigger mark is dropped without clearing
        // so settleAfterLandedLoad cannot erase it either, and a later
        // notification — e.g. the one carrying the project backfill —
        // re-evaluates it.
        const addressed = loadAllApprovalResolutions().find((r) => r.job_id === debt.job_id);
        const dischargeable =
          jobs.has(debt.job_id) || arrival
            ? true
            : addressed?.project_id
              ? addressed.project_id === this.project
              : false;
        if (dischargeable) {
          // Only a covering load discharges the debt. A store that merely
          // observed it leaves it in place for other boards (item 7-C).
          clearPendingBoardRefresh(debt.job_id);
          this.triggeredDebts.delete(key);
        }
        // Round 10, item 10-B: a debt that is NOT dischargeable here
        // (its target project cannot be proven to be this board) keeps
        // BOTH its persisted record and its trigger mark. Dropping the
        // mark while keeping the record — as the round-9 code did —
        // made the next landed load's settle drop the mark and the
        // accept() that followed re-trigger the same debt forever:
        // every successful board GET scheduled another one. With the
        // mark kept, this board never re-issues for the same debt; a
        // later notification that proves the project (a backfill) or
        // loads the job's card re-evaluates discharge above.
        continue;
      }
      // Round 7, item 7-C: a debt is NOT skipped just because this board
      // has not loaded the job's card — the success changed this board's
      // totals whether or not the card sits on a loaded page, and
      // skipping it stranded the debt forever. But a debt with no
      // connection to this board must not trigger (or abort) this
      // board's loads: the connection is either a shared resolution
      // addressed to this board's project, or unloaded board content
      // the job may sit on. A debt provably addressed to a DIFFERENT
      // project is always skipped (checked above, before discharge).
      if (!this.triggeredDebts.has(key)) {
        this.triggeredDebts.set(key, this.loadsStarted);
        needed = true;
      }
    }
    if (needed && !document.hidden) void this.refresh();
  }

  // Stop condition for inconsistent order information (round 6, item
  // 10): a load that started after a pending resolution / triggered debt
  // was first observed necessarily started after it was published /
  // created, so once that load LANDS successfully its data reflects it —
  // even when the shared counter is inconsistent (e.g. a resolution seq
  // the counter can no longer reach) and the seq comparison can never
  // be satisfied. Settling on landing bounds the extra GETs to the one
  // refresh that was triggered after observation; without it, every
  // landed load would schedule another forever.
  private settleAfterLandedLoad() {
    for (const [key, pending] of this.pendingResolutions) {
      if (pending.observedLoads < this.loadsStarted) {
        this.handledResolutions.add(key);
        this.pendingResolutions.delete(key);
      }
    }
    for (const [key, observedLoads] of this.triggeredDebts) {
      if (observedLoads < this.loadsStarted) {
        const jobId = key.slice(0, key.lastIndexOf(":"));
        // Round 9, item 7-C: landing alone never discharges a debt.
        // Re-check coverage at landing time — the target project may
        // have become known WHILE the load was in flight (a shared
        // resolution backfilled with its project_id): a known project
        // discharges only on its own project's board; an unknown one
        // only when the job's card is among this board's loaded cards.
        const addressed = loadAllApprovalResolutions().find((r) => r.job_id === jobId);
        const data = this.state.data;
        const onThisBoard =
          data !== null &&
          cardsOf(data).some((card) => card.card_type === "job" && card.card_key === jobId);
        const dischargeable = addressed?.project_id
          ? addressed.project_id === this.project
          : onThisBoard;
        if (dischargeable) {
          clearPendingBoardRefresh(jobId);
          this.triggeredDebts.delete(key);
        }
        // Round 10, item 10-B: when the debt is NOT dischargeable, its
        // persisted record is kept (round 9, item 7-C) AND its trigger
        // mark is kept too. Deleting the mark here while the record
        // survived let the accept() right after this settle treat the
        // debt as never-triggered and issue another refresh — and that
        // load's settle deleted the mark again, so a debt whose order
        // information can never satisfy the coverage comparison (a
        // legacy at-only debt after a clock rollback, or a debt seq
        // above the shared counter) made every landed GET schedule
        // the next one indefinitely. Keeping the mark bounds the
        // extra GETs to the one refresh triggered on first observation;
        // the debt is re-evaluated for DISCHARGE (not re-triggering)
        // on every later notification and landing.
      }
    }
  }

  // Review round 4, item 7-B: a confirmed success shared by another tab
  // (or by a detail that has since closed) owes this board a re-read when
  // the board displays the job with data from a load that started before
  // the success. The refresh is coalesced on a zero timer: a detail in
  // this same tab that received the success itself starts its own board
  // re-read synchronously (operations.recheck), and that load — started
  // at/after the success — then satisfies this check instead of doubling
  // the GET (optional item A).
  private checkSharedResolutions() {
    const data = this.state.data;
    if (!data || !this.running) return;
    const jobs = new Set(
      cardsOf(data)
        .filter((card) => card.card_type === "job")
        .map((card) => card.card_key),
    );
    // Round 5, item 7-B: watch every shared success, not only the ones
    // whose job card this board has already loaded. A success addressed
    // to this board's project (the project saved in the record at send
    // time, carried by the resolution) owes this board a re-read even
    // when the job sits on an unloaded page — the board's totals include
    // it. Resolutions without a project (older records) keep the
    // loaded-card rule.
    for (const shared of loadAllApprovalResolutions()) {
      if (shared.resolution !== "success") continue;
      const addressed =
        shared.project_id !== undefined
          ? shared.project_id === this.project
          : jobs.has(shared.job_id);
      if (!addressed) continue;
      const key = `${shared.job_id}:${shared.operation_id}`;
      if (this.handledResolutions.has(key)) continue;
      // Covered only by a load that *started after* the success was
      // published AND has landed — judged by the causal seq against the
      // latest landed load (round 6, item 7-A), never discharged merely
      // for having been seen, and never by an in-flight load. A
      // resolution without a seq (round 6, item 10-B) is never treated
      // as covered by wall-clock comparison; the landed-load backstop in
      // settleAfterLandedLoad handles it after one refresh.
      const covered = shared.seq > 0 ? this.coveredOrder >= shared.seq : false;
      if (covered) {
        this.handledResolutions.add(key);
        this.pendingResolutions.delete(key);
        continue;
      }
      if (!this.pendingResolutions.has(key))
        this.pendingResolutions.set(key, {
          seq: shared.seq,
          at: shared.at,
          observedLoads: this.loadsStarted,
        });
    }
    if (!this.pendingResolutions.size) return;
    clearTimeout(this.resolutionTimer);
    this.resolutionTimer = setTimeout(() => {
      if (!this.running || document.hidden) return;
      // A load started after the pending resolutions (e.g. the detail's
      // own direct recheck, optional item A) may already cover them:
      // re-evaluate coverage instead of doubling the GET.
      for (const [key, pending] of this.pendingResolutions) {
        const covered = pending.seq > 0 ? this.coveredOrder >= pending.seq : false;
        if (covered) {
          this.handledResolutions.add(key);
          this.pendingResolutions.delete(key);
        }
      }
      if (!this.pendingResolutions.size) return;
      void this.refresh();
    }, 0);
  }

  loadDirectory = async () => {
    this.directory?.abort();
    const owner = new AbortController();
    this.directory = owner;
    const publish = (source: Source, failed: boolean, rows?: Map<string, ConversationDetail>) => {
      if (owner.signal.aborted) return;
      const previous = this.state.freshness[source];
      const freshness = {
        ...this.state.freshness,
        [source]: { at: failed ? previous.at : Date.now(), failed },
      };
      const { members, assignments } = this.sources;
      const people =
        freshness.assignments.at !== null && freshness.assignments.at > (freshness.members.at ?? 0)
          ? new Map([...members, ...assignments])
          : new Map([...assignments, ...members]);
      if (source === "conversations" && failed) {
        this.blocked.clear();
        this.schedule();
      }
      this.update({
        freshness,
        missingDirectory: Object.values(freshness).some((v) => v.failed || v.at === null),
        conversations: rows ?? this.state.conversations,
        members: people,
        assignments: [...assignments.keys()],
      });
    };
    await Promise.all([
      listConversations(owner.signal).then(
        (rows) => {
          if (owner.signal.aborted) return;
          const ours = rows.filter((c) => c.project_id === this.project);
          publish("conversations", false, new Map(ours.map((row) => [row.id, row])));
          if (this.head && this.running) {
            if (this.blocked.size) {
              this.blocked.clear();
              this.schedule();
            }
            void this.checkQueue(this.head, this.generation.signal);
          }
        },
        () => publish("conversations", true),
      ),
      fetchMembers(true, owner.signal).then(
        (rows) => {
          if (owner.signal.aborted) return;
          this.sources.members = new Map(rows.map((row) => [row.id, row]));
          publish("members", false);
        },
        () => publish("members", true),
      ),
      fetchProjectMembers(this.project, owner.signal).then(
        (rows) => {
          if (owner.signal.aborted) return;
          const ours = rows.filter((row) => row.project_id === this.project);
          this.sources.assignments = new Map(ours.map((row) => [row.member_id, row.member]));
          publish("assignments", false);
        },
        () => publish("assignments", true),
      ),
    ]);
  };

  private schedule() {
    clearTimeout(this.timer);
    if (!this.running || !this.head || !shouldPoll(this.head, !document.hidden, this.blocked))
      return;
    this.timer = setTimeout(() => {
      if (!document.hidden) void this.refresh();
    }, POLL_MS);
  }

  private async checkQueue(data: Board, signal: AbortSignal) {
    if (!this.running || signal.aborted || document.hidden) return;
    const source = this.state.freshness.conversations;
    if (source.at === null || source.failed) return;
    const directory = this.state.conversations;
    const work = new Map<string, Card[]>();
    for (const col of data.columns) {
      const { waiting, working } = col.groups;
      if (
        omitted(col, "working") ||
        omitted(col, "waiting") ||
        working.cards.some((job) => job.card_type === "job")
      )
        return;
      for (const card of waiting.cards) {
        if (card.card_type !== "job" || card.status !== "queued") continue;
        if (!card.conversation_id || !directory.has(card.conversation_id)) return;
        const jobs = work.get(card.conversation_id) ?? [];
        jobs.push(card);
        work.set(card.conversation_id, jobs);
      }
    }
    for (const [id, jobs] of work) {
      const conv = directory.get(id);
      if (!conv || signal.aborted || document.hidden || this.head !== data) return;
      try {
        if (!(await blockedQueue(id, conv.last_server_seq, jobs, signal))) return;
      } catch {
        return;
      }
    }
    if (
      signal.aborted ||
      this.head !== data ||
      directory !== this.state.conversations ||
      this.state.freshness.conversations !== source ||
      document.hidden
    )
      return;
    for (const jobs of work.values()) {
      for (const card of jobs) this.blocked.add(card.card_key);
    }
    if (!shouldPoll(data, true, this.blocked)) clearTimeout(this.timer);
  }

  private page(key: string, phase?: PageState) {
    const pages = new Map(this.state.pages);
    if (phase) pages.set(key, phase);
    else pages.delete(key);
    this.update({ pages });
  }

  private place(data: Board, source: Column, group: Group) {
    return {
      ...data,
      columns: data.columns.map((col) =>
        col.member_id !== source.member_id
          ? col
          : { ...col, groups: { ...col.groups, [group]: source.groups[group] } },
      ),
    };
  }

  private valid(column: Column, group: Group) {
    const part = column.groups[group];
    return (
      part.cards.length + part.omitted_count === part.total_count &&
      (group !== "completed" || part.total_count >= column.groups.completed.older_count) &&
      (!omitted(column, group) || (part.has_more && !!part.next_cursor))
    );
  }

  // 先頭は即時反映。再読する群だけ直近表示を保ち、移動先が判明したカードは残さない。
  private async accept(head: Board, version: number, signal: AbortSignal, repair: boolean) {
    const received = Date.now();
    // This load has landed: its start order/time now define what this
    // board's data can cover (round 6, item 7-A), and anything observed
    // before this load started is settled by its arrival (item 10).
    this.coveredOrder = this.loadStartOrder;
    this.coveredAt = this.loadStartedAt;
    this.settleAfterLandedLoad();
    const cards = cardsOf(head);
    const known = new Map(cards.map((card) => [card.card_key, card]));
    this.head = head;
    this.blocked.clear();
    rememberServer(this.position.seen, cards);
    rememberTitles(this.project, cards, version);
    for (const item of cards) this.operations.recordRead(item, version, received);
    let data = head;
    const pages = new Map<string, PageState>();
    const reads: Array<() => Promise<void>> = [];
    let conflict = false;
    const active = new Set<string>();
    const forget = (key: string) => {
      this.inflight.get(key)?.owner.abort();
      this.inflight.delete(key);
      this.depths.delete(key);
      this.wanted.delete(key);
      this.manual.delete(key);
    };
    for (const column of head.columns) {
      const member = column.member_id;
      const old = this.state.data?.columns.find((c) => c.member_id === member);
      for (const group of groups) {
        const key = pageKey(member, group);
        active.add(key);
        const depth = this.wanted.get(key) ?? this.depths.get(key) ?? 0;
        const chain = this.inflight.get(key);
        const same = chain && chain.base === basis(column, group) && chain.target === depth;
        if (chain && (!same || !this.valid(column, group))) {
          chain.owner.abort();
          this.inflight.delete(key);
        }
        if (!this.valid(column, group)) {
          pages.set(key, "retry");
          if (!this.manual.has(key) && repair) conflict = true;
          else this.manual.add(key);
          continue;
        }
        if (!omitted(column, group)) {
          forget(key);
          continue;
        }
        if (!depth && !this.manual.has(key)) {
          continue;
        }
        if (old && this.depths.has(key)) {
          const before = old.groups[group];
          const kept = before.cards.filter((card) => {
            const next = known.get(card.card_key);
            return !next || (next.member_id === member && next.group === group);
          });
          data = this.place(
            data,
            {
              ...old,
              groups: { ...old.groups, [group]: { ...before, cards: kept } },
            },
            group,
          );
        }
        if (this.manual.has(key) || (chain && !same && chain.restarts >= 2)) {
          this.manual.add(key);
          pages.set(key, "retry");
          continue;
        }
        pages.set(key, "busy");
        if (!same) {
          reads.push(() =>
            this.launch(head, column, group, 0, depth, repair, chain ? chain.restarts + 1 : 0),
          );
        }
      }
    }
    for (const key of new Set([
      ...this.depths.keys(),
      ...this.wanted.keys(),
      ...this.inflight.keys(),
      ...this.manual,
    ])) {
      if (!active.has(key)) forget(key);
    }
    const pos = this.position;
    pos.index = selectedIndex(data.columns, pos.id, pos.index);
    pos.id = data.columns[pos.index]?.member_id ?? null;
    this.update({ data, pages, loading: false, received, error: false });
    this.payBoardRefreshDebts();
    this.checkSharedResolutions();
    this.schedule();
    const started = reads.map((read) => read());
    if (conflict && repair) return this.load(false);
    void this.checkQueue(head, signal);
    await Promise.all(started);
  }

  refresh = () => this.load(true);

  private async load(repair: boolean): Promise<void> {
    clearTimeout(this.timer);
    this.generation.abort();
    this.generation = new AbortController();
    const { signal } = this.generation;
    const version = beginRead();
    this.loadsStarted += 1;
    this.loadStartedAt = Date.now();
    this.loadStartOrder = currentOrderSeq();
    this.update({ loading: true });
    try {
      const head = await fetchBoard(this.project, signal);
      if (!signal.aborted) await this.accept(head, version, signal, repair);
    } catch {
      if (signal.aborted) return;
      // Round 6, item 7-C: a failed load pays nothing. Release the debt
      // triggers it may have carried so a later notification can trigger
      // the paying refresh again, instead of the surviving persisted
      // debt being suppressed forever by a stale trigger mark.
      this.triggeredDebts.clear();
      this.blocked.clear();
      const pages = new Map(this.state.pages);
      for (const [key, phase] of pages) {
        if (phase === "busy" && !this.inflight.has(key)) {
          this.manual.add(key);
          pages.set(key, "retry");
        }
      }
      this.update({ error: true, loading: false, pages });
      this.schedule();
    }
  }

  pageState(member: string, group: Group) {
    return this.state.pages.get(pageKey(member, group));
  }

  private launch(
    start: Board,
    col: Column,
    group: Group,
    depth: number,
    target: number,
    repair: boolean,
    restarts: number,
  ) {
    const member = col.member_id;
    const key = pageKey(member, group);
    const chain: Chain = {
      owner: new AbortController(),
      base: basis(col, group),
      target,
      restarts,
    };
    this.inflight.set(key, chain);
    // Timeout also settles the operation when a transport ignores abort.
    let finish: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => {
      finish = () => resolve();
    });
    const signal = chain.owner.signal;
    signal.addEventListener("abort", finish, { once: true });
    const timer = setTimeout(() => {
      if (this.inflight.get(key) !== chain) return;
      this.inflight.delete(key);
      this.manual.add(key);
      chain.owner.abort();
      this.page(key, "retry");
    }, 30_000);
    const reading = this.expand(start, member, group, depth, target, signal, repair);
    return Promise.race([reading, cancelled]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      if (this.inflight.get(key) === chain) this.inflight.delete(key);
    });
  }

  private async expand(
    start: Board,
    member: string,
    group: Group,
    depth: number,
    target: number,
    signal: AbortSignal,
    repair: boolean,
  ): Promise<void> {
    const key = pageKey(member, group);
    const cursors = new Set<string>();
    let data = start;
    let count = depth;
    const arrivals: Array<{
      cards: Card[];
      version: number;
      received: number;
      startedAt: number;
      startedOrder: number;
    }> = [];
    try {
      while (count < target) {
        const col = data.columns.find((c) => c.member_id === member);
        if (!col || !omitted(col, group)) break;
        const cursor = col.groups[group].next_cursor;
        if (!cursor || cursors.has(cursor)) throw new PageConflict();
        cursors.add(cursor);
        const version = beginRead();
        const startedAt = Date.now();
        const startedOrder = currentOrderSeq();
        const page = await fetchBoardCards(this.project, member, group, cursor, signal);
        if (signal.aborted) return;
        const received = Date.now();
        const next = appendPage(data, page);
        const part = next.columns.find((c) => c.member_id === member);
        const added = part?.groups[group].cards.slice(col.groups[group].cards.length);
        const remainingAll = col.groups[group].omitted_count - page.cards.length;
        if (
          remainingAll < 0 ||
          page.has_more !== remainingAll > 0 ||
          !part ||
          !added?.length ||
          added.length !== page.cards.length ||
          !this.valid(part, group) ||
          (!part.groups[group].omitted_count && page.has_more)
        )
          throw new PageConflict();
        arrivals.push({ cards: added, version, received, startedAt, startedOrder });
        data = next;
        count++;
      }
      const latest = this.state.data;
      const column = data.columns.find((c) => c.member_id === member);
      if (!column || !latest || signal.aborted) return;
      const head = this.head;
      const current = head?.columns.find((col) => col.member_id === member);
      const chain = this.inflight.get(key);
      if (!chain || chain.owner.signal !== signal || !current || !head) return;
      if (chain.base !== basis(current, group)) throw new PageConflict();
      const prefix = current.groups[group].cards;
      const extra = column.groups[group].cards.slice(prefix.length);
      const ids = new Set(
        cardsOf(latest)
          .filter((row) => row.member_id !== member || row.group !== group)
          .map((row) => row.card_key),
      );
      if (column.groups[group].cards.some((card) => ids.has(card.card_key)))
        throw new PageConflict();
      for (const arrival of arrivals) {
        rememberServer(this.position.seen, arrival.cards);
        rememberTitles(this.project, arrival.cards, arrival.version);
        for (const card of arrival.cards)
          this.operations.recordRead(card, arrival.version, arrival.received);
      }
      this.depths.set(key, count);
      this.wanted.delete(key);
      const pages = new Map(this.state.pages);
      pages.delete(key);
      const updated = this.place(
        latest,
        {
          ...column,
          groups: {
            ...column.groups,
            [group]: { ...column.groups[group], cards: [...prefix, ...extra] },
          },
        },
        group,
      );
      this.inflight.delete(key);
      this.update({ data: updated, pages });
      // Review round 4, item 7-C: a job that only became visible through
      // this extra page may already carry a board-refresh debt; page
      // arrivals pay debts too, judged by when the page fetch started.
      this.payBoardRefreshDebts(arrivals);
      this.checkSharedResolutions();
    } catch (error) {
      if (signal.aborted) return;
      this.inflight.delete(key);
      if (error instanceof PageConflict) {
        this.page(key, "retry");
        if (repair) await this.load(false);
        else this.manual.add(key);
      } else if (depth === 0 && this.depths.has(key)) {
        this.manual.add(key);
        this.page(key, "retry");
      } else {
        this.wanted.delete(key);
        this.page(key, "failed");
      }
    }
  }

  async more(member: string, group: Group) {
    const key = pageKey(member, group);
    const data = this.state.data;
    const col = data?.columns.find((c) => c.member_id === member);
    const phase = this.state.pages.get(key);
    if (!data || !col || this.state.loading || phase === "busy") return;
    if (phase === "retry") {
      this.manual.delete(key);
      return this.load(false);
    }
    if (!omitted(col, group)) return;
    const depth = this.depths.get(key) ?? 0;
    this.wanted.set(key, depth + 1);
    this.page(key, "busy");
    const base = this.head?.columns.find((item) => item.member_id === member);
    if (!base) return this.load(false);
    await this.launch(data, base, group, depth, depth + 1, true, 0);
  }
}
