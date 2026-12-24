import { MemberIcon } from "../components/member/member-icon";
import {
  DEFAULT_MEMBER_ICON_ARIA_LABEL,
  MEMBER_ICON_PRESETS,
} from "../components/member/member-icon-presets";
import type { MemberThemeColor } from "../components/member/member-theme-color";

const choices = [{ id: null, ariaLabel: DEFAULT_MEMBER_ICON_ARIA_LABEL }, ...MEMBER_ICON_PRESETS];
export function nextIcon(index: number, key: string) {
  const delta =
    key === "ArrowRight" || key === "ArrowDown"
      ? 1
      : key === "ArrowLeft" || key === "ArrowUp"
        ? -1
        : 0;
  return (index + delta + choices.length) % choices.length;
}
export function MemberIconPicker({
  name,
  memberId,
  themeColor,
  value,
  onChange,
}: {
  name: string;
  memberId?: string;
  themeColor?: MemberThemeColor | null;
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const icon = (
    <MemberIcon
      memberId={memberId}
      themeColor={themeColor}
      iconPresetId={name.trim() ? value : null}
      name={name}
      size="sm"
    />
  );
  return (
    <fieldset className="space-y-3">
      <legend>アイコン</legend>
      <div
        className="grid grid-cols-[repeat(auto-fit,minmax(48px,1fr))] gap-2"
        role="radiogroup"
        aria-label="アイコン"
      >
        {choices.map((p, i) => (
          // biome-ignore lint/a11y/useSemanticElements: アイコンの実寸プレビューを含むボタンでラジオグループ（roving tabindex＋矢印キー）を構成する意図的な ARIA パターンのため
          <button
            key={p.id ?? "default"}
            aria-checked={value === p.id}
            type="button"
            role="radio"
            aria-label={p.ariaLabel}
            tabIndex={value === p.id ? 0 : -1}
            className={
              "flex min-h-11 min-w-11 items-center justify-center rounded-md border border-border " +
              (value === p.id ? "outline-2 outline-[var(--color-accent)]" : "")
            }
            onClick={() => onChange(p.id)}
            onKeyDown={(e) => {
              const next = nextIcon(i, e.key);
              if (next === i) return;
              e.preventDefault();
              onChange(choices[next]?.id ?? null);
              e.currentTarget.parentElement
                ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                [next]?.focus();
            }}
          >
            <MemberIcon
              memberId={memberId}
              themeColor={themeColor}
              iconPresetId={p.id}
              name={name}
              size="md"
            />
          </button>
        ))}
      </div>
      <div className="space-y-1 text-sm">
        <p className="flex flex-wrap items-center gap-2">
          会話での見え方 {icon} {name} <span className="text-muted-foreground">14:32</span>
        </p>
        <p className="flex flex-wrap items-center gap-2">
          ボード列見出し {icon} {name} Lv 1
        </p>
      </div>
    </fieldset>
  );
}
