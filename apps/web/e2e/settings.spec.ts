import { expect, type Page, test } from "@playwright/test";

interface MockProviderModel {
  readonly model_slug: string;
  readonly display_name: string;
  readonly allowed_efforts_json: readonly string[] | null;
  readonly is_default: 0 | 1;
  readonly is_enabled: 0 | 1;
  readonly sort_order: number;
}

interface MockProvider {
  readonly id: string;
  readonly provider_key: string;
  readonly display_name: string;
  readonly adapter_type: string;
  is_enabled: 0 | 1;
  readonly supports_model_selection: 0 | 1;
  readonly supports_effort_selection: 0 | 1;
  readonly supports_custom_prompt: 0 | 1;
  readonly supports_usage_reporting: 0 | 1;
  readonly supports_server_session: 0 | 1;
  readonly supports_file_injection: 0 | 1;
  readonly supports_streaming: 0 | 1;
  readonly observed_model_only: 0 | 1;
  readonly capabilities_meta_json: unknown;
  updated_at: string;
  readonly member_count: number;
  readonly models: readonly MockProviderModel[];
  readonly jobs: { readonly queued: number; readonly running: number };
}

type SignInMode = "ok" | "401" | "429" | "403" | "500" | "network_error";
type MeMode = "ok" | "403" | "401" | "500";
type ProvidersMode = "ok" | "fail";
type ConnectionCheckOutcome =
  | { readonly outcome: "ok" }
  | {
      readonly outcome: "failed";
      readonly reason:
        | "runner_unreachable"
        | "cli_not_found"
        | "auth_failed"
        | "timeout"
        | "internal_error";
    };

function createClaudeProvider(isEnabled: 0 | 1): MockProvider {
  return {
    id: "prov-claude",
    provider_key: "claude-code",
    display_name: "Claude Code",
    adapter_type: "claude_code_cli",
    is_enabled: isEnabled,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 1,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: {
      history_reconstruction_limit: { max: 120000, unit: "utf8_bytes" },
    },
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 2,
    models: [
      {
        model_slug: "claude-sonnet-4",
        display_name: "Claude Sonnet 4",
        allowed_efforts_json: ["low", "medium", "high"],
        is_default: 1,
        is_enabled: 1,
        sort_order: 1,
      },
      {
        model_slug: "claude-3-5-haiku",
        display_name: "Claude 3.5 Haiku",
        allowed_efforts_json: null,
        is_default: 0,
        is_enabled: 0,
        sort_order: 2,
      },
    ],
    jobs: { queued: 0, running: 0 },
  };
}

function createCodexProvider(isEnabled: 0 | 1): MockProvider {
  return {
    id: "prov-codex",
    provider_key: "codex-cli",
    display_name: "Codex CLI",
    adapter_type: "codex_cli",
    is_enabled: isEnabled,
    supports_model_selection: 1,
    supports_effort_selection: 1,
    supports_custom_prompt: 1,
    supports_usage_reporting: 1,
    supports_server_session: 0,
    supports_file_injection: 1,
    supports_streaming: 1,
    observed_model_only: 0,
    capabilities_meta_json: {
      history_reconstruction_limit: { max: 32000, unit: "input_tokens" },
    },
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 1,
    models: [
      {
        model_slug: "gpt-5",
        display_name: "GPT-5",
        allowed_efforts_json: ["medium", "high"],
        is_default: 1,
        is_enabled: 1,
        sort_order: 1,
      },
    ],
    jobs: { queued: 3, running: 2 },
  };
}

function createMuseProvider(isEnabled: 0 | 1): MockProvider {
  return {
    id: "prov-muse",
    provider_key: "muse-cli",
    display_name: "Muse",
    adapter_type: "muse_cli",
    is_enabled: isEnabled,
    supports_model_selection: 0,
    supports_effort_selection: 0,
    supports_custom_prompt: 0,
    supports_usage_reporting: 0,
    supports_server_session: 1,
    supports_file_injection: 0,
    supports_streaming: 1,
    observed_model_only: 1,
    capabilities_meta_json: null,
    updated_at: "2026-12-14T10:00:00Z",
    member_count: 0,
    models: [],
    jobs: { queued: 0, running: 0 },
  };
}

interface SettingsMocksOptions {
  readonly signInMode?: SignInMode;
  readonly meMode?: MeMode;
  readonly providersMode?: ProvidersMode;
  readonly providers?: MockProvider[];
  readonly connectionChecks?: Record<string, ConnectionCheckOutcome>;
}

