import { useId } from "react";
import {
  type MemberThemeColor,
  memberThemeColor,
  memberThemePaint,
  memberThemePalette,
} from "../components/member/member-theme-color";

const names: Record<MemberThemeColor, string> = {
  blue: "ブルー",
  green: "グリーン",
  purple: "パープル",
  amber: "アンバー",
  rose: "ローズ",
};
export function MemberThemePicker({
  memberId,
  value,
  onChange,
}: {
  memberId?: string;
  value: MemberThemeColor | null;
  onChange: (value: MemberThemeColor | null) => void;
}) {
  const group = useId();
  return (
    <fieldset className="space-y-2">
      <legend>テーマカラー</legend>
      <div className="flex flex-wrap items-center gap-2">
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
          <label key={color} className="relative cursor-pointer">
            <input
              className="peer sr-only"
              type="radio"
              name={group}
              aria-label={names[color]}
              checked={value === color}
              onChange={() => onChange(color)}
            />
            <span
              aria-hidden="true"
              className="inline-flex h-[44px] w-[44px] items-center justify-center rounded-full border border-current peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-checked:border-2"
              style={memberThemePaint(color)}
            >
              {value === color ? "✓" : "●"}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
