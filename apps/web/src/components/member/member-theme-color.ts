const palette = ["blue", "green", "purple", "amber", "rose"] as const;
export type MemberThemeColor = (typeof palette)[number];
export function memberThemeColor(id: string, configured?: unknown): MemberThemeColor {
  if (palette.some((color) => color === configured)) return configured as MemberThemeColor;
  let remainder = 0;
  for (const byte of new TextEncoder().encode(id)) remainder = (remainder + byte) % 5;
  return palette[remainder] ?? "blue";
}
