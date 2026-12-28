import { Link } from "@tanstack/react-router";
import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MemberIcon } from "../components/member/member-icon";
import { isMemberThemeColor } from "../components/member/member-theme-color";
import { conversationSessionStore } from "../conversation/store";
import { useOutboxEngine } from "../frame";
import {
  Adjustments,
  action,
  ConfirmationEvidence,
  control,
  discard,
  Growth,
  MemberForm,
  Modal,
  Notice,
  Offline,
  panel,
  primary,
  rowClass,
  useGuard,
  useOffline,
} from "./member-form";
import {
  emptyProfile,
  failure,
  isAuth,
  isUncertain,
  type Member,
  member,
  members,
  type Profile,
  profilePatch,
  providers,
  saveMember,
  setArchive,
  together,
  toProfile,
  useSessionStop,
  useSnapshot,
  useVerification,
  useWrite,
} from "./members-api";
import { activeFor, affected, allAssignments, type Membership } from "./project-members-api";
import { SettingsShell } from "./settings-shell";
import { SwitchProviderDialog } from "./switch-provider-dialog";

import "./member-editor-surface.css";

type Filter = { q: string; archived: boolean; provider: string };
const blank: Filter = { q: "", archived: false, provider: "" };
const positions = new WeakMap<object, { filter: Filter; top: number }>();
type Editor = { saved?: Member; value: Profile };
type KnownCheck = { before: Member; patch: Partial<Profile>; operation: "edit" | "restore" };
const labels: Record<keyof Profile, string> = {
  name: "名前",
  role_title: "役割",
  role_id: "役割マスタ",
  avatar_image_data: "アバター画像",
  icon_preset_id: "アイコン",
  theme_color: "テーマカラー",
  provider_id: "接続先",
  default_model: "既定モデル",
  default_effort: "既定推論レベル",
  default_custom_prompt: "既定カスタムプロンプト",
};
const keys = (patch: Partial<Profile>) => Object.keys(patch) as (keyof Profile)[];
function reached(check: KnownCheck, row: Member) {
  if (row.id !== check.before.id || row.is_archived !== 0) return false;
  return (
    check.operation === "restore" ||
    (row.provider_id === check.before.provider_id &&
      keys(check.patch).every((k) => row[k] === check.patch[k]))
  );
}
function unconfirmedThemeReset(check: KnownCheck, row: Member): boolean {
  return (
    check.operation === "edit" &&
    check.patch.theme_color === null &&
    isMemberThemeColor(check.before.theme_color) &&
    row.id === check.before.id &&
    row.is_archived === 0 &&
    row.provider_id === check.before.provider_id &&
    row.theme_color === undefined
  );
}
function displayPreference(value: Profile["theme_color"]) {
  return value === undefined
    ? "未確認（色の項目欠落または不正）"
    : value === null
      ? "自動（null）"
      : value;
}
function Links({ items }: { items: Membership[] }) {
  return (
    <ul>
      {items.map(({ project, row }) => (
        <li key={row.id}>
          <Link
            className="inline-flex min-h-11 items-center underline"
            to="/projects/$projectId"
            params={{ projectId: project.id }}
            onClick={() => conversationSessionStore.setActiveTab(project.id, "members")}
          >
            {project.name}のメンバー編成
          </Link>
          <Adjustments value={row.effective_settings} />
        </li>
      ))}
    </ul>
  );
}
function scrollNode(node: HTMLElement | null) {
  let p = node?.parentElement;
  while (p) {
    if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
    p = p.parentElement;
  }
  return document.scrollingElement ?? document.documentElement;
}
// Only our surface animates. No global listeners or changes to save/discard ownership.
function editorMotion(node: HTMLDialogElement, leaving: boolean): Animation | undefined {
  if (
    typeof node.animate !== "function" ||
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const desktop = window.matchMedia?.("(min-width: 960px)").matches === true;
  const edge = {
    transform: desktop ? "translateX(100%)" : "translateX(24px)",
    opacity: desktop ? 1 : 0,
  };
  const rest = { transform: "translateX(0)", opacity: 1 };
  const style = getComputedStyle(node);
  // A close during entry starts from the actual visible position, without jumping to rest.
  const from = { transform: style.transform || "none", opacity: style.opacity || "1" };
  return node.animate(leaving ? [from, edge] : [edge, rest], {
    duration: leaving ? 140 : 180,
    easing: leaving ? "ease-in" : "ease-out",
    fill: leaving ? "forwards" : "none",
  });
}

function EditorSurface({
  children,
  dialog,
  title,
  suspended,
  busy,
  onDismiss,
}: {
  children: ReactNode;
  dialog: RefObject<HTMLDialogElement | null>;
  title: string;
  suspended: boolean;
  busy: boolean;
  onDismiss: () => void;
}) {
  const wasSuspended = useRef(false);
  const pressedOutside = useRef(false);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (suspended) wasSuspended.current = true;
    if (!node || suspended) return;
    const previous = document.activeElement;
    node.showModal();
    const entering = wasSuspended.current ? undefined : editorMotion(node, false);
    const first = node.querySelector<HTMLElement>(
      'fieldset input[aria-label="名前"]:not([hidden]):not([type="hidden"]):not([type="file"]):enabled',
    );
    (first ?? node.querySelector<HTMLElement>("[data-editor-close]"))?.focus({
      preventScroll: true,
    });
    return () => {
      entering?.cancel();
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true });
    };
  }, [dialog, suspended]);
  const blockDuringExit = (event: SyntheticEvent) => {
    if (dialog.current?.dataset.editorClosing !== undefined) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const outside = (x: number, y: number) => {
    const box = dialog.current?.getBoundingClientRect();
    return !!box && (x < box.left || x >= box.right || y < box.top || y >= box.bottom);
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: 押下とクリックがともに背景の時だけ閉じる。キーボードはcancelと閉じるボタンを使う。
    <dialog
      ref={dialog}
      className="member-editor-surface"
      aria-label={title}
      onClickCapture={blockDuringExit}
      onKeyDownCapture={blockDuringExit}
      onBeforeInputCapture={blockDuringExit}
      onSubmitCapture={blockDuringExit}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}
      onPointerDown={(event) => {
        pressedOutside.current =
          event.target === event.currentTarget && outside(event.clientX, event.clientY);
      }}
      onPointerCancel={() => {
        pressedOutside.current = false;
      }}
      onClick={(event) => {
        if (
          !busy &&
          pressedOutside.current &&
          event.target === event.currentTarget &&
          outside(event.clientX, event.clientY)
        )
          onDismiss();
        pressedOutside.current = false;
      }}
    >
      <button
        type="button"
        className="member-editor-close"
        data-editor-close=""
        aria-label="閉じる"
        disabled={busy}
        onClick={onDismiss}
      >
        ×
      </button>
      {children}
    </dialog>
  );
}

