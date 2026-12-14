import { Link } from "@tanstack/react-router";
import { StatusBanner } from "../components/anomaly";
import { StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { buildProviderCapabilitySummary } from "./format";
import {
  ProviderConnectionCheckStatus,
  ProviderEnableFeedback,
  ProviderOperationalBadge,
} from "./provider-parts";
import { SettingsShell } from "./settings-shell";
import { useProviders } from "./use-providers";

/**
 * S2 初回セットアップ画面（設定 §3・T-21 設計判断 1・5・7・10・11）。
 */
export function SetupScreen() {
  const {
    loadState,
    providers,
    lastFetchedAt,
    isRefreshing,
    refreshError,
    connectionChecks,
    enableFeedback,
    refetch,
    runConnectionCheck,
    enableProvider,
    refreshAfterUnknown,
  } = useProviders();

  const hasEnabledProvider = providers.some((provider) => provider.is_enabled === 1);

  return (
    <SettingsShell testId="screen-s2">
      <section aria-labelledby="setup-heading" className="space-y-5">
        <div>
          <h1 id="setup-heading" className="text-lg font-semibold text-foreground">
            AI 接続先のセットアップ
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            利用する AI
            接続先を選んで有効にしてください。有効にして保存すると通常画面へ進めます（接続確認は任意です）
          </p>
        </div>

        {loadState === "loading" ? (
          <div
            role="status"
            data-testid="setup-loading"
            className="rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-sm text-muted-foreground"
          >
            セットアップ情報を取得中
          </div>
        ) : null}

        {loadState === "initial_error" ? (
          <StatusBanner
            role="alert"
            data-testid="setup-initial-error"
            title="接続の一覧を取得できませんでした"
            titleTone="failed"
            className="rounded-[var(--radius-md)]"
            actions={
              <Button
                variant="outline"
                size="sm"
                className="min-h-[var(--size-touch-target-min)]"
                onClick={() => void refetch()}
              >
                再取得
              </Button>
            }
          />
        ) : null}

        {loadState === "loaded" ? (
          <>
            {refreshError ? (
              <StatusBanner
                role="alert"
                data-testid="setup-refresh-error"
                titleTone="failed"
                title={
                  <>
                    最新の情報を取得できません。
                    {lastFetchedAt ? (
                      <>
                        最終取得 <StandardDateTime value={lastFetchedAt} />
                      </>
                    ) : null}
                  </>
                }
                className="rounded-[var(--radius-md)]"
                actions={
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-[var(--size-touch-target-min)]"
                    disabled={isRefreshing}
                    onClick={() => void refetch()}
                  >
                    {isRefreshing ? "取得中…" : "再取得"}
                  </Button>
                }
              />
            ) : null}

            {hasEnabledProvider ? (
              <div
                role="status"
                data-testid="setup-complete-banner"
                className="space-y-3 rounded-[var(--radius-lg)] border px-[var(--banner-padding-inline)] py-4"
                style={{
                  backgroundColor: "var(--color-state-complete-background)",
                  color: "var(--color-state-complete-foreground)",
                  borderColor:
                    "color-mix(in srgb, var(--color-state-complete-foreground) 25%, transparent)",
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {/* 完了は「有効な接続がある」という状態で示す（I-1）。
                      初回から有効な場合や他の操作で有効化された場合に、
                      自分の保存成功と誤認させない */}
                  <p className="text-sm font-medium">
                    有効な接続があります。セットアップは完了です
                  </p>
                  <Button
                    variant="default"
                    size="sm"
                    className="min-h-[var(--size-touch-target-min)]"
                    asChild
                  >
                    <Link to="/">メイン会話へ進む</Link>
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-current/15 pt-3 text-sm">
                  <Link
                    to="/settings/members"
                    className="font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    最初のメンバーを作成する
                  </Link>
                  <Link
                    to="/settings"
                    className="font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    さらに接続を設定・確認する
                  </Link>
                </div>
              </div>
            ) : null}

            {providers.length === 0 ? (
              <div
                data-testid="setup-empty-providers"
                className="space-y-3 rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-sm text-foreground"
              >
                <p>
                  利用できる接続がまだ反映されていません。接続定義の追加・反映が必要です。リポジトリの接続定義を
                  D1 へ反映した後、再読み込みしてください
                </p>
                <div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-[var(--size-touch-target-min)]"
                    disabled={isRefreshing}
                    onClick={() => void refetch()}
                  >
                    {isRefreshing ? "再読み込み中…" : "一覧を再読み込み"}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <ul
                  data-testid="setup-provider-list"
                  className="divide-y divide-border rounded-[var(--radius-lg)] border border-border bg-surface"
                >
                  {providers.map((provider) => {
                    const checkState = connectionChecks[provider.id] ?? { status: "unchecked" };
                    const feedback = enableFeedback[provider.id] ?? { status: "idle" };
                    const summary = buildProviderCapabilitySummary(provider);
                    const isChecking = checkState.status === "checking";
                    const isSubmitting = feedback.status === "submitting";

                    return (
                      <li
                        key={provider.id}
                        data-testid={`setup-provider-row-${provider.id}`}
                        className="px-[var(--settings-row-padding-inline)] py-[var(--settings-row-padding-block)]"
                      >
                        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-base font-medium text-foreground">
                                {provider.display_name}
                              </span>
                              <span className="font-mono text-xs text-muted-foreground">
                                {provider.provider_key}
                              </span>
                              <ProviderOperationalBadge isEnabled={provider.is_enabled} />
                            </div>

                            <ProviderConnectionCheckStatus
                              state={checkState}
                              testId={`setup-connection-check-${provider.id}`}
                            />

                            <div className="space-y-1 text-xs text-muted-foreground">
                              {summary.observedModelOnlyNote ? (
                                <p className="font-medium text-foreground">
                                  {summary.observedModelOnlyNote}
                                </p>
                              ) : null}
                              <p>
                                {summary.items
                                  .map(
                                    (item) =>
                                      `${item.label}：${item.supported ? "対応" : "非対応"}`,
                                  )
                                  .join(" ／ ")}
                              </p>
                              <p>有効モデル数：{summary.enabledModelCount} 件</p>
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-2">
                            {provider.is_enabled === 0 ? (
                              <Button
                                variant="default"
                                size="sm"
                                className="min-h-[var(--size-touch-target-min)]"
                                disabled={isSubmitting}
                                data-testid={`setup-enable-button-${provider.id}`}
                                onClick={() => void enableProvider(provider)}
                              >
                                {isSubmitting ? "保存中…" : "この接続を有効にして保存"}
                              </Button>
                            ) : (
                              <span
                                data-testid={`setup-enabled-label-${provider.id}`}
                                className="inline-flex min-h-[var(--size-touch-target-min)] items-center rounded-[var(--radius-md)] border border-border bg-background px-3 text-sm font-medium text-muted-foreground"
                              >
                                有効化済み
                              </span>
                            )}

                            <Button
                              variant="outline"
                              size="sm"
                              className="min-h-[var(--size-touch-target-min)]"
                              disabled={isChecking}
                              data-testid={`setup-check-button-${provider.id}`}
                              onClick={() => void runConnectionCheck(provider.id)}
                            >
                              {isChecking ? "確認中…" : "接続を確認する"}
                            </Button>
                          </div>
                        </div>

                        <ProviderEnableFeedback
                          feedback={feedback}
                          refreshing={isRefreshing}
                          onRefresh={() => void refreshAfterUnknown(provider.id)}
                        />
                      </li>
                    );
                  })}
                </ul>

                <p className="text-xs text-muted-foreground">
                  接続確認は任意です。実行環境の準備前や一時的な通信障害があっても、接続を有効にしてセットアップを完了できます
                </p>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border bg-surface px-4 py-3 text-xs text-muted-foreground">
                  <p className="min-w-0 flex-1">
                    希望する接続が表示されない場合は、接続定義の追加・反映後に再読み込みしてください。別の反映済み接続を選んで先に進めることもできます。
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="min-h-[var(--size-touch-target-min)] shrink-0"
                    disabled={isRefreshing}
                    onClick={() => void refetch()}
                  >
                    {isRefreshing ? "再読み込み中…" : "一覧を再読み込み"}
                  </Button>
                </div>
              </>
            )}
          </>
        ) : null}
      </section>
    </SettingsShell>
  );
}
