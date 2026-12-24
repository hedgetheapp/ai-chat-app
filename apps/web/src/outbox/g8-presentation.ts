import type { OutboxEntryState } from "../lib/outbox/types";

/** UI-only. No state transition, network call, or permission decision. */
export function outboxHeading(available: boolean, count: number): string {
  return available ? `送信箱（未達 ${count}件）` : "送信箱（未達件数：取得不可）";
}
export function outboxStateChip(state: OutboxEntryState, detailedLabel: string): string {
  return state === "paused_auth"
    ? "認証停止"
    : state === "failed_permanent"
      ? "恒久失敗"
      : detailedLabel;
}
export function localDiscardAction(untried: boolean): string {
  return untried ? "取り消す" : "破棄する";
}
