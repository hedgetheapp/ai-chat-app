import { describe, expect, it } from "vitest";
import { FAILURE_REASON_CODES, FAILURE_REASONS, failureReason } from "./failure-reasons";

describe("FAILURE_REASONS (W-2 unified table)", () => {
  it("covers all 19 codes that either layer previously listed", () => {
    expect(FAILURE_REASON_CODES).toHaveLength(19);
    for (const code of FAILURE_REASON_CODES) {
      expect(FAILURE_REASONS[code]).toBeTypeOf("string");
      expect(FAILURE_REASONS[code].length).toBeGreaterThan(0);
    }
  });

  it("uses the Web (PUBLIC_REASONS) wording for the 11 overlapping codes", () => {
    const webWording = {
      PROVIDER_TEMPORARILY_UNAVAILABLE: "接続先のサービスが一時的に利用できません。",
      CLI_TIMEOUT: "処理が制限時間内に完了しませんでした。",
      CLI_RESPONSE_INVALID: "実行ツールの応答を読み取れませんでした。",
      CLI_INCOMPATIBLE: "実行ツールのバージョンが対応していません。",
      PROVIDER_CONFIG_INVALID: "接続先の設定を確認してください。",
      PROVIDER_AUTH_REQUIRED: "接続先の認証が必要です。",
      INPUT_LIMIT_EXCEEDED: "入力が上限を超えています。",
      ATTEMPTS_EXHAUSTED: "再試行回数が上限に達しました。",
      EXECUTION_OUTCOME_UNKNOWN: "処理の成否を確認できませんでした。",
      SESSION_UNRESUMABLE: "前回のセッションを再開できません。",
      BATON_HOP_LIMIT: "連携回数が上限に達しました。",
    } as const;
    for (const [code, wording] of Object.entries(webWording)) {
      expect(FAILURE_REASONS[code as keyof typeof webWording]).toBe(wording);
    }
  });

  it("keeps the Worker wording verbatim for the 8 Worker-only codes", () => {
    const workerWording = {
      PROVIDER_RATE_LIMITED: "プロバイダーのレート制限に達しました。",
      EXECUTION_STOPPED: "実行が停止されました。",
      ADAPTER_START_FAILED: "実行を開始できませんでした。",
      HANDOFF_PAYLOAD_MISSING: "引き継ぎペイロードが結果メッセージにありません",
      HANDOFF_ACCEPTANCE_CHANGED: "受付条件が確定処理中に変わりました",
      HANDOFF_ACCEPTANCE_FAILED: "引き継ぎを受理できませんでした。",
      HANDOFF_CONFIRM_ERROR: "引き継ぎの確定に失敗しました。",
      RUNNER_ERROR: "実行に失敗しました。",
    } as const;
    for (const [code, wording] of Object.entries(workerWording)) {
      expect(FAILURE_REASONS[code as keyof typeof workerWording]).toBe(wording);
    }
  });

  it("failureReason returns the shared wording and null for unknown codes", () => {
    expect(failureReason("CLI_TIMEOUT")).toBe(FAILURE_REASONS.CLI_TIMEOUT);
    expect(failureReason("E_UNKNOWN")).toBeNull();
    expect(failureReason(null)).toBeNull();
    expect(failureReason(undefined)).toBeNull();
    expect(failureReason(42)).toBeNull();
  });
});
