import { Link, useBlocker, useNavigate } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import { useRegisterUnsavedChanges } from "../frame/unsaved-changes-context";
import { Refusal } from "../tasks/api";
import { CloseConfirmDialog } from "../windows/close-confirm-dialog";
import { Editor } from "./document-editor";
import { listing, write } from "./documents-api";
// Route transitions resolve their original destination; local cancellations have no route to replay.
export function useDocumentLeave(
  dirty: () => boolean,
  save: () => Promise<boolean>,
  routeEnabled = true,
) {
  const [local, setLocal] = useState<(() => void) | null>(null);
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  const shouldBlock = useCallback(() => dirtyNow.current(), []);
  const block = useBlocker({
    withResolver: true,
    disabled: !routeEnabled,
    shouldBlockFn: shouldBlock,
    enableBeforeUnload: shouldBlock,
  });
  function finish(leave: boolean) {
    if (local) {
      setLocal(null);
      if (leave) local();
    } else if (block.status === "blocked") {
      if (leave) block.proceed();
      else block.reset();
    }
  }
  return {
    ask: (fn: () => void) => {
      if (dirty()) setLocal(() => fn);
      else fn();
    },
    dialog: (
      <CloseConfirmDialog
        request={
          local || block.status === "blocked"
            ? { key: "note:edit", title: "ノート", hasSaveHandler: true }
            : null
        }
        onCancel={() => finish(false)}
        onDiscard={() => finish(true)}
        onSaveAndClose={async () => {
          if (!(await save())) return false;
          finish(true);
          return true;
        }}
      />
    ),
  };
}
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
    [error, E] = useState(""),
    [unknown, U] = useState(false),
    [match, found] = useState<string | null>(null);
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
  const leave = useDocumentLeave(
    () => !done.current && dirty,
    async () => !!(await save(false)),
  );
  const edit = () => {
    id.current = "";
    done.current = false;
    found(null);
    U(false);
    E("");
  };
  async function save(open = true) {
    if (locked || lock.current || done.current || !title.trim()) return false;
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
      if (open) {
        found(d.id);
        try {
          await navigate({ to: "/documents/$documentId", params: { documentId: d.id } });
        } catch {
          E("保存は確認済みです。作成済みの文書を開いてください。");
        }
      }
      return true;
    } catch (e) {
      U(!(e instanceof Refusal));
      E(
        e instanceof Refusal
          ? `作成できませんでした：${e.code}`
          : "作成できたか確認できません。同じ入力で再試行できます。",
      );
      return false;
    } finally {
      lock.current = false;
      L(false);
    }
  }
  async function checkList() {
    if (!unknown || lock.current || !id.current) return;
    lock.current = true;
    L(true);
    try {
      const rows = await listing(project, false, new AbortController().signal);
      const result = rows.find(
        (d) =>
          d.title === title &&
          d.content_md === body &&
          d.doc_kind === kind &&
          d.doc_status === status,
      );
      if (result) {
        found(result.id);
        done.current = true;
        transferred?.();
        E("同じ内容の作成済み文書を確認しました。");
      } else E("一覧ではまだ確認できません。同じ入力で再試行できます。");
    } catch {
      E("一覧を取得できず、まだ確認できません。");
    } finally {
      lock.current = false;
      L(false);
    }
  }
  return (
    <section className="doc">
      {leave.dialog}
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
      {unknown && !match && (
        <button type="button" disabled={busy} onClick={() => void checkList()}>
          一覧で確認する
        </button>
      )}
      {match && (
        <Link to="/documents/$documentId" params={{ documentId: match }}>
          作成済みの文書を開く
        </Link>
      )}
      <button
        type="button"
        disabled={busy || locked || !!match || !title.trim()}
        onClick={() => void save()}
      >
        保存
      </button>
      <button type="button" disabled={busy} onClick={() => leave.ask(cancel)}>
        キャンセル
      </button>
      <Editor
        title={title}
        body={body}
        disabled={busy}
        readOnly={locked}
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