interface SettingsMocksController {
  setSignInMode(mode: SignInMode): void;
  setMeMode(mode: MeMode): void;
  setProvidersMode(mode: ProvidersMode): void;
  setProviders(providers: MockProvider[]): void;
  setConnectionCheck(providerId: string, outcome: ConnectionCheckOutcome): void;
  getSignOutCallCount(): number;
}

async function installSettingsMocks(
  page: Page,
  options: SettingsMocksOptions = {},
): Promise<SettingsMocksController> {
  let signInMode: SignInMode = options.signInMode ?? "ok";
  let meMode: MeMode = options.meMode ?? "ok";
  let providersMode: ProvidersMode = options.providersMode ?? "ok";
  let providers: MockProvider[] = options.providers ?? [createClaudeProvider(1)];
  const connectionChecks: Record<string, ConnectionCheckOutcome> = {
    ...(options.connectionChecks ?? {}),
  };
  let signOutCalls = 0;

  await page.route("**/api/v1/runner/status", async (route) => {
    const now = Date.now();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        judged_at: new Date(now).toISOString(),
        online_window_sec: 150,
        runners: [
          {
            runner_id: "runner-e2e-1",
            host_label: "vm-e2e-01",
            last_heartbeat_at: new Date(now - 5_000).toISOString(),
            age_sec: 5,
            status: "online",
          },
        ],
      }),
    });
  });

  await page.route("**/api/v1/projects*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        projects: [
          { id: "proj-alpha", name: "プロジェクトAlpha", status: "active", sort_order: 1 },
        ],
      }),
    });
  });

  await page.route("**/api/v1/members*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ members: [] }),
    });
  });

  await page.route("**/api/v1/conversations/main", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "conv-main",
        scope_type: "main",
        project_id: null,
        parent_conversation_id: null,
        root_message_id: null,
        title: "メイン会話",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T00:00:00.000Z",
        updated_at: "2026-12-15T00:00:00.000Z",
        project_status: null,
        project_is_archived: false,
      }),
    });
  });

  await page.route("**/api/v1/conversations/*/sync*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        conversation_id: "conv-main",
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        messages: [],
        job_snapshot: [],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts: [],
      }),
    });
  });

  await page.route("**/api/auth/sign-in/email", async (route) => {
    if (signInMode === "network_error") {
      await route.abort("failed");
      return;
    }
    if (signInMode === "ok") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ user: { id: "u-1" } }),
      });
      return;
    }
    const status = Number(signInMode);
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({ error: `auth_${signInMode}` }),
    });
  });

  await page.route("**/api/v1/me", async (route) => {
    if (meMode === "ok") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ appUserId: "app-user-1" }),
      });
      return;
    }
    await route.fulfill({
      status: Number(meMode),
      contentType: "application/json",
      body: JSON.stringify({ error: `me_${meMode}` }),
    });
  });

  await page.route("**/api/auth/sign-out", async (route) => {
    signOutCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true }),
    });
  });

  await page.route("**/api/v1/providers/*/enabled", async (route) => {
    const url = route.request().url();
    const match = url.match(/\/api\/v1\/providers\/([^/]+)\/enabled/);
    const providerId = decodeURIComponent(match?.[1] ?? "");
    const target = providers.find((p) => p.id === providerId);
    if (!target) {
      await route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
      return;
    }
    const updatedAt = "2026-12-14T10:20:00Z";
    target.is_enabled = 1;
    target.updated_at = updatedAt;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ is_enabled: 1, updated_at: updatedAt }),
    });
  });

  await page.route("**/api/v1/providers/*/connection-check", async (route) => {
    const url = route.request().url();
    const match = url.match(/\/api\/v1\/providers\/([^/]+)\/connection-check/);
    const providerId = decodeURIComponent(match?.[1] ?? "");
    const configured = connectionChecks[providerId] ?? { outcome: "ok" };
    const checkedAt = "2026-12-14T10:30:00Z";

    if (configured.outcome === "ok") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          provider_id: providerId,
          outcome: "ok",
          reason: "ok",
          checked_at: checkedAt,
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        provider_id: providerId,
        outcome: "failed",
        reason: configured.reason,
        checked_at: checkedAt,
      }),
    });
  });

  await page.route("**/api/v1/providers", async (route) => {
    if (providersMode === "fail") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "internal_error" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ providers }),
    });
  });

  return {
    setSignInMode(mode) {
      signInMode = mode;
    },
    setMeMode(mode) {
      meMode = mode;
    },
    setProvidersMode(mode) {
      providersMode = mode;
    },
    setProviders(next) {
      providers = next;
    },
    setConnectionCheck(providerId, outcome) {
      connectionChecks[providerId] = outcome;
    },
    getSignOutCallCount() {
      return signOutCalls;
    },
  };
}

