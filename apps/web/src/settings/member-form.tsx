import { useBlocker, useNavigate } from "@tanstack/react-router";
import { Pencil } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { MemberIcon } from "../components/member/member-icon";
import { MemberStatusSummary } from "../components/member/member-status-summary";
import { isMemberThemeColor } from "../components/member/member-theme-color";
import { Button } from "../components/ui/button";
import { formatDateTime } from "../lib/datetime";
import { MemberIconPicker } from "./member-icon-picker";
import { MemberThemePicker } from "./member-theme-picker";
import {
  type Defaults,
  type Effective,
  efforts,
  isUncertain,
  type Member,
  modelOptions,
  Problem,
  type Profile,
  explainValidation as reason,
  type useVerification,
} from "./members-api";
import { fetchRoles, type Role } from "./roles-api";
import "./settings.css";
import type { ProviderItem } from "./types";

export const action =
  "inline-flex min-h-11 items-center justify-center rounded-md border border-border px-3 py-2 font-medium hover:bg-background focus-visible:outline-2 disabled:opacity-50";
export const primary =
  action + " bg-accent text-accent-foreground hover:opacity-90 hover:!bg-accent";
export const control =
  "block min-h-11 w-full rounded-md border border-border bg-background px-3 py-2 text-foreground disabled:opacity-60";
export const field = "block space-y-1 text-sm";
export const rowClass = "flex flex-wrap items-center gap-2";
export const panel =
  "mx-auto min-w-0 max-w-[var(--settings-form-max-width)] space-y-4 break-words text-sm";
