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
  type Issue,
  isAuth,
  isUncertain,
  type Member,
  type Problem,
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
// worker の既存契約は「実効値」の脱落を返す。特に custom_prompt は
// override と追加指示の合成値なので、どちらか一方を消しただけでは承認済みにしない。
const dropFields = { model: 0, effort: 1, custom_prompt: 2 } as const;
const dropReasons = new Set([
  "unsupported",
  "not_set",
  "model_unresolved",
  "model_unavailable",
  "default_model_not_unique",
  "no_explicit_efforts",
  "effort_unavailable",
  "invalid_allowed_efforts",
]);
function dropIndex(issue: Issue) {
  return dropReasons.has(issue.reason) && Object.hasOwn(dropFields, issue.field)
    ? dropFields[issue.field as keyof typeof dropFields]
    : undefined;
}
function keysForDrop(issue: Issue) {
  const index = dropIndex(issue);
  if (index === undefined) return null;
  const field = fields[index];
  return index === 2 ? [field[0], "project_prompt_append" as const] : [field[0]];
}
const dropKey = (id: string, issue: Issue) => JSON.stringify([id, issue.field, issue.reason]);
function memberDropResolved(issue: Issue, m: Member, draft: Defaults, ok: string[]) {
  const index = dropIndex(issue);
  if (index === undefined) return false;
  const field = defaults[index][0];
  const previous = m[field] ?? m.effective_settings[issue.field as keyof typeof dropFields];
  return previous !== null && draft[field] === null && ok.includes(dropKey(m.id, issue));
}
function assignmentDropResolved(
  issue: Issue,
  row: Membership["row"],
  changes: Changes,
  ok: string[],
) {
  const keys = keysForDrop(issue);
  if (!keys) return false;
  // 合成値の脱落理由だけでは、旧成分の明示クリアを別成分の脱落への同意にできない。
  if (
    issue.field === "custom_prompt" &&
    keys.some(
      (key) =>
        (Object.hasOwn(changes[row.id] ?? {}, key) ? changes[row.id]?.[key] : row[key]) != null,
    )
  )
    return false;
  const present = keys.filter((key) => row[key] !== null);
  if (present.length) return present.every((key) => changes[row.id]?.[key] === null);
  const before = row.effective_settings[issue.field as keyof typeof dropFields];
  return before !== null && ok.includes(dropKey(row.id, issue));
}
function allDropsResolved(
  impact: Impact[],
  drops: Issue[],
  m: Member,
  list: Membership[],
  draft: Defaults,
  changes: Changes,
  ok: string[],
) {
  return (
    drops.every((issue) => memberDropResolved(issue, m, draft, ok)) &&
    impact.every((item) => {
      const current = list.find(
        ({ row }) =>
          row.id === item.project_member_id &&
          row.project_id === item.project_id &&
          row.is_active === item.is_active,
      );
      if (!current) return false;
      const patch = changes[current.row.id];
      if (
        patch &&
        (Object.hasOwn(patch, "override_custom_prompt") ||
          Object.hasOwn(patch, "project_prompt_append"))
      ) {
        const proposed = { ...current.row, ...patch };
        // 追加・変更した非NULLの成分は、サーバーの再計算結果にも残っていなければならない。
        const hasNew = (["override_custom_prompt", "project_prompt_append"] as const).some(
          (key) => patch[key] != null && patch[key] !== current.row[key],
        );
        if (hasNew) {
          const base = proposed.override_custom_prompt ?? draft.default_custom_prompt;
          const append = proposed.project_prompt_append;
          const expected = base == null ? append : append == null ? base : base + "\n\n" + append;
          if (item.effective_settings.custom_prompt !== expected) return false;
        }
      }
      return item.dropped.every((issue) => assignmentDropResolved(issue, current.row, changes, ok));
    })
  );
}
type Props = {
  member: Member;
  providers: ProviderItem[];
  close: () => void;
  success: () => void;
  forbid: () => void;
  onSessionError: (error: Problem) => void;
  sync: () => void;
};
export function SwitchProviderDialog({
  member: m,
  providers,
  close,
  success,
  forbid,
  onSessionError,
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
  const authError = [write.error, pending.error, memberships.error].find((e) => e?.kind === "auth");
  useEffect(() => {
    if (authError) onSessionError(authError);
  }, [authError, onSessionError]);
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
    !allDropsResolved(view.impact, view.dropped, m, list, draft, changes, confirmed) ||
    dropped.some(
      ([field]) =>
        !view.dropped.some((issue) => {
          const i = dropIndex(issue);
          return i !== undefined && defaults[i][0] === field;
        }) && !confirmed.includes(field),
    ) ||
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
          !allDropsResolved(
            check.impact,
            check.dropped,
            latest,
            matched,
            draft,
            changes,
            confirmed,
          ) ||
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
        if (isAuth(e)) onSessionError(e);
        if (e.kind === "forbidden") forbid();
      },
    );
  };
  const acknowledge = (key: string, approved: boolean) =>
    setConfirmed((previous) =>
      approved ? [...previous, key] : previous.filter((value) => value !== key),
    );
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
            {dropped
              .filter(
                ([field]) =>
                  !view?.dropped.some((issue) => {
                    const i = dropIndex(issue);
                    return i !== undefined && defaults[i][0] === field;
                  }),
              )
              .map(([field, kind, label]) => (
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
            {view?.dropped.map((d) => {
              const index = dropIndex(d);
              if (index === undefined)
                return (
                  <p role="alert" key={d.field}>
                    検証で解釈できない既定設定があり、確定できません。
                  </p>
                );
              const [field, , label] = defaults[index];
              const previous = m[field] ?? m.effective_settings[d.field as keyof typeof dropFields];
              const key = dropKey(m.id, d);
              const detail = `${label}：現在値 ${previous ?? "確認できません"}。解除対象（${reason(d.reason)}）`;
              return draft[field] === null && previous !== null ? (
                <label className="block min-h-11" key={key}>
                  <input
                    type="checkbox"
                    checked={confirmed.includes(key)}
                    onChange={(e) => acknowledge(key, e.target.checked)}
                  />{" "}
                  {detail}。クリアされることを確認しました
                </label>
              ) : (
                <p role="alert" key={key}>
                  {detail}。設定を修正して再検証してください。
                </p>
              );
            })}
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
                      {current.dropped.map((item) => {
                        const keys = keysForDrop(item);
                        const index = dropIndex(item);
                        if (!keys || index === undefined)
                          return (
                            <p role="alert" key={item.field}>
                              検証で解釈できない配属設定があり、確定できません。
                            </p>
                          );
                        const key = dropKey(row.id, item);
                        const old = row.effective_settings[item.field as keyof typeof dropFields];
                        const explicit = keys.filter((field) => row[field] !== null);
                        const text = `${fields[index][2]}：解除対象（${reason(item.reason)}）`;
                        if (!explicit.length && old !== null)
                          return (
                            <label className="block min-h-11" key={key}>
                              <input
                                type="checkbox"
                                checked={confirmed.includes(key)}
                                onChange={(e) => acknowledge(key, e.target.checked)}
                              />{" "}
                              {text}。以前の実効値 {old} の解除を確認しました
                            </label>
                          );
                        return (
                          <p key={key}>
                            {text}。
                            {explicit.length
                              ? assignmentDropResolved(item, row, changes, confirmed)
                                ? "クリアを選択済み"
                                : "該当する保存値のクリアまたは修正が必要です"
                              : "以前の実効値を確認できません"}
                          </p>
                        );
                      })}
                      {!current.effective_settings.adjustments.length &&
                        !needs &&
                        !current.dropped.length && (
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
                      setConfirmed((previous) =>
                        previous.filter(
                          (value) => !value.startsWith(JSON.stringify([row.id]).slice(0, -1) + ","),
                        ),
                      );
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
