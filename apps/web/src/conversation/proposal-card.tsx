import { Link } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { dated, documents, members, Refusal, undated } from "../tasks/api";
import { useTokyo } from "../tasks/date-picker";
import { invalidateLinkCount } from "../tasks/link-count";
import { NoteChip } from "../tasks/note-chip";
import { noteHref, projectName } from "../tasks/presentation";
import { label, tasks } from "../tasks/store";
import type { DocumentInfo, Option, Task } from "../tasks/types";
import {
  apply,
  comparison,
  dependencies,
  derive,
  type Item,
  itemKeys,
  journalFor,
  memberName,
  operation,
  type Proposal,
  resolveReference,
  resultLabel,
  succeeded,
} from "./proposal";
import "../tasks/style.css";

type Props = {
  stageOne?: boolean;
  id: string;
  proposal: Proposal;
  conversation: string;
  project: string | null;
  projects: readonly Option[];
  members: ReadonlyMap<string, Option>;
  blocked: boolean;
  sync: () => Promise<boolean>;
  openJob: (id: string, trigger: HTMLElement) => void;
};
type Display = { version?: number; rows: Task[]; docs: DocumentInfo[]; members: Option[] };
function refs(
  p: Proposal,
  project: string | null,
  names: ReadonlyMap<string, Option>,
  signal: AbortSignal,
): Promise<Display> {
  const groups = new Set([
    project,
    ...p.items.flatMap((i) => ("title" in i && i.project_id !== undefined ? [i.project_id] : [])),
  ]);
  const needsNotes = p.items.some((i) => i.kind === "link");
  return Promise.all([
    dated(p.target_date, signal).catch(() => null),
    needsNotes ? undated(signal).catch(() => null) : null,
    p.items.some((i) => i.kind === "delegate" && !names.has(i.owner_member_id))
      ? members(signal).catch(() => [])
      : [],
    needsNotes ? Promise.all(Array.from(groups, (g) => documents(g, signal).catch(() => []))) : [],
  ]).then(([d, u, m, docs]) => ({
    ...(d ? { version: d.version } : {}),
    rows: [...(d?.rows ?? []), ...(u?.rows ?? [])],
    docs: docs.flat(),
    members: [...names.values(), ...m],
  }));
}
function draftRequest(root: HTMLElement | null, conversation: string, text: string) {
  // No global 'first editor' fallback: an inline thread can contain a different draft.
  if (!root) return false;
  const editors = Array.from(document.querySelectorAll<HTMLTextAreaElement>("textarea")).filter(
    (el) =>
      (el.dataset.testid === `composer-input-${conversation}` ||
        (!el.dataset.testid &&
          el.closest<HTMLElement>("[data-conversation]")?.dataset.conversation === conversation)) &&
      el.getClientRects().length &&
      !el.disabled &&
      !el.readOnly,
  );
  const editor = editors[0];
  if (editors.length !== 1 || !editor || editor.value) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) return false;
  setter.call(editor, text);
  editor.dispatchEvent(new Event("input", { bubbles: true }));
  editor.focus();
  return true;
}
// Render precisely the selected scope; the pending branch passes the frozen
// operation's keys, never a newly derived replacement approval.
function approvalCopy(p: Proposal, picks: ReadonlySet<string>, clock: string) {
  const counts: Record<Item["kind"], number> = { add: 0, delegate: 0, order: 0, link: 0 };
  for (const item of p.items) {
    if (picks.has(item.item_key)) counts[item.kind]++;
  }
  const total = counts.add + counts.delegate + counts.order + counts.link;
  const effects = [
    counts.add ? `本人タスクを追加 ${counts.add}件` : "",
    counts.delegate ? `実行依頼を作成 ${counts.delegate}件` : "",
    counts.order ? `並び替え ${counts.order}件` : "",
    counts.link ? `ノートを紐づけ ${counts.link}件` : "",
  ]
    .filter(Boolean)
    .join("・");
  const date = label(p.target_date);
  const action = `${total}件を追加`;
  const summary = `対象日：${date}／選択${total}件${effects ? `（${effects}）` : ""}`;
  return {
    action,
    date,
    effects,
    total,
    summary,
    hint: total
      ? `${p.target_date === clock ? "対象日は今日です。" : ""}対象日と操作の内訳を確認して「${action}」を押してください。`
      : "反映する項目を選択してください。選択0件のままでは反映できません。",
  };
}
export function ProposalCard(props: Props) {
  return (
    <ProposalBody key={JSON.stringify([props.id, props.conversation, props.proposal])} {...props} />
  );
}
function ProposalBody({
  id,
  proposal: p,
  stageOne = false,
  conversation,
  project,
  projects,
  members: names,
  blocked,
  sync,
  openJob,
}: Props) {
  const scopeId = useId();
  const card = useRef<HTMLElement>(null);
  const journal = useMemo(() => journalFor(id, p), [id, p]);
  const { history, busy, error, volatile, attempt, settledHere } = useSyncExternalStore(
    journal.subscribe,
    journal.snapshot,
  );
  const [selected, setSelection] = useState<Set<string> | null>(null);
  const clock = useTokyo();
  const [adjusting, setAdjusting] = useState(false);
  const [hint, setHint] = useState(""),
    [draft, setDraft] = useState("");
  const [generation, setGeneration] = useState(0);
  const [view, setView] = useState<Display>({ rows: [], docs: [], members: [] });
  const raw = JSON.stringify(p);
  const model = useMemo(() => JSON.parse(raw) as Proposal, [raw]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 再確認カウンタの増加で参照を取り直す起動条件として generation を依存に意図的に含める
  useEffect(() => {
    const c = new AbortController();
    setView({ rows: [], docs: [], members: [] });
    void refs(model, project, names, c.signal).then((d) => {
      if (!c.signal.aborted) setView(d);
    });
    return () => c.abort();
  }, [model, project, names, generation]);
  const pending = history.pending,
    lock = busy || !!pending || blocked;
  const active = pending
    ? pending.selection.mode === "all"
      ? null
      : new Set(pending.selection.item_keys)
    : selected;
  const { states, current, card: state, selected: picks } = derive(p, history, active);
  const scope = pending ? new Set(itemKeys(pending, p)) : picks;
  const copy = approvalCopy(p, scope, clock);
  const attempted = attempt ? new Set(itemKeys(attempt.operation, p)) : null;
  const attemptLabel =
    attempt?.phase === "sending"
      ? "反映中"
      : attempt?.phase === "rejected"
        ? "開始できませんでした"
        : "結果未確認";
  const last = history.receipts.at(-1),
    ok = last?.results.filter(succeeded).length ?? 0;
  function check() {
    setGeneration((x) => x + 1);
  }
  async function approve() {
    if (busy || blocked || (!pending && !picks.size)) return;
    const op = pending ?? operation(id, p, history, picks);
    if (!journal.start(history, op)) return;
    setAdjusting(false);
    setHint("");
    try {
      const reply = await apply(p, op);
      journal.finish(reply);
      setSelection(new Set());
      for (const result of reply.results) {
        const knownLink = p.items.some((i) => i.item_key === result.item_key && i.kind === "link");
        if (knownLink && succeeded(result) && result.task_id) invalidateLinkCount(result.task_id);
      }
      tasks.floor(reply.target_date, reply.list_version);
      tasks.invalidate();
      check();
    } catch (e) {
      const rejected = e instanceof Refusal;
      journal.fail(
        rejected,
        rejected
          ? pending
            ? `前回の操作の結果確認に失敗しました：${e.code}`
            : `反映を開始できませんでした：${e.code}`
          : "反映結果を確認中",
      );
      check();
      if (rejected) void sync().catch(() => false);
    }
  }
  function toggle(key: string, checked: boolean) {
    if (lock) return;
    const next = new Set(picks);
    if (checked) next.add(key);
    else next.delete(key);
    const allowed = derive(p, history, next).selected;
    setHint(allowed.size < next.size ? "依存元を外したため、必要な項目の選択も解除しました" : "");
    setSelection(allowed);
  }
  function again(item: Item) {
    const description =
      item.kind === "order"
        ? current.get(item.item_key)?.status === "invalid_item"
          ? "並び替えの項目内容を確認し、修正した整理案を提案してください"
          : "最新の一覧で並び替え案を作り直してください"
        : item.kind === "link"
          ? "最新のタスクとノートで紐づけを再提案してください"
          : "修正した整理案を提案してください";
    const text =
      label(p.target_date) +
      "の" +
      description +
      "（整理案 " +
      id +
      "、項目 " +
      item.item_key +
      "）";
    setAdjusting(false);
    setDraft(draftRequest(card.current, conversation, text) ? "" : text);
    setHint("まだ送信していません。会話で内容を確認してから送信してください");
  }
  function reference(ref: Parameters<typeof resolveReference>[0]) {
    const t = resolveReference(ref, p, view.rows, project);
    if (!t)
      return (
        <span>タスク名を取得できません（{"task_id" in ref ? ref.task_id : ref.item_key}）</span>
      );
    return (
      <span>
        {t.title} / {label(t.day)} / {projectName(projects, t.project)} / {t.id}
        {t.new ? "（この提案で追加）" : ""}
      </span>
    );
  }
  function details(item: Item) {
    if (item.kind === "order")
      return (
        <details>
          <summary>反映後の順序を表示</summary>
          <ol className="list-decimal pl-6">
            {item.ordered_tasks.map((r) => (
              <li key={"task_id" in r ? `t:${r.task_id}` : `k:${r.item_key}`}>{reference(r)}</li>
            ))}
          </ol>
        </details>
      );
    if (item.kind === "link") {
      const doc = view.docs.find((x) => x.id === item.document_id);
      return (
        <div>
          {reference(item.task)} → {doc?.title ?? `ノート名を取得できません（${item.document_id}）`}
        </div>
      );
    }
    return item.kind === "delegate" ? (
      <p>
        委任先：{memberName(view.members, item.owner_member_id)}
        。反映すると実行依頼を作成します。
      </p>
    ) : null;
  }
  return (
    <section
      ref={card}
      data-cv-proposal={stageOne || undefined}
      aria-label="整理案"
      className="t25-proposal"
      data-proposal-id={id}
    >
      <header className="t25-proposal-head">
        <div>
          <h3 className="font-semibold" data-proposal-heading={id} tabIndex={-1}>
            タスク整理案
          </h3>
          <time className="t25-proposal-date" dateTime={p.target_date}>
            {copy.date}
          </time>
        </div>
        <span className="t25-status-pill" data-wait={state === "承認待ち"}>
          {busy ? "反映中" : pending ? "結果未確認" : state}
        </span>
      </header>
      {view.version !== undefined && p.base_list_version !== view.version && (
        <p role="status">{comparison(p.base_list_version, view.version)}</p>
      )}
      <details>
        <summary>提案の詳細・操作履歴</summary>
        <p className="text-sm">
          基準版 {p.base_list_version}：
          {view.version === undefined || p.base_list_version === view.version
            ? comparison(p.base_list_version, view.version)
            : "一覧の更新はカード上部に表示"}{" "}
          <button type="button" className="underline" onClick={check}>
            参照先を再確認
          </button>
        </p>
        {last && (
          <p role="status">
            {settledHere ? "今回の操作結果" : "前回の確定結果"}：反映済み {ok}件・未反映{" "}
            {last.results.length - ok}件
          </p>
        )}
      </details>
      <ul className="t25-proposal-list">
        {p.items.map((item) => {
          const k = item.item_key,
            r = current.get(k),
            status = states.get(k),
            lastItem = last?.results.find((x) => x.item_key === k);
          const name = {
            add: "本人タスクを追加",
            order: "並び替え",
            delegate: "AI メンバーに委任",
            link: "ノートを紐づける",
          }[item.kind];
          const noteId = r?.document_id ?? (item.kind === "link" ? item.document_id : null);
          const doc = noteId ? view.docs.find((x) => x.id === noteId) : null;
          const target = r?.task_id,
            task = target ? view.rows.find((x) => x.id === target) : null;
          const targetDate = task
            ? { day: task.scheduled_date, label: "タスクを確認" }
            : item.kind === "add" && r?.status === "applied"
              ? { day: p.target_date, label: "タスクを確認（追加した日）" }
              : null;
          const related = new Set<string>();
          if (noteId) related.add(noteId);
          for (const link of p.items) {
            if (link.kind === "link" && "item_key" in link.task && link.task.item_key === k)
              related.add(link.document_id);
          }
          const title =
            "title" in item
              ? item.title
              : item.kind === "link"
                ? (resolveReference(item.task, p, view.rows, project)?.title ??
                  "対象タスク（タイトル未確認）")
                : "タスクの並び替え案";
          // A missing reference is not evidence for the conversation's project.
          const projectLine =
            "title" in item
              ? projectName(projects, item.project_id === undefined ? project : item.project_id)
              : item.kind === "link"
                ? (() => {
                    const row = resolveReference(item.task, p, view.rows, project);
                    return row ? projectName(projects, row.project) : "所属未確認";
                  })()
                : (() => {
                    const labels = new Set(
                      item.ordered_tasks.map((ref) => {
                        const row = resolveReference(ref, p, view.rows, project);
                        return row ? projectName(projects, row.project) : "所属未確認";
                      }),
                    );
                    return Array.from(labels).join("、") || "所属未確認";
                  })();
          const invalidOrder = item.kind === "order" && r?.status === "invalid_item";
          return (
            <li key={k} className="t25-proposal-item">
              <label className="t25-proposal-choice">
                <input
                  type="checkbox"
                  checked={picks.has(k)}
                  disabled={lock || status !== "承認可能"}
                  onChange={(e) => toggle(k, e.target.checked)}
                  aria-label={`${name}：${"title" in item ? item.title : k}`}
                />
                <span>{title}</span>
              </label>
              <div className="t25-proposal-meta">
                {name} · プロジェクト：{projectLine}
              </div>
              {details(item)}
              {stageOne && doc && <RelatedNotePill title={doc.title} href={noteHref(doc)} />}

              {Array.from(related).map((nid) => {
                // Integration unification (toward G4's form): the primary note is
                // already shown as the pill (stageOne) or anchor (!stageOne) above,
                // so it must not appear again as a chip.
                if (nid === noteId && doc) return null;
                const n = view.docs.find((v) => v.id === nid);
                return n ? (
                  <NoteChip key={nid} doc={n} />
                ) : (
                  <small key={nid}>ノート名未確認（{nid}）</small>
                );
              })}
              <details open={status === "要再提案・再確認" || status === "依存待ち" || undefined}>
                <summary>項目の状態・履歴</summary>
                <div className="text-sm">現在：{status}</div>
                {attempted && (
                  <p className="text-sm">今回：{attempted.has(k) ? attemptLabel : "未選択"}</p>
                )}
                {last && (
                  <p className="text-sm">
                    {settledHere ? "今回" : "前回"}：
                    {lastItem ? resultLabel[lastItem.status] : "未選択"}
                  </p>
                )}
                {dependencies(item).map((d) => {
                  const parent = p.items.find((i) => i.item_key === d);
                  const title = parent && "title" in parent ? parent.title : d;
                  return (
                    <p key={d}>
                      {status === "依存待ち" && !succeeded(current.get(d)) && !picks.has(d)
                        ? "先に「" +
                          title +
                          "」の" +
                          (parent?.kind === "delegate" ? "委任" : "追加") +
                          "を選択してください"
                        : `依存先：「${title}」`}
                    </p>
                  );
                })}
              </details>
              {r && (
                <div>
                  <p>
                    {resultLabel[r.status]}
                    {r.reason ? `：${r.reason}` : ""}
                  </p>
                  {item.kind === "link" &&
                    r.status === "invalid_item" &&
                    r.reason === "project_mismatch" && (
                      <p>
                        整理提案では同じ所属のタスクとノートのみ紐づけられます。別所属の紐づけはタスク一覧またはノート詳細から直接操作してください。{" "}
                        {noteId ? (
                          <Link to="/documents/$documentId" params={{ documentId: noteId }}>
                            ノート詳細を開く
                          </Link>
                        ) : (
                          <Link
                            to="/tasks"
                            onClick={() =>
                              tasks.select(targetDate?.day ?? p.target_date, target ?? null)
                            }
                          >
                            タスク一覧を開く
                          </Link>
                        )}
                      </p>
                    )}
                  {r.status === "already_applied" && <p>この項目はすでに反映されています</p>}
                  {succeeded(r) && (
                    <>
                      {item.kind === "delegate" && r.status === "applied" && (
                        <p>実行依頼を作成しました</p>
                      )}
                      {target && targetDate && item.kind !== "delegate" && (
                        <Link
                          className="underline"
                          to="/tasks"
                          onClick={() => tasks.select(targetDate.day, target)}
                        >
                          {targetDate.label}
                        </Link>
                      )}
                      {target && !targetDate && item.kind !== "delegate" && (
                        <p>
                          対象タスクの日付・所属を確認できません（ID：{target}
                          ）。参照先を再確認し、不明のままなら会話で対象を確認してください。
                        </p>
                      )}
                      {r.job_id && (
                        <button
                          type="button"
                          className="t25-control"
                          onClick={(e) => {
                            if (r.job_id) openJob(r.job_id, e.currentTarget);
                          }}
                        >
                          ジョブ詳細
                        </button>
                      )}
                      {!stageOne && doc && (
                        <a className="underline" href={noteHref(doc)}>
                          関連ノート：{doc.title}
                        </a>
                      )}
                      {r.document_id && !doc && (
                        <span>ノートの参照先を取得できません（{r.document_id}）</span>
                      )}
                    </>
                  )}
                  {r.status === "dependency_unmet" && (
                    <p>依存先を確認し、選び直してから承認してください</p>
                  )}
                </div>
              )}
              {status === "要再提案・再確認" && (
                <>
                  {item.kind === "order" && r?.status === "conflict" && (
                    <p>一覧の更新と競合し、並び替えは反映されませんでした</p>
                  )}
                  {item.kind === "order" && !r && (
                    <p>
                      追加は反映済みで、並び替えは未反映です。最新の一覧で順序を提案し直してください。
                    </p>
                  )}
                  <details>
                    <summary>再提案する</summary>
                    <button
                      type="button"
                      className="t25-control"
                      disabled={lock}
                      onClick={() => again(item)}
                    >
                      {item.kind === "order" && !invalidOrder
                        ? "最新の一覧で整理案を作り直す"
                        : item.kind === "link"
                          ? "新しいリンク提案を依頼"
                          : "修正した整理案を依頼"}
                    </button>
                  </details>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {draft && (
        <label>
          この会話に貼り付ける依頼文
          <textarea
            className="t25-field"
            readOnly
            value={draft}
            onFocus={(e) => e.target.select()}
          />
        </label>
      )}
      <div aria-live="polite">
        {adjusting && !pending && <p>{copy.hint}</p>}
        {hint && <p>{hint}</p>}
        {volatile && <p>操作履歴を端末に保存できません。この画面を閉じないでください</p>}
        {blocked && <p>会話を同期でき、編集可能なときだけ反映できます</p>}
        {error && <p>{error}</p>}
        {pending && !error && !busy && <p>反映結果を確認中</p>}
      </div>
      {pending ? (
        <>
          <p>同じ操作を同じ内容で再送します。未処理の場合は反映されます。</p>
          <p>
            前回の操作：{copy.date}／{copy.total}件（{copy.effects}）
          </p>
          <button
            type="button"
            className="t25-control"
            disabled={busy || blocked}
            onClick={() => void approve()}
          >
            {busy ? "反映中" : "結果を確認する"}
          </button>
        </>
      ) : (
        <div className="t25-footer t25-proposal-actions">
          <p className="t25-proposal-scope" id={scopeId}>
            {copy.summary}
          </p>
          {last && picks.size > 0 && <p>未反映項目を再度反映するには新しい承認が必要です</p>}
          <button
            type="button"
            className="t25-control"
            disabled={lock || !Array.from(states.values()).includes("承認可能")}
            onClick={() => {
              card.current
                ?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')
                ?.focus();
              setAdjusting(true);
              setHint("");
            }}
          >
            調整
          </button>
          <button
            type="button"
            className="t25-control t25-primary"
            aria-describedby={scopeId}
            disabled={lock || !picks.size}
            onClick={() => void approve()}
          >
            {copy.action}
          </button>
        </div>
      )}
    </section>
  );
}

export function RelatedNotePill({ title, href }: { title: string; href: string }) {
  return (
    <a className="cv-note-pill" href={href} aria-label={`関連ノート：${title}`}>
      {title}
    </a>
  );
}