export function MembersScreen() {
  const engine = useOutboxEngine(),
    root = useRef<HTMLDivElement>(null);
  const editorDialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState(() => positions.get(engine)?.filter ?? blank);
  const [editor, edit] = useState<Editor | null>(null),
    [avatarPending, setAvatarPending] = useState(false),
    [switching, setSwitching] = useState<Member | null>(null),
    [restore, setRestore] = useState<Member | null>(null);
  const [message, tell] = useState(""),
    [impact, setImpact] = useState<Membership[] | null>(),
    [denied, deny] = useState(false);
  const { q, archived, provider } = filter;
  const load = useCallback(
    async (s: AbortSignal) => {
      const [list, connections, assignments] = await together([
        members(s, q, archived),
        providers(s),
        allAssignments(s),
      ]);
      return {
        q,
        archived,
        list: list.filter((m) => m.is_archived === Number(archived)),
        connections,
        assignments,
      };
    },
    [q, archived],
  );
  const { data, loading, at, error, refresh } = useSnapshot(load, false);
  const write = useWrite(),
    offline = useOffline();
  const authStop = useSessionStop(engine);
  const evidence = useVerification<Member[]>();
  const [known, setKnown] = useState<KnownCheck>();
  const [observed, setObserved] = useState<Member>();
  const observe = authStop.observe;
  useEffect(() => {
    observe(error);
    observe(write.error);
  }, [observe, error, write.error]);
  const dirty =
    !!editor &&
    JSON.stringify(editor.value) !==
      JSON.stringify(editor.saved ? toProfile(editor.saved) : emptyProfile);
  useGuard(dirty && !switching);
  const selected = editor?.saved,
    readonly = selected?.is_archived === 1;
  const editProvider = data?.connections.find((p) => p.id === editor?.value.provider_id);
  const outdated = !!data && (q !== data.q || archived !== data.archived);
  const blocked =
    offline ||
    write.busy ||
    loading ||
    outdated ||
    isAuth(authStop.error) ||
    isAuth(error) ||
    isAuth(write.error) ||
    isUncertain(write.error);
  const list = (data?.list ?? [])
    .map((m) =>
      observed?.id === m.id && Date.parse(observed.updated_at) >= Date.parse(m.updated_at)
        ? observed
        : m,
    )
    .filter((m) => m.is_archived === Number(archived) && (!provider || provider === m.provider_id));
  const restoreTop = useRef(positions.get(engine)?.top ?? 0);
  useLayoutEffect(() => {
    if (!data || editor || !root.current) return;
    const scroller = scrollNode(root.current);
    scroller.scrollTop = restoreTop.current;
    const remember = () => {
      restoreTop.current = scroller.scrollTop;
      positions.set(engine, { filter, top: restoreTop.current });
    };
    const source = scroller === document.scrollingElement ? window : scroller;
    remember();
    source.addEventListener("scroll", remember, { passive: true });
    return () => source.removeEventListener("scroll", remember);
  }, [engine, filter, data, editor]);
  const change = (v: Filter) => {
    restoreTop.current = 0;
    setFilter(v);
    positions.set(engine, { filter: v, top: 0 });
  };
  const reset = () => {
    tell("");
    setImpact(undefined);
    if (!isUncertain(write.error)) write.setError(undefined);
  };
  // A new error may arrive while the 140ms exit is in flight.
  const resetAfterDismiss = useRef(reset);
  useLayoutEffect(() => {
    resetAfterDismiss.current = reset;
  });
  // If a committed save is still refreshing, the native return target may be
  // disabled (or the stale refresh may replace it). Restore only lost focus,
  // never pull focus back from a control the operator has since chosen.
  const returnTo = useRef<{ id?: string } | null>(null);
  const currentEditor = useRef(editor);
  useLayoutEffect(() => {
    currentEditor.current = editor;
    if (!returnTo.current || editor || !data || blocked) return;
    const id = returnTo.current.id;
    returnTo.current = null;
    if (document.activeElement !== document.body) return;
    const target =
      (id &&
        Array.from(
          root.current?.querySelectorAll<HTMLButtonElement>("button[data-member-editor-opener]") ??
            [],
        ).find((button) => button.dataset.memberEditorOpener === id)) ||
      document.getElementById("s5-new-member");
    target?.focus({ preventScroll: true });
  }, [editor, data, blocked]);
  const begin = (m?: Member) => {
    returnTo.current = null;
    reset();
    setAvatarPending(false);
    edit({ saved: m, value: m ? toProfile(m) : emptyProfile });
  };
  // Native modal ownership lasts until this particular surface's exit completes.
  // A child dialog owns the top layer during a provider switch; don't animate
  // the already suspended parent (or a non-editor restore dialog).
  const closeEditor = (afterClose?: () => void) => {
    const node = editorDialog.current;
    const commit = () => {
      if (currentEditor.current) returnTo.current = { id: currentEditor.current.saved?.id };
      edit(null);
      afterClose?.();
    };
    if (!node?.open) {
      commit();
      return;
    }
    if (node.dataset.editorClosing !== undefined) return;
    node.dataset.editorClosing = "true";
    const complete = () => {
      if (editorDialog.current !== node || !node.open || node.dataset.editorClosing !== "true")
        return;
      node.dataset.editorClosing = "finished";
      commit();
    };
    const leaving = editorMotion(node, true);
    if (leaving) void leaving.finished.then(complete, complete);
    else complete();
  };
  const finish = async (note: string) => {
    setAvatarPending(false);
    closeEditor();
    setSwitching(null);
    setRestore(null);
    tell(note);
    await refresh();
  };
  const stale = () => {
    setAvatarPending(false);
    closeEditor(() => {
      setRestore(null);
      // Clearing the list unmounts the surface; do this only after its exit.
      void refresh(true);
    });
  };
  const save = () => {
    if (!editor || readonly || !editProvider || blocked || avatarPending) return;
    let submitted: KnownCheck | undefined;
    void write.run(
      async (s) => {
        const patch = profilePatch(editor.value, editProvider, selected);
        if (selected) submitted = { before: selected, patch, operation: "edit" };
        if (selected) {
          const latest = await member(selected.id, s);
          if (
            latest.updated_at !== selected.updated_at ||
            latest.provider_id !== selected.provider_id ||
            latest.is_archived !== 0
          )
            throw failure(409, "PATCH");
        }
        const m = await saveMember(patch, s, selected);
        if (s.aborted) return;
        if (selected && ("default_model" in patch || "default_effort" in patch)) {
          closeEditor();
          tell("メンバーを保存しました");
          const assignments = await allAssignments(s);
          if (!s.aborted) {
            setImpact(affected(assignments, m.id));
            await refresh();
          }
          return;
        }
        if (!s.aborted)
          await finish(selected ? "メンバーを保存しました" : "メンバーを作成しました");
      },
      (e) => {
        observe(e);
        if (isUncertain(e)) {
          setKnown(submitted);
          evidence.reset();
        }
        if (e.kind === "stale") stale();
      },
    );
  };
  const revive = () => {
    if (!restore || blocked) return;
    void write.run(
      async (s) => {
        await setArchive(restore, 0, s);
        if (!s.aborted) {
          change(blank);
          await finish("メンバーを復帰しました");
        }
      },
      (e) => {
        observe(e);
        if (isUncertain(e)) {
          setKnown({ before: restore, patch: {}, operation: "restore" });
          evidence.reset();
        }
        if (e.kind === "stale") stale();
      },
    );
  };
  if (denied || [authStop.error, error, write.error].some((e) => e?.kind === "forbidden"))
    return <p>このアカウントでは利用できません</p>;
  const verify = async () => {
    if (isUncertain(write.error)) {
      await evidence.verify(async (signal) => {
        if (!known) return members(signal);
        const row = await member(known.before.id, signal);
        if (Date.parse(row.updated_at) < Date.parse(known.before.updated_at))
          throw failure(0, "GET");
        return [row];
      }, observe);
    } else if (await refresh()) write.setError(undefined);
  };
  const confirmEvidence = isUncertain(write.error) && (
    <ConfirmationEvidence
      evidence={evidence}
      label={
        known
          ? "確認先：対象メンバーの詳細／ID " + known.before.id
          : "確認先：名前検索・接続先の絞り込みなし／未アーカイブのメンバー"
      }
      detail={!!known}
      disabled={offline || isAuth(authStop.error) || isAuth(error) || write.busy || loading}
      onResume={async () => {
        if (known) {
          const row = evidence.data?.[0];
          if (evidence.state !== "ready" || row?.id !== known.before.id) return;
          // 詳細と元の検索条件の一覧を再同期し、画面を閉じただけで不明状態を解除しない。
          const next = await refresh();
          if (!next) {
            evidence.reset();
            return;
          }
          const peer = next.list.find((m) => m.id === row.id);
          if (
            peer &&
            (Date.parse(peer.updated_at) > Date.parse(row.updated_at) ||
              (peer.updated_at === row.updated_at &&
                (peer.is_archived !== row.is_archived ||
                  JSON.stringify(toProfile(peer)) !== JSON.stringify(toProfile(row)))))
          ) {
            evidence.reset();
            return;
          }
          // An absent/invalid color after an ambiguous explicit reset is not
          // evidence of null. Hold the original confirmed key, pending patch,
          // form and write lock until a further read establishes the value.
          // This branch must not clear known or write.error, or send a PATCH.
          if (unconfirmedThemeReset(known, row)) {
            tell("自動へ戻す変更は未確認です。再送せず、最新状態を再確認してください。");
            evidence.reset();
            return;
          }
          setObserved(row);
          if (known.operation === "restore") {
            setRestore((old) => (old?.id === row.id && row.is_archived ? row : null));
          } else {
            const active = currentEditor.current;
            if (active?.saved?.id === row.id) {
              if (
                !row.is_archived &&
                row.provider_id === known.before.provider_id &&
                !reached(known, row)
              ) {
                edit({ saved: row, value: { ...toProfile(row), ...known.patch } });
              } else {
                closeEditor();
              }
            }
          }
          tell(
            reached(known, row)
              ? "現在は希望した状態です。再送はしていません。"
              : "現在の状態を反映しました。先ほどの送信の成否は確定していません。",
          );
          setKnown(undefined);
        }
        evidence.reset();
        write.setError(undefined);
      }}
    >
      {(confirmed) => (
        <ul>
          {confirmed.map((m) => (
            <li key={m.id}>
              {m.name} ・ {m.provider_display_name} ・ {m.updated_at} ・ ID {m.id}
              {known && (
                <>
                  <p>
                    {m.is_archived ? "アーカイブ済み" : "未アーカイブ"} ・{" "}
                    {unconfirmedThemeReset(known, m)
                      ? "テーマカラーは未確認"
                      : reached(known, m)
                        ? "希望した状態を確認"
                        : "希望した状態とは異なります"}
                  </p>
                  {keys(known.patch).map((k) => (
                    <p key={k}>
                      {labels[k]}：現在{" "}
                      {k === "theme_color" ? displayPreference(m.theme_color) : (m[k] ?? "未指定")}
                      ／送信時の希望{" "}
                      {k === "theme_color"
                        ? displayPreference(known.patch.theme_color)
                        : (known.patch[k] ?? "未指定")}
                    </p>
                  ))}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </ConfirmationEvidence>
  );
  const feedback = (
    <>
      <Offline at={at} />
      <Notice error={error} at={at} retry={() => void refresh()} />
      {authStop.error?.kind === "auth" ? (
        <Notice error={authStop.error} />
      ) : (
        <Notice error={write.error} retry={() => void verify()} />
      )}
      {confirmEvidence}
      {message && <p role="status">{message}</p>}
    </>
  );
  const dismissEditor = () => {
    const node = editorDialog.current;
    if (!node?.open || write.busy || switching || node.dataset.editorClosing !== undefined) return;
    if (dirty && !discard()) return;
    closeEditor(() => resetAfterDismiss.current());
  };
  return (
    <SettingsShell
      testId="screen-s5"
      headerAction={
        data ? (
          <button
            type="button"
            id="s5-new-member"
            className={primary.replace("rounded-md", "rounded-full")}
            disabled={blocked || !!switching}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              begin();
            }}
          >
            ＋ 新規メンバー
          </button>
        ) : undefined
      }
    >
      <div ref={root} className="space-y-4 break-words text-sm text-foreground">
        <h1 className="text-lg font-semibold">メンバー名鑑</h1>
        {!restore && !(editor && data) && feedback}
        {impact === null ? (
          <p role="alert">既定値を保存しました。影響を確認できませんでした</p>
        ) : impact?.length ? (
          <aside role="alert">
            既定値を保存しました。以下のプロジェクト配属で設定の調整が必要です（修正するまで新規受付が停止されます）
            <Links items={impact} />
          </aside>
        ) : null}
        {loading && !data && <p>メンバー名鑑を取得中</p>}
        {data && (
          <>
            {!data.connections.some((p) => p.is_enabled === 1) && (
              <p>有効な接続がありません。接続設定で有効にしてください。</p>
            )}
            {editor && (
              <EditorSurface
                dialog={editorDialog}
                title={readonly ? "詳細" : selected ? "メンバーの編集" : "新しいメンバーを作成"}
                suspended={!!switching}
                busy={write.busy}
                onDismiss={dismissEditor}
              >
                <div className="member-editor-feedback">{feedback}</div>
                <form
                  className={panel}
                  onSubmit={(e) => {
                    e.preventDefault();
                    save();
                  }}
                >
                  <h2 className="text-base font-semibold">
                    {readonly ? "詳細" : selected ? "メンバーの編集" : "新しいメンバーを作成"}
                  </h2>
                  <fieldset
                    className="space-y-4"
                    disabled={
                      readonly ||
                      isUncertain(write.error) ||
                      write.busy ||
                      isAuth(authStop.error) ||
                      isAuth(write.error) ||
                      isAuth(error)
                    }
                  >
                    <MemberForm
                      list={data.connections}
                      value={editor.value}
                      member={selected}
                      onAvatarPendingChange={setAvatarPending}
                      set={(next) =>
                        edit((prev) =>
                          prev
                            ? {
                                ...prev,
                                value: typeof next === "function" ? next(prev.value) : next,
                              }
                            : prev,
                        )
                      }
                      onSwitch={
                        selected && !readonly
                          ? () => {
                              if (
                                dirty &&
                                !confirm(
                                  "保存してから進む場合はキャンセルしてください。未保存の変更を破棄して接続先を差し替えますか？",
                                )
                              )
                                return;
                              edit({ saved: selected, value: toProfile(selected) });
                              setSwitching(selected);
                            }
                          : undefined
                      }
                    />
                  </fieldset>
                  <div className={rowClass + " member-editor-actions"}>
                    {!readonly && (
                      <button
                        type="submit"
                        className={primary}
                        disabled={
                          blocked ||
                          avatarPending ||
                          !editProvider ||
                          !editor.value.name.trim() ||
                          (!!selected && !dirty)
                        }
                      >
                        {write.busy ? "保存中…" : selected ? "保存する" : "作成する"}
                      </button>
                    )}
                    <button
                      type="button"
                      className={action}
                      disabled={write.busy}
                      onClick={dismissEditor}
                    >
                      {readonly ? "戻る" : "キャンセル"}
                    </button>
                  </div>
                </form>
              </EditorSurface>
            )}
            <div inert={!!switching} className="space-y-4">
              <div className={rowClass}>
                <label className="min-w-0 grow">
                  表示名検索
                  <input
                    type="search"
                    placeholder="メンバー名で検索"
                    className={control}
                    value={q}
                    onChange={(e) => change({ ...filter, q: e.target.value })}
                  />
                </label>
                <button
                  className={action}
                  type="button"
                  onClick={() => change({ ...filter, q: "" })}
                >
                  クリア
                </button>
              </div>
              <div className={rowClass}>
                {[false, true].map((a) => (
                  <button
                    type="button"
                    key={String(a)}
                    className={action + " aria-pressed:border-accent"}
                    aria-pressed={archived === a}
                    onClick={() => change({ ...filter, archived: a })}
                  >
                    {a ? "アーカイブ済み" : "未アーカイブのメンバー"}
                  </button>
                ))}
              </div>
              <label className="block">
                接続先絞り込み
                <select
                  aria-label="接続先絞り込み"
                  className={control}
                  value={provider}
                  onChange={(e) => change({ ...filter, provider: e.target.value })}
                >
                  <option value="">すべての接続</option>
                  {data.connections.map((p) => (
                    <option value={p.id} key={p.id}>
                      {p.display_name}
                    </option>
                  ))}
                </select>
              </label>
              <div className={rowClass}>
                <button
                  type="button"
                  className={action}
                  disabled={loading || write.busy}
                  onClick={() => void refresh()}
                >
                  再取得
                </button>
              </div>
              {outdated ? (
                <p role="status">
                  {loading ? "検索中…" : "前回の取得内容を表示中です。条件を再取得してください。"}
                </p>
              ) : (
                !list.length &&
                (q || provider ? (
                  <p>
                    条件に一致するメンバーはありません{" "}
                    <button type="button" className={action} onClick={() => change(blank)}>
                      条件を解除
                    </button>
                  </p>
                ) : (
                  <p>
                    {archived
                      ? "アーカイブ済みのメンバーはありません"
                      : "登録されているメンバーはまだありません"}
                  </p>
                ))
              )}
              <h2 className="text-base font-semibold">
                {archived ? "アーカイブ済みメンバー" : "登録メンバー"}（表示 {list.length}人）
              </h2>
              <p className="text-xs text-muted-foreground">
                中身の接続先を差し替えてもLv・EXP・戦歴を維持します。
              </p>
              <ul className="space-y-3">
                {list.map((m) => {
                  const p = data.connections.find((v) => v.id === m.provider_id),
                    links = activeFor(data.assignments, m.id);
                  if (!p) return <li key={m.id}>{m.name}：接続情報を取得できません</li>;
                  return (
                    <li
                      data-testid={"member-" + m.id}
                      key={m.id}
                      className="space-y-2 rounded-[12px] border border-border bg-surface p-4"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <MemberIcon name={m.name} iconPresetId={m.icon_preset_id} size="md" />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <strong>{m.name}</strong>
                              {m.rpg_level !== null && (
                                <span className="rounded-full bg-[var(--color-member-green-soft)] px-2 py-0.5 text-xs font-medium text-[var(--color-member-green)]">
                                  Lv{m.rpg_level}
                                </span>
                              )}
                            </div>
                            <p className="break-words text-xs text-muted-foreground">
                              {m.role_title && m.role_title + "・"}
                              {m.provider_display_name}
                              {m.effective_settings.model &&
                                "（" + m.effective_settings.model + "）"}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          data-member-editor-opener={m.id}
                          className={action + " shrink-0"}
                          disabled={blocked}
                          onClick={(event) => {
                            event.currentTarget.focus({ preventScroll: true });
                            begin(m);
                          }}
                        >
                          {data.archived ? "詳細" : "編集"} ›
                        </button>
                      </div>
                      {p.is_enabled === 0 && <p>接続無効（新規指名不可）</p>}
                      {m.is_archived === 1 && <p>アーカイブ済み（新規指名不可）</p>}
                      <Adjustments value={m.effective_settings} />
                      {p.observed_model_only === 1 && m.observed_model && (
                        <p>観測モデル（参考）：{m.observed_model}</p>
                      )}
                      <details>
                        <summary className="min-h-11">戦歴・既定値</summary>
                        <Growth member={m} />
                        <p className="text-muted-foreground">
                          {p.supports_model_selection === 1 &&
                            "モデル：" + (m.default_model ?? "未指定") + " "}
                          {p.supports_effort_selection === 1 &&
                            "推論レベル：" + (m.default_effort ?? "未指定") + " "}
                          {p.supports_custom_prompt === 1 &&
                            "カスタムプロンプト：" +
                              (m.default_custom_prompt === null ? "未設定" : "設定あり")}
                        </p>
                      </details>
                      {links ? (
                        <details>
                          <summary className="min-h-11">配属先：{links.length}件</summary>
                          <Links items={links} />
                        </details>
                      ) : (
                        <p>配属先：取得できません</p>
                      )}
                      <div className={rowClass}>
                        {data.archived ? (
                          <button
                            type="button"
                            className={action}
                            disabled={blocked}
                            onClick={() => {
                              reset();
                              setRestore(m);
                            }}
                          >
                            復帰
                          </button>
                        ) : (
                          <Link
                            disabled={blocked}
                            className={action}
                            to="/settings/members/$memberId/archive"
                            params={{ memberId: m.id }}
                            search={{ returnTo: "/settings/members" }}
                          >
                            アーカイブ
                          </Link>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
            {restore && (
              <Modal
                label="メンバーの復帰"
                busy={write.busy}
                close={() => {
                  setRestore(null);
                  reset();
                }}
              >
                <p>
                  『{restore.name}
                  』を復帰します。有効なまま残っている配属は現在の設定と接続状態で指名可否が判定されます。解除済みの配属は自動では有効に戻りません。
                </p>
                {feedback}
                <button type="button" className={primary} disabled={blocked} onClick={revive}>
                  復帰する
                </button>
              </Modal>
            )}
            {switching && (
              <SwitchProviderDialog
                member={switching}
                providers={data.connections}
                close={() => setSwitching(null)}
                success={() => void finish("接続先を差し替えました")}
                forbid={() => deny(true)}
                onSessionError={observe}
                sync={() => {
                  setSwitching(null);
                  stale();
                  tell("最新の内容を確認してください。差し替え操作の自動再送はしません。");
                }}
              />
            )}
          </>
        )}
      </div>
    </SettingsShell>
  );
}
