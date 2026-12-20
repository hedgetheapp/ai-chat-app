import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useOutboxEngine } from "../frame";
import { SortableList } from "../tasks/sortable-list";
import type { Adjacent } from "../tasks/store";
import {
  Adjustments,
  action,
  ConfirmationEvidence,
  control,
  Growth,
  Identity,
  MemberForm,
  Modal,
  Notice,
  Offline,
  primary,
  rowClass,
  SettingInput,
  supported,
  useOffline,
} from "./member-form";
import {
  type Defaults,
  emptyProfile,
  failure,
  isAuth,
  isUncertain,
  type Member,
  members,
  type Profile,
  profilePatch,
  providers,
  together,
  useSessionStop,
  useSnapshot,
  useVerification,
  useWrite,
} from "./members-api";
import {
  type Assignment,
  addMember,
  assignments,
  editAssignment,
  emptyOverrides,
  newOrder,
  type Overrides,
  overridePatch,
  overrides,
  reactivate,
  reorder,
  stateFor,
  transition,
} from "./project-members-api";
import type { ProviderItem } from "./types";

const fields = [
  ["モデル", "model", "override_model", "default_model"],
  ["推論レベル", "effort", "override_effort", "default_effort"],
  ["カスタムプロンプト", "prompt", "override_custom_prompt", "default_custom_prompt"],
] as const;
function AdjustmentForm({
  provider: p,
  defaults,
  value,
  set,
  saved,
}: {
  provider: ProviderItem;
  defaults: Defaults;
  value: Overrides;
  set: (o: Overrides) => void;
  saved?: Assignment;
}) {
  const group = useId(),
    model = value.override_model ?? defaults.default_model;
  return (
    <div className="space-y-4">
      <p>
        ここでの変更は、このプロジェクトの以降の受付に適用されます（受付済みジョブの設定は変わりません）
      </p>
      {fields.map(([label, kind, key, base]) => {
        const ok = supported(p, kind),
          v = value[key],
          update = (next: string | null) => set({ ...value, [key]: next });
        return (
          <fieldset className="space-y-2 border-t border-border pt-3" key={key}>
            <legend className="font-medium">{label}</legend>
            <label className="block min-h-11 whitespace-pre-wrap">
              <input
                type="radio"
                disabled={!ok}
                name={group + key}
                checked={v === null}
                onChange={() => update(null)}
              />{" "}
              名鑑の既定値を使う（現在：{defaults[base] ?? "未指定"}）
            </label>
            <label className="block min-h-11">
              <input
                type="radio"
                disabled={!ok}
                name={group + key}
                checked={v !== null}
                onChange={() => update("")}
              />{" "}
              このプロジェクトで上書きする
            </label>
            {(!ok || v !== null) && (
              <SettingInput
                label={"上書き" + label}
                value={v}
                p={p}
                model={model}
                kind={kind}
                set={update}
                override
              />
            )}
          </fieldset>
        );
      })}
      <SettingInput
        label="追加指示"
        value={value.project_prompt_append}
        p={p}
        model={model}
        kind="append"
        set={(v) => set({ ...value, project_prompt_append: v })}
      />
      <p>
        このプロジェクトだけに適用する追加指示です。上のプロンプトの後ろに付け加えられます（基底が空の場合は追加指示だけが適用されます）
      </p>
      {saved && saved.project_prompt_append !== null && (
        <p>
          {p.supports_custom_prompt
            ? "保存済みの追加指示があります。以降の受付から適用されます"
            : "以前の追加指示は保持されていますが、現在は非対応のため適用されません"}
        </p>
      )}
    </div>
  );
}

type Props = { projectId: string; projectName: string; isArchived: boolean };
type Editor =
  | { mode: "create" | "pick"; member?: undefined; row?: undefined }
  | { mode: "assign"; member: Member; row?: undefined }
  | { mode: "adjust" | "release" | "reactivate"; member: Member; row: Assignment };
