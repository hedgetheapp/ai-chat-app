import { fetchMembers, fetchProjectMembers, isExplicitJobRefusal } from "../conversation/api";
import type { ConversationDetail, ConversationMember } from "../conversation/types";
import type { OutboxEntry } from "../lib/outbox/types";
import { cancelJob, fetchBoard, fetchBoardCards, fetchJobDetail, listConversations } from "./api";
import { type Board, type Card, type Column, type Group, groups, type Page } from "./types";

export const POLL_MS = 5_000;
export const isMoving = (status: string) =>
  status === "queued" || status === "running" || status === "handoff";

export function cardsOf(board: Board) {
  return board.columns.flatMap((col) => groups.flatMap((key) => col.groups[key].cards));
}

// 同一会話で先行する判断待ちが確かめられる queued のみ除外。開始済みは追跡する。
export function shouldPoll(board: Board, visible: boolean) {
  if (!visible) return false;
  const jobs = cardsOf(board).filter((card) => card.card_type === "job");
  const blockers = jobs.filter((job) => job.group === "awaiting_action");
  return jobs.some((job) =>
    job.status === "queued"
      ? !blockers.some(
          (other) =>
            other.conversation_id &&
            other.conversation_id === job.conversation_id &&
            Date.parse(other.created_at) < Date.parse(job.created_at),
        )
      : isMoving(job.status),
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
  state: "sending" | "requested" | "unknown" | "refused" | "reported";
  status: string;
};

type Listener = () => void;
const operations = new Map<string, Operation>();
const listeners = new Set<Listener>();
type Refresh = (project: string | null, jobId: string) => void;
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

export function recheck(project: string | null, id: string) {
  for (const refresh of observers) refresh(project, id);
}

export async function verifyOperation(project: string | null, id: string) {
  const owner = operations.get(id);
  if (!owner || owner.state === "sending") return;
  recheck(project, id);
  if (owner.state !== "unknown") return;
  try {
    const { job } = await fetchJobDetail(id, new AbortController().signal);
    if (operations.get(id) !== owner) return;
    if (job.cancel_requested && isMoving(job.status)) {
      mark(id, { state: "requested", status: job.status });
    } else reconcile(id, job.status, job.cancel_requested);
  } catch {
    // GET も失敗。応答不明の表示と再照会だけを残す。
  }
}

export function operationFor(id: string) {
  return operations.get(id);
}

function mark(id: string, value: Operation | null) {
  if (value) operations.set(id, value);
  else operations.delete(id);
  for (const listener of listeners) listener();
}

// 新しい GET でのみ照合。カードには cancel_requested がないので同じ状態なら保持する。
export function reconcile(id: string, status: string, requested?: boolean) {
  const current = operations.get(id);
  if (!current || current.state === "sending") return;
  if (current.state === "refused" && status === current.status) return;
  if (requested && isMoving(status)) {
    if (current.state !== "requested" || status !== current.status) {
      mark(id, { state: "requested", status });
    }
    return;
  }
  if (current.state === "requested" && status === current.status && requested !== false) return;
  if (current.state === "unknown" && status === current.status && requested === undefined) return;
  mark(id, null);
}

export async function cancel(project: string | null, id: string, status: string) {
  const prior = operations.get(id);
  if (!isMoving(status) || (prior && prior.state !== "refused")) return;
  mark(id, { state: "sending", status });
  try {
    const receipt = await cancelJob(id);
    mark(id, {
      state: receipt.cancel_requested && isMoving(receipt.status) ? "requested" : "reported",
      status: receipt.status,
    });
  } catch (error) {
    mark(id, { state: isExplicitJobRefusal(error) ? "refused" : "unknown", status });
  }
  recheck(project, id);
}

type Position = {
  id: string | null;
  index: number;
  left: number;
  tops: Map<string, number>;
  seen: Set<string>;
};
const positions = new Map<string, Position>();

export interface BoardState {
  data: Board | null;
  received: number;
  error: boolean;
  loading: boolean;
  pages: Map<string, "busy" | "failed">;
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
  };
  private readonly subscribers = new Set<Listener>();
  private generation = new AbortController();
  private directory: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private depths = new Map<string, number>();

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
      if (project === this.project) void this.refresh();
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
    const [convs, members, assignments] = await Promise.allSettled([
      listConversations(owner.signal),
      fetchMembers(true, owner.signal),
      fetchProjectMembers(this.project, owner.signal),
    ]);
    if (owner.signal.aborted) return;
    const people = new Map<string, ConversationMember>();
    const assigned: string[] = [];
    if (assignments.status === "fulfilled") {
      for (const row of assignments.value) {
        if (row.project_id !== this.project) continue;
        assigned.push(row.member_id);
        people.set(row.member_id, row.member);
      }
    }
    if (members.status === "fulfilled") {
      for (const member of members.value) people.set(member.id, member);
    }
    this.update({
      conversations:
        convs.status === "fulfilled"
          ? new Map(convs.value.filter((c) => c.project_id === this.project).map((c) => [c.id, c]))
          : new Map(),
      members: people,
      assignments: assigned,
      missingDirectory: [convs, members, assignments].some((v) => v.status === "rejected"),
    });
  };

  private schedule() {
    clearTimeout(this.timer);
    if (!this.running || !this.state.data || !shouldPoll(this.state.data, !document.hidden)) return;
    this.timer = setTimeout(() => {
      if (!document.hidden) void this.refresh();
    }, POLL_MS);
  }

  private accept(data: Board) {
    const cards = cardsOf(data);
    rememberServer(this.position.seen, cards);
    for (const item of cards) {
      if (item.card_type === "job") reconcile(item.card_key, item.status);
    }
    const pos = this.position;
    pos.index = selectedIndex(data.columns, pos.id, pos.index);
    pos.id = data.columns[pos.index]?.member_id ?? null;
    this.update({ data, loading: false, received: Date.now(), error: false });
  }

  refresh = async () => {
    clearTimeout(this.timer);
    this.generation.abort();
    this.generation = new AbortController();
    const { signal } = this.generation;
    this.update({ loading: true, pages: new Map() });
    try {
      let data = await fetchBoard(this.project, signal);
      if (signal.aborted) return;
      // 前回展開したページ数を新しい先頭のカーソルから引き直して一括反映。
      const depths = new Map<string, number>();
      for (const column of data.columns) {
        for (const group of groups) {
          const key = pageKey(column.member_id, group);
          const requested = this.depths.get(key) ?? 0;
          for (let n = 0; n < requested; n++) {
            const col = data.columns.find((c) => c.member_id === column.member_id);
            const cursor = col?.groups[group].next_cursor;
            if (!col || !cursor || !omitted(col, group)) break;
            const page = await fetchBoardCards(this.project, col.member_id, group, cursor, signal);
            if (signal.aborted) return;
            data = appendPage(data, page);
            depths.set(key, n + 1);
          }
        }
      }
      this.depths = depths;
      this.accept(data);
    } catch {
      if (!signal.aborted) this.update({ error: true, loading: false });
    } finally {
      if (!signal.aborted) this.schedule();
    }
  };

  pageState(member: string, group: Group) {
    return this.state.pages.get(pageKey(member, group));
  }

  async more(member: string, group: Group) {
    const key = pageKey(member, group);
    const col = this.state.data?.columns.find((c) => c.member_id === member);
    if (!col || this.state.loading || !omitted(col, group) || this.state.pages.get(key) === "busy")
      return;
    const { signal } = this.generation;
    clearTimeout(this.timer);
    this.update({ pages: new Map(this.state.pages).set(key, "busy") });
    try {
      const cursor = col.groups[group].next_cursor;
      if (!cursor) throw new Error("Missing cursor");
      const page = await fetchBoardCards(this.project, member, group, cursor, signal);
      if (signal.aborted || !this.state.data) return;
      const data = appendPage(this.state.data, page);
      rememberServer(this.position.seen, page.cards);
      this.depths.set(key, (this.depths.get(key) ?? 0) + 1);
      const pages = new Map(this.state.pages);
      pages.delete(key);
      this.update({ data, pages });
    } catch {
      if (!signal.aborted) this.update({ pages: new Map(this.state.pages).set(key, "failed") });
    } finally {
      if (!signal.aborted && ![...this.state.pages.values()].includes("busy")) this.schedule();
    }
  }
}
