import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useOutboxEngine } from "../frame";
import { parseEnabledProvidersCount } from "../frame/providers-status";
import { sanitizeRelativeRedirect } from "../lib/redirect";
import {
  isValidMeResponse,
  type LoginErrorPresentation,
  mapMeHttpStatusToError,
  mapSignInHttpStatusToError,
  NETWORK_ERROR_PRESENTATION,
} from "./login-api";

/**
 * S1 ログイン画面（設定 §2・T-21 設計判断 3・4）。
 * C1 外枠なしで単独描画する。サインアップ導線・パスワード再設定導線は置かない。
 */
export function LoginScreen() {
  const search = useSearch({ strict: false }) as { redirect?: unknown };
  const redirect = sanitizeRelativeRedirect(search.redirect);
  const navigate = useNavigate();
  const outboxEngine = useOutboxEngine();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 本人認可後の有効接続数照会に失敗した状態（認証は成立済み）
  const [providersCheckFailed, setProvidersCheckFailed] = useState(false);
  const [retryingProviders, setRetryingProviders] = useState(false);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const applyErrorPresentation = (presentation: LoginErrorPresentation) => {
    setFormError(presentation.message);
    if (presentation.clearPasswordAndFocus) {
      setPassword("");
      requestAnimationFrame(() => {
        passwordInputRef.current?.focus();
      });
    }
  };

  const resolvePostAuthDestination = async (signal: AbortSignal): Promise<boolean> => {
    try {
      const response = await fetch("/api/v1/providers", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal,
      });
      if (signal.aborted) return false;
      if (!response.ok) {
        return false;
      }
      const rawJson: unknown = await response.json();
      if (signal.aborted) return false;
      const enabledCount = parseEnabledProvidersCount(rawJson);
      if (enabledCount === null) {
        return false;
      }
      if (enabledCount >= 1) {
        void navigate({ to: "/" });
      } else {
        void navigate({ to: "/settings/setup" });
      }
      return true;
    } catch {
      return false;
    }
  };

  const handleRetryProvidersCheck = async () => {
    if (retryingProviders) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRetryingProviders(true);
    const resolved = await resolvePostAuthDestination(controller.signal);
    if (controller.signal.aborted) return;
    setRetryingProviders(false);
    if (!resolved) {
      setProvidersCheckFailed(true);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const trimmedEmail = email.trim();
    const nextEmailError = trimmedEmail.length === 0 ? "メールアドレスを入力してください" : null;
    const nextPasswordError = password.length === 0 ? "パスワードを入力してください" : null;

    setEmailError(nextEmailError);
    setPasswordError(nextPasswordError);
    setFormError(null);
    setProvidersCheckFailed(false);

    if (nextEmailError) {
      emailInputRef.current?.focus();
      return;
    }
    if (nextPasswordError) {
      passwordInputRef.current?.focus();
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSubmitting(true);

    try {
      // 1. Better Auth サインイン
      const signInResponse = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          email: trimmedEmail,
          password,
        }),
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (!signInResponse.ok) {
        applyErrorPresentation(mapSignInHttpStatusToError(signInResponse.status));
        setSubmitting(false);
        return;
      }

      // 2. 本人認可確認（GET /api/v1/me）
      const meResponse = await fetch("/api/v1/me", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (!meResponse.ok) {
        applyErrorPresentation(mapMeHttpStatusToError(meResponse.status));
        setSubmitting(false);
        return;
      }

      let meJson: unknown;
      try {
        meJson = await meResponse.json();
      } catch {
        meJson = null;
      }
      if (controller.signal.aborted) return;

      if (!isValidMeResponse(meJson)) {
        applyErrorPresentation(mapMeHttpStatusToError(500));
        setSubmitting(false);
        return;
      }

      // 3. 認可成功後の遷移
      if (redirect) {
        await outboxEngine.notifyReloginSuccess();
        if (controller.signal.aborted) return;
        void navigate({ href: redirect });
        return;
      }

      const resolved = await resolvePostAuthDestination(controller.signal);
      if (controller.signal.aborted) return;
      if (!resolved) {
        setProvidersCheckFailed(true);
        setSubmitting(false);
      }
    } catch {
      if (controller.signal.aborted) return;
      applyErrorPresentation(NETWORK_ERROR_PRESENTATION);
      setSubmitting(false);
    }
  };

  return (
    <main
      data-testid="screen-s1"
      className="flex min-h-dvh items-center justify-center overflow-y-auto bg-background p-[var(--density-frame-padding)] text-foreground"
    >
      <section className="w-full max-w-[var(--settings-auth-max-width)] rounded-[var(--radius-lg)] border border-border bg-surface p-6">
        <p className="text-sm font-medium text-muted-foreground">議場</p>
        <h1 className="mt-1 text-lg font-semibold text-foreground">ログイン</h1>

        {redirect ? (
          <div
            role="status"
            data-testid="login-relogin-notice"
            className="mt-4 rounded-[var(--radius-md)] border border-border-strong bg-background px-3 py-2.5 text-sm text-foreground"
          >
            セッションの有効期限が切れました。再ログインすると元の画面に戻り、送信待ちのメッセージの再送を再開します
          </div>
        ) : null}

        {formError ? (
          <div
            role="alert"
            data-testid="login-form-error"
            className="mt-4 rounded-[var(--radius-md)] border border-border-strong bg-[var(--color-state-failed-background)] px-3 py-2.5 text-sm text-[var(--color-state-failed-foreground)]"
          >
            {formError}
          </div>
        ) : null}

        {providersCheckFailed ? (
          <div className="mt-4 space-y-3" data-testid="login-providers-error">
            <StatusBanner
              role="alert"
              title="接続の状態を取得できませんでした"
              titleTone="failed"
              className="rounded-[var(--radius-md)]"
              actions={
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-[var(--size-touch-target-min)]"
                  disabled={retryingProviders}
                  onClick={() => void handleRetryProvidersCheck()}
                >
                  {retryingProviders ? "取得中…" : "再取得"}
                </Button>
              }
            >
              <p className="text-xs text-muted-foreground">
                ログインは完了しています。再取得するか、メイン会話へ進んでください。
              </p>
            </StatusBanner>
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                asChild
              >
                <Link to="/">メイン会話へ進む</Link>
              </Button>
            </div>
          </div>
        ) : null}

        <form onSubmit={(event) => void handleSubmit(event)} noValidate className="mt-5 space-y-4">
          <div>
            <label htmlFor="login-email" className="block text-sm font-medium text-foreground">
              メールアドレス
            </label>
            <input
              ref={emailInputRef}
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
              disabled={submitting}
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                if (emailError) setEmailError(null);
              }}
              aria-invalid={emailError ? "true" : undefined}
              aria-describedby={emailError ? "login-email-error" : undefined}
              className="mt-1.5 block min-h-[var(--size-touch-target-min)] w-full rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-base text-foreground placeholder:text-muted-foreground disabled:opacity-50"
            />
            {emailError ? (
              <p
                id="login-email-error"
                role="alert"
                className="mt-1 text-xs text-[var(--color-state-failed-foreground)]"
              >
                {emailError}
              </p>
            ) : null}
          </div>

          <div>
            <label htmlFor="login-password" className="block text-sm font-medium text-foreground">
              パスワード
            </label>
            <div className="mt-1.5 flex items-stretch gap-2">
              <input
                ref={passwordInputRef}
                id="login-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                required
                disabled={submitting}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (passwordError) setPasswordError(null);
                }}
                aria-invalid={passwordError ? "true" : undefined}
                aria-describedby={passwordError ? "login-password-error" : undefined}
                className="block min-h-[var(--size-touch-target-min)] min-w-0 flex-1 rounded-[var(--radius-md)] border border-input bg-surface px-3 py-2 text-base text-foreground placeholder:text-muted-foreground disabled:opacity-50"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-pressed={showPassword}
                data-testid="login-password-toggle"
                className="min-h-[var(--size-touch-target-min)] min-w-[var(--size-touch-target-min)] shrink-0"
                onClick={() => setShowPassword((prev) => !prev)}
              >
                {showPassword ? "隠す" : "表示"}
              </Button>
            </div>
            {passwordError ? (
              <p
                id="login-password-error"
                role="alert"
                className="mt-1 text-xs text-[var(--color-state-failed-foreground)]"
              >
                {passwordError}
              </p>
            ) : null}
          </div>

          <Button
            type="submit"
            variant="default"
            disabled={submitting}
            data-testid="login-submit-button"
            className="min-h-[var(--size-touch-target-min)] w-full"
          >
            {submitting ? "ログイン中…" : "ログイン"}
          </Button>
        </form>
      </section>
    </main>
  );
}
