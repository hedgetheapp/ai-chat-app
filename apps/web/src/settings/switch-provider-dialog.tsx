import { useCallback, useEffect, useState } from "react";
import {
  Adjustments,
  DefaultFields,
  Modal,
  Notice,
  ProviderSelect,
  primary,
  reason,
  SettingInput,
  supported,
  useOffline,
} from "./member-form";
import {
  type Defaults,
  failure,
  type Impact,
  isAuth,
  isUncertain,
  type Member,
  member as readMember,
  switchProvider,
  together,
  useSnapshot,
  useWrite,
} from "./members-api";
import { allAssignments, type Membership, type Overrides } from "./project-members-api";
import type { ProviderItem } from "./types";

const fields = [
  ["override_model", "model", "上書きモデル"],
  ["override_effort", "effort", "上書き推論レベル"],
  ["override_custom_prompt", "prompt", "上書きプロンプト"],
  ["project_prompt_append", "append", "追加指示"],
] as const;
const defaults = [
  ["default_model", "model", "既定モデル"],
  ["default_effort", "effort", "既定推論レベル"],
  ["default_custom_prompt", "prompt", "既定カスタムプロンプト"],
] as const;
type Changes = Record<string, Partial<Overrides>>;

export function resolved(impact: Impact[], list: Membership[], p: ProviderItem, changes: Changes) {
  if (list.length !== impact.length) return false;
  return list.every(({ row }) => {
    const next = impact.find(
      (a) =>
        a.project_member_id === row.id &&
        a.project_id === row.project_id &&
        a.is_active === row.is_active,
    );
    if (!next || next.effective_settings.adjustments.length) return false;
    const diff = changes[row.id];
    if (diff && (diff.override_model === "" || diff.override_effort === "")) return false;
    return fields.every(
      ([key, kind]) => supported(p, kind) || row[key] === null || changes[row.id]?.[key] === null,
    );
  });
}
type Props = {
  member: Member;
  providers: ProviderItem[];
  close: () => void;
  success: () => void;
  forbid: () => void;
  sync: () => void;
};
export function SwitchProviderDialog({
  member: m,
  providers,
  close,
  success,
  forbid,
  sync,
}: Props) {
  const [key, setKey] = useState(""),
    [draft, update] = useState<Defaults>({
      default_model: null,
      default_effort: null,
      default_custom_prompt: null,
    });
  const [changes, change] = useState<Changes>({}),
    [confirmed, setConfirmed] = useState<string[]>([]);
  const p = providers.find((item) => item.id === key),
    write = useWrite(),
    offline = useOffline();
  const memberships = useSnapshot(allAssignments);
  const list = memberships.data?.filter((a) => a.row.member_id === m.id);
  const payload = {
    provider_id: key,
    ...draft,
    assignment_updates: Object.entries(changes).map(([project_member_id, diff]) => ({
      project_member_id,
      ...diff,
    })),
  };
  const token = JSON.stringify(payload);
  const preview = useCallback(
    async (s: AbortSignal) => {
      if (!key) return null;
      const result = await switchProvider(m, JSON.parse(token) as object, s);
      return { ...result, token };
    },
    [key, m, token],
  );
  const pending = useSnapshot(preview);
  const view = pending.data?.token === token && !pending.error ? pending.data : null;
  const denied = [write.error, pending.error, memberships.error].some(
    (e) => e?.kind === "forbidden",
  );
  useEffect(() => {
    if (denied) forbid();
  }, [denied, forbid]);
  const auth = [write.error, pending.error, memberships.error].some(isAuth);
  const dropped = defaults.filter(([field]) => m[field] !== null && draft[field] === null);
  const disabled =
    !p ||
    !view ||
    !list ||
    pending.loading ||
    memberships.loading ||
    memberships.error ||
    !resolved(view.impact, list, p, changes) ||
    dropped.some(([field]) => !confirmed.includes(field)) ||
    offline ||
    write.busy ||
    auth ||
    isUncertain(write.error) ||
    write.error?.kind === "stale";
  const choose = (id: string) => {
    setKey(id);
    change({});
    setConfirmed([]);
    const next = providers.find((item) => item.id === id);
    update({
      default_model: next && supported(next, "model") ? m.default_model : null,
      default_effort: next && supported(next, "effort") ? m.default_effort : null,
      default_custom_prompt: next && supported(next, "prompt") ? m.default_custom_prompt : null,
    });
  };
  const save = () => {
    if (disabled || !view || !list || !p) return;
    void write.run(
      async (s) => {
        // switch-provider に期待版引数はない。送信直前に版・配属集合・影響を再照合する。
        const [latest, current, check] = await together([
          readMember(m.id, s),
          allAssignments(s),
          switchProvider(m, payload, s),
        ]);
        if (!current) throw failure(0, "GET");
        const matched = current.filter((a) => a.row.member_id === m.id);
        if (
          latest.updated_at !== m.updated_at ||
          latest.provider_id !== m.provider_id ||
          latest.is_archived !== 0 ||
          !resolved(check.impact, matched, p, changes) ||
          matched.length !== list.length ||
          matched.some(
            (a) =>
              !list.some((b) => b.row.id === a.row.id && b.row.updated_at === a.row.updated_at),
          ) ||
          JSON.stringify(check.impact) !== JSON.stringify(view.impact) ||
          JSON.stringify(check.dropped) !== JSON.stringify(view.dropped)
        )
          throw failure(409, "POST");
        if (s.aborted) return;
        await switchProvider(m, payload, s, true);
        if (!s.aborted) success();
      },
      (e) => {
        if (e.kind === "forbidden") forbid();
      },
    );
  };
  if (denied) return null;
  return (
    <Modal label="接続先を差し替える" busy={write.busy} dirty={!!key} close={close}>
      <p>
        メンバー ID・名前・育成ステータス・戦歴・配属
        ID・過去の記録は保持されます。旧接続で受付済みのジョブは受付時の設定のまま処理されます
      </p>
      <fieldset disabled={write.busy || auth || isUncertain(write.error)} className="space-y-3">
        <ProviderSelect
          label="切替先接続"
          list={providers.filter((v) => v.id !== m.provider_id)}
          value={key}
          set={choose}
        />
        {p && (
          <>
            <DefaultFields
              p={p}
              value={draft}
              set={(v) => {
                update(v);
                setConfirmed([]);
              }}
            />
            <h3>既定設定と全配属への影響</h3>
            {dropped.map(([field, kind, label]) => (
              <label className="block min-h-11" key={field}>
                <input
                  type="checkbox"
                  checked={confirmed.includes(field)}
                  onChange={(e) =>
                    setConfirmed(
                      e.target.checked
                        ? [...confirmed, field]
                        : confirmed.filter((f) => f !== field),
                    )
                  }
                />{" "}
                {label}：{m[field]}（{supported(p, kind) ? "未設定に変更" : "この接続は非対応"}
                ）。クリアされることを確認しました
              </label>
            ))}
            {pending.loading && <p role="status">再検証中…</p>}
            <Notice error={pending.error} retry={() => void pending.refresh()} />
            <Notice
              error={
                memberships.error ?? (memberships.data === null ? failure(0, "GET") : undefined)
              }
              retry={() => void memberships.refresh()}
            />
            {view?.dropped.map((d) => (
              <p key={d.field}>
                {d.field}：{reason(d.reason)}
              </p>
            ))}
            {view &&
              list &&
              (view.impact.length !== list.length ||
                list.some(
                  ({ row }) =>
                    !view.impact.some(
                      (a) =>
                        a.project_member_id === row.id &&
                        a.project_id === row.project_id &&
                        a.is_active === row.is_active,
                    ),
                )) && <p role="alert">配属一覧が変わりました。開き直してください。</p>}
            {list?.length === 0 && view?.impact.length === 0 && <p>配属先はありません</p>}
            {list?.map(({ project, row }) => {
              const current = view?.impact.find((a) => a.project_member_id === row.id);
              const patch = changes[row.id] ?? {};
              const override = { ...row, ...patch };
              const needs = fields.some(
                ([field, kind]) => !supported(p, kind) && override[field] !== null,
              );
              return (
                <section key={row.id} className="space-y-2 border-t border-border py-3">
                  <h4 className="font-medium">
                    {project.name}（{row.is_active ? "有効" : "解除済み"}）
                  </h4>
                  {current && (
                    <>
                      <Adjustments value={current.effective_settings} />
                      {current.dropped.map((item) => (
                        <p key={item.field}>
                          {item.field}：{reason(item.reason)}
                        </p>
                      ))}
                      {!current.effective_settings.adjustments.length && !needs && (
                        <p>
                          {Object.keys(patch).length
                            ? "変更後の設定で引き継ぎ"
                            : "そのまま引き継ぎ"}
                        </p>
                      )}
                    </>
                  )}
                  {fields.map(([field, kind, label]) => {
                    const ok = supported(p, kind),
                      saved = row[field],
                      modified = Object.hasOwn(patch, field);
                    if (!ok && saved === null) return null;
                    const set = (v: string | null | undefined) => {
                      const next = { ...patch };
                      if (v === undefined) delete next[field];
                      else next[field] = v;
                      const copy = { ...changes };
                      if (Object.keys(next).length) copy[row.id] = next;
                      else delete copy[row.id];
                      change(copy);
                    };
                    return (
                      <div className="space-y-1" key={field}>
                        <p>
                          {label}：{saved ?? "継承／未設定"} {!ok && "（この接続は非対応）"}
                        </p>
                        <select
                          className="min-h-11 max-w-full border border-border bg-background"
                          aria-label={project.name + " " + label + "の対応"}
                          value={!modified ? "keep" : patch[field] === null ? "clear" : "edit"}
                          onChange={(e) =>
                            set(
                              e.target.value === "keep"
                                ? undefined
                                : e.target.value === "clear"
                                  ? null
                                  : "",
                            )
                          }
                        >
                          <option value="keep">{ok ? "現在の値" : "対応を選択"}</option>
                          {ok && <option value="edit">新しい値に変更</option>}
                          <option value="clear">
                            {ok ? "クリア（継承／未設定に戻す）" : "クリア（未設定にする）"}
                          </option>
                        </select>
                        {modified && override[field] !== null && (
                          <SettingInput
                            label={label}
                            kind={kind}
                            value={override[field]}
                            set={set}
                            p={p}
                            model={override.override_model ?? draft.default_model}
                            override
                          />
                        )}
                      </div>
                    );
                  })}
                </section>
              );
            })}
            <p>
              差し替え後の新規実行は新接続のセッションで開始され、旧接続の継続セッションは引き継ぎません
            </p>
          </>
        )}
      </fieldset>
      <Notice
        error={write.error}
        retry={() => {
          if (isUncertain(write.error) || write.error?.kind === "stale") sync();
          else {
            void memberships.refresh();
            void pending.refresh();
          }
        }}
      />
      <button className={primary} disabled={!!disabled} type="button" onClick={save}>
        接続先を差し替えて一括保存
      </button>
    </Modal>
  );
}