type AssignmentRow = Assignment & { title: string };
// 同じセッションで画面を行き来しても、確定済みの保存値と版を旧 GET に巻き戻さない。
const confirmedAssignments = new WeakMap<object, Map<string, Assignment>>();
const confirmedOrders = new WeakMap<object, Map<string, string[]>>();
const switches = new WeakMap<object, Map<string, boolean>>();
const labels = {
  create: "このプロジェクトで新規作成",
  pick: "名鑑から呼ぶ",
  assign: "初回配属の確認",
  adjust: "配属の調整",
  release: "配属を解除",
  reactivate: "再配属の確認",
};
export function ProjectMembersScreen({ projectId, projectName, isArchived }: Props) {
  const session = useOutboxEngine();
  const [inactive, toggle] = useState(() => switches.get(session)?.get(projectId) ?? false);
  const show = (value: boolean) => {
    const map = switches.get(session) ?? new Map<string, boolean>();
    map.set(projectId, value);
    switches.set(session, map);
    toggle(value);
  };
  const load = useCallback(
    async (s: AbortSignal) => {
      const [list, directory, connections] = await together([
        assignments(projectId, s),
        members(s, "", true),
        providers(s),
      ]);
      s.throwIfAborted();
      const cache = new Map(confirmedAssignments.get(session));
      const order = confirmedOrders.get(session)?.get(projectId);
      const activeIds = list.filter((r) => r.is_active === 1).map((r) => r.id);
      const orderMatches =
        !!order && order.length === activeIds.length && order.every((id, i) => id === activeIds[i]);
      let conflict = !!order && !orderMatches;
      for (const [id, saved] of cache) {
        if (saved.project_id !== projectId) continue;
        const row = list.find((item) => item.id === id);
        if (
          !row ||
          row.member_id !== saved.member_id ||
          Date.parse(row.updated_at) < Date.parse(saved.updated_at) ||
          (Date.parse(row.updated_at) === Date.parse(saved.updated_at) &&
            (row.is_active !== saved.is_active ||
              (row.sort_order !== saved.sort_order && !(row.is_active === 1 && orderMatches)) ||
              JSON.stringify(overrides(row)) !== JSON.stringify(overrides(saved))))
        ) {
          conflict = true;
          continue;
        }
        // 保存列と版が一致した正常GETの結合状態まで古いPATCH応答に戻さない。
        cache.set(id, row);
      }
      if (orderMatches && !conflict) confirmedOrders.get(session)?.delete(projectId);
      confirmedAssignments.set(session, cache);
      return { list, directory, connections, conflict };
    },
    [projectId, session],
  );
  const { data, at, error, loading, refresh } = useSnapshot(load);
  const [view, viewAs] = useState<Editor | null>(null),
    [draft, setDraft] = useState<Profile>(emptyProfile),
    [settings, setSettings] = useState<Overrides>(emptyOverrides);
  const [query, search] = useState(""),
    [message, tell] = useState("");
  const [optimistic, order] = useState<AssignmentRow[] | null>(null),
    [drag, setDrag] = useState(false);
  const owner = useRef<symbol | null>(null);
  const write = useWrite(),
    offline = useOffline();
  const authStop = useSessionStop(session);
  const observe = authStop.observe;
  useEffect(() => {
    observe(error);
    observe(write.error);
  }, [observe, error, write.error]);
  const [partial, setPartial] = useState<Assignment>();
  const [transitionMessage, setTransitionMessage] = useState("");
  const evidence = useVerification<Assignment[]>();
  const [, updateConfirmed] = useState(0);
  const syncAssignment = (row: Assignment) => {
    const next = new Map(confirmedAssignments.get(session));
    next.set(row.id, row);
    confirmedAssignments.set(session, next);
    updateConfirmed((version) => version + 1);
  };
  const waiting = write.busy || loading;
  const lock =
    isArchived ||
    !!data?.conflict ||
    waiting ||
    offline ||
    !!error ||
    isAuth(authStop.error) ||
    isAuth(write.error) ||
    isUncertain(write.error);
  const preferred = (row: Assignment) => {
    const persisted = confirmedAssignments.get(session)?.get(row.id);
    if (
      !persisted ||
      persisted.project_id !== row.project_id ||
      persisted.member_id !== row.member_id
    )
      return row;
    return Date.parse(row.updated_at) > Date.parse(persisted.updated_at) ? row : persisted;
  };
  const list = data?.list.map(preferred) ?? [],
    active = list.filter((a) => a.is_active === 1).map((a) => ({ ...a, title: a.member.name }));
  const removed = list.filter((a) => a.is_active === 0);
  const member = view?.member,
    saved = view?.row;
  const p = data?.connections.find((c) => c.id === (member?.provider_id ?? draft.provider_id));
  const changed =
    JSON.stringify(settings) !== JSON.stringify(saved ? overrides(saved) : emptyOverrides);
  const dirty = changed || JSON.stringify(draft) !== JSON.stringify(emptyProfile);
  const begin = (next: Editor | null) => {
    if (!isUncertain(write.error)) {
      write.setError(undefined);
      setPartial(undefined);
    }
    search("");
    tell("");
    viewAs(next);
    setDraft(emptyProfile);
    setSettings(next?.row ? overrides(next.row) : emptyOverrides);
  };
  const failed = (e: NonNullable<typeof write.error>) => {
    observe(e);
    if (isUncertain(e)) evidence.reset();
    if (e.kind === "stale" || e.kind === "conflict") {
      viewAs(null);
      void refresh(true);
    }
  };
  const done = async (message: string) => {
    begin(null);
    setPartial(undefined);
    setTransitionMessage("");
    show(false);
    tell(message);
    await refresh();
  };
  const submit = () => {
    if (!view || !p || lock) return;
    void write.run(async (s) => {
      switch (view.mode) {
        case "pick":
          return;
        case "assign":
          await addMember(projectId, view.member.id, overridePatch(settings, p, view.member), s);
          if (!s.aborted) await done("配属しました");
          return;
        case "create":
          await addMember(
            projectId,
            null,
            { ...profilePatch(draft, p), ...overridePatch(settings, p, draft) },
            s,
          );
          if (!s.aborted)
            await done("メンバーを作成して配属しました（名鑑から他のプロジェクトにも呼べます）");
          return;
        case "release":
          await transition(view.row, 0, s, syncAssignment);
          if (!s.aborted) await done("配属を解除しました");
          return;
        case "adjust":
          {
            const row = await editAssignment(
              view.row,
              overridePatch(settings, p, view.member, view.row),
              s,
            );
            if (!s.aborted) syncAssignment(row);
          }
          if (!s.aborted) await done("配属設定を保存しました");
          return;
        case "reactivate": {
          if (view.member.is_archived === 1) return;
          const blocked = await reactivate(
            view.row,
            overridePatch(settings, p, view.member, view.row),
            s,
            (stored) => {
              syncAssignment(stored);
              setPartial(stored);
              setTransitionMessage("設定は保存済みです。再配属の成否は別に確認します。");
              viewAs({ ...view, row: stored });
              setSettings(overrides(stored));
            },
            syncAssignment,
          );
          if (s.aborted) return;
          if (blocked) {
            syncAssignment(blocked);
            setPartial(undefined);
            viewAs({ ...view, row: blocked });
            setSettings(overrides(blocked));
            setTransitionMessage(
              partial || changed
                ? "設定は保存済みです。設定の調整が必要なため、再配属されていません。"
                : "設定の調整が必要です。再配属されていません。",
            );
            return;
          }
          await done("再配属しました");
        }
      }
    }, failed);
  };
  const setOrder = (move: Adjacent, token?: symbol) => {
    if (token && owner.current !== token) return;
    owner.current = null;
    setDrag(false);
    if (lock || inactive || view || active.length < 2) return;
    tell("");
    void write.run(async (s) => {
      const next = newOrder(active, move);
      order(next);
      try {
        await reorder(projectId, next, s);
        if (!s.aborted) {
          // 並べ替えは独立した書込み。応答で確定した全ID順と次のGETが一致したときだけ順番を更新する。
          const orders = confirmedOrders.get(session) ?? new Map<string, string[]>();
          orders.set(
            projectId,
            next.filter((row) => row.is_active === 1).map((row) => row.id),
          );
          confirmedOrders.set(session, orders);
          tell("並び順を保存しました");
          await refresh();
        }
      } finally {
        if (!s.aborted) order(null);
      }
    }, failed);
  };
  const verify = async () => {
    if (isUncertain(write.error)) {
      await evidence.verify(async (signal) => {
        const fresh = await assignments(projectId, signal);
        if (partial) {
          const row = fresh.find(
            (item) => item.id === partial.id && item.member_id === partial.member_id,
          );
          if (!row || Date.parse(row.updated_at) < Date.parse(partial.updated_at))
            throw failure(0, "GET");
          // 確認GETが受付済みの版以上なら、再配属の現在状態も取り込む。
          signal.throwIfAborted();
          syncAssignment(row);
          if (row.is_active) {
            if (view?.row?.id === row.id) begin(null);
            setTransitionMessage("設定は保存済みです。現在の一覧では有効な配属です。");
          } else if (view?.row?.id === row.id && view.mode === "reactivate") {
            viewAs({ ...view, row });
            setSettings(overrides(row));
          }
        }
        return fresh;
      }, observe);
    } else if (await refresh()) write.setError(undefined);
  };
  const render = (a: Assignment) => {
    const m = data?.directory.find((x) => x.id === a.member_id),
      provider = data?.connections.find((x) => x.id === a.member.provider_id);
    if (
      data?.conflict ||
      !m ||
      !provider ||
      m.provider_id !== a.member.provider_id ||
      m.is_archived !== a.member.is_archived
    )
      return <p>{a.member.name}：メンバーの最新情報を再取得してください</p>;
    const act = (mode: "adjust" | "reactivate" | "release") => begin({ mode, member: m, row: a });
    return (
      <div
        className="space-y-2 break-words px-[var(--settings-row-padding-inline)] py-[var(--settings-row-padding-block)]"
        data-testid={"assignment-" + a.id}
      >
        <Identity
          member={{ ...m, ...a.member }}
          provider={provider}
          settings={a.effective_settings}
        />
        <details>
          <summary className="min-h-[var(--size-touch-target-min)] cursor-pointer text-sm">
            配属設定と実績
          </summary>
          <div className="space-y-2">
            {fields.map(([label, kind, key]) =>
              supported(provider, kind) ? (
                <p key={key}>
                  {label}：
                  {kind === "prompt"
                    ? a.effective_settings.custom_prompt === null
                      ? "未設定"
                      : "設定あり"
                    : (a.effective_settings[kind] ?? "未指定")}{" "}
                  ・ {a[key] === null ? "既定（継承）" : "上書き"}{" "}
                  {kind === "prompt" && a.project_prompt_append !== null && "追加指示あり"}
                </p>
              ) : null,
            )}
            <Growth member={m} />
          </div>
        </details>
        {a.is_active ? (
          <div className={rowClass}>
            <button
              type="button"
              className={action}
              onClick={() => act("adjust")}
              disabled={lock || drag}
            >
              調整
            </button>
            <button
              type="button"
              className={action}
              onClick={() => act("release")}
              disabled={lock || drag}
            >
              配属を解除
            </button>
          </div>
        ) : (
          <>
            <p>
              保持中：モデル {a.override_model ?? "継承"}・推論レベル {a.override_effort ?? "継承"}
              ・プロンプト {a.override_custom_prompt === null ? "継承" : "上書き"}・追加指示{" "}
              {a.project_prompt_append === null ? "なし" : "あり"}
            </p>
            {m.is_archived === 1 && <p>名鑑で復帰後に再配属できます</p>}
            <button
              type="button"
              className={action}
              onClick={() => act("reactivate")}
              disabled={lock || !!m.is_archived}
            >
              再配属（再有効化）
            </button>
          </>
        )}
      </div>
    );
  };
  if ([authStop.error, error, write.error].some((e) => e?.kind === "forbidden"))
    return <p>このアカウントでは利用できません</p>;
  const feedback = (
    <>
      <Offline at={at} />
      {data?.conflict && (
        <p role="alert">
          配属の保存値または版を照合できません。再取得してください。配属は変更できません。
        </p>
      )}
      <Notice error={error} retry={() => void refresh()} at={at} />
      {authStop.error?.kind === "auth" ? (
        <Notice error={authStop.error} />
      ) : (
        <Notice error={write.error} retry={() => void verify()} />
      )}
      {isUncertain(write.error) && (
        <ConfirmationEvidence
          evidence={evidence}
          label="確認先：このプロジェクトの全配属（有効・解除済み）"
          disabled={offline || isAuth(authStop.error) || !!error || write.busy || loading}
          onResume={async () => {
            // 一覧と次の操作に使うスナップショットの双方が取得できてから解除する。
            if (await refresh()) {
              evidence.reset();
              write.setError(undefined);
            } else evidence.reset();
          }}
        >
          {(rows) => (
            <ul>
              {rows.map((a) => (
                <li key={a.id}>
                  {a.member.name} ・ {a.updated_at} ・ {a.is_active ? "有効" : "解除済み"} ・ ID{" "}
                  {a.id}
                </li>
              ))}
            </ul>
          )}
        </ConfirmationEvidence>
      )}
      {transitionMessage && <p role="status">{transitionMessage}</p>}
      {message && <p role="status">{message}</p>}
    </>
  );
  const picking = view?.mode === "pick";
  const title =
    view?.mode === "create"
      ? "作成して配属する"
      : view?.mode === "assign"
        ? "配属する"
        : view?.mode === "release"
          ? "配属を解除する"
          : view?.mode === "reactivate"
            ? changed || saved?.effective_settings.adjustments.length
              ? "設定を更新して再配属する"
              : "以前の設定で再配属する"
            : "調整を保存する";
  return (
    <section
      data-testid="screen-s6"
      className="mx-auto h-full w-full max-w-[var(--settings-content-max-width)] space-y-3 overflow-y-auto break-words text-sm text-foreground"
    >
      <h2 className="sr-only">{projectName}のメンバー編成</h2>
      <p>ここでの並び順が、議場ボードのメンバー列の順になります</p>
      {isArchived && <p>アーカイブ済みプロジェクトのためメンバー編成は変更できません</p>}
      {!view && feedback}
      {loading && !data && <p>編成を取得中</p>}
      {data && (
        <>
          <div className={rowClass}>
            {[false, true].map((value) => (
              <button
                key={String(value)}
                type="button"
                aria-pressed={inactive === value}
                className={action + " aria-pressed:border-accent"}
                disabled={waiting || drag}
                onClick={() => show(value)}
              >
                {value ? "解除済みの配属" : "有効な配属"}
              </button>
            ))}
            <button
              type="button"
              className={action}
              disabled={waiting || drag}
              onClick={() => void refresh()}
            >
              再取得
            </button>
          </div>
          <div className={rowClass}>
            <button
              type="button"
              className={primary}
              disabled={lock || drag}
              onClick={() => begin({ mode: "pick" })}
            >
              名鑑から呼ぶ
            </button>
            <button
              type="button"
              className={action}
              disabled={lock || drag}
              onClick={() => begin({ mode: "create" })}
            >
              このプロジェクトで新規作成
            </button>
          </div>
          {optimistic && <p role="status">並び順を保存中</p>}
          {inactive ? (
            removed.length ? (
              <ul aria-label="解除済みの配属一覧" className="divide-y divide-border">
                {removed.map((a) => (
                  <li key={a.id}>{render(a)}</li>
                ))}
              </ul>
            ) : (
              <p>解除済みの配属はありません</p>
            )
          ) : active.length ? (
            <div className="[&>ol>li]:rounded-none [&>ol>li]:border-x-0 [&>ol>li]:border-b-0 [&>ol>li]:px-0 [&>ol>li:first-child]:border-t-0 [&>ol>li:not(:first-child)]:border-t [&>ol>li.bg-surface]:bg-transparent">
              <SortableList
                rows={optimistic ?? active}
                disabled={lock || !!view || active.length < 2}
                settling={waiting || !!optimistic}
                onGrab={(token) => {
                  if (lock || view || owner.current || active.length < 2) return false;
                  owner.current = token;
                  setDrag(true);
                  return true;
                }}
                onCancel={(token) => {
                  if (owner.current === token) {
                    owner.current = null;
                    setDrag(false);
                  }
                }}
                onCommit={setOrder}
              >
                {render}
              </SortableList>
            </div>
          ) : (
            <p>このプロジェクトに配属されているメンバーはまだありません</p>
          )}
          {view && (
            <Modal
              label={labels[view.mode]}
              busy={write.busy}
              dirty={dirty}
              close={() => begin(null)}
            >
              {feedback}
              {picking ? (
                <>
                  <input
                    type="search"
                    aria-label="表示名検索"
                    className={control}
                    placeholder="メンバー名で検索"
                    value={query}
                    onChange={(e) => search(e.target.value)}
                  />
                  {data.directory
                    .filter(
                      (m) =>
                        !m.is_archived &&
                        m.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
                    )
                    .map((m) => {
                      const a = list.find((v) => v.member_id === m.id);
                      const candidate = data.connections.find((c) => c.id === m.provider_id);
                      return (
                        <div key={m.id} className="space-y-2 border-t border-border py-3">
                          {candidate ? (
                            <Identity
                              provider={candidate}
                              member={m}
                              settings={a?.effective_settings ?? m.effective_settings}
                            />
                          ) : (
                            <p>{m.name}：接続情報を取得できません</p>
                          )}
                          <p>{stateFor(list, m.id)}</p>
                          <button
                            type="button"
                            className={action}
                            disabled={
                              lock ||
                              !candidate ||
                              (!!a &&
                                (a.member.provider_id !== m.provider_id || !!a.member.is_archived))
                            }
                            onClick={() =>
                              begin(
                                a
                                  ? {
                                      mode: a.is_active ? "adjust" : "reactivate",
                                      member: m,
                                      row: a,
                                    }
                                  : { mode: "assign", member: m },
                              )
                            }
                          >
                            {a ? (a.is_active ? "現在の配属を調整" : "再配属（再有効化）") : "選択"}
                          </button>
                        </div>
                      );
                    })}
                </>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submit();
                  }}
                >
                  <fieldset className="space-y-4" disabled={lock}>
                    {view.mode === "create" ? (
                      <>
                        <MemberForm list={data.connections} value={draft} set={setDraft} />
                        {p && (
                          <details>
                            <summary className="min-h-11">
                              このプロジェクト固有の調整（追加指示・上書き）
                            </summary>
                            <AdjustmentForm
                              provider={p}
                              defaults={draft}
                              value={settings}
                              set={setSettings}
                            />
                          </details>
                        )}
                      </>
                    ) : view.mode === "release" ? (
                      <p>
                        『{member?.name}
                        』のこのプロジェクトへの配属を解除します。このプロジェクトでの新規指名は停止されますが、配属設定・並び順・過去の記録・受付済みジョブは保持されます。
                      </p>
                    ) : (
                      member &&
                      p && (
                        <>
                          <p>
                            {member.name} ・ {p.display_name}
                          </p>
                          {!p.is_enabled && (
                            <p>接続が無効のため、有効化するまで新規指名できません</p>
                          )}
                          {saved && <Adjustments value={saved.effective_settings} />}
                          {view.mode === "reactivate" && (
                            <p>
                              保存済み並び順：{saved?.sort_order} ・ 設定の更新時刻：
                              {saved?.updated_at}
                            </p>
                          )}
                          <AdjustmentForm
                            provider={p}
                            defaults={member}
                            value={settings}
                            set={setSettings}
                            saved={saved}
                          />
                        </>
                      )
                    )}
                    <button
                      type="submit"
                      className={primary}
                      disabled={
                        !p ||
                        lock ||
                        (view.mode === "reactivate" &&
                          !changed &&
                          !!saved?.effective_settings.adjustments.length)
                      }
                    >
                      {write.busy ? "保存中…" : title}
                    </button>
                  </fieldset>
                </form>
              )}
            </Modal>
          )}
        </>
      )}
    </section>
  );
}
