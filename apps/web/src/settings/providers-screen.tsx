import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { StatusBanner } from "../components/anomaly";
import { StandardDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import {
  CAPABILITY_FLAG_ENTRIES,
  formatAllowedEfforts,
  formatHistoryReconstructionLimit,
} from "./format";
import {
  ProviderConnectionCheckStatus,
  ProviderEnableFeedback,
  ProviderOperationalBadge,
} from "./provider-parts";
import { SettingsShell } from "./settings-shell";
import type { ProviderItem } from "./types";
import { useProviders } from "./use-providers";

interface ProviderDetailPanelProps {
  readonly provider: ProviderItem;
}

function ProviderDetailPanel({ provider }: ProviderDetailPanelProps) {
  const historyLimitLabel = formatHistoryReconstructionLimit(provider.capabilities_meta_json);
  const isObservedOnly = provider.observed_model_only === 1;

  return (
    <div
      data-testid={`provider-details-${provider.id}`}
      className="mt-3 space-y-4 border-t border-border pt-3 text-sm"
    >
      <p className="text-xs text-muted-foreground">
        能力・モデル候補は接続定義（リポジトリ）管理のため、この画面からは変更できません
      </p>

      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
        <span className="text-muted-foreground">アダプタ識別子：</span>
        <span className="font-mono text-foreground">{provider.adapter_type}</span>
      </div>

      {/* 能力 8 フラグ */}
      <div>
        <h3 className="text-xs font-semibold text-muted-foreground">能力一覧（読み取り専用）</h3>
        <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
          {CAPABILITY_FLAG_ENTRIES.map((entry) => {
            const supported = provider[entry.key] === 1;
            return (
              <div
                key={entry.key}
                className="flex items-center justify-between gap-2 border-b border-border/60 pb-1"
              >
                <dt className="text-muted-foreground">{entry.label}</dt>
                <dd className={supported ? "font-medium text-foreground" : "text-muted-foreground"}>
                  {supported ? "対応" : "非対応"}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>

      {/* 履歴再構成の上限（参考） */}
      {historyLimitLabel ? (
        <div className="text-xs" data-testid={`provider-history-limit-${provider.id}`}>
          <span className="text-muted-foreground">履歴再構成の上限（参考）：</span>
          <span className="font-medium text-foreground tabular-nums">{historyLimitLabel}</span>
        </div>
      ) : null}

      {/* 使用量・観測専用モデルの扱い。使用量は観測専用かどうかと独立に、
          supports_usage_reporting のフラグだけで決める（N-1） */}
      {isObservedOnly ? (
        <div
          data-testid={`provider-observed-only-note-${provider.id}`}
          className="space-y-1 rounded-[var(--radius-md)] border border-border bg-background px-3 py-2 text-xs text-muted-foreground"
        >
          <p className="font-medium text-foreground">
            モデル一覧・推論レベル・カスタムプロンプト：この接続は非対応
          </p>
          <p>役割や前提を本文に含める場合は『プロンプト文脈の補助』として扱われます</p>
        </div>
      ) : null}

      {provider.supports_usage_reporting === 1 ? (
        <p className="text-xs text-muted-foreground">
          使用量は実行ごとに取得できた項目をジョブ詳細（S13）で表示します
        </p>
      ) : null}

      {!isObservedOnly && provider.supports_model_selection === 1 ? (
        <div data-testid={`provider-models-${provider.id}`}>
          <h3 className="text-xs font-semibold text-muted-foreground">
            モデル一覧と推論レベル候補（読み取り専用）
          </h3>
          {provider.models.length === 0 ? (
            <p className="mt-1.5 text-xs text-muted-foreground">登録されているモデルはありません</p>
          ) : (
            <>
              {/* PC：簡潔な表 */}
              <div className="mt-2 hidden overflow-x-auto md:block">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="py-1.5 pr-3 font-medium">モデル</th>
                      <th className="py-1.5 pr-3 font-medium">状態</th>
                      <th className="py-1.5 font-medium">許容推論レベル</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {provider.models.map((model) => {
                      const isDisabled = model.is_enabled === 0;
                      return (
                        <tr
                          key={model.model_slug}
                          className={isDisabled ? "text-muted-foreground" : "text-foreground"}
                        >
                          <td className="py-2 pr-3">
                            <div className="font-medium">{model.display_name}</div>
                            <div className="font-mono text-[11px] text-muted-foreground">
                              {model.model_slug}
                            </div>
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap">
                            {isDisabled ? "無効（定義から除外）" : "有効"}
                          </td>
                          <td className="py-2">{formatAllowedEfforts(provider, model)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Android：モデルごとの 2 行リスト */}
              <ul className="mt-2 divide-y divide-border/60 md:hidden">
                {provider.models.map((model) => {
                  const isDisabled = model.is_enabled === 0;
                  return (
                    <li
                      key={model.model_slug}
                      className={
                        isDisabled
                          ? "space-y-1 py-2 text-xs text-muted-foreground"
                          : "space-y-1 py-2 text-xs text-foreground"
                      }
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-medium">
                          {model.display_name}{" "}
                          <span className="font-mono text-[11px] font-normal text-muted-foreground">
                            ({model.model_slug})
                          </span>
                        </span>
                        <span className="shrink-0">
                          {isDisabled ? "無効（定義から除外）" : "有効"}
                        </span>
                      </div>
                      <div className="text-muted-foreground">
                        許容推論レベル：{formatAllowedEfforts(provider, model)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

/**
 * S3 接続設定画面（設定 §4・T-21 設計判断 1・5〜7・9〜11）。
 */
export function ProvidersScreen() {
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

  // 既定で展開。明示的に閉じた接続 ID のみ記録する。
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleDetails = (providerId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(providerId)) {
        next.delete(providerId);
      } else {
        next.add(providerId);
      }
      return next;
    });
  };

  const hasZeroEnabled =
    loadState === "loaded" && providers.every((provider) => provider.is_enabled === 0);

  return (
    <SettingsShell testId="screen-s3">
      <section aria-labelledby="providers-heading" className="space-y-4">
        {/* 上部バー */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h1 id="providers-heading" className="text-lg font-semibold text-foreground">
              接続設定
            </h1>
            {lastFetchedAt ? (
              <p data-testid="providers-last-fetched" className="text-xs text-muted-foreground">
                最終取得 <StandardDateTime value={lastFetchedAt} />
              </p>
            ) : null}
          </div>

          <Button
            variant="outline"
            size="sm"
            className="min-h-[var(--size-touch-target-min)]"
            disabled={loadState === "loading" || isRefreshing}
            data-testid="providers-reload-button"
            onClick={() => void refetch()}
          >
            {isRefreshing ? "再読み込み中…" : "一覧を再読み込み"}
          </Button>
        </div>

        {loadState === "loading" ? (
          <div
            role="status"
            data-testid="providers-loading"
            className="rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-sm text-muted-foreground"
          >
            接続設定を取得中
          </div>
        ) : null}

        {loadState === "initial_error" ? (
          <StatusBanner
            role="alert"
            data-testid="providers-initial-error"
            title="接続設定を取得できませんでした"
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
                data-testid="providers-refresh-error"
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

            {hasZeroEnabled ? (
              <StatusBanner
                role="status"
                data-testid="providers-zero-enabled-banner"
                className="rounded-[var(--radius-md)]"
              >
                <p>
                  有効な接続がありません。AI
                  への新規送信を行うには、いずれかの接続を有効にしてください
                </p>
              </StatusBanner>
            ) : null}

            {providers.length === 0 ? (
              <div
                data-testid="providers-empty"
                className="rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-sm text-muted-foreground"
              >
                利用できる接続がまだ反映されていません。接続定義の追加・反映後に再読み込みしてください。
              </div>
            ) : (
              <ul
                data-testid="providers-list"
                className="divide-y divide-border rounded-[var(--radius-lg)] border border-border bg-surface"
              >
                {providers.map((provider) => {
                  const checkState = connectionChecks[provider.id] ?? { status: "unchecked" };
                  const feedback = enableFeedback[provider.id] ?? { status: "idle" };
                  const isChecking = checkState.status === "checking";
                  const isSubmitting = feedback.status === "submitting";
                  const isExpanded = !collapsedIds.has(provider.id);

                  return (
                    <li
                      key={provider.id}
                      data-testid={`provider-row-${provider.id}`}
                      className="px-[var(--settings-row-padding-inline)] py-[var(--settings-row-padding-block)]"
                    >
                      {/* 概要行 */}
                      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-base font-medium text-foreground">
                              {provider.display_name}
                            </span>
                            <span className="font-mono text-xs text-muted-foreground">
                              {provider.provider_key}
                            </span>
                            <ProviderOperationalBadge isEnabled={provider.is_enabled} />
                          </div>

                          <p className="text-xs text-muted-foreground">
                            この接続を使用中のメンバー：{provider.member_count}名
                          </p>

                          {/* ジョブ実行状況は運用状態・接続確認とは別の表示にする（I-3）。
                              一覧取得時点の値であり、常時ポーリングはしない */}
                          <p
                            data-testid={`provider-jobs-${provider.id}`}
                            className="text-xs text-muted-foreground"
                          >
                            ジョブ実行状況（取得時点）：実行中 {provider.jobs.running} 件／待機中{" "}
                            {provider.jobs.queued} 件
                          </p>

                          <ProviderConnectionCheckStatus
                            state={checkState}
                            testId={`provider-connection-check-${provider.id}`}
                          />
                        </div>

                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-h-[var(--size-touch-target-min)]"
                            disabled={isChecking}
                            data-testid={`provider-check-button-${provider.id}`}
                            onClick={() => void runConnectionCheck(provider.id)}
                          >
                            {isChecking ? "確認中…" : "接続を確認する"}
                          </Button>

                          {provider.is_enabled === 0 ? (
                            <Button
                              variant="default"
                              size="sm"
                              className="min-h-[var(--size-touch-target-min)]"
                              disabled={isSubmitting}
                              data-testid={`provider-enable-button-${provider.id}`}
                              onClick={() => void enableProvider(provider)}
                            >
                              {isSubmitting ? "更新中…" : "有効にする"}
                            </Button>
                          ) : (
                            <Button
                              variant="outline"
                              size="sm"
                              className="min-h-[var(--size-touch-target-min)]"
                              data-testid={`provider-disable-link-${provider.id}`}
                              asChild
                            >
                              <Link
                                to="/settings/providers/$providerId/disable"
                                params={{ providerId: provider.id }}
                                search={{ returnTo: "/settings" }}
                              >
                                無効にする
                              </Link>
                            </Button>
                          )}
                        </div>
                      </div>

                      <ProviderEnableFeedback
                        feedback={feedback}
                        refreshing={isRefreshing}
                        onRefresh={() => void refreshAfterUnknown(provider.id)}
                      />

                      {/* 能力とモデルの詳細（読み取り専用）開閉 */}
                      <div className="mt-3">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          data-testid={`provider-details-toggle-${provider.id}`}
                          onClick={() => toggleDetails(provider.id)}
                          className="inline-flex min-h-[var(--size-touch-target-min)] items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                        >
                          <span>{isExpanded ? "▾" : "▸"} 能力とモデルの詳細（読み取り専用）</span>
                        </button>

                        {isExpanded ? <ProviderDetailPanel provider={provider} /> : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : null}
      </section>
    </SettingsShell>
  );
}
