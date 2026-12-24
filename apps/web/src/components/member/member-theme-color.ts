export const memberThemePalette = ["blue", "green", "purple", "amber", "rose"] as const;
export type MemberThemeColor = (typeof memberThemePalette)[number];
export function isMemberThemeColor(value: unknown): value is MemberThemeColor {
  return memberThemePalette.some((color) => color === value);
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
