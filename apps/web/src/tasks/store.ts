import * as api from "./api";
import type { Day, Position, Snapshot, Status, Task } from "./types";

const tokyo = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function today(at = new Date()) {
  return tokyo.format(at);
}
export const shift = (date: string, days: number) =>
  new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
export const midnightDelay = (date = new Date()) =>
  Date.parse(shift(today(date), 1) + "T00:00:00+09:00") - date.getTime();
export const needsZone = (zone = Intl.DateTimeFormat().resolvedOptions().timeZone) =>
  zone !== "Asia/Tokyo";
const formatter = new Intl.DateTimeFormat("ja-JP", {
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "short",
  timeZone: "Asia/Tokyo",
});
export function label(date: Day) {
  return date === null
    ? "日付未指定"
    : formatter
        .format(new Date(date + "T00:00:00Z"))
        .replace("(", "（")
        .replace(")", "）");
}
export function empty(s: Snapshot) {
  if (s.day === null) return "日付未指定のタスクはありません";
  if (!s.any) return "タスクはまだありません";
  return s.undated ? "日付未指定のタスクがあります" : "この日のタスクはありません";
}
export type Adjacent = { id: string; position: Position };
export function position(
  rows: readonly { id: string }[],
  key: string,
  to: number,
): Adjacent | null {
  const at = rows.findIndex((r) => r.id === key);
  if (at < 0 || to === at || !Number.isInteger(to) || to < 0 || to >= rows.length) return null;
  const others = rows.filter((r) => r.id !== key);
  return {
    id: key,
    position: { before_task_id: others[to - 1]?.id ?? null, after_task_id: others[to]?.id ?? null },
  };
}
export function ordered<T extends { id: string }>(rows: readonly T[], move: Adjacent) {
  const row = rows.find((r) => r.id === move.id);
  if (!row) return null;
  const rest = rows.filter((r) => r.id !== move.id);
  const { before_task_id: prev, after_task_id: next } = move.position;
  const at = prev === null ? 0 : rest.findIndex((r) => r.id === prev) + 1;
  if ((prev !== null && at === 0) || (rest[at]?.id ?? null) !== next) return null;
  rest.splice(at, 0, row);
  return rest;
}
export function sameRows(a: Task[], b: Task[]) {
  return (
    a.length === b.length &&
    a.every((row, i) => row.id === b[i]?.id && row.revision === b[i]?.revision)
  );
}
type Intent =
  | { kind: "sort"; id: string; order: string[]; revision: number; version: number }
  | { kind: "status"; id: string; status: Status; revision: number; version: number | null };
// At most identify the requested effect. Never infer authorship, failure or a POST ID from a list.
export function observed(snapshot: Snapshot, intent: Intent) {
  const row = snapshot.rows.find((t) => t.id === intent.id);
  if (
    !row ||
    row.revision !== intent.revision + 1 ||
    (intent.version !== null && snapshot.version !== intent.version + 1)
  )
    return false;
  if (intent.kind === "status") return row.status === intent.status;
  return (
    intent.order.length === snapshot.rows.length &&
    intent.order.every((id, i) => snapshot.rows[i]?.id === id)
  );
}
const sortConflict =
  "一覧が更新されたため、並び順を保存できませんでした。最新の一覧で位置を選び直してください";
