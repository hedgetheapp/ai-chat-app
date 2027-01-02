import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useOutboxEngine } from "../frame";
import { parseEnabledProvidersCount } from "../frame/providers-status";
import { sanitizeRelativeRedirect } from "../lib/redirect";
import { APP_NAME } from "./app-name";
import {
  GOOGLE_MESSAGES,
  googleCapability,
  isValidMeResponse,
  type LoginErrorPresentation,
  mapMeHttpStatusToError,
  mapSignInHttpStatusToError,
  NETWORK_ERROR_PRESENTATION,
  startGoogle,
} from "./login-api";

type PostAuthDestination = "home" | "setup";

/**
 * S1 ログイン画面（設定 §2・T-21 設計判断 3・4）。
 * C1 外枠なしで単独描画する。サインアップ導線・パスワード再設定導線は置かない。
 *
 * 認証フォームと、本人認可後の行き先照会は別の段階として扱う（I-4）。
 * 認証が成立した後はフォーム送信を受け付けず、照会の再取得は専用の
 * コントローラと世代番号で管理する（中断・再開時に最新操作だけが
 * 状態を確定し遷移できる）。
 * 成功条件は各エンドポイントとも 200 のみ（I-6）。
 * 送信箱への再開通知は、遷移先にかかわらず本人認可の成立直後に1回だけ行う。
 * 通知の失敗は認証通信と分離する（C-1）。
 */
