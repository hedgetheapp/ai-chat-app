import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboxEngine, OutboxSnapshot, PendingCountState } from "../lib/outbox";
import { createAppRouter } from "../router";

interface OutboxEngineDouble {
  readonly engine: OutboxEngine;
  readonly notifyReloginSuccess: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  readonly notifyLogout: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
}

function createOutboxEngineDouble(
  pendingState: PendingCountState = { available: true, count: 0 },
): OutboxEngineDouble {
  const notifyReloginSuccess = vi.fn<() => Promise<boolean>>(async () => true);
  const notifyLogout = vi.fn<() => Promise<boolean>>(async () => true);
  const snapshot: OutboxSnapshot = {
    snapshotSeq: 1,
    updatedAt: 0,
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: true,
    readOnly: false,
    pendingAckCommitCount: 0,
    meta: {
      key: "state",
      next_enqueue_seq: 1,
      auth_paused: false,
      auth_generation: 0,
      logged_out: false,
      rate_limit_until: null,
      prolonged_failure_paused: false,
      prolonged_failure_paused_at: null,
      prolonged_failure_entry_id: null,
      schema_version: 1,
      initialized_at: 0,
    },
    entries: [],
  };

  const engine = {
    getSnapshot: () => snapshot,
    getPendingCount: () => pendingState,
    subscribeSnapshot: () => () => {},
    subscribePendingCount: () => () => {},
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    notifyReloginSuccess,
    notifyLogout,
  } as unknown as OutboxEngine;

  return { engine, notifyReloginSuccess, notifyLogout };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProvider(id: string, isEnabled: 0 | 1) {
  return {
    id,
    provider_key: `${id}-key`,
    display_name: `Provider ${id}`,
    adapter_type: "codex_cli",
    is_enabled: isEnabled,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 1,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: null,
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 0,
    models: [],
    jobs: { queued: 0, running: 0 },
  };
}

interface LoginApiHandlers {
  readonly signIn?: (init?: RequestInit) => Promise<Response>;
  readonly me?: () => Promise<Response>;
  readonly providers?: () => Promise<Response>;
}

function mockLoginApis(handlers: LoginApiHandlers = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes("/api/auth/sign-in/email")) {
      return handlers.signIn ? handlers.signIn(init) : jsonResponse({ user: { id: "u-1" } });
    }
    if (url.includes("/api/v1/me")) {
      return handlers.me ? handlers.me() : jsonResponse({ appUserId: "app-user-1" });
    }
    if (url.includes("/api/v1/providers")) {
      return handlers.providers
        ? handlers.providers()
        : jsonResponse({ providers: [makeProvider("p-1", 1)] });
    }
    if (url.includes("/api/v1/runner/status")) {
      return jsonResponse({
        judged_at: new Date().toISOString(),
        online_window_sec: 150,
        runners: [],
      });
    }
    if (url.includes("/api/v1/projects")) {
      return jsonResponse({ projects: [] });
    }
    return new Response("Not Found", { status: 404 });
  });
}

function renderLogin(initialEntry = "/login") {
  const outboxDouble = createOutboxEngineDouble();
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    outboxEngine: outboxDouble.engine,
  });
  render(<RouterProvider router={router} />);
  return { router, outboxDouble };
}

const ownerOnlyNotice = "許可された本人アカウントのみログイン可能（新規登録は無効）";
const signupResetCopy = /新規登録|サインアップ|アカウント作成|パスワード.*忘れ|再設定/;
const signupResetRoles = [
  "link",
  "button",
  "menuitem",
  "tab",
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
] as const;
const interactiveElement = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  '[contenteditable]:not([contenteditable="false"])',
  ...signupResetRoles.map((role) => `[role="${role}"]`),
].join(", ");

