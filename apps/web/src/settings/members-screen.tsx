import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { conversationSessionStore } from "../conversation/store";
import { useOutboxEngine } from "../frame";
import {
  Adjustments,
  action,
  ConfirmationEvidence,
  control,
  discard,
  Growth,
  Identity,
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

type Filter = { q: string; archived: boolean; provider: string };
const blank: Filter = { q: "", archived: false, provider: "" };
const positions = new WeakMap<object, { filter: Filter; top: number }>();
type Editor = { saved?: Member; value: Profile };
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
export function MembersScreen() {
  const engine = useOutboxEngine(),
    root = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState(() => positions.get(engine)?.filter ?? blank);
  const [editor, edit] = useState<Editor | null>(null),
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
  const list = data?.list.filter((m) => !provider || provider === m.provider_id) ?? [];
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
  const begin = (m?: Member) => {
    reset();
    edit({ saved: m, value: m ? toProfile(m) : emptyProfile });
  };
  const finish = async (note: string) => {
    edit(null);
    setSwitching(null);
    setRestore(null);
    tell(note);
    await refresh();
  };
  const stale = () => {
    edit(null);
    setRestore(null);
    void refresh(true);
  };
  const save = () => {
    if (!editor || readonly || !editProvider || blocked) return;
    void write.run(
      async (s) => {
        const patch = profilePatch(editor.value, editProvider, selected);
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
          edit(null);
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
        if (isUncertain(e)) evidence.reset();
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
        if (isUncertain(e)) evidence.reset();
        if (e.kind === "stale") stale();
      },
    );
  };
  if (denied || [authStop.error, error, write.error].some((e) => e?.kind === "forbidden"))
    return <p>このアカウントでは利用できません</p>;
  const verify = async () => {
    if (isUncertain(write.error)) {
      await evidence.verify((signal) => members(signal), observe);
    } else if (await refresh()) write.setError(undefined);
  };
  const confirmEvidence = isUncertain(write.error) && (
    <ConfirmationEvidence
      evidence={evidence}
      label="確認先：名前検索・接続先の絞り込みなし／未アーカイブのメンバー"
      disabled={offline || isAuth(authStop.error) || isAuth(error) || write.busy}
      onResume={() => {
        evidence.reset();
        write.setError(undefined);
      }}
    >
      {(confirmed) => (
        <ul>
          {confirmed.map((m) => (
            <li key={m.id}>
              {m.name} ・ {m.provider_display_name} ・ {m.updated_at} ・ ID {m.id}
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
  return (
    <SettingsShell testId="screen-s5">
      <div ref={root} className="space-y-4 break-words text-sm text-foreground">
        <h1 className="text-lg font-semibold">メンバー名鑑</h1>
        {!restore && feedback}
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
            {editor ? (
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
                    set={(value) => edit({ ...editor, value })}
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
                <div className={rowClass}>
                  {!readonly && (
                    <button
                      type="submit"
                      className={primary}
                      disabled={blocked || !editProvider || !editor.value.name.trim()}
                    >
                      {write.busy ? "保存中…" : selected ? "保存する" : "作成する"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={action}
                    disabled={write.busy}
                    onClick={() => {
                      if (!dirty || discard()) {
                        edit(null);
                        reset();
                      }
                    }}
                  >
                    {readonly ? "戻る" : "キャンセル"}
                  </button>
                </div>
              </form>
            ) : (
              <>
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
                    className={primary}
                    disabled={blocked}
                    onClick={() => begin()}
                  >
                    新しいメンバーを作成
                  </button>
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
                <ul className="divide-y divide-border">
                  {list.map((m) => {
                    const p = data.connections.find((v) => v.id === m.provider_id),
                      links = activeFor(data.assignments, m.id);
                    if (!p) return <li key={m.id}>{m.name}：接続情報を取得できません</li>;
                    return (
                      <li data-testid={"member-" + m.id} key={m.id} className="space-y-2 py-4">
                        <Identity member={m} provider={p} />
                        <p className="text-muted-foreground">
                          {p.supports_model_selection === 1 &&
                            "モデル：" + (m.default_model ?? "未指定") + " "}
                          {p.supports_effort_selection === 1 &&
                            "推論レベル：" + (m.default_effort ?? "未指定") + " "}
                          {p.supports_custom_prompt === 1 &&
                            "カスタムプロンプト：" +
                              (m.default_custom_prompt === null ? "未設定" : "設定あり")}
                        </p>
                        <Growth member={m} />
                        {links ? (
                          <details>
                            <summary className="min-h-11">配属先：{links.length}件</summary>
                            <Links items={links} />
                          </details>
                        ) : (
                          <p>配属先：取得できません</p>
                        )}
                        <div className={rowClass}>
                          <button
                            type="button"
                            className={action}
                            disabled={blocked}
                            onClick={() => begin(m)}
                          >
                            {data.archived ? "詳細" : "編集"}
                          </button>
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
              </>
            )}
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
