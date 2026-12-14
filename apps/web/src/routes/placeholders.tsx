import { Link, useParams, useSearch } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Button } from "../components/ui/button";
import { useProjects } from "../frame";
import { DemoJobContent, DemoNoteContent, useWindows } from "../windows";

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

export function MainConversationPlaceholder() {
  const { open } = useWindows();

  return (
    <PlaceholderCard screenId="s8" title="メイン会話（S8）">
      {/* T-37 検証用の仮導線（実画面は T-24／T-27・T-28 で置き換える） */}
      <div
        data-testid="window-demo-triggers"
        className="mt-4 flex flex-wrap gap-2 border-t border-border pt-4"
      >
        <Button
          variant="outline"
          size="sm"
          data-testid="open-demo-job-1"
          onClick={(event) =>
            open({
              target: { kind: "job", id: "demo-1" },
              title: "ジョブ詳細（仮）#1",
              triggerElement: event.currentTarget,
              renderContent: (props) => (
                <DemoJobContent contentProps={props} jobLabel="ジョブ詳細（仮）#1" />
              ),
            })
          }
        >
          ジョブ詳細（仮）を開く
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="open-demo-job-2"
          onClick={(event) =>
            open({
              target: { kind: "job", id: "demo-2" },
              title: "ジョブ詳細（仮）#2",
              triggerElement: event.currentTarget,
              renderContent: (props) => (
                <DemoJobContent contentProps={props} jobLabel="ジョブ詳細（仮）#2" />
              ),
            })
          }
        >
          別のジョブ詳細（仮）を開く
        </Button>
        <Button
          variant="outline"
          size="sm"
          data-testid="open-demo-note-1"
          onClick={(event) =>
            open({
              target: { kind: "note", id: "demo-1" },
              title: "ノート（仮）",
              triggerElement: event.currentTarget,
              renderContent: (props) => <DemoNoteContent contentProps={props} />,
            })
          }
        >
          ノート（仮）を開く
        </Button>
      </div>
    </PlaceholderCard>
  );
}

export function ProjectConversationPlaceholder() {
  const { projectId } = useParams({ strict: false }) as { projectId?: string };
  const { projects } = useProjects();
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const label = project
    ? `${project.name}${project.status === "archived" ? "（閲覧専用）" : ""}`
    : (projectId ?? "");

  return (
    <PlaceholderCard
      screenId="s9"
      title="プロジェクト会話（S9）"
      detail={label ? `選択中のプロジェクト：${label}` : undefined}
    />
  );
}

export function TasksPlaceholder() {
  return <PlaceholderCard screenId="s15" title="タスク（S15）" />;
}

export function SettingsPlaceholder() {
  return <PlaceholderCard screenId="settings" title="設定" />;
}

export function OutboxPlaceholder() {
  return <PlaceholderCard screenId="s21" title="送信箱（S21）" />;
}

export function LoginPlaceholder() {
  const search = useSearch({ strict: false }) as { redirect?: string };
  const redirect = typeof search.redirect === "string" ? search.redirect : undefined;

  return (
    <main
      data-testid="placeholder-s1"
      className="flex min-h-dvh items-center justify-center bg-background p-[var(--density-frame-padding)] text-foreground"
    >
      <section className="w-full max-w-[var(--settings-auth-max-width)] rounded-[var(--radius-lg)] border border-border bg-surface p-6">
        <p className="text-sm font-medium text-muted-foreground">議場</p>
        <h1 className="mt-1 text-lg font-semibold text-foreground">ログイン</h1>
        {redirect ? <p className="mt-3 text-xs text-muted-foreground">復帰先：{redirect}</p> : null}
        <p className="mt-3 text-sm text-muted-foreground">後続タスクで実装予定です。</p>
        <div className="mt-4">
          <Button variant="outline" size="sm" asChild>
            <Link to="/">メイン会話へ戻る</Link>
          </Button>
        </div>
      </section>
    </main>
  );
}
