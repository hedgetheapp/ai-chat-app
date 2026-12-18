import { useBlocker, useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useRegisterUnsavedChanges } from "../frame/unsaved-changes-context";
import { Refusal } from "../tasks/api";
import { Editor } from "./document-editor";
import { write } from "./documents-api";
export function CreateForm({
  locked = false,
  project,
  name,
  cancel,
  seed,
  transferred,
}: {
  locked?: boolean;
  transferred?: () => void;
  project: string | null;
  name: string;
  cancel: () => void;
  seed?: { title: string; body: string };
}) {
  const [title, T] = useState(seed?.title ?? ""),
    [body, B] = useState(seed?.body ?? ""),
    [kind, K] = useState(project ? "project_note" : "standalone"),
    [status, S] = useState("draft"),
    [busy, L] = useState(false),
    [error, E] = useState("");
  const id = useRef(""),
    lock = useRef(false),
    done = useRef(false),
    pos = useRef({ a: 0, z: 0, top: 0 }),
    navigate = useNavigate();
  const dirty = !!(
    title ||
    body ||
    status !== "draft" ||
    kind !== (project ? "project_note" : "standalone")
  );
  useRegisterUnsavedChanges(`doc-new:${project ?? ""}`, dirty && !done.current);
  useBlocker({
    shouldBlockFn: () =>
      !done.current && dirty && !window.confirm("未保存の変更があります。破棄して移動しますか？"),
    enableBeforeUnload: () => dirty && !done.current,
  });
  const edit = () => {
    id.current = "";
    E("");
  };
  async function save() {
    if (locked || lock.current || !title.trim()) return;
    lock.current = true;
    L(true);
    E("");
    if (!id.current) id.current = crypto.randomUUID();
    const operation_id = id.current;
    try {
      const d = await write("documents", "POST", {
        operation_id,
        title,
        content_md: body,
        project_id: project,
        doc_kind: kind,
        doc_status: status,
      });
      done.current = true;
      transferred?.();
      await navigate({ to: "/documents/$documentId", params: { documentId: d.id } });
    } catch (e) {
      E(
        e instanceof Refusal
          ? `作成できませんでした：${e.code}`
          : "作成できたか確認できません。同じ入力で再試行できます。",
      );
    } finally {
      lock.current = false;
      L(false);
    }
  }
  return (
    <section className="doc">
      <h2>新規ノート</h2>
      {locked && <p>このプロジェクトは閲覧専用です。入力内容は保持しています。</p>}
      <p>所属：{name}</p>
      <fieldset disabled={busy || locked}>
        <legend>種別</legend>
        {project
          ? ["project_note", "project_primary"].map((v, i) => (
              <label key={v}>
                <input
                  type="radio"
                  checked={v === kind}
                  onChange={() => {
                    edit();
                    K(v);
                  }}
                />
                {i ? "主要資料" : "一般ノート"}
              </label>
            ))
          : "未所属ノート"}
      </fieldset>
      <fieldset disabled={busy || locked}>
        <legend>保存時の状態</legend>
        {["draft", "canonical"].map((v, i) => (
          <label key={v}>
            <input
              type="radio"
              checked={v === status}
              onChange={() => {
                edit();
                S(v);
              }}
            />
            {i ? "正本として保存" : "下書きとして保存"}
          </label>
        ))}
      </fieldset>
      <p role="status">{error || (busy ? "送信中" : "")}</p>
      <button type="button" disabled={busy || locked || !title.trim()} onClick={() => void save()}>
        保存
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          if (!dirty || window.confirm("未保存の変更があります。破棄して移動しますか？")) cancel();
        }}
      >
        キャンセル
      </button>
      <Editor
        title={title}
        body={body}
        disabled={busy || locked}
        position={pos.current}
        update={(t, b) => {
          edit();
          T(t);
          B(b);
        }}
      />
    </section>
  );
}
