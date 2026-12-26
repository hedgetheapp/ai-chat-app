export const memberThemePalette = ["blue", "green", "purple", "amber", "rose"] as const;
export type MemberThemeColor = (typeof memberThemePalette)[number];
export function isMemberThemeColor(value: unknown): value is MemberThemeColor {
  return memberThemePalette.some((color) => color === value);
}
// 自由色は #rrggbb のみ許可し、任意の CSS 文字列を style へ流し込まない。
export function isHexThemeColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}
// DESIGN §1 / index.css owns the hex values. Only whitelisted keys reach CSS.
export function memberThemePaint(color: MemberThemeColor) {
  return {
    color: `var(--color-member-${color})`,
    backgroundColor: `var(--color-member-${color}-soft)`,
  } as const;
}
export function memberThemeColor(id: string, configured?: unknown): MemberThemeColor {
  if (isMemberThemeColor(configured)) return configured;
  let remainder = 0;
  for (const byte of new TextEncoder().encode(id)) remainder = (remainder + byte) % 5;
  return memberThemePalette[remainder] ?? "blue";
}
// 自由色はアクセントに hex をそのまま使い、淡色バブルは白との color-mix で導出する。
// それ以外は従来どおりパレットの割り当てに従う。
export function memberThemePaintFor(configured: unknown, memberId: string) {
  if (isHexThemeColor(configured))
    return {
      color: configured,
      backgroundColor: `color-mix(in srgb, ${configured} 7%, white)`,
    };
  return memberThemePaint(memberThemeColor(memberId, configured));
}
