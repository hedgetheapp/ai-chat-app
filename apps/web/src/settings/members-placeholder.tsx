import { SettingsShell } from "./settings-shell";

/**
 * S5 メンバー名鑑のプレースホルダ（T-21 設計判断 1。本体は T-26 で実装）。
 */
export function MembersPlaceholderScreen() {
  return (
    <SettingsShell testId="screen-s5-placeholder">
      <section
        data-testid="placeholder-s5"
        className="rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-foreground"
      >
        <h1 className="text-lg font-semibold text-foreground">メンバー名鑑（S5）</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          メンバー名鑑の一覧・作成・編集機能は T-26 で実装予定です。
        </p>
      </section>
    </SettingsShell>
  );
}
