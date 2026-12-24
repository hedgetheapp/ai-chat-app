import type { McpErrorCode, McpToolError } from "./types";

/**
 * 設計案 §4.3 のコード表。文言は機械可読コードに対する固定の短い説明だけを持ち、
 * 対象の存在・範囲・内部パスを漏らす情報を一切含めない。
 */
const ERROR_MESSAGES: Record<McpErrorCode, string> = {
  unauthorized: "credential is missing or does not match",
  connection_inactive: "connection is suspended, revoked, or expired",
  not_found: "object not found in the readable scope",
  validation_error: "arguments are invalid",
  snapshot_changed: "requested version does not match the current version",
  candidate_no_longer_available: "candidate is no longer in a candidate state",
  response_too_large: "response does not fit in the size limit",
  // rate_limited はコード定義だけを用意し、機構は第1段では実装しない。
  // 接続ごとの利用上限は D1 カウンタで作らない（読み取りで D1 へ書き込むことになる）。
  // 第一候補は wrangler.jsonc の ratelimits バインディング（SIGNIN_RATE_LIMITER と同型）で、
  // 実装は第2段の判断とする。
  rate_limited: "connection usage limit reached",
  // 第1段の実装途中の仮置き。list_candidates / read_context を差し替えたら消す。
  not_implemented: "tool is not implemented yet",
  // 書き込み道具（actor 資格）の業務上の失敗。対象の有無や内部の当たり判定は一切含めない。
  already_claimed: "job is already claimed by another execution",
  stale_generation: "ownership does not match the current generation",
  cancel_requested: "cancellation has been requested for this job",
  result_mismatch: "result does not match the recorded result",
  already_finalized: "job is already finalized",
};

export function toolError(code: McpErrorCode): McpToolError {
  return { code, message: ERROR_MESSAGES[code] };
}

/**
 * 認証・プロトコル段階の失敗。MCP の口では HTTP ステータスで返し、
 * 内容（対象の有無など）は一切返さない。
 */
export type McpHttpFailure = {
  status: 401 | 403;
  code: "unauthorized" | "connection_inactive";
};

export function unauthorizedFailure(): McpHttpFailure {
  return { status: 401, code: "unauthorized" };
}

export function connectionInactiveFailure(): McpHttpFailure {
  return { status: 403, code: "connection_inactive" };
}
