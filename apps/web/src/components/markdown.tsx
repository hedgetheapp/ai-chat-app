import { useMemo } from "react";
import { renderMarkdownToReact } from "../lib/markdown/pipeline";
import { cn } from "../lib/utils";

export interface MarkdownProps {
  /** Markdown として明示的に描画する本文（タイトル・抜粋等の派生文字列には使用しない） */
  readonly content: string;
  /** 同一オリジン判定・相対 URL 解決に使う基準 URL（未指定時は window.location.origin） */
  readonly baseUrl?: string;
  readonly className?: string;
}

/**
 * B4s1 §1.6 準拠の安全な Markdown 表示コンポーネント。
 * 派生文字列（タイトル・抜粋・ラベル等）には使わず、明示指定した本文のみに使用する。
 */
export function Markdown({ content, baseUrl, className }: MarkdownProps) {
  const rendered = useMemo(() => renderMarkdownToReact(content, { baseUrl }), [content, baseUrl]);

  return (
    <div
      className={cn(
        "text-sm leading-[var(--density-message-leading)] text-foreground [&_a]:text-accent [&_a]:underline [&_code]:font-mono [&_pre]:overflow-x-auto [&_pre]:rounded-[var(--radius-md)] [&_pre]:bg-background [&_pre]:p-3 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-background [&_th]:px-2 [&_th]:py-1",
        className,
      )}
    >
      {rendered}
    </div>
  );
}
