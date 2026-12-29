import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

/** Controlled: data grouping, default expansion and sorting stay with the owner. */
export function SectionBand({
  id,
  title,
  count,
  summary,
  expanded,
  disabled,
  toggle,
  children,
}: {
  id: string;
  title: string;
  count: number;
  summary: string;
  expanded: boolean;
  disabled?: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <h2>
        <button
          type="button"
          className="t33-band"
          aria-expanded={expanded}
          aria-controls={id}
          disabled={disabled}
          onClick={toggle}
        >
          <ChevronRight aria-hidden="true" size={15} />
          <span>{title}</span>
          <span className="t33-band-summary">
            {count}件 · {summary}
          </span>
        </button>
      </h2>
      <div
        id={id}
        className="t33-collapse"
        data-expanded={expanded}
        inert={!expanded}
        aria-hidden={expanded ? undefined : true}
      >
        <div className="t33-collapse-inner">{children}</div>
      </div>
    </section>
  );
}
