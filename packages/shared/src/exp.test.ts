import { describe, expect, it } from "vitest";
import {
  calculateJobCompletedExp,
  calculateLevelFromExp,
  calculateRpgProgress,
  EXP_REWARDS,
  expRequiredForLevel,
  resolveFrameTier,
} from "./index.js";

describe("EXP curve and RPG frame tiers (B8 §7)", () => {
  it("computes cumulative EXP required per level via 50 * L * (L - 1)", () => {
    expect(expRequiredForLevel(1)).toBe(0);
    expect(expRequiredForLevel(2)).toBe(100);
    expect(expRequiredForLevel(3)).toBe(300);
    expect(expRequiredForLevel(4)).toBe(600);
    expect(expRequiredForLevel(5)).toBe(1_000);
    expect(expRequiredForLevel(10)).toBe(4_500);
    expect(expRequiredForLevel(20)).toBe(19_000);
    expect(expRequiredForLevel(100)).toBe(495_000);

    expect(() => expRequiredForLevel(0)).toThrow(RangeError);
    expect(() => expRequiredForLevel(-1)).toThrow(RangeError);
    expect(() => expRequiredForLevel(1.5)).toThrow(RangeError);
  });

  it("calculates exact level at every boundary of cumulative EXP", () => {
    expect(calculateLevelFromExp(0)).toBe(1);
    expect(calculateLevelFromExp(99)).toBe(1);
    expect(calculateLevelFromExp(100)).toBe(2);
    expect(calculateLevelFromExp(299)).toBe(2);
    expect(calculateLevelFromExp(300)).toBe(3);
    expect(calculateLevelFromExp(599)).toBe(3);
    expect(calculateLevelFromExp(600)).toBe(4);
    expect(calculateLevelFromExp(999)).toBe(4);
    expect(calculateLevelFromExp(1_000)).toBe(5);
    expect(calculateLevelFromExp(4_499)).toBe(9);
    expect(calculateLevelFromExp(4_500)).toBe(10);
    expect(calculateLevelFromExp(18_999)).toBe(19);
    expect(calculateLevelFromExp(19_000)).toBe(20);

    // High-level exact boundary check (guards floating-point sqrt precision)
    const lv500Exp = expRequiredForLevel(500);
    expect(calculateLevelFromExp(lv500Exp - 1)).toBe(499);
    expect(calculateLevelFromExp(lv500Exp)).toBe(500);
    expect(calculateLevelFromExp(lv500Exp + 1)).toBe(500);

    expect(() => calculateLevelFromExp(-1)).toThrow(RangeError);
    expect(() => calculateLevelFromExp(10.5)).toThrow(RangeError);
    expect(() => calculateLevelFromExp(Number.NaN)).toThrow(RangeError);
  });

  it("maps levels to bronze / silver / gold / epic frame tiers", () => {
    expect(resolveFrameTier(1)).toBe("bronze");
    expect(resolveFrameTier(4)).toBe("bronze");
    expect(resolveFrameTier(5)).toBe("silver");
    expect(resolveFrameTier(9)).toBe("silver");
    expect(resolveFrameTier(10)).toBe("gold");
    expect(resolveFrameTier(19)).toBe("gold");
    expect(resolveFrameTier(20)).toBe("epic");
    expect(resolveFrameTier(100)).toBe("epic");

    expect(() => resolveFrameTier(0)).toThrow(RangeError);
    expect(() => resolveFrameTier(2.5)).toThrow(RangeError);
  });

  it("returns full RPG progress summary", () => {
    expect(calculateRpgProgress(1_250)).toEqual({
      level: 5,
      frameTier: "silver",
      totalExp: 1_250,
      currentLevelExp: 1_000,
      nextLevelExp: 1_500,
      expToNextLevel: 250,
    });
  });

  it("calculates job_completed EXP with 300s step bonus capped at +5", () => {
    expect(EXP_REWARDS.taskCompleted).toBe(20);
    expect(EXP_REWARDS.docCreated).toBe(15);
    expect(EXP_REWARDS.handoff).toBe(5);
    expect(EXP_REWARDS.approvalGrantedAi).toBe(5);
    expect(EXP_REWARDS.approvalGrantedUser).toBe(10);

    expect(calculateJobCompletedExp(null)).toBe(10);
    expect(calculateJobCompletedExp(undefined)).toBe(10);
    expect(calculateJobCompletedExp(0)).toBe(10);
    expect(calculateJobCompletedExp(299)).toBe(10);
    expect(calculateJobCompletedExp(300)).toBe(11);
    expect(calculateJobCompletedExp(1_499)).toBe(14);
    expect(calculateJobCompletedExp(1_500)).toBe(15);
    expect(calculateJobCompletedExp(36_000)).toBe(15);
    expect(() => calculateJobCompletedExp(-1)).toThrow(RangeError);
  });
});