export function LoginScreen() {
  const search = useSearch({ strict: false }) as { redirect?: unknown };
  const redirect = sanitizeRelativeRedirect(search.redirect);
  const navigate = useNavigate();
  const outboxEngine = useOutboxEngine();

  const [googleReady, setGoogleReady] = useState(false);
  const lock = useRef(false),
    generation = useRef(0);
  const [initialGoogle] = useState(() => new URLSearchParams(window.location.search).get("g"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [emailError, setEmailError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [passwordFocusGeneration, setPasswordFocusGeneration] = useState<number | null>(null);

  // 本人認可後の有効接続数照会に失敗した状態（認証は成立済み）
  const [providersCheckFailed, setProvidersCheckFailed] = useState(false);
  const [retryingProviders, setRetryingProviders] = useState(false);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  // 認証フォーム用と行き先照会用でコントローラを分ける（I-4）
  const abortRef = useRef<AbortController | null>(null);
  const resolveAbortRef = useRef<AbortController | null>(null);
  const resolveGenRef = useRef(0);
  // 認証成立後は true。以後フォーム送信は受け付けない（I-4）
  const authenticatedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        window.location.reload();
      }
    };
    window.addEventListener("pageshow", onPageShow);
    const capability = new AbortController();
    void googleCapability(capability.signal).then((v) => {
      if (!capability.signal.aborted) setGoogleReady(v);
    });
    return () => {
      mountedRef.current = false;
      window.removeEventListener("pageshow", onPageShow);
      capability.abort();
      generation.current++;
      lock.current = false;
      abortRef.current?.abort();
      resolveAbortRef.current?.abort();
    };
  }, []);

  const applyErrorPresentation = (presentation: LoginErrorPresentation) => {
    setFormError(presentation.message);
    if (presentation.clearPasswordAndFocus) {
      setPassword("");
      setPasswordFocusGeneration(generation.current);
    }
  };

  const fetchPostAuthDestination = async (
    signal: AbortSignal,
  ): Promise<PostAuthDestination | null> => {
    try {
      const response = await fetch("/api/v1/providers", {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal,
      });
      if (signal.aborted) return null;
      // 成功条件は 200 のみ（I-6）
      if (response.status !== 200) {
        return null;
      }
      const rawJson: unknown = await response.json();
      if (signal.aborted) return null;
      const enabledCount = parseEnabledProvidersCount(rawJson);
      if (enabledCount === null) {
        return null;
      }
      return enabledCount >= 1 ? "home" : "setup";
    } catch {
      return null;
    }
  };

  /**
   * 行き先照会の1回分。世代が最新の場合だけ遷移し、成否を返す。
   * 中断された・世代が古い場合は false を返し、呼び出し側は状態を確定しない。
   */
  const resolveDestination = async (): Promise<boolean> => {
    resolveAbortRef.current?.abort();
    const controller = new AbortController();
    resolveAbortRef.current = controller;
    resolveGenRef.current += 1;
    const gen = resolveGenRef.current;

    const destination = await fetchPostAuthDestination(controller.signal);
    if (!mountedRef.current || controller.signal.aborted || gen !== resolveGenRef.current) {
      return false;
    }
    if (destination === null) {
      return false;
    }
    if (destination === "home") {
      void navigate({ to: "/" });
    } else {
      void navigate({ to: "/settings/setup" });
    }
    return true;
  };

  const handleRetryProvidersCheck = async () => {
    if (retryingProviders) return;
    setRetryingProviders(true);
    try {
      const resolved = await resolveDestination();
      if (!mountedRef.current) return;
      // 中断・世代交代で未確定の場合は失敗表示を維持する
      if (resolved) {
        setProvidersCheckFailed(false);
      } else if (!resolveAbortRef.current?.signal.aborted) {
        setProvidersCheckFailed(true);
      }
    } finally {
      // 再取得中表示は必ず戻す（「取得中…」への固定を防ぐ。I-4）
      if (mountedRef.current) {
        setRetryingProviders(false);
      }
    }
  };

  const finishAuthorization = async (controller: AbortController, google: boolean) => {
    // 2. 本人認可確認（GET /api/v1/me、成功条件は 200 のみ。I-6）
    const meResponse = await fetch("/api/v1/me", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (controller.signal.aborted) return;

    if (meResponse.status !== 200) {
      if (google)
        setFormError(meResponse.status === 403 ? GOOGLE_MESSAGES.denied : GOOGLE_MESSAGES.invalid);
      else applyErrorPresentation(mapMeHttpStatusToError(meResponse.status));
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

    // 3. 認可成功後の遷移。ここから先は認証フォームと別の段階（I-4）
    authenticatedRef.current = true;

    // 認可成功後、遷移先にかかわらず送信箱へ1回だけ通知する。
    // 通知の false・例外は、成立済みの認証や遷移とは分ける（C-1）。
    try {
      await outboxEngine.notifyReloginSuccess();
    } catch {
      // 通知失敗は認証結果に影響しない
    }
    if (controller.signal.aborted) return;

    if (redirect) {
      void navigate({ href: redirect });
      return;
    }

    const resolved = await resolveDestination();
    if (!mountedRef.current || controller.signal.aborted) return;
    if (!resolved) {
      setProvidersCheckFailed(true);
      setSubmitting(false);
    }
  };

  // Only an inert, server-classified return marker is read. It is not evidence of identity.
  // A successful marker must still pass /me and the existing post-authorization checks.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the initial callback marker is processed exactly once per mount; finishAuthorization is intentionally not a dependency because re-running this effect would restart the one-shot authorization flow.
  useEffect(() => {
    if (!initialGoogle) return;
    const clean = new URL(window.location.href);
    clean.searchParams.delete("g");
    window.history.replaceState(
      window.history.state,
      "",
      clean.pathname + clean.search + clean.hash,
    );
    if (initialGoogle !== "ok") {
      setFormError(
        initialGoogle === "cancel"
          ? GOOGLE_MESSAGES.cancel
          : initialGoogle === "denied"
            ? GOOGLE_MESSAGES.denied
            : initialGoogle === "unavailable"
              ? GOOGLE_MESSAGES.unavailable
              : GOOGLE_MESSAGES.invalid,
      );
      return;
    }
    const c = new AbortController(),
      gen = ++generation.current;
    abortRef.current = c;
    lock.current = true;
    setSubmitting(true);
    void finishAuthorization(c, true)
      .catch(() => {
        if (!c.signal.aborted) setFormError(NETWORK_ERROR_PRESENTATION.message);
      })
      .finally(() => {
        if (!c.signal.aborted && generation.current === gen) {
          lock.current = false;
          setSubmitting(false);
        }
      });
    return () => c.abort();
    // Only this document's initial callback, not rerender or provider lookup retry.
  }, [initialGoogle]);

  const handleGoogle = async () => {
    if (!googleReady || lock.current || authenticatedRef.current) return;
    lock.current = true;
    const gen = ++generation.current;
    abortRef.current?.abort();
    const c = new AbortController();
    abortRef.current = c;
    setFormError(null);
    setSubmitting(true);
    let leaving = false;
    try {
      const result = await startGoogle(c.signal);
      if (!mountedRef.current || c.signal.aborted || generation.current !== gen) return;
      if ("error" in result) {
        setFormError(result.error);
        return;
      }
      window.location.assign(result.url);
      leaving = true;
    } catch {
      if (!c.signal.aborted) setFormError(GOOGLE_MESSAGES.temporary);
    } finally {
      if (!leaving && !c.signal.aborted && generation.current === gen) {
        lock.current = false;
        setSubmitting(false);
      }
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // 認証成立後は別の段階（行き先照会）に入っているため、フォーム送信は受け付けない（I-4）
    if (lock.current || submitting || authenticatedRef.current) return;

    const trimmedEmail = email.trim();
    const nextEmailError = trimmedEmail.length === 0 ? "メールアドレスを入力してください" : null;
    const nextPasswordError = password.length === 0 ? "パスワードを入力してください" : null;

    setEmailError(nextEmailError);
    setPasswordError(nextPasswordError);
    setFormError(null);

    if (nextEmailError) {
      emailInputRef.current?.focus();
      return;
    }
    if (nextPasswordError) {
      passwordInputRef.current?.focus();
      return;
    }

    lock.current = true;
    const gen = ++generation.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setSubmitting(true);

    try {
      // 1. Better Auth サインイン（成功条件は 200 のみ。I-6）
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

      if (signInResponse.status !== 200) {
        applyErrorPresentation(mapSignInHttpStatusToError(signInResponse.status));
        setSubmitting(false);
        return;
      }

      await finishAuthorization(controller, false);
    } catch {
      if (controller.signal.aborted) return;
      applyErrorPresentation(NETWORK_ERROR_PRESENTATION);
      setSubmitting(false);
    } finally {
      if (generation.current === gen) lock.current = false;
    }
  };

  // 認証成立後（行き先照会の失敗表示中）はフォームをロックする（I-4）
  const formLocked = submitting || providersCheckFailed;

  // 401 を返した送信に限り、disabled の解除が DOM に反映された直後に戻す。
  useLayoutEffect(() => {
    if (!formLocked && passwordFocusGeneration === generation.current) {
      passwordInputRef.current?.focus();
    }
  }, [formLocked, passwordFocusGeneration]);

  return (
    <main
      data-testid="screen-s1"
      className="flex min-h-dvh items-center justify-center overflow-y-auto bg-chrome p-[var(--density-frame-padding)] text-foreground"
    >
      <section className="w-full max-w-[var(--settings-auth-max-width)] rounded-[12px] border border-border bg-surface p-6">
        <h1 className="text-xl font-semibold text-foreground">{APP_NAME}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          個人用AIワークスペースへログインします。
        </p>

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

        <Button
          type="button"
          disabled={formLocked || !googleReady}
          onClick={() => void handleGoogle()}
          className="mt-4 w-full"
        >
          Google でログイン
        </Button>
        {!googleReady && <p role="status">{GOOGLE_MESSAGES.unavailable}</p>}
        <p className="mt-3 text-center text-sm">または</p>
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
              disabled={formLocked}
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
                disabled={formLocked}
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
            disabled={formLocked}
            data-testid="login-submit-button"
            className="min-h-[var(--size-touch-target-min)] w-full"
          >
            {submitting ? "ログイン中…" : "ログイン"}
          </Button>
        </form>
        <p className="mt-4 text-xs text-muted-foreground">
          許可された本人アカウントのみログイン可能（新規登録は無効）
        </p>
      </section>
    </main>
  );
}
