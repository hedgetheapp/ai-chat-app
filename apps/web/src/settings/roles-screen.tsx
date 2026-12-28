import { useState } from "react";
import { action, control, panel, primary, rowClass } from "./member-form";
import { isAuth, isUncertain, useSnapshot, useWrite } from "./members-api";
import {
  createRole,
  deleteRole,
  fetchRoles,
  type Role,
  type RoleUpdateInput,
  updateRole,
} from "./roles-api";
import { SettingsShell } from "./settings-shell";

type Draft = {
  name: string;
  description: string;
  prompt: string;
  order: string;
};

type Editor = { saved?: Role; value: Draft };

function newEditor(): Editor {
  return { value: { name: "", description: "", prompt: "", order: "" } };
}

function editRole(role: Role): Editor {
  return {
    saved: role,
    value: {
      name: role.name,
      description: role.description,
      prompt: role.prompt,
      order: String(role.sort_order),
    },
  };
}

function sameRole(a: Role, b: Role): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.description === b.description &&
    a.prompt === b.prompt &&
    a.sort_order === b.sort_order &&
    a.created_at === b.created_at &&
    a.updated_at === b.updated_at
  );
}

function sortValue(raw: string): number | undefined {
  if (!/^-?\d+$/.test(raw.trim())) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function patchFor(editor: Editor): RoleUpdateInput {
  const { saved, value } = editor;
  if (!saved) return {};
  const patch: RoleUpdateInput = {};
  if (value.name.trim() !== saved.name) patch.name = value.name.trim();
  if (value.description !== saved.description) patch.description = value.description;
  if (value.prompt !== saved.prompt) patch.prompt = value.prompt;
  const order = sortValue(value.order);
  if (order !== undefined && order !== saved.sort_order) patch.sort_order = order;
  return patch;
}

function matchesReceipt(rows: Role[], saved: Role): boolean {
  return rows.some((role) => sameRole(role, saved));
}

export function RolesScreen() {
  const { data, error, loading, refresh } = useSnapshot(fetchRoles);
  const write = useWrite();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [message, setMessage] = useState("");
  // 通信失敗・反映未確認時は次の変更を保留する。再取得は読み取り専用。
  const [hold, setHold] = useState(false);
  const [observed, setObserved] = useState(false);

  const authDenied = isAuth(error) || isAuth(write.error);
  const blocked = !data || loading || !!error || write.busy || hold || authDenied;
  const savedRole = editor?.saved;
  const editorAtCurrent = !savedRole || !!data?.some((r) => sameRole(r, savedRole));
  const orderValid = !editor?.saved || sortValue(editor.value.order) !== undefined;
  const dirty = !!editor && (!editor.saved || Object.keys(patchFor(editor)).length > 0);

  async function reload() {
    if (write.busy || loading) return;
    setObserved(false);
    const next = await refresh();
    if (hold && next !== undefined) setObserved(true);
  }

  function change<T>(
    job: (s: AbortSignal) => Promise<T>,
    verify: (list: Role[], receipt: T) => boolean,
    confirmedMessage: string,
  ) {
    if (blocked) return;
    setMessage("");
    setObserved(false);
    void write.run(
      async (s) => {
        const receipt = await job(s);
        if (s.aborted) return;
        const latest = await refresh();
        if (s.aborted) return;
        if (latest === undefined || !verify(latest, receipt)) {
          setHold(true);
          setObserved(latest !== undefined);
          setMessage(
            "変更の応答は受け取りましたが、最新一覧で反映を確認できません。再送しません。",
          );
          return;
        }
        setEditor(null);
        setMessage(confirmedMessage);
      },
      (p) => {
        setHold(true);
        setObserved(false);
        setMessage(
          isUncertain(p)
            ? "変更結果が未確認です。最新一覧を確認してください。自動で再送しません。"
            : "変更を確認できませんでした。最新一覧を確認してください。",
        );
      },
    );
  }

  function begin(role?: Role) {
    if (blocked || editor) return;
    setMessage("");
    write.setError(undefined);
    setEditor(role ? editRole(role) : newEditor());
  }

  function closeEditor() {
    if (write.busy || hold) return;
    if (dirty && !window.confirm("未保存の入力を破棄して閉じますか？")) return;
    setEditor(null);
    write.setError(undefined);
  }

  function save() {
    if (!editor || blocked || !editorAtCurrent || !orderValid || !editor.value.name.trim()) return;
    const saved = editor.saved;
    if (!saved) {
      const input = {
        name: editor.value.name.trim(),
        description: editor.value.description,
        prompt: editor.value.prompt,
      };
      change((s) => createRole(input, s), matchesReceipt, "役割を作成しました。");
      return;
    }
    const patch = patchFor(editor);
    if (!Object.keys(patch).length) return;
    change((s) => updateRole(saved.id, patch, s), matchesReceipt, "役割の変更を確認しました。");
  }

  function remove(role: Role) {
    if (blocked || editor || !data?.some((r) => sameRole(r, role))) return;
    if (
      !window.confirm(
        "役割「" +
          role.name +
          "」を削除しますか？\n" +
          "削除すると、この役割を割り当てているメンバーの役割が外れます。",
      )
    )
      return;
    change(
      (s) => deleteRole(role.id, s),
      (list, receipt) => receipt.ok === true && !list.some((r) => r.id === role.id),
      "役割の削除を確認しました。",
    );
  }

  function releaseHold() {
    if (!hold || !observed || loading || error || write.busy || authDenied || !data) return;
    // 成否を推測せず、新しい編集をするかは最新一覧を見た本人の選択。
    // 以前の変更を再送する機能ではない。
    setEditor(null);
    write.setError(undefined);
    setHold(false);
    setObserved(false);
    setMessage("編集を再開しました。前の変更結果を推測して確定する操作ではありません。");
  }

  function field(key: keyof Draft, value: string) {
    setEditor((current) =>
      current ? { ...current, value: { ...current.value, [key]: value } } : current,
    );
  }

  return (
    <SettingsShell
      testId="screen-roles"
      headerAction={
        !editor && data && !authDenied ? (
          <button
            type="button"
            className={primary.replace("rounded-md", "rounded-full")}
            disabled={blocked}
            onClick={() => begin()}
          >
            + 新規追加
          </button>
        ) : undefined
      }
    >
      <div className="space-y-4 break-words text-sm text-foreground">
        <h1 className="text-lg font-semibold">役割マスタ</h1>
        {(!!error || hold) && (
          <div className={rowClass}>
            <button
              type="button"
              className={action}
              disabled={loading || write.busy}
              onClick={() => void reload()}
            >
              {loading ? "取得中…" : "最新の一覧を取得"}
            </button>
          </div>
        )}
        {error && (
          <p role="alert">
            {error.message}
            {data && !authDenied ? " 前回取得した一覧です。現在の状態は未確認です。" : ""}
          </p>
        )}
        {write.error && <p role="alert">{write.error.message}</p>}
        {message && <p role="status">{message}</p>}
        {hold && (
          <div className={panel}>
            <p>
              変更操作を保留しています。最新一覧と以前の入力を確認し、
              同じ操作を誤って繰り返さないでください。 未確認の変更を成功として扱いません。
            </p>
            {authDenied ? (
              <p>認証・権限の状態を確認してください。</p>
            ) : (
              <button
                type="button"
                className={action}
                disabled={!observed || !!error || loading || write.busy}
                onClick={releaseHold}
              >
                最新一覧を確認したので編集再開（以前の入力を破棄）
              </button>
            )}
          </div>
        )}
        {loading && !data && <p role="status">役割一覧を取得中</p>}
        {!authDenied && editor && (
          <form
            className={panel}
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <h2 className="text-base font-semibold">
              {editor.saved ? "役割を編集" : "新しい役割を作成"}
            </h2>
            {!editorAtCurrent && (
              <p role="alert">
                編集開始時と一覧が異なります。変更は保存せず、閉じて最新の役割を選び直してください。
              </p>
            )}
            <fieldset className="space-y-4" disabled={blocked || !editorAtCurrent}>
              <label className="block">
                役割名（必須）
                <input
                  required
                  className={control}
                  value={editor.value.name}
                  onChange={(e) => field("name", e.target.value)}
                />
              </label>
              <label className="block">
                説明
                <textarea
                  className={control}
                  rows={3}
                  value={editor.value.description}
                  onChange={(e) => field("description", e.target.value)}
                />
              </label>
              <label className="block">
                役割プロンプト
                <textarea
                  className={control}
                  rows={6}
                  value={editor.value.prompt}
                  onChange={(e) => field("prompt", e.target.value)}
                />
              </label>
              {editor.saved && (
                <label className="block">
                  並び順（小さい整数が先）
                  <input
                    type="number"
                    step="1"
                    required
                    className={control}
                    value={editor.value.order}
                    onChange={(e) => field("order", e.target.value)}
                  />
                  <span className="block text-xs text-muted-foreground">
                    異なる整数を入力して保存すると、並び順を変更できます。同値の役割は一覧の取得順で表示します。
                  </span>
                </label>
              )}
            </fieldset>
            <div className={rowClass}>
              <button
                type="submit"
                className={primary}
                disabled={
                  blocked || !editorAtCurrent || !editor.value.name.trim() || !orderValid || !dirty
                }
              >
                {write.busy ? "確認中…" : editor.saved ? "保存する" : "作成する"}
              </button>
              <button
                type="button"
                className={action}
                disabled={write.busy || hold}
                onClick={closeEditor}
              >
                閉じる
              </button>
            </div>
          </form>
        )}
        {!authDenied && data && (
          <section className="space-y-3" aria-label="役割一覧">
            <h2 className="text-base font-semibold">登録済みの役割（並び順）</h2>
            {data.length === 0 ? (
              <p>登録済みの役割はありません。</p>
            ) : (
              <ul className="space-y-3">
                {data.map((role) => (
                  <li
                    key={role.id}
                    className="space-y-2 rounded-[12px] border border-border bg-surface p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <h3 className="break-words font-medium">{role.name}</h3>
                        {role.description && (
                          <p className="whitespace-pre-wrap break-words text-muted-foreground">
                            {role.description}
                          </p>
                        )}
                        <p className="text-xs text-muted-foreground">並び順：{role.sort_order}</p>
                      </div>
                      <div className={rowClass}>
                        <button
                          type="button"
                          className={action}
                          disabled={blocked || !!editor}
                          onClick={() => begin(role)}
                        >
                          編集・並び替え
                        </button>
                        <button
                          type="button"
                          className={action}
                          disabled={blocked || !!editor}
                          onClick={() => remove(role)}
                        >
                          削除
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </SettingsShell>
  );
}