async function seedPendingOutboxEntries(page: Page, entryCount: number): Promise<void> {
  await page.evaluate(async (count) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("ai_chat_app_outbox", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open outbox DB"));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["meta", "outbox"], "readwrite");
        const metaStore = tx.objectStore("meta");
        const outboxStore = tx.objectStore("outbox");

        const getReq = metaStore.get("state");
        getReq.onsuccess = () => {
          const current = (getReq.result as Record<string, unknown> | undefined) ?? {
            key: "state",
            schema_version: 1,
            auth_paused: false,
            next_order: 1,
          };
          metaStore.put({ ...current, auth_paused: true });
        };

        outboxStore.clear();
        const now = Date.now();
        for (let i = 0; i < count; i += 1) {
          outboxStore.put({
            message_id: `msg-settings-e2e-${i + 1}`,
            order: i + 1,
            conversation_id: "conv-main",
            project_id: null,
            content_md: `未達メッセージ ${i + 1}`,
            state: "paused_auth",
            attempt_count: 1,
            first_enqueued_at: now - 5_000,
            last_attempt_at: now - 1_000,
            next_retry_at: null,
            last_error_class: "auth",
            last_error_message: "401 Unauthorized",
            acked_server_seq: null,
            acked_turn_seq: null,
            acked_job_ids: null,
          });
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to seed outbox entries"));
      });
    } finally {
      db.close();
    }
  }, entryCount);
}

async function submitLoginForm(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByLabel("パスワード").fill(password);
  await page.getByTestId("login-submit-button").click();
}

