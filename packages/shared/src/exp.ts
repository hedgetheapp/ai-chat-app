import type { RpgFrameTier } from "./enums.js";

/**
 * B8 §7.1 の EXP 獲得ルール定数（2026-12-07 確定初期値）
 */
export const EXP_REWARDS = {
  jobCompletedBase: 10,
  jobCompletedTimeBonusMax: 5,
  jobCompletedTimeBonusUnitSec: 300,
  taskCompleted: 20,
  docCreated: 15,
  handoff: 5,
  approvalGrantedAi: 5,
  lessonApproved: 10,
  approvalGrantedUser: 10,
} as const;

export interface RpgProgress {
  readonly level: number;
  readonly frameTier: RpgFrameTier;
  readonly totalExp: number;
  readonly currentLevelExp: number;
  readonly nextLevelExp: number;
  readonly expToNextLevel: number;
}

/**
 * レベル L（L >= 1 の整数）に到達するために必要な累計 EXP を返す（B8 §7.3）。
 * 曲線：`50 * L * (L - 1)`（Lv1=0, Lv2=100, Lv3=300, ...）
 */
export function expRequiredForLevel(level: number): number {
  if (!Number.isInteger(level) || level < 1) {
    throw new RangeError(`level must be an integer >= 1, got ${level}`);
  }
  return 50 * level * (level - 1);
}

/**
 * 累計 EXP から到達した最大のレベル L（L >= 1）を算出する（B8 §7.3）。
 */
export function calculateLevelFromExp(totalExp: number): number {
  if (!Number.isFinite(totalExp) || !Number.isInteger(totalExp) || totalExp < 0) {
    throw new RangeError(`totalExp must be a non-negative integer, got ${totalExp}`);
  }

  // 50 * L * (L - 1) <= totalExp  <=>  L <= (1 + sqrt(1 + 4 * totalExp / 50)) / 2
  let level = Math.max(1, Math.floor((1 + Math.sqrt(1 + (4 * totalExp) / 50)) / 2));

  // 浮動小数点誤差を整数比較で厳密補正する
  while (expRequiredForLevel(level + 1) <= totalExp) {
    level += 1;
  }
  while (level > 1 && expRequiredForLevel(level) > totalExp) {
    level -= 1;
  }

  return level;
}

/**
 * レベルから RPG フレーム帯を換算する（B8 §7.3）。
 * - bronze: 1〜4
 * - silver: 5〜9
 * - gold: 10〜19
 * - epic: 20 以上
 */
export function resolveFrameTier(level: number): RpgFrameTier {
  if (!Number.isInteger(level) || level < 1) {
    throw new RangeError(`level must be an integer >= 1, got ${level}`);
  }
  if (level <= 4) {
    return "bronze";
  }
  if (level <= 9) {
    return "silver";
  }
  if (level <= 19) {
    return "gold";
  }
  return "epic";
}

/**
 * 累計 EXP からレベル・フレーム帯・次レベルまでの必要 EXP をまとめて算出する。
 */
export function calculateRpgProgress(totalExp: number): RpgProgress {
  const level = calculateLevelFromExp(totalExp);
  const frameTier = resolveFrameTier(level);
  const currentLevelExp = expRequiredForLevel(level);
  const nextLevelExp = expRequiredForLevel(level + 1);
  return {
    level,
    frameTier,
    totalExp,
    currentLevelExp,
    nextLevelExp,
    expToNextLevel: nextLevelExp - totalExp,
  };
}

/**
 * ジョブ完了時の獲得 EXP を算出する（B8 §7.1）。
 * `10 + min(5, floor(actual_sec / 300))`。実績未取得（null/undefined）時は 10。
 */
export function calculateJobCompletedExp(actualSec: number | null | undefined): number {
  if (actualSec === null || actualSec === undefined) {
    return EXP_REWARDS.jobCompletedBase;
  }
  if (!Number.isFinite(actualSec) || actualSec < 0) {
    throw new RangeError(`actualSec must be a non-negative finite number, got ${actualSec}`);
  }
  const timeBonus = Math.min(
    EXP_REWARDS.jobCompletedTimeBonusMax,
    Math.floor(actualSec / EXP_REWARDS.jobCompletedTimeBonusUnitSec),
  );
  return EXP_REWARDS.jobCompletedBase + timeBonus;
}
