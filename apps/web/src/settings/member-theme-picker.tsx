import { useEffect, useId, useState } from "react";
import {
  type MemberThemeColor,
  memberThemeColor,
  memberThemePalette,
} from "../components/member/member-theme-color";

const names: Record<MemberThemeColor, string> = {
  blue: "ブルー",
  green: "グリーン",
  purple: "パープル",
  amber: "アンバー",
  rose: "ローズ",
};

// 自由色は #rrggbb のみを扱う。パレット名（blue など）は一致しない。
const defaultCustom = "#1967d2";
function freeColor(value: string | null): string | null {
  return value !== null && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

export function MemberThemePicker({
  memberId,
  value,
  onChange,
}: {
  memberId?: string;
  value: string | null;
  onChange: (value: string | null) => void;
}) {
  const group = useId();
  const custom = freeColor(value);
  const [draft, setDraft] = useState(custom ?? defaultCustom);
  useEffect(() => {
    if (custom !== null) setDraft(custom);
  }, [custom]);
  return (
    <fieldset className="s5-colors">
      <legend>テーマカラー</legend>
      <div>
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-1">
          <input
            type="radio"
            name={group}
            checked={value === null}
            onChange={() => onChange(null)}
          />
          自動{memberId ? `（${names[memberThemeColor(memberId)]}）` : "（作成後に決定）"}
        </label>
        {memberThemePalette.map((color) => (
          <label key={color} className="s5-pick">
            <input
              type="radio"
              name={group}
              aria-label={names[color]}
              checked={value === color}
              onChange={() => onChange(color)}
            />
            <span
              aria-hidden="true"
              className="s5-chip"
              style={{ backgroundColor: `var(--color-member-${color})` }}
            >
              {value === color ? "✓" : ""}
            </span>
          </label>
        ))}
        <label className="s5-custom">
          <input
            type="color"
            aria-label="自由色を選ぶ"
            value={draft}
            onChange={(e) => {
              const next = freeColor(e.currentTarget.value);
              if (next === null) return;
              setDraft(next);
              onChange(next);
            }}
          />
          <span
            aria-hidden="true"
            className={custom === null ? "s5-chip s5-rainbow" : "s5-chip"}
            style={custom === null ? undefined : { backgroundColor: custom }}
          >
            {custom === null ? "" : "✓"}
          </span>
        </label>
      </div>
    </fieldset>
  );
}