function defineSettingsSuite(variant: "pc" | "android") {
  test("A-01: routes to main chat when >=1 enabled provider exists and to S2 setup when 0 enabled", async ({
    page,
  }) => {
    const mocks = await installSettingsMocks(page, {
      providers: [createClaudeProvider(1)],
    });

    await page.goto("/login");
    await expect(page.getByTestId("screen-s1")).toBeVisible();
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();

    mocks.setProviders([createClaudeProvider(0)]);
    await page.goto("/login");
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page).toHaveURL(/\/settings\/setup$/);
    await expect(page.getByTestId("screen-s2")).toBeVisible();
  });

  test("A-01: shows providers lookup error on failure and recovers via retry button", async ({
    page,
  }) => {
    const mocks = await installSettingsMocks(page, {
      providersMode: "fail",
      providers: [createClaudeProvider(1)],
    });

    await page.goto("/login");
    await submitLoginForm(page, "owner@example.com", "secret-pass");

    const errorArea = page.getByTestId("login-providers-error");
    await expect(errorArea).toBeVisible();
    await expect(errorArea).toContainText("接続の状態を取得できませんでした");
    await expect(page).toHaveURL(/\/login$/);

    mocks.setProvidersMode("ok");
    await errorArea.getByRole("button", { name: "再取得" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();
  });

  test("A-01: maps 401/429/me-403/5xx/network errors, toggles password visibility, and omits signup/reset links", async ({
    page,
  }) => {
    const mocks = await installSettingsMocks(page, { signInMode: "401" });
    await page.goto("/login");

    // サインアップ・パスワード再設定の導線が存在しない
    await expect(page.getByTestId("screen-s1").getByRole("link")).toHaveCount(0);
    await expect(
      page.getByText(/新規登録|サインアップ|アカウント作成|パスワード.*忘れ|再設定/),
    ).toHaveCount(0);

    // パスワード表示切替
    const passwordInput = page.getByLabel("パスワード");
    const toggleButton = page.getByTestId("login-password-toggle");
    await expect(passwordInput).toHaveAttribute("type", "password");
    await toggleButton.click();
    await expect(passwordInput).toHaveAttribute("type", "text");
    await expect(toggleButton).toHaveText("隠す");
    await toggleButton.click();
    await expect(passwordInput).toHaveAttribute("type", "password");
    await expect(toggleButton).toHaveText("表示");

    // 401：専用文言＋パスワードのみクリア（メール保持）
    await submitLoginForm(page, "owner@example.com", "wrong-pass");
    await expect(page.getByTestId("login-form-error")).toHaveText(
      "メールアドレスまたはパスワードが正しくありません",
    );
    await expect(page.getByLabel("メールアドレス")).toHaveValue("owner@example.com");
    await expect(passwordInput).toHaveValue("");

    // 429：試行制限
    mocks.setSignInMode("429");
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page.getByTestId("login-form-error")).toHaveText(
      "ログインの試行回数が上限に達しました。しばらく時間をおいてから再度お試しください",
    );

    // 5xx：一時エラー
    mocks.setSignInMode("500");
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page.getByTestId("login-form-error")).toHaveText(
      "一時的なエラーが発生しました。時間をおいて再度お試しください",
    );

    // 通信断
    mocks.setSignInMode("network_error");
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page.getByTestId("login-form-error")).toHaveText(
      "ネットワークに接続できません。通信状況を確認して再度お試しください",
    );

    // sign-in 成功 → /api/v1/me 403 で通常画面へ進まず S1 に留まる
    mocks.setSignInMode("ok");
    mocks.setMeMode("403");
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page.getByTestId("login-form-error")).toHaveText(
      "このアカウントでは利用できません",
    );
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("screen-s1")).toBeVisible();
  });

  test("A-01: honors safe relative redirect with notice and ignores external redirect URLs", async ({
    page,
  }) => {
    await installSettingsMocks(page, {
      providers: [createClaudeProvider(1)],
    });

    // 安全な相対パス戻り先
    await page.goto("/login?redirect=/tasks");
    await expect(page.getByTestId("login-relogin-notice")).toBeVisible();
    await expect(page.getByTestId("login-relogin-notice")).toContainText(
      "セッションの有効期限が切れました。再ログインすると元の画面に戻り",
    );
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByRole("region", { name: "日付別タスク" })).toBeVisible();

    // 外部 URL（プロトコル相対）は無効化され、復帰案内帯も出ず外部へ遷移しない
    await page.goto("/login?redirect=//evil.example");
    await expect(page.getByTestId("login-relogin-notice")).toHaveCount(0);
    await submitLoginForm(page, "owner@example.com", "secret-pass");
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:4173\/$/);
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();
  });

  test("M-04 (S2): starts with no selection, completes on enable without check, and separates check failure from enablement", async ({
    page,
  }) => {
    await installSettingsMocks(page, {
      providers: [createClaudeProvider(0), createCodexProvider(0)],
      connectionChecks: {
        "prov-codex": { outcome: "failed", reason: "auth_failed" },
      },
    });

    await page.goto("/settings/setup");
    await expect(page.getByTestId("screen-s2")).toBeVisible();

    // 初期選択なし：各行に有効化ボタンがあり、完了帯はまだ出ない
    await expect(page.getByTestId("setup-complete-banner")).toHaveCount(0);
    await expect(page.getByTestId("setup-enable-button-prov-claude")).toBeVisible();
    await expect(page.getByTestId("setup-enable-button-prov-codex")).toBeVisible();

    // 接続確認せずに 1 件目を有効化 → 完了帯＋メイン会話へ進む＋任意リンク表示
    await page.getByTestId("setup-enable-button-prov-claude").click();
    const completeBanner = page.getByTestId("setup-complete-banner");
    await expect(completeBanner).toBeVisible();
    await expect(completeBanner.getByRole("link", { name: "メイン会話へ進む" })).toHaveAttribute(
      "href",
      "/",
    );
    await expect(
      completeBanner.getByRole("link", { name: "最初のメンバーを作成する" }),
    ).toHaveAttribute("href", "/settings/members");
    await expect(
      completeBanner.getByRole("link", { name: "さらに接続を設定・確認する" }),
    ).toHaveAttribute("href", "/settings");

    // 有効状態と接続確認状態は別表示（有効化しても接続確認は未確認のまま）
    const claudeRow = page.getByTestId("setup-provider-row-prov-claude");
    await expect(claudeRow).toContainText("有効");
    await expect(page.getByTestId("setup-connection-check-prov-claude")).toContainText(
      "接続確認：未確認",
    );

    // 2 件目：接続確認が失敗しても有効化できる
    await page.getByTestId("setup-check-button-prov-codex").click();
    const codexCheck = page.getByTestId("setup-connection-check-prov-codex");
    await expect(codexCheck).toContainText("確認失敗");
    await expect(codexCheck).toContainText("接続先の認証に失敗しました");

    await page.getByTestId("setup-enable-button-prov-codex").click();
    await expect(page.getByTestId("setup-enabled-label-prov-codex")).toBeVisible();
    await expect(codexCheck).toContainText("接続先の認証に失敗しました");
  });

  test("M-04 (S2): distinguishes 0 providers (unseeded notice) from fetch failure", async ({
    page,
  }) => {
    const mocks = await installSettingsMocks(page, {
      providersMode: "ok",
      providers: [],
    });

    await page.goto("/settings/setup");
    await expect(page.getByTestId("setup-empty-providers")).toBeVisible();
    await expect(page.getByTestId("setup-empty-providers")).toContainText(
      "利用できる接続がまだ反映されていません",
    );
    await expect(page.getByTestId("setup-initial-error")).toHaveCount(0);

    // 取得失敗時はエラー表示（0 件案内と取り違えない）
    mocks.setProvidersMode("fail");
    await page.goto("/settings/setup");
    await expect(page.getByTestId("setup-initial-error")).toBeVisible();
    await expect(page.getByTestId("setup-initial-error")).toContainText(
      "接続の一覧を取得できませんでした",
    );
    await expect(page.getByTestId("setup-empty-providers")).toHaveCount(0);

    // 再取得で正常復帰
    mocks.setProvidersMode("ok");
    mocks.setProviders([createClaudeProvider(0)]);
    await page.getByTestId("setup-initial-error").getByRole("button", { name: "再取得" }).click();
    await expect(page.getByTestId("setup-provider-row-prov-claude")).toBeVisible();
  });

  test("M-04 (S3): supports enable/re-enable, separate connection checks, read-only capabilities/models, Muse mode, and responsive model layout", async ({
    page,
  }) => {
    await installSettingsMocks(page, {
      providers: [createClaudeProvider(1), createCodexProvider(0), createMuseProvider(1)],
      connectionChecks: {
        "prov-claude": { outcome: "ok" },
        "prov-codex": { outcome: "failed", reason: "runner_unreachable" },
      },
    });

    await page.goto("/settings");
    await expect(page.getByTestId("screen-s3")).toBeVisible();

    // ジョブ実行状況（取得時点）の独立表示（I-3）：運用状態・接続確認とは別行で、
    // 実行あり・待機のみ・両方ゼロを区別できる
    await expect(page.getByTestId("provider-jobs-prov-codex")).toContainText(
      "ジョブ実行状況（取得時点）：実行中 2 件／待機中 3 件",
    );
    await expect(page.getByTestId("provider-jobs-prov-claude")).toContainText(
      "ジョブ実行状況（取得時点）：実行中 0 件／待機中 0 件",
    );

    // 接続確認の分離表示（成功＋時刻／失敗＋理由）と確認失敗からの有効化
    await page.getByTestId("provider-check-button-prov-claude").click();
    const claudeCheck = page.getByTestId("provider-connection-check-prov-claude");
    await expect(claudeCheck).toContainText("接続確認：接続確認済み");
    await expect(claudeCheck.locator("time")).toHaveCount(1);

    await page.getByTestId("provider-check-button-prov-codex").click();
    const codexCheck = page.getByTestId("provider-connection-check-prov-codex");
    await expect(codexCheck).toContainText("確認失敗");
    await expect(codexCheck).toContainText("実行環境に接続できませんでした");
    await expect(codexCheck.locator("time")).toHaveCount(1);

    // 確認失敗でも無効な接続を有効化できる
    await page.getByTestId("provider-enable-button-prov-codex").click();
    await expect(page.getByTestId("provider-disable-link-prov-codex")).toBeVisible();
    await expect(codexCheck).toContainText("実行環境に接続できませんでした");

    // 読み取り専用の詳細：能力 8 フラグ・モデル一覧・許容 effort・履歴上限・入力要素なし
    const claudeDetails = page.getByTestId("provider-details-prov-claude");
    await expect(claudeDetails).toBeVisible();
    await expect(claudeDetails.locator("input, select, textarea")).toHaveCount(0);
    for (const label of [
      "モデル選択",
      "推論レベル選択",
      "カスタムプロンプト",
      "使用量報告",
      "サーバー側継続セッション",
      "ファイル投入",
      "逐次応答配信",
      "観測専用モデル",
    ]) {
      await expect(claudeDetails).toContainText(label);
    }
    await expect(page.getByTestId("provider-history-limit-prov-claude")).toContainText(
      "120,000 UTF-8 バイト",
    );

    const claudeModels = page.getByTestId("provider-models-prov-claude");
    await expect(claudeModels).toBeVisible();
    await expect(claudeModels).toContainText("Claude Sonnet 4");
    await expect(claudeModels).toContainText("low / medium / high");
    await expect(claudeModels).toContainText("Claude 3.5 Haiku");
    await expect(claudeModels).toContainText("無効（定義から除外）");
    await expect(claudeModels).toContainText("候補は未定義");

    // ビューポートごとのモデル一覧レイアウト確認
    if (variant === "android") {
      await expect(claudeModels.locator("table")).toBeHidden();
      await expect(claudeModels.locator("ul")).toBeVisible();
      await expect(claudeModels.locator("ul > li")).toHaveCount(2);
      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasHorizontalOverflow).toBe(false);
    } else {
      await expect(claudeModels.locator("table")).toBeVisible();
      await expect(claudeModels.locator("ul")).toBeHidden();
    }

    // Muse 型（observed_model_only=1）：非対応表示になり、モデル一覧は出ない
    const museDetails = page.getByTestId("provider-details-prov-muse");
    await expect(museDetails).toBeVisible();
    await expect(page.getByTestId("provider-observed-only-note-prov-muse")).toContainText(
      "モデル一覧・推論レベル・カスタムプロンプト：この接続は非対応",
    );
    await expect(page.getByTestId("provider-models-prov-muse")).toHaveCount(0);
  });

  test("M-04 (S3 -> S4): navigates to S4 disable contract route with providerId/returnTo and returns to S3", async ({
    page,
  }) => {
    await installSettingsMocks(page, {
      providers: [createClaudeProvider(1)],
    });

    await page.route("**/api/v1/providers/prov-claude/protection-jobs", (route) =>
      route.fulfill({ json: { counts: { queued: 0, working: 0 }, jobs: [] } }),
    );
    await page.goto("/settings");
    await page.getByTestId("provider-disable-link-prov-claude").click();

    await expect(page).toHaveURL(/\/settings\/providers\/prov-claude\/disable\?returnTo=/);
    await expect(page.getByTestId("screen-s4")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Claude Codeを無効にする" })).toBeVisible();
    const back = page.getByRole("link", { name: "接続設定に戻る" });
    await expect(back).toHaveAttribute("href", "/settings");
    await back.click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByTestId("screen-s3")).toBeVisible();
  });

  test("M-04 (Logout): confirms logout with 0 pending and with pending warning, then navigates to /login", async ({
    page,
  }) => {
    const mocks = await installSettingsMocks(page, {
      providers: [createClaudeProvider(1)],
    });

    // 未達 0 件のとき：未達警告なしでログアウト → /login 遷移
    await page.goto("/settings");
    await expect(page.getByTestId("screen-s3")).toBeVisible();
    await page.getByTestId("logout-trigger-button").click();

    const dialog = page.getByTestId("logout-confirm-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("logout-pending-warning")).toHaveCount(0);

    await dialog.getByTestId("logout-confirm-button").click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("screen-s1")).toBeVisible();
    expect(mocks.getSignOutCallCount()).toBe(1);

    // 未達 2 件があるとき：件数と警告文が出て、確定で /login 遷移
    await page.goto("/settings");
    await expect(page.getByTestId("screen-s3")).toBeVisible();
    await seedPendingOutboxEntries(page, 2);
    await page.reload();
    await expect(page.getByTestId("screen-s3")).toBeVisible();

    await page.getByTestId("logout-trigger-button").click();
    const dialogWithPending = page.getByTestId("logout-confirm-dialog");
    await expect(dialogWithPending).toBeVisible();
    await expect(dialogWithPending.getByTestId("logout-pending-warning")).toHaveText(
      "未達のメッセージが 2 件あります。ログアウトすると未達メッセージの再送が停止します",
    );

    await dialogWithPending.getByTestId("logout-confirm-button").click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByTestId("screen-s1")).toBeVisible();
    expect(mocks.getSignOutCallCount()).toBe(2);
  });
}

test.describe("T-21 Settings UI (PC viewport)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  defineSettingsSuite("pc");
});

test.describe("T-21 Settings UI (Android 360x740 viewport)", () => {
  test.use({ viewport: { width: 360, height: 740 } });
  defineSettingsSuite("android");
});
