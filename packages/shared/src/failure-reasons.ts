/**
 * 失敗コードの利用者向け文言表（W-2 で一元化した正本）。
 *
 * かつて Worker（apps/worker/src/observability/diagnostics.ts の explanations）と
 * Web（apps/web/src/conversation/labels.ts の PUBLIC_REASONS）に同じコードの表が
 * 二重にあり、重なるコードで文言が食い違っていた。ここを唯一の正本とし、
 * 両層はこの表だけを引く。
 *
 * 文言の出所：重なるコードは Web 側 PUBLIC_REASONS の文言を正とし、
 * Worker のみに存在したコードは Worker 側の文言をそのまま移した。
 * コードの集合は、Runner アダプタが実際に送出するコード、Worker 分類器の
 * 処分コード、引き継ぎ（handoff）の延期コードに限る（送出者がいないコードは載せない）。
 */
export const FAILURE_REASONS = {
  INPUT_LIMIT_EXCEEDED: "入力が上限を超えています。",
  PROVIDER_CONFIG_INVALID: "接続先の設定を確認してください。",
  CLI_INCOMPATIBLE: "実行ツールのバージョンが対応していません。",
  PROVIDER_AUTH_REQUIRED: "接続先の認証が必要です。",
  PROVIDER_RATE_LIMITED: "プロバイダーのレート制限に達しました。",
  PROVIDER_TEMPORARILY_UNAVAILABLE: "接続先のサービスが一時的に利用できません。",
  CLI_TIMEOUT: "処理が制限時間内に完了しませんでした。",
  CLI_RESPONSE_INVALID: "実行ツールの応答を読み取れませんでした。",
  EXECUTION_STOPPED: "実行が停止されました。",
  ADAPTER_START_FAILED: "実行を開始できませんでした。",
  SESSION_UNRESUMABLE: "前回のセッションを再開できません。",
  EXECUTION_OUTCOME_UNKNOWN: "処理の成否を確認できませんでした。",
  ATTEMPTS_EXHAUSTED: "再試行回数が上限に達しました。",
  BATON_HOP_LIMIT: "連携回数が上限に達しました。",
  HANDOFF_PAYLOAD_MISSING: "引き継ぎペイロードが結果メッセージにありません",
  HANDOFF_ACCEPTANCE_CHANGED: "受付条件が確定処理中に変わりました",
  HANDOFF_ACCEPTANCE_FAILED: "引き継ぎを受理できませんでした。",
  HANDOFF_CONFIRM_ERROR: "引き継ぎの確定に失敗しました。",
  RUNNER_ERROR: "実行に失敗しました。",
} as const;

export type FailureReasonCode = keyof typeof FAILURE_REASONS;

export const FAILURE_REASON_CODES = Object.keys(FAILURE_REASONS) as readonly FailureReasonCode[];

export function isFailureReasonCode(value: unknown): value is FailureReasonCode {
  return typeof value === "string" && Object.hasOwn(FAILURE_REASONS, value);
}

/** コードに対応する利用者向け文言。未知のコードは null（フォールバックは呼び出し側の責務）。 */
export function failureReason(value: unknown): string | null {
  return isFailureReasonCode(value) ? FAILURE_REASONS[value] : null;
}

/**
 * W-2 以前に Worker が保存した文言（重なる11コード分）の凍結写し。
 * 現行表ではない。Web が、統一前に保存された error_message を判別して
 * 現行文言へ読み替えるためだけに使う。文言の変更先は現行表（FAILURE_REASONS）であり、
 * この凍結写しは過去の保存値と一致させるため変更しないこと。
 */
export const PRE_W2_WORKER_REASONS: Readonly<Partial<Record<FailureReasonCode, string>>> = {
  INPUT_LIMIT_EXCEEDED: "入力が上限を超えました。",
  PROVIDER_CONFIG_INVALID: "プロバイダー設定を確認してください。",
  CLI_INCOMPATIBLE: "実行環境の互換性を確認してください。",
  PROVIDER_AUTH_REQUIRED: "プロバイダーの認証が必要です。",
  PROVIDER_TEMPORARILY_UNAVAILABLE: "プロバイダーが一時的に利用できません。",
  CLI_TIMEOUT: "実行がタイムアウトしました。",
  CLI_RESPONSE_INVALID: "実行結果の形式が不正でした。",
  EXECUTION_OUTCOME_UNKNOWN: "実行結果を確認できません。",
  ATTEMPTS_EXHAUSTED: "再試行の上限に達しました。",
  SESSION_UNRESUMABLE: "セッションを再開できません。",
  BATON_HOP_LIMIT: "引き継ぎ回数が上限に達しました。",
};
