export type LoginErrorKind =
  | "invalid_credentials"
  | "rate_limited"
  | "forbidden"
  | "server_error"
  | "network_error";

export interface LoginErrorPresentation {
  readonly kind: LoginErrorKind;
  readonly message: string;
  /** true のときパスワード欄のみクリアしてフォーカスを戻す（メールアドレスは保持） */
  readonly clearPasswordAndFocus: boolean;
}

/**
 * サインイン／本人認可の HTTP ステータスから S1 の公開用エラー表現へ写像する（T-21 設計判断 3、設定 §2）。
 * 応答本文の内部詳細は表示しない。
 */
export function mapSignInHttpStatusToError(status: number): LoginErrorPresentation {
  if (status === 401) {
    return {
      kind: "invalid_credentials",
      message: "メールアドレスまたはパスワードが正しくありません",
      clearPasswordAndFocus: true,
    };
  }
  if (status === 429) {
    return {
      kind: "rate_limited",
      message: "ログインの試行回数が上限に達しました。しばらく時間をおいてから再度お試しください",
      clearPasswordAndFocus: false,
    };
  }
  if (status === 403) {
    return {
      kind: "forbidden",
      message: "このアカウントでは利用できません",
      clearPasswordAndFocus: false,
    };
  }
  return {
    kind: "server_error",
    message: "一時的なエラーが発生しました。時間をおいて再度お試しください",
    clearPasswordAndFocus: false,
  };
}

export function mapMeHttpStatusToError(status: number): LoginErrorPresentation {
  if (status === 403) {
    return {
      kind: "forbidden",
      message: "このアカウントでは利用できません",
      clearPasswordAndFocus: false,
    };
  }
  if (status === 401) {
    return {
      kind: "invalid_credentials",
      message: "メールアドレスまたはパスワードが正しくありません",
      clearPasswordAndFocus: true,
    };
  }
  return {
    kind: "server_error",
    message: "一時的なエラーが発生しました。時間をおいて再度お試しください",
    clearPasswordAndFocus: false,
  };
}

export const NETWORK_ERROR_PRESENTATION: LoginErrorPresentation = {
  kind: "network_error",
  message: "ネットワークに接続できません。通信状況を確認して再度お試しください",
  clearPasswordAndFocus: false,
};

export function isValidMeResponse(raw: unknown): raw is { readonly appUserId: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const appUserId = (raw as Record<string, unknown>).appUserId;
  return typeof appUserId === "string" && appUserId.length > 0;
}

export const GOOGLE_MESSAGES = {
  unavailable: "Google ログインは現在利用できません",
  cancel: "Google ログインをキャンセルしました",
  denied: "このアカウントでは利用できません",
  invalid: "Google ログインを確認できませんでした。もう一度お試しください",
  temporary: "一時的なエラーが発生しました。時間をおいて再度お試しください",
} as const;
export async function googleCapability(signal: AbortSignal): Promise<boolean> {
  try {
    const r = await fetch("/api/auth/google-capability", {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    return r.status === 200 && (await r.json())?.enabled === true;
  } catch {
    return false;
  }
}
export async function startGoogle(
  signal: AbortSignal,
): Promise<{ url: string } | { error: string }> {
  try {
    const r = await fetch("/api/auth/sign-in/social", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ provider: "google" }),
      signal,
    });
    if (r.status !== 200)
      return {
        error:
          r.status === 429
            ? mapSignInHttpStatusToError(429).message
            : r.status === 503
              ? GOOGLE_MESSAGES.unavailable
              : r.status === 403
                ? GOOGLE_MESSAGES.denied
                : r.status === 401
                  ? GOOGLE_MESSAGES.invalid
                  : GOOGLE_MESSAGES.temporary,
      };
    const body: unknown = await r.json();
    if (!body || typeof body !== "object" || !("url" in body) || typeof body.url !== "string")
      return { error: GOOGLE_MESSAGES.invalid };
    let u: URL;
    try {
      u = new URL(body.url);
    } catch {
      return { error: GOOGLE_MESSAGES.invalid };
    }
    if (
      u.origin !== "https://accounts.google.com" ||
      u.pathname !== "/o/oauth2/v2/auth" ||
      u.username ||
      u.password ||
      u.hash
    )
      return { error: GOOGLE_MESSAGES.invalid };
    return { url: u.href };
  } catch {
    return { error: NETWORK_ERROR_PRESENTATION.message };
  }
}
