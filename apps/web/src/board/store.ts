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
  return Math.max(
    0,
    col.groups[key].omitted_count - (key === "completed" ? col.groups.completed.older_count : 0),
  );
}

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
  const extra = distinct(
    page.cards.filter(
      (card) => group !== "completed" || Date.parse(card.updated_at) >= cutoff(board, member),
    ),
    seen,
  );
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
const versions = new WeakMap<object, number>();
const observedAt = new WeakMap<Card, number>();
export const cardTime = (card: Card, fallback: number) => observedAt.get(card) ?? fallback;
export function recordRead(item: Card | Job, version: number, received: number) {
  versions.set(item, version);
  if ("card_key" in item) {
    observedAt.set(item, received);
    if (item.card_type === "job") reconcile(item.card_key, item.status, undefined, version);
  } else {
    reconcile(item.id, item.status, item.cancel_requested, version);
  }
}

type Listener = () => void;
const operations = new Map<string, Operation>();
const listeners = new Set<Listener>();
type Refresh = (project: string | null, jobId: string, boardOnly?: boolean) => void;
const observers = new Set<Refresh>();

export function subscribeOperation(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function observeResults(refresh: Refresh) {
  observers.add(refresh);
  return () => {
    observers.delete(refresh);
  };
}

export function recheck(project: string | null, id: string, boardOnly = false) {
  for (const refresh of observers) refresh(project, id, boardOnly);
}

export async function verifyOperation(project: string | null, id: string) {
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

export function operationFor(id: string) {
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

export function reconcile(id: string, status: string, requested?: boolean, version = beginRead()) {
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

export function permits(id: string, status: string, item?: Card | Job) {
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

export function beginCancel(id: string, status: string) {
  result(id, "sending", status);
}

export function finishCancel(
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

export async function cancel(
  project: string | null,
  id: string,
  status: string,
  item?: Card | Job,
) {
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
  if (!project || !member || titleFor(project, id) !== undefined) return;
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
    missingDirectory: false,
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
  private readonly wanted = new Map<string, number>();
  private readonly sources = {
    members: new Map<string, ConversationMember>(),
    assignments: new Map<string, ConversationMember>(),
  };
  private readonly blocked = new Set<string>();
  private head: Board | null = null;

  constructor(projectId: string) {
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
    const unsubscribe = observeResults((project) => {
      if (project === this.project && !document.hidden) void this.refresh();
    });
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("online", restore);
    restore();
    return () => {
      this.running = false;
      clearTimeout(this.timer);
      this.generation.abort();
      this.directory?.abort();
      unsubscribe();
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("online", restore);
    };
  };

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
      this.update({
        freshness,
        missingDirectory: Object.values(freshness).some((v) => v.failed),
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
    if (signal.aborted || this.head !== data || directory !== this.state.conversations) return;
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
      (group !== "completed" || part.omitted_count >= column.groups.completed.older_count) &&
      (!omitted(column, group) || (part.has_more && !!part.next_cursor))
    );
  }

  // 先頭は即時反映。再読する群だけ直近表示を保ち、移動先が判明したカードは残さない。
  private async accept(head: Board, version: number, signal: AbortSignal, repair: boolean) {
    const received = Date.now();
    const cards = cardsOf(head);
    const known = new Map(cards.map((card) => [card.card_key, card]));
    this.head = head;
    this.blocked.clear();
    rememberServer(this.position.seen, cards);
    rememberTitles(this.project, cards, version);
    for (const item of cards) recordRead(item, version, received);
    let data = head;
    const pages = new Map<string, PageState>();
    const reads: Array<() => Promise<void>> = [];
    let conflict = false;
    for (const column of head.columns) {
      const member = column.member_id;
      const old = this.state.data?.columns.find((c) => c.member_id === member);
      for (const group of groups) {
        const key = pageKey(member, group);
        const depth = this.wanted.get(key) ?? this.depths.get(key) ?? 0;
        if (!this.valid(column, group)) {
          pages.set(key, "retry");
          conflict = true;
          continue;
        }
        if (!depth || !omitted(column, group)) {
          this.depths.delete(key);
          this.wanted.delete(key);
          continue;
        }
        if (old && this.depths.has(key)) {
          const before = old.groups[group];
          const kept = before.cards.filter((card) => {
            const next = known.get(card.card_key);
            return (
              (!next || (next.member_id === member && next.group === group)) &&
              (group !== "completed" || Date.parse(card.updated_at) >= cutoff(head, member))
            );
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
        pages.set(key, "busy");
        reads.push(() => this.expand(head, member, group, 0, depth, signal, repair));
      }
    }
    const pos = this.position;
    pos.index = selectedIndex(data.columns, pos.id, pos.index);
    pos.id = data.columns[pos.index]?.member_id ?? null;
    this.update({ data, pages, loading: false, received, error: false });
    this.schedule();
    if (conflict && repair) return this.load(false);
    void this.checkQueue(head, signal);
    await Promise.all(reads.map((read) => read()));
  }

  refresh = () => this.load(true);

  private async load(repair: boolean): Promise<void> {
    clearTimeout(this.timer);
    this.generation.abort();
    this.generation = new AbortController();
    const { signal } = this.generation;
    const version = beginRead();
    this.update({ loading: true });
    try {
      const head = await fetchBoard(this.project, signal);
      if (!signal.aborted) await this.accept(head, version, signal, repair);
    } catch {
      if (signal.aborted) return;
      const pages = new Map(this.state.pages);
      for (const [key, value] of pages) {
        if (value === "busy") pages.set(key, "retry");
      }
      this.blocked.clear();
      this.update({ error: true, loading: false, pages });
      this.schedule();
    }
  }

  pageState(member: string, group: Group) {
    return this.state.pages.get(pageKey(member, group));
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
    const arrivals: Array<{ cards: Card[]; version: number; received: number }> = [];
    try {
      while (count < target) {
        const col = data.columns.find((c) => c.member_id === member);
        if (!col || !omitted(col, group)) break;
        const cursor = col.groups[group].next_cursor;
        if (!cursor || cursors.has(cursor)) throw new PageConflict();
        cursors.add(cursor);
        const version = beginRead();
        const page = await fetchBoardCards(this.project, member, group, cursor, signal);
        if (signal.aborted) return;
        const received = Date.now();
        rememberServer(this.position.seen, page.cards);
        const next = appendPage(data, page);
        const part = next.columns.find((c) => c.member_id === member);
        const recent = page.cards.filter(
          (row) => group !== "completed" || Date.parse(row.updated_at) >= cutoff(data, member),
        );
        const added = part?.groups[group].cards.slice(col.groups[group].cards.length);
        const remainingAll = col.groups[group].omitted_count - page.cards.length;
        if (
          remainingAll < 0 ||
          page.has_more !== remainingAll > 0 ||
          !part ||
          !added?.length ||
          added.length !== recent.length ||
          !this.valid(part, group) ||
          (omitted(part, group) && page.cards.length !== recent.length) ||
          (!part.groups[group].omitted_count && page.has_more)
        )
          throw new PageConflict();
        arrivals.push({ cards: added, version, received });
        data = next;
        count++;
      }
      const latest = this.state.data;
      const column = data.columns.find((c) => c.member_id === member);
      if (!column || !latest || signal.aborted) return;
      const ids = new Set(
        cardsOf(latest)
          .filter((row) => row.member_id !== member || row.group !== group)
          .map((row) => row.card_key),
      );
      if (column.groups[group].cards.some((card) => ids.has(card.card_key)))
        throw new PageConflict();
      for (const arrival of arrivals) {
        rememberTitles(this.project, arrival.cards, arrival.version);
        for (const card of arrival.cards) recordRead(card, arrival.version, arrival.received);
      }
      this.depths.set(key, count);
      this.wanted.delete(key);
      const pages = new Map(this.state.pages);
      pages.delete(key);
      const updated = this.place(latest, column, group);
      this.update({ data: updated, pages });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof PageConflict) {
        this.page(key, "retry");
        if (repair) await this.load(false);
      } else if (depth === 0 && this.depths.has(key)) {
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
    if (phase === "retry") return this.load(false);
    if (!omitted(col, group)) return;
    const depth = this.depths.get(key) ?? 0;
    this.wanted.set(key, depth + 1);
    this.page(key, "busy");
    await this.expand(data, member, group, depth, depth + 1, this.generation.signal, true);
  }
}
