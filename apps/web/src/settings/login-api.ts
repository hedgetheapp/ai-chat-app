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
