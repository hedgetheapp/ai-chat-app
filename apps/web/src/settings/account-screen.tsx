import { useEffect, useState } from "react";
import { AccountSystemSection } from "../frame/v2/app-status";
import { LogoutSection } from "./logout-dialog";
import { action, panel, rowClass } from "./member-form";
import { SettingsShell } from "./settings-shell";

export interface AccountScreenProps {
  readonly name?: string | null;
  readonly email?: string | null;
  readonly status?: "ready" | "loading" | "error" | "unavailable";
}

/** 取得済みの表示値のみを描画する。データ取得・認証・操作はこの部品の責務にしない。 */
function AccountDetails({ name, email }: AccountScreenProps) {
  return (
    <dl className={panel}>
      <div className="min-w-0">
        <dt className="text-xs font-medium text-muted-foreground">ユーザー名</dt>
        <dd className="mt-1 [overflow-wrap:anywhere] text-sm">{name?.trim() || "未確認"}</dd>
      </div>
      <div className="min-w-0">
        <dt className="text-xs font-medium text-muted-foreground">メールアドレス</dt>
        <dd className="mt-1 [overflow-wrap:anywhere] text-sm">{email?.trim() || "未確認"}</dd>
      </div>
    </dl>
  );
}

type AccountUser = { readonly name: string; readonly email: string };

type AccountState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly user: AccountUser }
  | { readonly status: "signed-out" }
  | { readonly status: "error"; readonly message: string };

const RETRY_MESSAGE = "アカウント情報を取得できませんでした。時間をおいて再度お試しください";
const NETWORK_MESSAGE = "ネットワークに接続できません。通信状況を確認して再度お試しください";

/** GET /api/auth/get-session の応答を検証する。推測した値を返さない。 */
function readSession(payload: unknown): AccountState {
  if (payload === null || payload === undefined) return { status: "signed-out" };
  if (typeof payload !== "object") return { status: "error", message: RETRY_MESSAGE };
  const user = (payload as { user?: unknown }).user;
  if (user === null || user === undefined) return { status: "signed-out" };
  if (typeof user !== "object") return { status: "error", message: RETRY_MESSAGE };
  const { name, email } = user as { name?: unknown; email?: unknown };
  if (typeof name !== "string" || typeof email !== "string") {
    return { status: "error", message: RETRY_MESSAGE };
  }
  return { status: "ready", user: { name, email } };
}

async function fetchAccount(signal: AbortSignal): Promise<AccountState> {
  const response = await fetch("/api/auth/get-session", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  if (response.status === 401 || response.status === 403) return { status: "signed-out" };
  if (response.status !== 200) return { status: "error", message: RETRY_MESSAGE };
  return readSession(await response.json());
}

/**
 * アカウント画面（U-17）。現在のサインインユーザーを取得して表示し、
 * ログアウト（LogoutSection）を提供する。
 */
export function AccountScreen() {
  const [state, setState] = useState<AccountState>({ status: "loading" });
  const [reloadCount, setReloadCount] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadCount の変化自体が再取得のトリガー（値そのものは読まない）
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setState({ status: "loading" });
    void (async () => {
      let next: AccountState;
      try {
        next = await fetchAccount(controller.signal);
      } catch {
        next = { status: "error", message: NETWORK_MESSAGE };
      }
      if (!active || controller.signal.aborted) return;
      setState(next);
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [reloadCount]);

  const loading = state.status === "loading";

  return (
    <SettingsShell testId="screen-account">
      <section aria-labelledby="account-heading" className="min-w-0 space-y-4 break-words text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 id="account-heading" className="text-lg font-semibold">
            アカウント
          </h1>
          <button
            type="button"
            className={action}
            disabled={loading}
            onClick={() => setReloadCount((count) => count + 1)}
          >
            {loading ? "取得中…" : "再読み込み"}
          </button>
        </div>
        {state.status === "ready" ? (
          <AccountDetails name={state.user.name} email={state.user.email} />
        ) : state.status === "loading" ? (
          <p role="status" className="text-muted-foreground">
            アカウント情報を取得中…
          </p>
        ) : state.status === "error" ? (
          <div className={rowClass}>
            <p role="alert">{state.message}</p>
            <button
              type="button"
              className={action}
              onClick={() => setReloadCount((count) => count + 1)}
            >
              再試行
            </button>
          </div>
        ) : (
          <p role="status" className="text-muted-foreground">
            サインインしていません。ログインし直してください。
          </p>
        )}
        <LogoutSection />
        <AccountSystemSection />
      </section>
    </SettingsShell>
  );
}