export function useOffline() {
  const [offline, set] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );
  useEffect(() => {
    const update = () => set(!navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return offline;
}
export function Offline({ at }: { at: number }) {
  const offline = useOffline();
  return offline ? (
    <p role="status">
      {at
        ? "オフライン。前回取得した情報を表示中　最終取得 " + formatDateTime(new Date(at))
        : "オフライン"}
    </p>
  ) : null;
}
export function Notice({
  error,
  retry,
  at,
  initial,
}: {
  error?: Problem;
  retry?: () => void;
  at?: number;
  initial?: string;
}) {
  if (!error) return null;
  if (error.kind === "forbidden") return <p role="alert">{error.message}</p>;
  const read = error.kind === "read";
  const text =
    read && at
      ? "最新の情報を取得できません。最終取得 " + formatDateTime(new Date(at))
      : read && initial
        ? initial
        : error.message;
  return (
    <StatusBanner
      role="alert"
      titleTone="failed"
      title={text}
      actions={
        error.kind === "auth" ? (
          <a
            className={action}
            href={"/login?redirect=" + encodeURIComponent(location.pathname + location.search)}
            onClick={(e) => {
              if (
                !confirm("未保存のフォーム入力は再ログイン後に失われることがあります。続けますか？")
              )
                e.preventDefault();
            }}
          >
            再ログイン
          </a>
        ) : retry &&
          (read || isUncertain(error) || error.kind === "stale" || error.kind === "conflict") ? (
          <Button type="button" variant="outline" onClick={retry}>
            {read
              ? "再取得"
              : error.kind === "creation"
                ? "最新の一覧を確認する"
                : "最新状態を確認する"}
          </Button>
        ) : undefined
      }
    />
  );
}
export const discard = () => window.confirm("未保存の変更を破棄しますか？");
export function useGuard(dirty: boolean) {
  useBlocker({
    shouldBlockFn: () => dirty && !discard(),
    enableBeforeUnload: dirty,
    disabled: !dirty,
  });
}
export function Modal({
  label,
  close,
  children,
  busy = false,
  dirty = false,
}: {
  label: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
  dirty?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    heading = useId();
  useGuard(dirty);
  useEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  const back = () => {
    if (!busy && (!dirty || discard())) close();
  };
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      className="fixed inset-0 m-auto h-dvh max-h-dvh w-full max-w-full overflow-y-auto overscroll-contain bg-surface p-4 text-foreground backdrop:bg-black/40 sm:h-fit sm:max-h-[90dvh] sm:max-w-[var(--settings-dialog-max-width)] sm:rounded-lg"
      onCancel={(e) => {
        e.preventDefault();
        back();
      }}
    >
      <div className={panel}>
        <h2 className="text-lg font-semibold" id={heading}>
          {label}
        </h2>
        {children}
        <button type="button" className={action} disabled={busy} onClick={back}>
          キャンセル
        </button>
      </div>
    </dialog>
  );
}
export { reason };
export function Adjustments({ value }: { value: Effective }) {
  return (
    <>
      {value.adjustments.map((a) => (
        <p key={a.field} className="font-medium">
          要調整：{a.field === "model" ? "モデル" : "推論レベル"} {a.savedValue}（{reason(a.reason)}
          ）・新規受付不可
        </p>
      ))}
    </>
  );
}
export function Identity({
  member: m,
  provider: p,
  settings = m.effective_settings,
}: {
  member: Member;
  provider: ProviderItem;
  settings?: Effective;
}) {
  return (
    <>
      <div className={rowClass}>
        <MemberIcon
          memberId={m.id}
          themeColor={m.theme_color}
          name={m.name}
          iconPresetId={m.icon_preset_id}
          size="md"
        />
        <strong className="text-base font-medium">{m.name}</strong>
        {m.role_title && <span className="text-muted-foreground">{m.role_title}</span>}
      </div>
      <div className={rowClass}>
        {m.provider_display_name}
        {p.is_enabled === 0 && <span>接続無効（新規指名不可）</span>}
        {m.is_archived === 1 && <span>アーカイブ済み（新規指名不可）</span>}
      </div>
      <Adjustments value={settings} />
      {p.observed_model_only === 1 && m.observed_model && (
        <p>観測モデル（参考）：{m.observed_model}</p>
      )}
    </>
  );
}
export function Growth({ member: m }: { member: Member }) {
  return (
    <MemberStatusSummary
      level={m.rpg_level}
      totalExp={m.rpg_exp}
      frameTier={m.rpg_frame_tier}
      totalActiveSec={m.total_active_sec}
      completedTaskCount={m.completed_tasks_count}
      createdDocumentCount={m.created_docs_count}
    />
  );
}
export function ProviderSelect({
  list,
  value,
  set,
  label = "接続先",
}: {
  list: ProviderItem[];
  value: string;
  set: (v: string) => void;
  label?: string;
}) {
  return (
    <label className={field}>
      {label}
      <select
        className={control}
        aria-label={label}
        required
        value={value}
        onChange={(e) => set(e.target.value)}
      >
        <option value="">選択してください</option>
        {[...list]
          .sort((a, b) => b.is_enabled - a.is_enabled)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.display_name}
              {!p.is_enabled && "（現在無効）"}
            </option>
          ))}
      </select>
    </label>
  );
}
export type InputKind = "model" | "effort" | "prompt" | "append";
export function supported(p: ProviderItem, k: InputKind) {
  return k === "model"
    ? !!p.supports_model_selection
    : k === "effort"
      ? !!p.supports_effort_selection && !!p.supports_model_selection
      : !!p.supports_custom_prompt;
}
export function SettingInput({
  kind,
  label,
  value,
  set,
  p,
  model,
  override = false,
}: {
  kind: InputKind;
  label: string;
  value: string | null;
  set: (v: string | null) => void;
  p: ProviderItem;
  model: string | null;
  override?: boolean;
}) {
  const ok = supported(p, kind),
    select = kind === "model" || kind === "effort";
  const options =
    kind === "model"
      ? modelOptions(p).map((m) => ({ value: m.model_slug, label: m.display_name }))
      : efforts(p, model).map((v) => ({ value: v, label: v }));
  const invalid =
    select && value !== null && value !== "" && !options.some((x) => x.value === value);
  return (
    <div className={field}>
      {/* biome-ignore lint/a11y/noLabelWithoutControl: ラベル内の条件分岐先に select／textarea を内包し、各コントロールにも aria-label を付与しているため */}
      <label>
        {label}
        {select ? (
          <select
            aria-label={label}
            className={control}
            disabled={!ok}
            value={value ?? ""}
            required={override}
            onChange={(e) => set(e.target.value || null)}
          >
            {invalid && <option value={value ?? ""}>{value}（現在無効・要調整）</option>}
            <option value="">{override ? "選択してください" : "未指定"}</option>
            {options.map((x) => (
              <option key={x.value} value={x.value}>
                {x.label}
              </option>
            ))}
          </select>
        ) : (
          <textarea
            aria-label={label}
            rows={4}
            disabled={!ok}
            className={control}
            value={value ?? ""}
            onChange={(e) => set(e.target.value)}
          />
        )}
      </label>
      {!ok ? (
        <p>
          この接続は非対応{value !== null && "（以前の保存値は保持中・受付時は適用されません）"}
        </p>
      ) : invalid ? (
        <p>
          {override
            ? kind === "model"
              ? "要調整：上書き指定のモデルが現在無効です"
              : "要調整：実効モデルではこの推論レベルは選べません"
            : kind === "model"
              ? "要調整：このモデルは現在無効です。有効なモデルを選ぶか未指定にして保存してください"
              : "要調整：選択中のモデルではこの推論レベルは選択できません"}
        </p>
      ) : null}
      {!ok && value !== null && <p>保持中・現在未適用</p>}
      {value !== null && (
        <button
          type="button"
          className={action}
          aria-label={label + "の保存値をクリアする"}
          onClick={() => set(null)}
        >
          保存値をクリアする
        </button>
      )}
    </div>
  );
}
export function DefaultFields({
  p,
  value,
  set,
}: {
  p: ProviderItem;
  value: Defaults;
  set: (v: Defaults) => void;
}) {
  return (
    <>
      {!p.is_enabled && <p>この接続は現在無効のため、有効化するまで新規指名できません</p>}
      <SettingInput
        kind="model"
        label="既定モデル"
        value={value.default_model}
        model={value.default_model}
        p={p}
        set={(v) => set({ ...value, default_model: v })}
      />
      <SettingInput
        kind="effort"
        label="既定推論レベル"
        value={value.default_effort}
        model={value.default_model}
        p={p}
        set={(v) => set({ ...value, default_effort: v })}
      />
      <SettingInput
        kind="prompt"
        label="既定カスタムプロンプト"
        value={value.default_custom_prompt}
        model={value.default_model}
        p={p}
        set={(v) => set({ ...value, default_custom_prompt: v })}
      />
      {p.observed_model_only === 1 && (
        <p>役割や前提をメッセージ本文に含める場合は『プロンプト文脈の補助』として扱われます</p>
      )}
    </>
  );
}

