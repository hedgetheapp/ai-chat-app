import { type ReactNode, useCallback, useId, useState } from "react";
import { memberThemeColor } from "../components/member/member-theme-color";
import type { PublicStepsForm } from "../lib/outbox";

export interface ThoughtStepsProps {
  readonly steps: PublicStepsForm | null;
  readonly memberId: string | null;
  readonly memberName: string;
  readonly interrupted?: boolean;
  /** 挿入位置は呼び出し元のヘッダーが決める。対象がない行では null を渡す。 */
  readonly renderHeader?: (badge: ReactNode) => ReactNode;
}

export function ThoughtSteps({
  steps,
  memberId,
  memberName,
  interrupted = false,
  renderHeader,
}: ThoughtStepsProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  // React のバージョンによる inert の JSX 表現差を避け、DOM コミット時に反映する。
  const setPanelRef = useCallback(
    (panel: HTMLElement | null): void => {
      if (panel) panel.toggleAttribute("inert", !open);
    },
    [open],
  );

  if (!steps || steps.items.length === 0) {
    return renderHeader ? <>{renderHeader(null)}</> : null;
  }

  const color = memberThemeColor(memberId ?? "");
  const badge = (
    <button
      type="button"
      className="cv-thought-badge"
      data-color={color}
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
  );

  return (
    <>
      {renderHeader ? renderHeader(badge) : badge}
      <section
        ref={setPanelRef}
        id={panelId}
        className="cv-thought"
        data-open={open ? "true" : "false"}
        data-color={color}
        aria-hidden={!open}
        aria-label={`${memberName}の公開された作業要約`}
      >
        <div className="cv-thought-clip">
          <div className="cv-thought-panel">
            <ol>
              {steps.items.map((item, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 保存順が固定の不変リストで並べ替えも削除もない
                <li key={index}>{item.text}</li>
              ))}
            </ol>
            {interrupted ? <p className="cv-thought-note">中断まで</p> : null}
            {steps.truncated ? <p className="cv-thought-note">一部省略されています</p> : null}
          </div>
        </div>
      </section>
    </>
  );
}