export type Lock = "edit" | "notes" | "drag";
type State = {
  day: Day;
  data: Snapshot | null;
  loading: boolean;
  belowFloor: boolean;
  failed: boolean;
  last: number;
  locked: Lock | null;
  fresh: boolean;
  saving: boolean;
  optimistic: Task[] | null;
  syncing: boolean;
  notice: string;
  message: string;
  unverified: Intent | null;
  destination?: { day: Day } | undefined;
  focusId: string | null;
};
function initial(day: Day): State {
  return {
    day,
    data: null,
    loading: false,
    belowFloor: false,
    failed: false,
    last: 0,
    locked: null,
    fresh: false,
    saving: false,
    optimistic: null,
    syncing: false,
    notice: "",
    message: "",
    unverified: null,
    focusId: null,
  };
}
export function canSort(s: State) {
  return (
    !!s.data &&
    s.data.rows.length > 1 &&
    s.day !== null &&
    !s.locked &&
    !s.saving &&
    !s.loading &&
    !s.belowFloor &&
    !s.failed &&
    !s.syncing &&
    !s.unverified
  );
}
export class TaskStore {
  private listeners = new Set<() => void>();
  private state = initial(today());
  private seq = 0;
  private dragOwner?: symbol;
  private controller?: AbortController;
  private floors = new Map<string, number>();
  private history = new Map<Day, State>();
  private active = 0;
  private epoch = 0;
  private positions = new Map<Day, number>();
  private visited = false;
  constructor(private fetchList: typeof api.read = api.read) {}
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  snapshot = () => this.state;
  private put(p: Partial<State>) {
    this.state = { ...this.state, ...p };
    this.listeners.forEach((f) => {
      f();
    });
  }
  private cancel() {
    ++this.seq;
    this.controller?.abort();
  }
  remember(y: number) {
    this.positions.set(this.state.day, y);
  }
  scroll() {
    return this.positions.get(this.state.day) ?? 0;
  }
  enter() {
    if (!this.visited) {
      this.state = initial(today());
      this.visited = true;
    }
    this.active++;
    void this.refresh();
    return () => {
      this.active--;
      if (this.active === 0) {
        this.cancel();
        this.put({ locked: null, loading: false });
      }
    };
  }
  select(day: Day, focusId: string | null = null) {
    if (this.state.saving) return false;
    this.visited = true;
    this.cancel();
    this.epoch++;
    this.history.set(this.state.day, {
      ...this.state,
      loading: false,
      locked: null,
      notice: "",
      focusId: null,
    });
    const cached = this.history.get(day);
    this.put({
      ...initial(day),
      ...cached,
      destination: undefined,
      belowFloor: this.isBelowFloor(day, cached?.data),
      focusId,
    });
    if (this.active) void this.refresh();
    return true;
  }
  consumeFocus() {
    this.put({ focusId: null });
  }
  private isBelowFloor(day: Day, data?: Snapshot | null) {
    return day !== null && !!data && (data.version ?? 0) < (this.floors.get(day) ?? 0);
  }
  floor(day: Day, version: number | null) {
    if (day === null || version === null) return;
    this.floors.set(day, Math.max(this.floors.get(day) ?? 0, version));
    if (day === this.state.day && this.isBelowFloor(day, this.state.data))
      this.put({ belowFloor: true });
  }
  async refresh() {
    const s = this.state;
    if (s.saving) return;
    this.cancel();
    const seq = this.seq,
      ctl = new AbortController();
    this.controller = ctl;
    this.put({ loading: true });
    try {
      const value = await this.fetchList(s.day, ctl.signal);
      if (this.seq !== seq) return;
      const { data, locked, unverified } = this.state;
      if (
        value.day !== s.day ||
        (value.version ?? 0) < Math.max(data?.version ?? 0, this.floors.get(s.day ?? "") ?? 0)
      )
        throw new Error("stale");
      const changed =
        !!data &&
        (!sameRows(data.rows, value.rows) ||
          data.version !== value.version ||
          data.any !== value.any ||
          data.undated !== value.undated);
      if (locked) {
        this.put({ loading: false, failed: false, fresh: this.state.fresh || changed });
        return;
      }
      const matched = unverified && observed(value, unverified);
      this.put({
        data: value,
        belowFloor: false,
        loading: false,
        failed: false,
        last: Date.now(),
        fresh: false,
        optimistic: null,
        syncing: false,
        notice: changed ? "一覧を更新しました" : this.state.notice,
        ...(matched ? { unverified: null, message: "指定した変更を最新の一覧で確認しました" } : {}),
      });
    } catch {
      if (seq === this.seq) this.put({ loading: false, failed: true, optimistic: null });
    }
  }
  lock(reason: Lock, owner?: symbol) {
    if (
      !this.state.data ||
      this.state.failed ||
      this.state.belowFloor ||
      this.state.locked ||
      this.state.saving ||
      this.state.syncing ||
      this.state.unverified
    )
      return false;
    if (reason === "drag" && (!owner || !canSort(this.state))) return false;
    this.dragOwner = owner;
    this.put({ locked: reason, notice: "" });
    return true;
  }
  // A stale drop must not release a newer grab, even on the same day and row.
  private matchesDrag(owner?: symbol) {
    return (this.state.locked === "drag" ? this.dragOwner : undefined) === owner;
  }
  unlock(owner?: symbol, message = this.state.message) {
    if (!this.matchesDrag(owner)) return false;
    this.put({ locked: null, message });
    void this.refresh();
    return true;
  }
  // Child dialogs own input. A response can invalidate a date, never close a different editor.
  begin() {
    if (this.state.saving) return null;
    this.cancel();
    this.put({ saving: true, loading: false, message: "", destination: undefined });
    const epoch = this.epoch;
    return (patch: Partial<State> = {}) => {
      if (epoch !== this.epoch) return;
      this.cancel();
      this.put({ saving: false, ...patch });
      void this.refresh();
    };
  }
  async sort(move: Adjacent, owner?: symbol) {
    const { data, locked } = this.state;
    if (!this.matchesDrag(owner)) return;
    if (this.state.belowFloor) {
      if (locked === "drag") this.unlock(owner, sortConflict);
      return;
    }
    if (
      !data ||
      data.version === null ||
      (locked && locked !== "drag") ||
      (!locked && !canSort(this.state))
    )
      return;
    const row = data.rows.find((t) => t.id === move.id),
      next = ordered(data.rows, move);
    if (!row || !next || sameRows(next, data.rows)) {
      if (locked) this.unlock(owner);
      return;
    }
    const finish = this.begin();
    if (!finish) return;
    this.put({ locked: null, optimistic: next });
    try {
      const result = await api.reorder(row, data.version, move.position);
      this.floor(data.day, result.list_version);
      finish({ syncing: true, optimistic: null });
    } catch (e) {
      const message =
        e instanceof api.Refusal
          ? e.status === 409
            ? sortConflict
            : "並び順を保存できませんでした：" + e.code
          : "並び順を保存できたか確認中";
      finish({
        message,
        optimistic: null,
        syncing: true,
        unverified:
          e instanceof api.Refusal
            ? null
            : {
                kind: "sort",
                id: row.id,
                revision: row.revision,
                version: data.version,
                order: next.map((r) => r.id),
              },
      });
    }
  }
  async status(row: Task, status: Status) {
    const { data, syncing, unverified, locked, failed, belowFloor } = this.state;
    if (
      !data ||
      locked ||
      failed ||
      belowFloor ||
      syncing ||
      unverified ||
      row.status === status ||
      !data.rows.includes(row)
    )
      return;
    const finish = this.begin();
    if (!finish) return;
    try {
      const value = await api.patch(row, { status });
      this.floor(data.day, value.list_version);
      finish({ syncing: true });
    } catch (e) {
      const rejected = e instanceof api.Refusal;
      finish({
        syncing: true,
        message: rejected
          ? "タスクを保存できませんでした：" + e.code + "。最新の内容を確認して選び直してください"
          : "タスクを保存できたか確認中",
        unverified: rejected
          ? null
          : { kind: "status", id: row.id, status, version: data.version, revision: row.revision },
      });
    }
  }
  dismissUnknown() {
    if (!this.state.failed && !this.state.loading)
      this.put({
        unverified: null,
        message: "前回の操作結果は未確認です。最新の一覧から操作してください",
      });
  }
  invalidate() {
    this.cancel();
    if (this.active) void this.refresh();
  }
}
export const tasks = new TaskStore();
