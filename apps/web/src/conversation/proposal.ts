import { invalid, request } from "../tasks/api";
import { count, id, isDay, type Option, record, type Task, text } from "../tasks/types";

type Ref = { task_id: string; expected_revision: number } | { item_key: string };
type Base = { item_key: string };
type Add = Base & {
  title: string;
  project_id?: string | null;
  description_md?: string | null;
  estimated_sec?: number | null;
};
type Delegate = Add & { owner_member_id: string };
type Order = Base & { ordered_tasks: Ref[] };
type Link = Base & { task: Ref; document_id: string };
export type Item =
  | (Add & { kind: "add" })
  | (Delegate & { kind: "delegate" })
  | (Order & { kind: "order" })
  | (Link & { kind: "link" });
export type Proposal = { target_date: string; base_list_version: number; items: Item[] };
function reference(v: unknown): v is Ref {
  return (
    record(v) &&
    ((id(v.item_key) && !("task_id" in v) && !("expected_revision" in v)) ||
      (id(v.task_id) && count(v.expected_revision) && !("item_key" in v)))
  );
}
function add(v: unknown): v is Add {
  return (
    record(v) &&
    id(v.item_key) &&
    text(v.title) &&
    (v.project_id === null || v.project_id === undefined || id(v.project_id)) &&
    (v.description_md == null || typeof v.description_md === "string") &&
    (v.estimated_sec == null || count(v.estimated_sec))
  );
}
export function parseProposal(raw: string | null | undefined): Proposal | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!record(v) || !isDay(v.target_date) || !count(v.base_list_version)) return null;
    const { add_user_tasks: a, reorder_user_tasks: b, delegate_ai_tasks: c, link_documents: d } = v;
    if (
      !Array.isArray(a) ||
      !Array.isArray(b) ||
      !Array.isArray(c) ||
      !Array.isArray(d) ||
      b.length > 1
    )
      return null;
    const items: Item[] = [];
    for (const x of a) {
      if (!add(x)) return null;
      items.push({ ...x, kind: "add" });
    }
    for (const y of c) {
      const x: unknown = y;
      if (!add(x) || !("owner_member_id" in x) || !id(x.owner_member_id)) return null;
      items.push({ ...x, owner_member_id: x.owner_member_id, kind: "delegate" });
    }
    const added = new Set(items.filter((x) => x.kind === "add").map((x) => x.item_key));
    const defined = new Set(items.map((x) => x.item_key));
    for (const x of b) {
      if (
        !record(x) ||
        !id(x.item_key) ||
        !Array.isArray(x.ordered_tasks) ||
        !x.ordered_tasks.length ||
        !x.ordered_tasks.every(reference)
      )
        return null;
      const keys = new Set<string>();
      for (const r of x.ordered_tasks) {
        if ("item_key" in r && !added.has(r.item_key)) return null;
        const key = "item_key" in r ? "add:" + r.item_key : "id:" + r.task_id;
        if (keys.has(key)) return null;
        keys.add(key);
      }
      items.push({ item_key: x.item_key, kind: "order", ordered_tasks: x.ordered_tasks });
    }
    for (const x of d) {
      if (
        !record(x) ||
        !id(x.item_key) ||
        !id(x.document_id) ||
        !reference(x.task) ||
        ("item_key" in x.task && !defined.has(x.task.item_key))
      )
        return null;
      items.push({ item_key: x.item_key, kind: "link", document_id: x.document_id, task: x.task });
    }
    if (!items.length || new Set(items.map((i) => i.item_key)).size !== items.length) return null;
    return { target_date: v.target_date, base_list_version: v.base_list_version, items };
  } catch {
    return null;
  }
}
// Shared predicate for rendering and receiving; neither path authorizes writes.
export function proposalFromResponse(message: {
  readonly sender_type: string;
  readonly delivery_status: string;
  readonly structured_actions_json?: string | null | undefined;
}) {
  return message.sender_type === "ai_member" && message.delivery_status === "completed"
    ? parseProposal(message.structured_actions_json)
    : null;
}

