import type {
  NotificationPreferences,
  NotificationPreferencesResponse,
  PushSubscriptionResponse,
} from "@ai-chat-app/shared";
import { useEffect, useRef, useState } from "react";
import { canEnablePush, currentDevice, disablePush, enablePush } from "../lib/push/device";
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
    row: PushSubscriptionResponse | null;
  } | null>(null);
  useEffect(() => {
    if (!user || !rows) return;
    let valid = true;
    void currentDevice(user, rows).then(
      (row) => {
        if (valid) setDevice({ rows, user, row });
      },
      () => {
        if (valid) setDevice({ rows, user, row: null });
      },
    );
    return () => {
      valid = false;
    };
  }, [rows, user]);
  const verified = device !== null && device.rows === rows && device.user === user;
  const own = verified ? device.row : null;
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
              checked={Boolean(own)}
              disabled={
                busy || !verified || !form || !rows || listError || (!own && !canEnablePush())
              }
              change={(on) => {
                if (!form || !rows) return;
                void act(async () => {
                  if (on) {
                    const row = await enablePush(form.user_id);
                    setRows((all) => [...(all ?? []).filter((r) => r.id !== row.id), row]);
                  } else if (own) {
                    await disablePush(form.user_id, own);
                    setRows((all) => (all ?? []).filter((r) => r.id !== own.id));
                  }
                  return "";
                }, "この端末の通知設定を変更できませんでした");
              }}
            />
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
