import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { DatePicker } from "./date-picker";
import { label, tasks } from "./store";
import {
  type Day,
  type Edit,
  type Fields,
  type Option,
  record,
  type Snapshot,
  type Status,
  statuses,
  type Task,
  task,
} from "./types";

type Basis = { row: Task; version: number | null };
type Target = { day: Day; version: number | null; error?: boolean };
export function conflict(row: Task, source: number | null, target: number | null, raw: unknown) {
  if (!record(raw)) return "版を確認できません。最新の一覧を確認してください";
  if (
    !task(raw.task) ||
    raw.task.id !== row.id ||
    raw.task.revision !== row.revision ||
    raw.task.scheduled_date !== row.scheduled_date
  )
    return "このタスクは別の操作で更新されました。最新の内容を確認してください";
  if (raw.from_list_version !== source)
    return "移動元の一覧が更新されました。最新の一覧を確認してください";
  if (raw.to_list_version !== target) return "移動先の一覧が更新されました。選び直してください";
  return "位置を確認できません。最新の一覧を確認してください";
}
export function diff(row: Task, values: Fields): Edit {
  const changed: Edit = {};
  if (row.title !== values.title) changed.title = values.title;
  if ((row.description_md ?? "") !== (values.description_md ?? ""))
    changed.description_md = values.description_md;
  if (row.project_id !== values.project_id) changed.project_id = values.project_id;
  if (row.estimated_sec !== values.estimated_sec) changed.estimated_sec = values.estimated_sec;
  return changed;
}
export async function saveExisting(
  base: Basis,
  fields: Fields,
  day: Day,
  target: number | null,
  partial: (next: Basis) => void,
  status: Status = base.row.status,
) {
  const changes = diff(base.row, fields);
  if (status !== base.row.status) changes.status = status;
  let current = base;
  if (Object.keys(changes).length) {
    const r = await api.patch(base.row, changes);
    current = { row: r.task, version: r.list_version };
    partial(current);
  }
  if (day !== current.row.scheduled_date) {
    const r = await api.move(current.row, day, current.version, target);
    return { day, moved: true, source: r.from_list_version, destination: r.to_list_version };
  }
  return { day, moved: false, source: current.version, destination: current.version };
}
function valueDay(s: Snapshot, row: Task | null) {
  return row ? row.scheduled_date : s.day;
}
export function TaskEditDialog({
  row,
  source,
  projects,
  busy,
  manageNotes,
}: {
  row: Task | null;
  source: Snapshot;
  projects: readonly Option[];
  busy: boolean;
  manageNotes?: (() => void) | undefined;
}) {
  const [base, setBase] = useState<Basis | null>(() =>
    row ? { row, version: source.version } : null,
  );
  const [title, setTitle] = useState(row?.title ?? ""),
    [desc, setDesc] = useState(row?.description_md ?? ""),
    [project, setProject] = useState(row?.project_id ?? "");
  const initialMinutes = row?.estimated_sec == null ? "" : String(row.estimated_sec / 60);
  const [minutes, setMinutes] = useState(initialMinutes);
  const [initialStatus] = useState<Status>(() => row?.status ?? "todo");
  // null means the user has not edited status; a concrete value is an explicit
  // choice even if it equals the original status after a partial save.
  const [statusIntent, setStatusIntent] = useState<Status | null>(null);
  const status = statusIntent ?? base?.row.status ?? initialStatus;
  const [day, choose] = useState<Day>(() => valueDay(source, row));
  const [target, setTarget] = useState<Target | null>(null);
  const [generation, reload] = useState(0);
  const [error, setError] = useState(""),
    [partial, setPartial] = useState(false);
  const [review, setReview] = useState(false),
    [latest, setLatest] = useState<Basis | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [sourceMissing, setSourceMissing] = useState(false);
  const op = useRef(""),
    pending = useRef(false);
  const destNeeded = !!base && day !== null && day !== base.row.scheduled_date;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 日付を選び直した時に移動先の版を取り直す起動条件として generation を依存に意図的に含める
  useEffect(() => {
    if (!destNeeded || day === null) return;
    const c = new AbortController();
    void api
      .dated(day, c.signal)
      .then((x) => {
        if (!c.signal.aborted) setTarget({ day, version: x.version });
      })
      .catch(() => {
        if (!c.signal.aborted) setTarget({ day, version: null, error: true });
      });
    return () => c.abort();
  }, [day, destNeeded, generation]);
  const select = (d: Day) => {
    setTarget(null);
    choose(d);
    reload((n) => n + 1);
  };
  const ready = !destNeeded || (target?.day === day && target.version !== null && !target.error);
  async function current(basis: Basis) {
    const now = await api.read(basis.row.scheduled_date);
    const item = now.rows.find((t) => t.id === basis.row.id);
    if (!item) return null;
    return { row: item, version: now.version };
  }
  async function reviewLatest() {
    if (!base) return;
    try {
      const next = await current(base);
      setLatest(next);
      setSourceMissing(!next);
    } catch {
      setError("最新の内容を取得できませんでした。もう一度確認してください");
    }
  }
  async function save() {
    if (!ready || busy || pending.current || review) return;
    if (!title.trim()) {
      setError("タイトルを入力してください");
      return;
    }
    if (
      minutes !== "" &&
      (!/^\d+$/.test(minutes) || !Number.isSafeInteger(Number(minutes) * 60)) &&
      !(base && minutes === initialMinutes)
    ) {
      setError("見積は分単位の整数で入力してください");
      return;
    }
    const values: Fields = {
      title: title.trim(),
      description_md: desc,
      project_id: project || null,
      estimated_sec:
        minutes === ""
          ? null
          : minutes === initialMinutes && row
            ? row.estimated_sec
            : Number(minutes) * 60,
    };
    const finish = tasks.begin();
    if (!finish) return;
    pending.current = true;
    setError("");
    const desiredStatus = statusIntent ?? base?.row.status;
    let afterPatch = base,
      step = base
        ? Object.keys(diff(base.row, values)).length || desiredStatus !== base.row.status
          ? "edit"
          : "move"
        : "add";
    const dest = destNeeded ? (target?.version ?? null) : null;
    try {
      if (!base) {
        if (!op.current || uncertain) op.current = crypto.randomUUID();
        const r = await api.add(day, values, op.current);
        tasks.floor(day, r.list_version);
        finish({
          locked: null,
          syncing: true,
          message: day === source.day ? "追加しました" : label(day) + "に追加しました",
          destination: day === source.day ? undefined : { day },
        });
      } else {
        const saved = await saveExisting(
          base,
          values,
          day,
          dest,
          (next) => {
            setPartial(true);
            afterPatch = next;
            setBase(next);
            tasks.floor(next.row.scheduled_date, next.version);
            step = "move";
          },
          desiredStatus,
        );
        tasks.floor(base.row.scheduled_date, saved.source);
        tasks.floor(saved.day, saved.destination);
        finish({
          locked: null,
          syncing: true,
          message: saved.moved ? label(day) + "に移動しました" : "保存しました",
          destination: saved.moved ? { day } : undefined,
        });
      }
    } catch (e) {
      const refusal = e instanceof api.Refusal;
      if (!base) {
        if (!refusal) {
          setUncertain(true);
          setError(
            "追加できたか確認できません。現在の一覧を確認してください。やり直しは新しい追加となり、重複する可能性があります。",
          );
          // The current GET has no operation_id. Do not match title, date or timestamps.
          try {
            const now = await api.read(day);
            const exact = now.rows.filter(
              (r) => "operation_id" in r && r.operation_id === op.current,
            );
            if (exact.length === 1) {
              tasks.floor(day, now.version);
              finish({ locked: null, message: "追加を確認しました" });
              return;
            }
          } catch {
            /* unresolved */
          }
        } else {
          setError("タスクを保存できませんでした：" + e.code);
          op.current = "";
        }
      } else if (afterPatch) {
        const moving = step === "move";
        const detail = refusal
          ? e.status === 409
            ? moving
              ? conflict(afterPatch.row, afterPatch.version, dest, e.current)
              : "このタスクは別の操作で更新されました。最新の内容を確認してください"
            : "タスクを保存できませんでした：" + e.code
          : "タスクを保存できたか確認中。現在の内容を確認してください";
        setError(detail);
        setReview(true);
        setLatest(null);
        setSourceMissing(false);
        try {
          const next = await current(afterPatch);
          setSourceMissing(!next);
          if (next) setLatest(next);
        } catch {
          /* explicit re-read remains available */
        }
        if (moving) select(day);
      }
      finish();
    } finally {
      pending.current = false;
    }
  }
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!uncertain) void save();
      }}
    >
      {row?.source_type === "ai_organized_approved" && <p>作成元　承認した整理案</p>}
      <fieldset disabled={busy} className="grid gap-3 min-w-0">
        <label>
          タイトル
          <input
            className="t25-field"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            aria-required
          />
        </label>
        {base && (
          <label>
            ステータス
            <select
              className="t25-field"
              value={status}
              onChange={(e) => setStatusIntent(e.target.value as Status)}
            >
              {Object.entries(statuses).map(([key, name]) => (
                <option key={key} value={key}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        {row && manageNotes && (
          <>
            <button
              type="button"
              className="t25-control"
              disabled={
                review ||
                partial ||
                uncertain ||
                title !== row.title ||
                desc !== (row.description_md ?? "") ||
                project !== (row.project_id ?? "") ||
                day !== row.scheduled_date ||
                minutes !== initialMinutes ||
                status !== row.status
              }
              onClick={manageNotes}
            >
              関連ノートを編集
            </button>
            <small>変更を保存してからノートを付け替えられます。</small>
          </>
        )}
        <label>
          説明
          <textarea
            className="t25-field"
            rows={3}
            value={desc}
            onChange={(e) => setDesc(e.target.value)}
          />
        </label>
        <label>
          所属プロジェクト
          <select
            className="t25-field"
            value={project}
            onChange={(e) => setProject(e.target.value)}
          >
            <option value="">未所属</option>
            {project && !projects.some((p) => p.id === project) && (
              <option value={project}>所属名を取得できません（現在の所属）</option>
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <div>
          日付 {day === null && "日付未指定"} <DatePicker value={day} change={select} />{" "}
          <button
            type="button"
            disabled={day === null}
            className="t25-control"
            onClick={() => select(null)}
          >
            日付を外す
          </button>
        </div>
        {destNeeded &&
          !ready &&
          (target?.error ? (
            <div role="alert">
              移動先の版を取得できませんでした{" "}
              <button type="button" onClick={() => select(day)}>
                移動先を再取得
              </button>
            </div>
          ) : (
            <p role="status">移動先の版を取得中</p>
          ))}
        <label>
          見積（分）
          <input
            type="text"
            inputMode="numeric"
            className="t25-field"
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
          />
        </label>
      </fieldset>
      {partial && <p>日付以外の変更は保存済みです</p>}
      {error && <p role="alert">{error}</p>}
      {sourceMissing && (
        <p>
          移動元の日付にこのタスクはありません。移動済みとは断定できません。入力は残しています。閉じる前に内容を控え、現在の一覧を確認してください。
        </p>
      )}
      {review && (
        <div>
          {latest ? (
            <>
              <p>
                最新の内容：{latest.row.title}／{latest.row.description_md}／
                {label(latest.row.scheduled_date)}／
                {projects.find((p) => p.id === latest.row.project_id)?.name ??
                  latest.row.project_id ??
                  "未所属"}
                ／{latest.row.estimated_sec ?? "未設定"}秒／ステータス：
                {statuses[latest.row.status]}
              </p>
              <button
                type="button"
                disabled={busy}
                className="t25-control"
                onClick={() => {
                  setBase(latest);
                  setLatest(null);
                  setReview(false);
                  setError("");
                  select(day);
                }}
              >
                最新の内容を確認し、入力を維持
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => void reviewLatest()}>
              最新の内容を再取得
            </button>
          )}
        </div>
      )}
      <button
        type={uncertain ? "button" : "submit"}
        className="t25-control font-semibold"
        disabled={busy || !ready || review}
        onClick={uncertain ? () => void save() : undefined}
      >
        {busy ? "保存中" : base ? "保存" : uncertain ? "新しい操作で追加をやり直す" : "追加"}
      </button>
    </form>
  );
}
