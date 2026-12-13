import { expRequiredForLevel, type RpgFrameTier } from "@ai-chat-app/shared";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { CumulativeActiveDuration } from "../time";

export interface MemberStatusSummaryProps {
  readonly level: number | null;
  readonly totalExp: number | null;
  readonly frameTier: RpgFrameTier | null;
  readonly totalActiveSec: number | null;
  readonly completedTaskCount: number | null;
  readonly createdDocumentCount: number | null;
  /** 集計情報の取得に失敗した場合は true（§8.2 の全体欠損メッセージを表示） */
  readonly isError?: boolean;
  /** 文字サイズ（settings-design.md §8.1：`--text-sm` または `--text-xs`） */
  readonly textSize?: "sm" | "xs";
  readonly className?: string;
}

function computeExpToNextLevel(level: number | null, totalExp: number | null): number | null {
  if (level === null || totalExp === null) {
    return null;
  }
  if (!Number.isInteger(level) || level < 1 || !Number.isInteger(totalExp) || totalExp < 0) {
    return null;
  }
  const remaining = expRequiredForLevel(level + 1) - totalExp;
  return remaining >= 0 ? remaining : null;
}

function renderJoinedItems(
  items: ReadonlyArray<{ readonly key: string; readonly node: ReactNode }>,
) {
  return items.map((item, index) => (
    <span key={item.key} className="inline-flex items-baseline gap-1">
      {index > 0 && (
        <span aria-hidden="true" className="text-muted-foreground">
          ・
        </span>
      )}
      {item.node}
    </span>
  ));
}

/**
 * S7 メンバー状態表示（settings-design.md §8.1・§8.2）。
 * 1. Lv とフレーム帯 / 2. EXP と残量 / 3. 戦歴 の 3 ブロック順に表示する。
 */
export function MemberStatusSummary({
  level,
  totalExp,
  frameTier,
  totalActiveSec,
  completedTaskCount,
  createdDocumentCount,
  isError = false,
  textSize = "sm",
  className,
}: MemberStatusSummaryProps) {
  const sizeClass = textSize === "xs" ? "text-xs" : "text-sm";

  const allMissing =
    level === null &&
    totalExp === null &&
    frameTier === null &&
    totalActiveSec === null &&
    completedTaskCount === null &&
    createdDocumentCount === null;

  if (isError || allMissing) {
    return (
      <p className={cn(sizeClass, "text-muted-foreground", className)}>
        育成・戦歴を取得できません
      </p>
    );
  }

  const expToNextLevel = computeExpToNextLevel(level, totalExp);

  // Block 1: Lv とフレーム帯
  const block1: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (level !== null) {
    block1.push({
      key: "level",
      node: (
        <span>
          <span className="text-muted-foreground">Lv </span>
          <span className="tabular-nums text-foreground">{level}</span>
        </span>
      ),
    });
  }
  if (frameTier !== null) {
    block1.push({
      key: "frameTier",
      node: (
        <span>
          <span className="text-muted-foreground">フレーム帯 </span>
          <span className="text-foreground">{frameTier}</span>
        </span>
      ),
    });
  }

  // Block 2: EXP と残量
  const block2: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (totalExp !== null) {
    block2.push({
      key: "totalExp",
      node: (
        <span>
          <span className="text-muted-foreground">累計 EXP </span>
          <span className="tabular-nums text-foreground">{totalExp}</span>
        </span>
      ),
    });
  }
  if (expToNextLevel !== null) {
    block2.push({
      key: "expToNextLevel",
      node: (
        <span className="tabular-nums text-muted-foreground">
          次の Lv まで {expToNextLevel} EXP
        </span>
      ),
    });
  }

  // Block 3: 戦歴
  const block3: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  if (totalActiveSec !== null) {
    block3.push({
      key: "totalActiveSec",
      node: (
        <span>
          <span className="text-muted-foreground">累計稼働（経過）時間 </span>
          <CumulativeActiveDuration seconds={totalActiveSec} className="text-foreground" />
        </span>
      ),
    });
  }
  if (completedTaskCount !== null) {
    block3.push({
      key: "completedTaskCount",
      node: (
        <span>
          <span className="text-muted-foreground">完了タスク数 </span>
          <span className="tabular-nums text-foreground">{completedTaskCount}</span>
          <span className="text-muted-foreground">件</span>
        </span>
      ),
    });
  }
  if (createdDocumentCount !== null) {
    block3.push({
      key: "createdDocumentCount",
      node: (
        <span>
          <span className="text-muted-foreground">作成文書数 </span>
          <span className="tabular-nums text-foreground">{createdDocumentCount}</span>
          <span className="text-muted-foreground">件</span>
        </span>
      ),
    });
  }

  return (
    <div className={cn("flex flex-wrap items-baseline gap-x-4 gap-y-1", sizeClass, className)}>
      {block1.length > 0 && (
        <div data-block="level" className="inline-flex flex-wrap items-baseline gap-1">
          {renderJoinedItems(block1)}
        </div>
      )}
      {block2.length > 0 && (
        <div data-block="exp" className="inline-flex flex-wrap items-baseline gap-1">
          {renderJoinedItems(block2)}
        </div>
      )}
      {block3.length > 0 && (
        <div data-block="stats" className="inline-flex flex-wrap items-baseline gap-1">
          {renderJoinedItems(block3)}
        </div>
      )}
    </div>
  );
}
