import { useId, useState } from "react";
import { memberThemeColor } from "../components/member/member-theme-color";
import type { PublicStepsForm } from "../lib/outbox";

export interface ThoughtStepsProps {
  readonly steps: PublicStepsForm;
  readonly memberId: string | null;
  readonly memberName: string;
  /** 中断された発言（部分本文）に付ける区別表示。 */
  readonly interrupted?: boolean;
}

/**
 * 完了後の「思考 ›」バッジと展開パネル（パッケージ形）。
 * 開閉状態は行ごとに保持し、再同期で勝手に閉じない。
 */
export function ThoughtSteps({
  steps,
  memberId,
  memberName,
  interrupted = false,
}: ThoughtStepsProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (steps.items.length === 0) return null;
  const color = memberThemeColor(memberId ?? "");
  return (
    <div className="cv-thought" data-color={color}>
      <button
        type="button"
        className="cv-thought-badge"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${memberName}の思考ステップ（公開された作業要約）を${open ? "閉じる" : "表示"}`}
        onClick={() => setOpen((value) => !value)}
      >
        思考
        <span className="cv-thought-chevron" aria-hidden="true">
          ›
        </span>
      </button>
      {open ? (
        <div
          className="cv-thought-panel"
          id={panelId}
          role="region"
          aria-label={`${memberName}の公開された作業要約`}
        >
          <ol>
            {steps.items.map((item, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 保存順が固定の不変リストで並べ替えも削除もない
              <li key={index}>{item.text}</li>
            ))}
          </ol>
          {interrupted ? <p className="cv-thought-note">中断まで</p> : null}
          {steps.truncated ? <p className="cv-thought-note">一部省略されています</p> : null}
        </div>
      ) : null}
    </div>
  );
}
