import { useEffect, useRef, useState } from "react";
import * as api from "./api";
import { tasks } from "./store";
import type { DocumentInfo, Task } from "./types";

export function noteHref(d: { id: string; project_id: string | null }) {
  const base = d.project_id ? "/projects/" + api.encode(d.project_id) : "/documents/unaffiliated";
  return base + "#document-" + api.encode(d.id);
}
type Made = { id: string; title: string; project_id: string | null };
export function NoteLinks({ initial, busy }: { initial: Task; busy: boolean }) {
  const [row, setRow] = useState(initial),
    [links, setLinks] = useState<DocumentInfo[] | null>(null);
  const [choice, setChoice] = useState<DocumentInfo[] | null>(null),
    [title, setTitle] = useState("");
  const [mode, setMode] = useState<"list" | "pick" | "new">("list"),
    [message, setMessage] = useState("");
  const [made, setMade] = useState<Made | null>(null),
    [generation, reload] = useState(0),
    [failed, setFailed] = useState(false),
    [stale, setStale] = useState(false);
  const op = useRef<{ id: string; title: string } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 再読み込みカウンタの増加で紐づけを取り直す起動条件として generation を依存に意図的に含める
  useEffect(() => {
    const c = new AbortController();
    setFailed(false);
    void api
      .linked(row, c.signal)
      .then((x) => {
        if (!c.signal.aborted) setLinks(x);
      })
      .catch(() => {
        if (!c.signal.aborted) setFailed(true);
      });
    if (mode === "pick") {
      setChoice(null);
      void api
        .documents(row.project_id, c.signal)
        .then((x) => {
          if (!c.signal.aborted) setChoice(x);
        })
        .catch(() => {
          if (!c.signal.aborted) setFailed(true);
        });
    }
    return () => c.abort();
  }, [row, mode, generation]);
  async function sync() {
    const current = await api.read(row.scheduled_date);
    const value = current.rows.find((t) => t.id === row.id);
    if (!value || value.project_id !== row.project_id) {
      setMessage("タスクの日付か所属が変更されました。一覧を開き直してください");
      return;
    }
    setRow(value);
    setStale(false);
    reload((n) => n + 1);
  }
  async function update(remove: boolean, key?: string) {
    if (stale || busy) return;
    const finish = tasks.begin();
    if (!finish) return;
    setMessage("");
    let created = made;
    try {
      if (!key) {
        if (!created) {
          const request = op.current ?? { id: crypto.randomUUID(), title: title.trim() };
          op.current = request;
          created = await api.createNote(row.project_id, request.title, request.id);
          op.current = null;
          setMade(created);
        }
        key = created.id;
      }
      const value = await api.link(row, key, remove);
      tasks.floor(row.scheduled_date, value.list_version);
      setRow(value.task);
      setMode("list");
      setMade(null);
      setTitle("");
      setLinks(null);
      setMessage(remove ? "紐づけを解除しました" : "紐づけました");
    } catch (e) {
      if (!key && !created) {
        if (e instanceof api.Refusal) {
          op.current = null;
          setMessage("ノートを作成できませんでした：" + e.code);
        } else setMessage("作成結果が不明です。同じ内容・同じ操作で確認してください");
      } else {
        setStale(true);
        setMessage(
          (e instanceof api.Refusal
            ? e.code === "revision_conflict"
              ? "タスクが更新されました。"
              : "変更できませんでした：" + e.code + "。"
            : "変更結果を確認できません。") + "最新の紐づけを確認して再操作してください",
        );
        await sync().catch(() => setStale(true));
      }
    } finally {
      finish();
    }
  }
  return (
    <div className="space-y-3">
      <h3>{row.title}</h3>
      {message && <p role="status">{message}</p>}
      {stale && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void sync().catch(() => setStale(true))}
        >
          最新の内容を再取得
        </button>
      )}
      {failed && (
        <p role="alert">
          ノートを取得できませんでした{" "}
          <button type="button" onClick={() => reload((n) => n + 1)}>
            再取得
          </button>
        </p>
      )}
      {!failed && !links && <p>関連ノートを取得中</p>}
      {links?.length === 0 && <p>関連ノートはありません</p>}
      <ul>
        {links?.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between">
            <a href={noteHref(d)} className="underline">
              {d.title}
            </a>
            <button
              className="t25-control"
              type="button"
              disabled={busy || stale || !!made}
              onClick={() => void update(true, d.id)}
            >
              紐づけを解除
            </button>
          </li>
        ))}
      </ul>
      {made ? (
        <p>
          作成済み：
          <a className="underline" href={noteHref(made)}>
            {made.title}
          </a>{" "}
          <button
            type="button"
            className="t25-control"
            disabled={busy || stale}
            onClick={() => void update(false)}
          >
            紐づけだけ再試行
          </button>
        </p>
      ) : (
        <>
          <button
            type="button"
            disabled={busy || !!op.current}
            className="t25-control"
            onClick={() => setMode("pick")}
          >
            既存ノートを紐づける
          </button>
          <button
            type="button"
            disabled={busy}
            className="t25-control"
            onClick={() => setMode("new")}
          >
            新規ノートを作成して紐づける
          </button>
          {mode === "pick" && (
            <ul>
              {choice?.map((d) => (
                <li key={d.id}>
                  <button
                    type="button"
                    className="t25-control"
                    disabled={
                      busy ||
                      stale ||
                      d.doc_status === "archived" ||
                      links?.some((l) => l.id === d.id)
                    }
                    onClick={() => void update(false, d.id)}
                  >
                    {d.title} を紐づける
                  </button>
                </li>
              ))}
              {choice?.length === 0 && <li>候補がありません</li>}
            </ul>
          )}
          {mode === "new" && (
            <div>
              <label>
                ノート名
                <input
                  className="t25-field"
                  value={title}
                  disabled={busy || !!op.current}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              <button
                type="button"
                disabled={busy || stale || !title.trim()}
                className="t25-control"
                onClick={() => void update(false)}
              >
                {op.current ? "同じ操作で確認する" : "作成して紐づける"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
