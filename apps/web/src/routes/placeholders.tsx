import type { ReactNode } from "react";

interface PlaceholderCardProps {
  readonly screenId: string;
  readonly title: string;
  readonly detail?: string;
  readonly children?: ReactNode;
}

function PlaceholderCard({ screenId, title, detail, children }: PlaceholderCardProps) {
  return (
    <section
      data-testid={`placeholder-${screenId}`}
      className="mx-auto max-w-[var(--container-conversation)] rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-foreground"
    >
      <h2 className="text-lg font-semibold text-foreground">{title}</h2>
      {detail ? <p className="mt-1 text-sm text-foreground">{detail}</p> : null}
      <p className="mt-2 text-sm text-muted-foreground">後続タスクで実装予定です。</p>
      {children}
    </section>
  );
}

export function TasksPlaceholder() {
  return <PlaceholderCard screenId="s15" title="タスク（S15）" />;
}