function signupResetViolations() {
  // The one exact, passive paragraph is the only allowed occurrence.
  // No blanket removal of the word 新規登録, and no exception for interactive text.
  const notices = screen.queryAllByText(ownerOnlyNotice, { exact: true });
  const notice = notices.length === 1 ? notices[0] : undefined;
  const allowedNotice =
    notice?.matches("p:not([tabindex])") &&
    !notice.closest(interactiveElement) &&
    !notice.querySelector(interactiveElement)
      ? notice
      : undefined;
  const textViolations = screen
    .queryAllByText(signupResetCopy)
    .filter((element) => element !== allowedNotice);
  const actionViolations = signupResetRoles.flatMap((role) =>
    screen.queryAllByRole(role, { name: signupResetCopy }),
  );
  return [...new Set([...textViolations, ...actionViolations])];
}

describe("S1 LoginScreen", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the public app name, subtitle and permanent owner-only notice with chrome card", async () => {
    mockLoginApis();
    renderLogin();
    const heading = await screen.findByRole("heading", { name: "AIチャット" });
    expect(heading.closest("section")).toHaveClass("rounded-[12px]");
    expect(screen.getByTestId("screen-s1")).toHaveClass("bg-chrome");
    expect(screen.getByText("個人用AIワークスペースへログインします。")).toBeInTheDocument();
    expect(
      screen.getByText("許可された本人アカウントのみログイン可能（新規登録は無効）"),
    ).toBeInTheDocument();
  });

  it("validates empty fields, focuses the first missing input, and clears errors on change", async () => {
    const signInSpy = vi.fn(async () => jsonResponse({ user: { id: "u-1" } }));
    mockLoginApis({ signIn: signInSpy });
    renderLogin();

    const emailInput = await screen.findByLabelText("メールアドレス");
    const passwordInput = screen.getByLabelText("パスワード");
    const submitButton = screen.getByTestId("login-submit-button");

    // 両方空で送信 → メール欄にエラー・フォーカス
    fireEvent.click(submitButton);
    expect(screen.getByText("メールアドレスを入力してください")).toBeInTheDocument();
    expect(screen.getByText("パスワードを入力してください")).toBeInTheDocument();
    expect(emailInput).toHaveFocus();
    expect(signInSpy).not.toHaveBeenCalled();

    // メール入力でメール欄エラーが解除される。パスワード空で送信 → パスワード欄へフォーカス
    fireEvent.change(emailInput, { target: { value: "user@example.com" } });
    expect(screen.queryByText("メールアドレスを入力してください")).not.toBeInTheDocument();

    fireEvent.click(submitButton);
    expect(screen.getByText("パスワードを入力してください")).toBeInTheDocument();
    expect(passwordInput).toHaveFocus();
    expect(signInSpy).not.toHaveBeenCalled();
  });

  it("handles 401 by showing credential error, keeping email, clearing password, and focusing password", async () => {
    mockLoginApis({
      signIn: async () => jsonResponse({ error: "INVALID_EMAIL_OR_PASSWORD" }, 401),
    });
    renderLogin();

    const emailInput = await screen.findByLabelText("メールアドレス");
    const passwordInput = screen.getByLabelText("パスワード");

    fireEvent.change(emailInput, { target: { value: "user@example.com" } });
    fireEvent.change(passwordInput, { target: { value: "wrong-pass" } });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(screen.getByTestId("login-form-error")).toHaveTextContent(
        "メールアドレスまたはパスワードが正しくありません",
      );
    });
    expect(emailInput).toHaveValue("user@example.com");
    expect(passwordInput).toHaveValue("");
    await waitFor(() => {
      expect(passwordInput).toHaveFocus();
    });
  });

  it.each([
    {
      label: "429 rate limited",
      signIn: async () => jsonResponse({ error: "rate_limited" }, 429),
      expectedMessage:
        "ログインの試行回数が上限に達しました。しばらく時間をおいてから再度お試しください",
    },
    {
      label: "403 forbidden",
      signIn: async () => jsonResponse({ error: "forbidden" }, 403),
      expectedMessage: "このアカウントでは利用できません",
    },
    {
      label: "5xx server error",
      signIn: async () => jsonResponse({ error: "internal" }, 503),
      expectedMessage: "一時的なエラーが発生しました。時間をおいて再度お試しください",
    },
    {
      label: "network error",
      signIn: async () => {
        throw new TypeError("Failed to fetch");
      },
      expectedMessage: "ネットワークに接続できません。通信状況を確認して再度お試しください",
    },
  ])(
    "shows appropriate error message and keeps inputs on $label",
    async ({ signIn, expectedMessage }) => {
      mockLoginApis({ signIn });
      renderLogin();

      const emailInput = await screen.findByLabelText("メールアドレス");
      const passwordInput = screen.getByLabelText("パスワード");

      fireEvent.change(emailInput, { target: { value: "user@example.com" } });
      fireEvent.change(passwordInput, { target: { value: "secret-pass" } });
      fireEvent.click(screen.getByTestId("login-submit-button"));

      await waitFor(() => {
        expect(screen.getByTestId("login-form-error")).toHaveTextContent(expectedMessage);
      });
      expect(emailInput).toHaveValue("user@example.com");
      expect(passwordInput).toHaveValue("secret-pass");
    },
  );

  it("stays on S1 and does not resume outbox when GET /api/v1/me returns 403", async () => {
    mockLoginApis({
      me: async () => jsonResponse({ error: "forbidden" }, 403),
    });
    const { router, outboxDouble } = renderLogin("/login?redirect=/tasks");

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "blocked@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(screen.getByTestId("login-form-error")).toHaveTextContent(
        "このアカウントでは利用できません",
      );
    });
    expect(router.state.location.pathname).toBe("/login");
    expect(screen.getByTestId("screen-s1")).toBeInTheDocument();
    expect(outboxDouble.notifyReloginSuccess).not.toHaveBeenCalled();
  });

  it("navigates to / when at least one enabled provider exists", async () => {
    mockLoginApis({
      providers: async () => jsonResponse({ providers: [makeProvider("p-1", 1)] }),
    });
    const { router } = renderLogin();

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(await screen.findByTestId("screen-s8-main-conversation")).toBeInTheDocument();
  });

  it("notifies the outbox once and navigates home after sign-in without a redirect (T1)", async () => {
    mockLoginApis({
      providers: async () => jsonResponse({ providers: [makeProvider("p-1", 1)] }),
    });
    const { router, outboxDouble } = renderLogin("/login");

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(outboxDouble.notifyReloginSuccess).toHaveBeenCalledTimes(1);
  });

  it("still navigates home when relogin notification rejects without a redirect (T2, C-1)", async () => {
    mockLoginApis({
      providers: async () => jsonResponse({ providers: [makeProvider("p-1", 1)] }),
    });
    const { router, outboxDouble } = renderLogin("/login");
    outboxDouble.notifyReloginSuccess.mockRejectedValue(new Error("notify failed"));

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(screen.queryByTestId("login-form-error")).not.toBeInTheDocument();
    expect(outboxDouble.notifyReloginSuccess).toHaveBeenCalledTimes(1);
  });

  it("navigates to /settings/setup when 0 enabled providers exist", async () => {
    mockLoginApis({
      providers: async () => jsonResponse({ providers: [makeProvider("p-1", 0)] }),
    });
    const { router } = renderLogin();

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/setup");
    });
    expect(await screen.findByTestId("screen-s2")).toBeInTheDocument();
  });

  it("shows providers lookup error with retry when GET /api/v1/providers fails and recovers on retry", async () => {
    let shouldFailProviders = true;
    mockLoginApis({
      providers: async () => {
        if (shouldFailProviders) {
          return jsonResponse({ error: "internal" }, 500);
        }
        return jsonResponse({ providers: [makeProvider("p-1", 1)] });
      },
    });
    const { router } = renderLogin();

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    const errorBox = await screen.findByTestId("login-providers-error");
    expect(errorBox).toHaveTextContent("接続の状態を取得できませんでした");
    expect(router.state.location.pathname).toBe("/login");

    shouldFailProviders = false;
    fireEvent.click(screen.getByRole("button", { name: "再取得" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
  });

  it("shows relogin notice, calls notifyReloginSuccess, and navigates to redirect when valid redirect is present", async () => {
    const providersSpy = vi.fn(async () => jsonResponse({ providers: [makeProvider("p-1", 1)] }));
    mockLoginApis({ providers: providersSpy });
    const { router, outboxDouble } = renderLogin("/login?redirect=/tasks");

    const notice = await screen.findByTestId("login-relogin-notice");
    expect(notice).toHaveTextContent(
      "セッションの有効期限が切れました。再ログインすると元の画面に戻り、送信待ちのメッセージの再送を再開します",
    );

    fireEvent.change(screen.getByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/tasks");
    });
    expect(outboxDouble.notifyReloginSuccess).toHaveBeenCalledTimes(1);
    expect(await screen.findByLabelText("日付別タスク")).toBeInTheDocument();
  });

  it("does not resubmit the form while retrying the providers lookup, and recovers the retry button after another failure (I-4)", async () => {
    const signInSpy = vi.fn(async () => jsonResponse({ user: { id: "u-1" } }));
    // 照会の振る舞いはモードで切り替える（外枠側の取得と競合しないよう回数では数えない）
    let providersMode: "fail" | "defer" | "ok" = "fail";
    const retryResolvers: Array<(response: Response) => void> = [];
    const providersSpy = vi.fn(async () => {
      if (providersMode === "fail") {
        return jsonResponse({ error: "internal" }, 500);
      }
      if (providersMode === "defer") {
        return new Promise<Response>((resolve) => {
          retryResolvers.push(resolve);
        });
      }
      return jsonResponse({ providers: [makeProvider("p-1", 1)] });
    });
    mockLoginApis({
      signIn: signInSpy,
      providers: providersSpy,
    });
    const { router } = renderLogin();

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    const errorBox = await screen.findByTestId("login-providers-error");
    expect(signInSpy).toHaveBeenCalledTimes(1);
    const providersCallsAfterLogin = providersSpy.mock.calls.length;

    // 再取得を開始し、応答が返るまで保留する
    providersMode = "defer";
    fireEvent.click(within(errorBox).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(providersSpy.mock.calls.length).toBe(providersCallsAfterLogin + 1);
    });
    expect(within(errorBox).getByRole("button", { name: "取得中…" })).toBeDisabled();

    // 再取得中にフォーム送信を試みても、認証 POST は再送されず照会も中断されない
    const form = document.querySelector("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);
    expect(signInSpy).toHaveBeenCalledTimes(1);
    expect(providersSpy.mock.calls.length).toBe(providersCallsAfterLogin + 1);

    // 再取得が再び失敗したら、ボタンは「取得中…」に固定されず押せる状態に戻る
    retryResolvers[0]?.(jsonResponse({ error: "internal" }, 500));
    await waitFor(() => {
      expect(within(errorBox).getByRole("button", { name: "再取得" })).toBeEnabled();
    });
    expect(router.state.location.pathname).toBe("/login");
    expect(signInSpy).toHaveBeenCalledTimes(1);

    // 次の再取得で成功したら遷移する（認証 POST は通算 1 回のまま）
    providersMode = "ok";
    fireEvent.click(within(errorBox).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(signInSpy).toHaveBeenCalledTimes(1);
  });

  it("treats non-200 2xx from /api/v1/me as an authorization failure (I-6)", async () => {
    mockLoginApis({
      me: async () => jsonResponse({ appUserId: "app-user-1" }, 201),
    });
    const { router, outboxDouble } = renderLogin("/login?redirect=/tasks");

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    await waitFor(() => {
      expect(screen.getByTestId("login-form-error")).toHaveTextContent(
        "一時的なエラーが発生しました。時間をおいて再度お試しください",
      );
    });
    expect(router.state.location.pathname).toBe("/login");
    expect(outboxDouble.notifyReloginSuccess).not.toHaveBeenCalled();
  });

  it("still navigates to the redirect target when the relogin notification rejects (C-1)", async () => {
    mockLoginApis();
    const { router, outboxDouble } = renderLogin("/login?redirect=/tasks");
    outboxDouble.notifyReloginSuccess.mockRejectedValue(new Error("notify failed"));

    fireEvent.change(await screen.findByLabelText("メールアドレス"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(screen.getByLabelText("パスワード"), {
      target: { value: "valid-pass" },
    });
    fireEvent.click(screen.getByTestId("login-submit-button"));

    // 通知の失敗を認証の通信失敗と誤表示せず、遷移する
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/tasks");
    });
    expect(screen.queryByTestId("login-form-error")).not.toBeInTheDocument();
    expect(outboxDouble.notifyReloginSuccess).toHaveBeenCalledTimes(1);
  });

  it("ignores unsafe external redirect and toggles password visibility without signup/reset links", async () => {
    mockLoginApis();
    renderLogin("/login?redirect=//evil.example/phish");

    const passwordInput = await screen.findByLabelText("パスワード");
    expect(screen.queryByTestId("login-relogin-notice")).not.toBeInTheDocument();

    expect(passwordInput).toHaveAttribute("type", "password");
    const toggleBtn = screen.getByTestId("login-password-toggle");
    expect(toggleBtn).toHaveTextContent("表示");
    fireEvent.click(toggleBtn);
    expect(passwordInput).toHaveAttribute("type", "text");
    expect(toggleBtn).toHaveTextContent("隠す");
    fireEvent.click(toggleBtn);
    expect(passwordInput).toHaveAttribute("type", "password");

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(signupResetViolations()).toEqual([]);
  });

  it("rejects an injected 新規登録 button via the shared negative check", async () => {
    mockLoginApis();
    renderLogin();
    await screen.findByText(ownerOnlyNotice);
    expect(signupResetViolations()).toEqual([]);

    const mutation = render(<button type="button">新規登録</button>);
    const button = within(mutation.container).getByRole("button", { name: "新規登録" });
    expect(signupResetViolations()).toContain(button);
  });

  it("rejects an injected 新規登録 link via the shared negative check", async () => {
    mockLoginApis();
    renderLogin();
    await screen.findByText(ownerOnlyNotice);
    expect(signupResetViolations()).toEqual([]);

    const mutation = render(<a href="#test-only-signup">新規登録</a>);
    const link = within(mutation.container).getByRole("link", { name: "新規登録" });
    expect(signupResetViolations()).toContain(link);
  });

  it("rejects a separate signup notice instead of allowing all matching text", async () => {
    mockLoginApis();
    renderLogin();
    await screen.findByText(ownerOnlyNotice);
    expect(signupResetViolations()).toEqual([]);

    const mutation = render(<p>新規登録はこちら</p>);
    const text = within(mutation.container).getByText("新規登録はこちら");
    expect(signupResetViolations()).toContain(text);
  });

  it("does not exempt a second copy of the owner-only notice", async () => {
    mockLoginApis();
    renderLogin();
    await screen.findByText(ownerOnlyNotice);
    expect(signupResetViolations()).toEqual([]);

    const mutation = render(<p>{ownerOnlyNotice}</p>);
    const duplicate = within(mutation.container).getByText(ownerOnlyNotice);
    expect(signupResetViolations()).toContain(duplicate);
  });

  it("rejects signup accessible names even without matching visible text", async () => {
    mockLoginApis();
    renderLogin();
    await screen.findByText(ownerOnlyNotice);
    expect(signupResetViolations()).toEqual([]);

    const mutation = render(
      <button type="button" aria-label="新規登録">
        ＋
      </button>,
    );
    const button = within(mutation.container).getByRole("button", { name: "新規登録" });
    expect(signupResetViolations()).toContain(button);
  });
});
