import { cn } from "../../lib/utils";
import {
  findMemberIconPreset,
  GenericMemberSymbolSvg,
  MEMBER_ICON_PRESETS,
  type MemberIconPreset,
} from "./member-icon-presets";
import {
  isHexThemeColor,
  isMemberThemeColor,
  type MemberThemeColor,
  memberThemeColor,
  memberThemePaintFor,
} from "./member-theme-color";

export type MemberIconSize = "sm" | "md";

const SIZE_CONFIG: Readonly<
  Record<
    MemberIconSize,
    {
      readonly outerSizeVar: string;
      readonly svgSizePx: number;
      readonly initialTextClass: string;
    }
  >
> = {
  sm: {
    outerSizeVar: "var(--member-icon-size-sm)",
    svgSizePx: 15,
    initialTextClass: "text-xs",
  },
  md: {
    outerSizeVar: "var(--member-icon-size-md)",
    svgSizePx: 18,
    initialTextClass: "text-sm",
  },
};

export interface MemberIconProps {
  readonly iconPresetId: string | null;
  readonly name: string | null;
  readonly size: MemberIconSize;
  readonly memberId?: string | null;
  readonly themeColor?: MemberThemeColor | (string & {}) | null;
  /** Conversation row wrapper sets regular vs thread dimensions. */
  readonly fillContainer?: boolean;
  /** カタログ差し替え用（既定は MEMBER_ICON_PRESETS） */
  readonly presets?: ReadonlyArray<MemberIconPreset>;
  readonly className?: string;
}

function getFirstCharacter(name: string | null): string | null {
  if (!name) {
    return null;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const chars = Array.from(trimmed);
  return chars[0] ?? null;
}

/**
 * S7 メンバーアイコン共通部品（settings-design.md §8.3）。
 * 表示用アイコンとして `aria-hidden="true"` を付与する。
 */
export function MemberIcon({
  iconPresetId,
  name,
  size,
  memberId,
  themeColor,
  fillContainer = false,
  presets = MEMBER_ICON_PRESETS,
  className,
}: MemberIconProps) {
  const config = SIZE_CONFIG[size];
  const preset = findMemberIconPreset(iconPresetId, presets);
  const initial = preset ? null : getFirstCharacter(name);

  // Keep the legacy paint for ID-less callers (including the existing
  // package/pickers), but do not mislabel the empty-ID fallback as a known seat.
  const isHex = isHexThemeColor(themeColor);
  const hasColorSource = Boolean(memberId) || isMemberThemeColor(themeColor) || isHex;
  const color = memberThemeColor(memberId ?? "", themeColor);
  const kind = preset ? "preset" : initial ? "initial" : "generic";

  return (
    <span
      aria-hidden="true"
      data-icon-kind={kind}
      data-member-theme={isHex ? themeColor : hasColorSource ? color : "unknown"}
      data-icon-preset={preset?.id}
      data-size={size}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[var(--radius-full)] font-medium select-none",
        className,
      )}
      style={{
        width: fillContainer ? "100%" : config.outerSizeVar,
        height: fillContainer ? "100%" : config.outerSizeVar,
        ...memberThemePaintFor(themeColor, memberId ?? ""),
      }}
    >
      {preset ? (
        preset.renderSvg({
          width: config.svgSizePx,
          height: config.svgSizePx,
          "aria-hidden": true,
        })
      ) : initial ? (
        <span className={cn("leading-none", config.initialTextClass)}>{initial}</span>
      ) : (
        <GenericMemberSymbolSvg width={config.svgSizePx} height={config.svgSizePx} aria-hidden />
      )}
    </span>
  );
}
