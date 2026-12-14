import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import type { MouseEvent } from "react";
import { Button } from "../components/ui/button";
import { sanitizeRelativeRedirect } from "../lib/redirect";

/**
 * S4 接続無効化の確認画面の入口プレースホルダ（T-21 設計判断 6。本体は T-26 で実装）。
 * 対象接続 ID と検証済み returnTo（既定 /settings）を表示し、戻り先へ戻るリンクを持つ。
 */
export function DisableProviderPlaceholderScreen() {
  const { providerId } = useParams({ strict: false }) as { providerId?: string };
  const search = useSearch({ strict: false }) as { returnTo?: unknown };
  const returnTo = sanitizeRelativeRedirect(search.returnTo) ?? "/settings";
  const navigate = useNavigate();

  const handleBackClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    void navigate({ href: returnTo });
  };

  return (
    <section
      data-testid="placeholder-s4"
      className="mx-auto w-full max-w-[var(--settings-content-max-width)] rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-foreground"
    >
      <h1 className="text-lg font-semibold text-foreground">接続の無効化確認（S4）</h1>
      <dl className="mt-3 space-y-1 text-sm">
        <div className="flex flex-wrap gap-2">
          <dt className="text-muted-foreground">対象接続 ID：</dt>
          <dd className="font-mono text-foreground" data-testid="s4-provider-id">
            {providerId ?? ""}
          </dd>
        </div>
        <div className="flex flex-wrap gap-2">
          <dt className="text-muted-foreground">戻り先：</dt>
          <dd className="font-mono text-foreground" data-testid="s4-return-to">
            {returnTo}
          </dd>
        </div>
      </dl>
      <p className="mt-3 text-sm text-muted-foreground">
        対象ジョブ集計および無効化確定処理の本実装は T-26 で実装予定です。
      </p>
      <div className="mt-4">
        <Button
          variant="outline"
          size="sm"
          className="min-h-[var(--size-touch-target-min)]"
          asChild
        >
          <a href={returnTo} onClick={handleBackClick}>
            戻る
          </a>
        </Button>
      </div>
    </section>
  );
}