// アバター画像は 262144 文字までの data URL だけを保存できる。
const avatarLimit = 262144;

function centerSquare(width: number, height: number) {
  if (![width, height].every((n) => Number.isFinite(n) && Number.isInteger(n) && n > 0)) {
    throw new RangeError("画像のサイズを確認できません");
  }
  const size = Math.min(width, height);
  return { x: (width - size) / 2, y: (height - size) / 2, size };
}

// 選択した画像を中央で正方形に切り抜き、128×128 の WebP data URL にする。
async function avatarDataUrl(file: File): Promise<string> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new Error("PNG・JPEG・WebP のいずれかを選んでください");
  }
  if (file.size <= 0 || file.size > 8 * 1024 * 1024) {
    throw new Error("空でない8 MiB以下の画像を選んでください");
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { x, y, size } = centerSquare(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("画像を変換できません");
    ctx.drawImage(img, x, y, size, size, 0, 0, 128, 128);
    const result = canvas.toDataURL("image/webp", 0.8);
    if (!result.startsWith("data:image/webp;base64,")) throw new Error("画像を変換できません");
    return result;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function AvatarField({
  value,
  name,
  onChange,
  onPendingChange,
}: {
  value: string | null;
  name: string;
  onChange: (v: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const turn = useRef(0);
  const pending = useRef(false);
  const pendingChange = useRef(onPendingChange);
  pendingChange.current = onPendingChange;
  const setPending = (next: boolean) => {
    if (pending.current === next) return;
    pending.current = next;
    pendingChange.current?.(next);
  };
  const [error, setError] = useState("");
  useEffect(
    () => () => {
      turn.current += 1;
    },
    [],
  );
  // 名前の先頭のコードポイント 1 文字を表示する。
  const initial = Array.from(name.trim())[0] ?? "？";
  const select = async (file: File) => {
    const mine = ++turn.current;
    setError("");
    setPending(true);
    try {
      const next = await avatarDataUrl(file);
      if (turn.current !== mine) return;
      if (next.length > avatarLimit) {
        setError("画像が大きすぎて保存できません。別の画像を選んでください");
        setPending(false);
        return;
      }
      onChange(next);
      setPending(false);
    } catch (e) {
      if (turn.current === mine) {
        setError(e instanceof Error ? e.message : "画像を開けません");
        setPending(false);
      }
    }
  };
  return (
    <div className="s5-avatar-row">
      <button
        type="button"
        className="s5-avatar"
        aria-label="アバター画像を選択"
        onClick={() => input.current?.click()}
      >
        {value ? <img alt="" src={value} /> : <span aria-hidden="true">{initial}</span>}
        <span className="s5-pencil" aria-hidden="true">
          <Pencil size={11} />
        </span>
      </button>
      <input
        hidden
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void select(file);
        }}
      />
      {value && (
        <button
          type="button"
          className={action}
          onClick={() => {
            turn.current += 1;
            setError("");
            setPending(false);
            onChange(null);
          }}
        >
          削除
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

// 役割の一覧は取れなくても保存できるよう、失敗は保持して再取得だけを促す。
function useRoles() {
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [error, setError] = useState<Problem>();
  const [at, setAt] = useState<number>();
  const turn = useRef(0);
  useEffect(
    () => () => {
      turn.current += 1;
    },
    [],
  );
  const load = useCallback(async () => {
    const mine = ++turn.current;
    setError(undefined);
    try {
      const next = await fetchRoles();
      if (turn.current !== mine) return;
      setRoles(next);
      setAt(Date.now());
    } catch (e) {
      if (turn.current !== mine) return;
      setRoles(null);
      setError(e instanceof Problem ? e : new Problem("read", "役割の一覧を取得できません"));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { roles, error, at, load };
}

const noneRole = "";
const freeRole = "__role_title__";
const addRole = "__add_role__";

// パレット名・自由色（#rrggbb）・自動（null）だけを保存する。
function themeColorOf(theme_color: string | null): Profile["theme_color"] {
  if (theme_color === null) return null;
  const valid = isMemberThemeColor(theme_color) || /^#[0-9a-f]{6}$/i.test(theme_color);
  return (valid ? theme_color : null) as Profile["theme_color"];
}

export function MemberForm({
  list,
  value,
  set,
  member,
  onSwitch,
  onAvatarPendingChange,
}: {
  list: ProviderItem[];
  value: Profile;
  set: (v: Profile | ((prev: Profile) => Profile)) => void;
  member?: Member;
  onSwitch?: () => void;
  onAvatarPendingChange?: (pending: boolean) => void;
}) {
  const p = list.find((x) => x.id === value.provider_id);
  const navigate = useNavigate();
  const { roles, error: rolesError, at: rolesAt, load: reloadRoles } = useRoles();
  const roleList = roles ?? [];
  // 保存済みの自由入力の役割は、role_id が無いときだけ選択肢として残す。
  const freeTitle = value.role_id === null ? value.role_title.trim() : "";
  const roleSelect = value.role_id ?? (freeTitle ? freeRole : noneRole);
  const knownRole = value.role_id !== null && roleList.some((r) => r.id === value.role_id);
  return (
    <>
      {member && p && (
        <>
          <Identity member={member} provider={p} />
          <Growth member={member} />
        </>
      )}
      <div className="s5-profile-fields">
        <AvatarField
          value={value.avatar_image_data ?? null}
          name={value.name}
          onChange={(avatar_image_data) => set((prev) => ({ ...prev, avatar_image_data }))}
          onPendingChange={onAvatarPendingChange}
        />
        <label className="s5-field">
          <span>名前</span>
          <input
            className="s5-input"
            required
            aria-label="名前"
            value={value.name}
            onChange={(e) => set({ ...value, name: e.target.value })}
          />
        </label>
        {!value.name.trim() && <p>名前を入力してください</p>}
        <label className="s5-field">
          <span>役割</span>
          <select
            className="s5-input"
            aria-label="役割"
            value={roleSelect}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (next === addRole) {
                // 追加画面へ移動するだけで、このフォームの値は変えない。
                e.currentTarget.value = roleSelect;
                void navigate({ to: "/settings/roles" });
                return;
              }
              if (next === noneRole) set({ ...value, role_id: null, role_title: "" });
              else if (next === freeRole)
                set({ ...value, role_id: null, role_title: value.role_title });
              else set({ ...value, role_id: next });
            }}
          >
            {roleList.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
            {value.role_id !== null && !knownRole && (
              <option value={value.role_id}>{value.role_title || "現在の役割"}</option>
            )}
            {freeTitle && <option value={freeRole}>{freeTitle}</option>}
            <option value={noneRole}>なし</option>
            <option value={addRole}>+ 新しい役割を追加...</option>
          </select>
        </label>
        <Notice
          error={rolesError}
          at={rolesAt}
          initial="役割の一覧を取得できません"
          retry={() => void reloadRoles()}
        />
        <MemberThemePicker
          memberId={member?.id}
          value={value.theme_color ?? null}
          onChange={(theme_color) => {
            const next = themeColorOf(theme_color);
            set({
              ...value,
              // Returning to the displayed automatic mode on a legacy row
              // restores the unknown value instead of inventing a saved null.
              theme_color:
                next === null && member && member.theme_color === undefined ? undefined : next,
            });
          }}
        />
        <MemberIconPicker
          memberId={member?.id}
          themeColor={value.theme_color}
          name={value.name}
          value={value.icon_preset_id}
          onChange={(v) => set({ ...value, icon_preset_id: v })}
        />
        <hr className="s5-divider" />
      </div>
      {member ? (
        <div className={rowClass}>
          接続先：{member.provider_display_name}
          {onSwitch && (
            <button type="button" className={action} onClick={onSwitch}>
              接続先を差し替える
            </button>
          )}
        </div>
      ) : (
        <ProviderSelect
          list={list}
          value={value.provider_id}
          set={(provider_id) => set({ ...value, provider_id })}
        />
      )}
      {p && <DefaultFields p={p} value={value} set={(v) => set({ ...value, ...v })} />}
    </>
  );
}

export function ConfirmationEvidence<T>({
  evidence,
  label,
  detail = false,
  children,
  onResume,
  disabled,
}: {
  evidence: ReturnType<typeof useVerification<T>>;
  label: string;
  detail?: boolean;
  children: (data: T) => ReactNode;
  onResume: () => void;
  disabled: boolean;
}) {
  return (
    <aside aria-label="操作結果の確認" className="space-y-2">
      <p>{label}</p>
      <p role="status">
        {evidence.state === "ready"
          ? detail
            ? "対象の詳細を取得しました。"
            : "確認用一覧を取得しました。"
          : evidence.state === "loading"
            ? detail
              ? "対象の詳細を取得中…"
              : "確認用一覧を取得中…"
            : evidence.state === "failed"
              ? detail
                ? "対象の詳細を取得できませんでした。"
                : "確認用一覧を取得できませんでした。"
              : detail
                ? "対象の詳細は未取得です。"
                : "確認用一覧は未取得です。"}
      </p>
      {evidence.at !== undefined && (
        <p>
          {evidence.state === "ready"
            ? detail
              ? "対象詳細の取得時刻："
              : "確認用一覧の取得時刻："
            : "前回表示の取得時刻："}
          {formatDateTime(new Date(evidence.at))}
        </p>
      )}
      {evidence.data !== undefined && children(evidence.data)}
      <p>
        {detail
          ? "対象IDの現在値であり、先ほどの送信の成否は確定していません。ここでは再送しません。"
          : "一覧で現在の状態は確認できますが、この操作の成否は確定していません。同名の行だけでは作成を確認できません。"}
      </p>
      <button
        type="button"
        className={action}
        disabled={disabled || evidence.state !== "ready"}
        onClick={() => {
          if (
            window.confirm(
              detail
                ? "確認した対象の現在状態を画面に反映しますか？（再送しません）"
                : "既に反映されている場合は重複する可能性があります。操作を再開しますか？",
            )
          )
            onResume();
        }}
      >
        {detail ? "確認した対象の状態を反映" : "重複の可能性を確認して操作を再開"}
      </button>
    </aside>
  );
}
