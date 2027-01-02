import type {
  NotificationPreferences,
  NotificationPreferencesResponse,
  PushSubscriptionResponse,
} from "@ai-chat-app/shared";
import { useEffect, useRef, useState } from "react";
import {
  canEnablePush,
  currentDevice,
  type DeviceState,
  disablePush,
  discardClosedReceipt,
  enablePush,
  reconcileAndDisablePush,
  reconcilePush,
  resumeClosingPush,
} from "../lib/push/device";
import { preferences, savePreferences, subscriptions, testNotification } from "./notifications-api";
import { SettingsShell } from "./settings-shell";

function Switch({
  name,
  checked,
  disabled,
  change,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  change: (next: boolean) => void;
}) {
  return (
    <label className="notification-row">
      <span>{name}</span>
      <input
        className="notification-switch"
        type="checkbox"
        role="switch"
        aria-checked={checked}
        checked={checked}
        disabled={disabled}
        onChange={(e) => change(e.currentTarget.checked)}
      />
    </label>
  );
}

export function NotificationsScreen() {
  const [form, setForm] = useState<NotificationPreferencesResponse | null>(null);
  const [rows, setRows] = useState<PushSubscriptionResponse[] | null>(null);
  const [prefsAttempt, retryPrefs] = useState(0);
  const [listAttempt, retryList] = useState(0);
  const [prefsFailedAt, setPrefsFailedAt] = useState<number | null>(null);
  const [listFailedAt, setListFailedAt] = useState<number | null>(null);
  // The failure belongs to the requested generation, not a later retry.
  const loadError = prefsFailedAt === prefsAttempt;
  const listError = listFailedAt === listAttempt;
  const [message, say] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    const ctrl = new AbortController();
    void preferences(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setForm(data);
      },
      () => {
        if (!ctrl.signal.aborted) setPrefsFailedAt(prefsAttempt);
      },
    );
    return () => ctrl.abort();
  }, [prefsAttempt]);
  useEffect(() => {
    const ctrl = new AbortController();
    void subscriptions(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setRows(data);
      },
      () => {
        if (!ctrl.signal.aborted) setListFailedAt(listAttempt);
      },
    );
    return () => ctrl.abort();
  }, [listAttempt]);

  function update<K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K],
  ) {
    setForm((current) => current && { ...current, [key]: value });
    say("");
  }
  async function act(action: () => Promise<string>, failure: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    say("");
    try {
      say(await action());
    } catch {
      say(failure);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const user = form?.user_id;
  const [device, setDevice] = useState<{
    rows: PushSubscriptionResponse[];
    user: string;
    state: DeviceState;
  } | null>(null);
  useEffect(() => {
    if (!user || !rows) return;
    let valid = true;
    void currentDevice(user, rows).then(
      (state) => {
        if (valid) setDevice({ rows, user, state });
      },
      () => {
        if (valid) setDevice({ rows, user, state: { kind: "unknown", recoverable: false } });
      },
    );
    return () => {
      valid = false;
    };
  }, [rows, user]);
  const verified = device !== null && device.rows === rows && device.user === user;
  const state = verified ? device.state : null;
  const registered = state?.kind === "registered";
  const changeDevice = (action: () => Promise<unknown>) => {
    void act(async () => {
      try {
        await action();
        return "";
      } finally {
        // Success or loss of response: GET and browser identity are authoritative.
        // No optimistic OFF or new registration after a partial removal.
        setRows(null);
        retryList((n) => n + 1);
      }
    }, "この端末の通知設定を変更できませんでした");
  };
  return (
    <SettingsShell>
      <form
        className="notification-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (form)
            void act(async () => {
              setForm(await savePreferences(form));
              return "保存しました";
            }, "保存できませんでした");
        }}
      >
        <section aria-label="プッシュ通知">
          <h3>プッシュ通知</h3>
          <div className="notification-card">
            <Switch
              name="この端末"
              checked={registered}
              disabled={
                busy ||
                !state ||
                !user ||
                listError ||
                (state.kind !== "registered" && (state.kind !== "off" || !canEnablePush()))
              }
              change={(on) => {
                if (!user) return;
                if (on && state?.kind === "off") changeDevice(() => enablePush(user));
                else if (!on && state?.kind === "registered")
                  changeDevice(() => disablePush(user, state.row.id));
              }}
            />
            {state?.kind === "unknown" && (
              <div className="notification-row" role="status">
                <span>
                  {state.lookup === "ambiguous"
                    ? "登録端末を一意に特定できません"
                    : state.cleanup && state.lookup === "matched"
                      ? "指紋に一致する登録あり"
                      : state.cleanup && state.lookup === "missing"
                        ? "一致する登録なし（未完了確認）"
                        : "この端末の登録状態を照合できません"}
                </span>
                <div className="notification-times">
                  {state.recoverable && user && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => changeDevice(() => reconcilePush(user))}
                    >
                      照合・登録
                    </button>
                  )}
                  {state.cleanup && user && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => changeDevice(() => reconcileAndDisablePush(user))}
                    >
                      照合・解除
                    </button>
                  )}
                  {!state.recoverable && !state.cleanup && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setRows(null);
                        retryList((n) => n + 1);
                      }}
                    >
                      再取得
                    </button>
                  )}
                </div>
              </div>
            )}
            {state?.kind === "cleanup" && user && (
              <div className="notification-row" role="status">
                <span>解除未完</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    changeDevice(() =>
                      state.id ? disablePush(user, state.id) : reconcileAndDisablePush(user),
                    )
                  }
                >
                  解除を再試行
                </button>
              </div>
            )}
            {state?.kind === "stale" && user && (
              <div className="notification-row" role="status">
                <span>旧登録は解除済み</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => changeDevice(() => discardClosedReceipt(user, state.proof))}
                >
                  旧記録を整理
                </button>
              </div>
            )}
            {state?.kind === "closing" && user && (
              <div className="notification-row" role="status">
                <span>解除未完</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => changeDevice(() => resumeClosingPush(user, state.proof))}
                >
                  解除を再開
                </button>
              </div>
            )}
            <div className="notification-row">
              <span>登録端末</span>
              <span>
                {listError
                  ? "取得できませんでした"
                  : rows === null
                    ? "取得中"
                    : rows.length
                      ? rows
                          .map(
                            (r) =>
                              r.device_label || (r.channel === "web_push" ? "ブラウザ" : "端末"),
                          )
                          .join("・")
                      : "なし"}
              </span>
            </div>
          </div>
        </section>
        <section aria-label="おやすみ時間帯">
          <h3>おやすみ時間帯</h3>
          <div className="notification-card">
            <Switch
              name="有効"
              checked={form?.quiet_hours_enabled ?? false}
              disabled={!form || busy}
              change={(v) => update("quiet_hours_enabled", v)}
            />
            <div className="notification-row">
              <span>時間帯</span>
              <div className="notification-times">
                <input
                  type="time"
                  aria-label="開始"
                  required
                  disabled={!form || busy}
                  value={form?.quiet_start_hhmm ?? ""}
                  onChange={(e) => update("quiet_start_hhmm", e.currentTarget.value)}
                />
                <span>〜</span>
                <input
                  type="time"
                  aria-label="終了"
                  required
                  disabled={!form || busy}
                  value={form?.quiet_end_hhmm ?? ""}
                  onChange={(e) => update("quiet_end_hhmm", e.currentTarget.value)}
                />
              </div>
            </div>
          </div>
        </section>
        <section aria-label="通知対象">
          <h3>通知対象</h3>
          <div className="notification-card">
            <Switch
              name="承認待ち"
              checked={form?.notify_approval_waiting ?? false}
              disabled={!form || busy}
              change={(v) => update("notify_approval_waiting", v)}
            />
            <Switch
              name="異常・停止"
              checked={form?.notify_critical_error ?? false}
              disabled={!form || busy}
              change={(v) => update("notify_critical_error", v)}
            />
          </div>
        </section>
        {(loadError || listError) && (
          <p role="alert">
            設定を取得できませんでした。
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (loadError) retryPrefs((n) => n + 1);
                if (listError) retryList((n) => n + 1);
              }}
            >
              再取得
            </button>
          </p>
        )}
        {message && <p role="status">{message}</p>}
        <footer>
          <button
            type="button"
            disabled={busy || !form}
            onClick={() => void act(testNotification, "テスト通知を送信できませんでした")}
          >
            テスト通知
          </button>
          <button type="submit" disabled={busy || !form || loadError}>
            保存
          </button>
        </footer>
      </form>
    </SettingsShell>
  );
}
