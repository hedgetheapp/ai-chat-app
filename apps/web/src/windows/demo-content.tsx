// 検証用の仮実装。実画面は T-24／T-27・T-28 で置き換える。

import { useCallback, useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { useRegisterUnsavedChanges } from "../frame/unsaved-changes-context";
import type { WindowContentProps } from "./types";

const DEMO_JOB_SECTIONS = Array.from({ length: 18 }, (_, index) => ({
  id: index + 1,
  heading: `実行ログ項目 ${index + 1}`,
  body: "これは両形ウィンドウ基盤（T-37）のスクロール位置保持と表示形切替を検証するためのダミー本文です。ドロワーとフローティングを切り替えてもスクロール位置が維持されます。",
}));

export interface DemoJobContentProps {
  readonly contentProps: WindowContentProps;
  readonly jobLabel: string;
}

/**
 * S13 ジョブ詳細の検証用仮コンテンツ。
 */
export function DemoJobContent({ contentProps, jobLabel }: DemoJobContentProps) {
  return (
    <div data-testid={`demo-job-content-${contentProps.target.id}`} className="space-y-4 p-4">
      <div className="border-b border-border pb-3">
        <p className="text-xs font-medium text-muted-foreground">
          ジョブ ID：{contentProps.target.id}（現在形：{contentProps.form}）
        </p>
        <h3 className="mt-1 text-base font-semibold text-foreground">{jobLabel}</h3>
      </div>

      <div className="space-y-3">
        {DEMO_JOB_SECTIONS.map((section) => (
          <section
            key={section.id}
            className="rounded-[var(--radius-md)] border border-border bg-background p-3"
          >
            <h4 className="text-sm font-medium text-foreground">{section.heading}</h4>
            <p className="mt-1 text-sm text-muted-foreground">{section.body}</p>
          </section>
        ))}
      </div>
    </div>
  );
}

export interface DemoNoteContentProps {
  readonly contentProps: WindowContentProps;
}

/**
 * S18 ノートの検証用仮コンテンツ。
 * テキスト入力で UnsavedChangesProvider に未保存登録し、保存コールバックで未保存を解除する。
 */
export function DemoNoteContent({ contentProps }: DemoNoteContentProps) {
  const { dirtyId, registerSaveHandler, target, form } = contentProps;
  const [savedText, setSavedText] = useState("");
  const [draftText, setDraftText] = useState("");

  const isDirty = draftText !== savedText;
  useRegisterUnsavedChanges(dirtyId, isDirty);

  const handleSave = useCallback(() => {
    setSavedText(draftText);
    return true;
  }, [draftText]);

  useEffect(() => {
    return registerSaveHandler(handleSave);
  }, [registerSaveHandler, handleSave]);

  return (
    <div data-testid={`demo-note-content-${target.id}`} className="flex h-full flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            ノート ID：{target.id}（現在形：{form}）
          </p>
          <p
            data-testid={`demo-note-status-${target.id}`}
            className="text-xs font-medium text-foreground"
          >
            {isDirty ? "未保存の変更あり" : "保存済み"}
          </p>
        </div>
        <Button
          variant="default"
          size="sm"
          disabled={!isDirty}
          data-testid={`demo-note-save-${target.id}`}
          onClick={() => void handleSave()}
        >
          保存
        </Button>
      </div>

      <label className="flex min-h-0 flex-1 flex-col gap-1.5 text-sm text-foreground">
        <span className="font-medium">本文（仮）</span>
        <textarea
          value={draftText}
          onChange={(event) => setDraftText(event.target.value)}
          placeholder="入力すると未保存状態になります"
          data-testid={`demo-note-textarea-${target.id}`}
          className="min-h-[200px] w-full flex-1 resize-y rounded-[var(--radius-md)] border border-input bg-surface p-3 text-sm text-foreground"
        />
      </label>
    </div>
  );
}