export function comparison(base: number, version?: number) {
  return version === undefined
    ? "一覧の基準を確認できません"
    : version === base
      ? "取得した一覧と基準が一致"
      : version > base
        ? "提案後に一覧が更新されました"
        : "取得済みの一覧版と基準が一致しません";
}
export const resultLabel = {
  applied: "反映済み",
  already_applied: "反映済みとして扱いました",
  conflict: "競合で未反映",
  requires_reconfirmation: "再確認が必要",
  invalid_item: "項目が不正",
  dependency_unmet: "依存項目が未反映",
} as const;
export type Result = {
  item_key: string;
  status: keyof typeof resultLabel;
  reason?: string | null;
  task_id?: string;
  job_id?: string;
  document_id?: string;
};
export type Operation = {
  proposal_id: string;
  expected_list_version: number;
  operation_id: string;
  selection: { mode: "all" } | { mode: "selected"; item_keys: string[] };
  approval_basis: { kind: "card" };
};
type Receipt = {
  proposal_id: string;
  operation_id: string;
  target_date: string;
  list_version: number;
  results: Result[];
};
export type History = { pending: Operation | null; receipts: Receipt[] };
export function succeeded(r?: Result) {
  return r?.status === "applied" || r?.status === "already_applied";
}
export function latest(h: History) {
  const map = new Map<string, Result>();
  for (const r of h.receipts)
    for (const item of r.results)
      if (!succeeded(map.get(item.item_key))) map.set(item.item_key, item);
  return map;
}
export function dependencies(item: Item): string[] {
  const refs = item.kind === "link" ? [item.task] : item.kind === "order" ? item.ordered_tasks : [];
  return refs.flatMap((r) => ("item_key" in r ? [r.item_key] : []));
}
type State = "承認可能" | "反映済み" | "要再提案・再確認" | "依存待ち";
export function derive(p: Proposal, h: History, picks: ReadonlySet<string> | null) {
  const current = latest(h);
  const states = new Map<string, State>(),
    selected = new Set<string>();
  const added = p.items.some((i) => i.kind === "add" && succeeded(current.get(i.item_key)));
  for (const i of p.items) {
    const key = i.item_key,
      r = current.get(key),
      needs = dependencies(i);
    let status: State;
    if (succeeded(r)) status = "反映済み";
    else if ((r && r.status !== "dependency_unmet") || (i.kind === "order" && added))
      status = "要再提案・再確認";
    else if (needs.some((k) => !succeeded(current.get(k)) && !selected.has(k))) status = "依存待ち";
    else status = "承認可能";
    states.set(key, status);
    if (status === "承認可能" && (!picks || picks.has(key))) selected.add(key);
  }
  const all = Array.from(states.values()),
    n = all.filter((s) => s === "反映済み").length;
  const card =
    n === all.length
      ? "反映完了"
      : !all.includes("承認可能")
        ? "要再提案"
        : n > 0
          ? "一部反映済み"
          : "承認待ち";
  return { current, states, card, selected };
}
export function operation(
  proposal_id: string,
  p: Proposal,
  h: History,
  picks: ReadonlySet<string> | null,
): Operation {
  const keys = Array.from(derive(p, h, picks).selected);
  if (h.pending || !keys.length) throw new Error("反映対象を選び直してください");
  return {
    proposal_id,
    operation_id: crypto.randomUUID(),
    expected_list_version: p.base_list_version,
    approval_basis: { kind: "card" },
    selection:
      picks === null && keys.length === p.items.length
        ? { mode: "all" }
        : { mode: "selected", item_keys: keys },
  };
}
function result(x: unknown): x is Result {
  return (
    record(x) &&
    id(x.item_key) &&
    typeof x.status === "string" &&
    Object.hasOwn(resultLabel, x.status) &&
    [x.task_id, x.job_id, x.document_id].every((v) => v === undefined || v === null || id(v)) &&
    (x.reason == null || typeof x.reason === "string")
  );
}
function receipt(x: unknown, p: Proposal, key: string): x is Receipt {
  if (
    !record(x) ||
    x.proposal_id !== key ||
    !id(x.operation_id) ||
    x.target_date !== p.target_date ||
    !count(x.list_version) ||
    !Array.isArray(x.results) ||
    !x.results.every(result) ||
    !x.results.length
  )
    return false;
  const ids = new Set(p.items.map((i) => i.item_key));
  return x.results.every((r) => ids.delete(r.item_key));
}
export async function apply(p: Proposal, op: Operation) {
  const x = await request("tasks/apply-organization", undefined, "POST", op);
  if (!receipt(x, p, op.proposal_id) || x.operation_id !== op.operation_id) return invalid();
  const keys = new Set(
    op.selection.mode === "all" ? p.items.map((i) => i.item_key) : op.selection.item_keys,
  );
  if (x.results.length !== keys.size || !x.results.every((r) => keys.has(r.item_key)))
    return invalid();
  return x;
}
export function itemKeys(op: Operation, p: Proposal) {
  return op.selection.mode === "all" ? p.items.map((i) => i.item_key) : op.selection.item_keys;
}
export function merge(history: History, x: Receipt): History {
  if (
    history.pending?.operation_id !== x.operation_id ||
    history.receipts.some((r) => r.operation_id === x.operation_id)
  )
    return history;
  return { pending: null, receipts: [...history.receipts, x] };
}
function restore(key: string, p: Proposal, raw: string | null): History {
  const empty = { pending: null, receipts: [] };
  if (!raw) return empty;
  try {
    const v: unknown = JSON.parse(raw);
    if (
      !record(v) ||
      v.signature !== JSON.stringify(p) ||
      !Array.isArray(v.receipts) ||
      !v.receipts.every((r: unknown): r is Receipt => receipt(r, p, key))
    )
      return empty;
    const h: History = { pending: null, receipts: v.receipts };
    const op = v.pending;
    if (
      !record(op) ||
      op.proposal_id !== key ||
      op.expected_list_version !== p.base_list_version ||
      !id(op.operation_id) ||
      h.receipts.some((x) => x.operation_id === op.operation_id) ||
      !record(op.approval_basis) ||
      op.approval_basis.kind !== "card" ||
      !record(op.selection)
    )
      return h;
    const s = op.selection;
    const choices = derive(p, h, null).selected;
    if (
      s.mode === "all"
        ? choices.size !== p.items.length
        : s.mode !== "selected" ||
          !Array.isArray(s.item_keys) ||
          !s.item_keys.length ||
          new Set(s.item_keys).size !== s.item_keys.length ||
          !s.item_keys.every((v: unknown) => id(v) && choices.has(v))
    )
      return h;
    if (
      s.mode === "selected" &&
      Array.isArray(s.item_keys) &&
      derive(p, h, new Set(s.item_keys as string[])).selected.size !== s.item_keys.length
    )
      return h;
    h.pending = {
      proposal_id: key,
      expected_list_version: p.base_list_version,
      operation_id: op.operation_id,
      approval_basis: { kind: "card" },
      selection:
        s.mode === "all"
          ? { mode: "all" }
          : { mode: "selected", item_keys: s.item_keys as string[] },
    };
    return h;
  } catch {
    return empty;
  }
}
// Multiple renderings of one message share the operation and lock.
export function newJournal(key: string, p: Proposal) {
  const name = "t25:organization:" + key;
  const listeners = new Set<() => void>();
  const read = () => {
    try {
      return restore(key, p, sessionStorage.getItem(name));
    } catch {
      return restore(key, p, null);
    }
  };
  type Attempt = {
    operation: Operation;
    phase: "sending" | "unknown" | "rejected";
    replay: boolean;
  };
  const initial = read();
  const initialAttempt: Attempt | null = initial.pending
    ? { operation: initial.pending, phase: "unknown", replay: true }
    : null;
  let state = {
    history: initial,
    busy: false,
    error: "",
    volatile: false,
    attempt: initialAttempt,
    settledHere: false,
  };
  function update(
    history: History,
    busy: boolean,
    attempt: Attempt | null,
    error = "",
    settledHere = false,
  ) {
    let volatile = false;
    try {
      sessionStorage.setItem(name, JSON.stringify({ signature: JSON.stringify(p), ...history }));
    } catch {
      volatile = true;
    }
    state = { history, busy, error, volatile, attempt, settledHere };
    listeners.forEach((f) => {
      f();
    });
  }
  return {
    snapshot: () => state,
    subscribe: (f: () => void) => {
      listeners.add(f);
      return () => {
        listeners.delete(f);
      };
    },
    start(expected: History, op: Operation) {
      if (state.busy || expected !== state.history || (expected.pending && expected.pending !== op))
        return false;
      update({ ...expected, pending: op }, true, {
        operation: op,
        phase: "sending",
        replay: expected.pending !== null,
      });
      return true;
    },
    finish(x: Receipt) {
      const next = merge(state.history, x);
      if (next !== state.history) update(next, false, null, "", true);
    },
    fail(rejected: boolean, message: string) {
      const attempt = state.attempt;
      if (!state.busy || !attempt || !state.history.pending) return;
      // Refusal of a replay does not identify the result of the original request.
      const clear = rejected && !attempt.replay;
      update(
        clear ? { ...state.history, pending: null } : state.history,
        false,
        { ...attempt, phase: clear ? "rejected" : "unknown" },
        message,
      );
    },
  };
}
const journals = new Map<string, ReturnType<typeof newJournal>>();
export function journalFor(key: string, p: Proposal) {
  const identity = JSON.stringify([key, p]);
  let j = journals.get(identity);
  if (!j) {
    j = newJournal(key, p);
    journals.set(identity, j);
  }
  return j;
}
export function resolveReference(
  ref: Ref,
  p: Proposal,
  rows: readonly Task[],
  fallback: string | null,
) {
  if ("task_id" in ref) {
    const row = rows.find((r) => r.id === ref.task_id);
    return row
      ? {
          id: row.id,
          title: row.title,
          day: row.scheduled_date,
          project: row.project_id,
          new: false,
        }
      : null;
  }
  const row = p.items.find((i) => i.item_key === ref.item_key);
  if (!row || !("title" in row)) return null;
  return {
    id: row.item_key,
    title: row.title,
    day: p.target_date,
    project: row.project_id === undefined ? fallback : row.project_id,
    new: true,
  };
}
export const memberName = (members: readonly Option[], key: string) =>
  members.find((m) => m.id === key)?.name ?? "委任先を取得できません";
