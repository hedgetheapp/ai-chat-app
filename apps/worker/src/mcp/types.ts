/**
 * MCP 読み口（第1段）の型。
 * 設計案 `target-architecture-phase1-readmouth-design-2026-12-22.md` §3.1・§4.2・§4.3 に対応する。
 */

/**
 * 接続に与える資格。
 * viewer は読み取り道具だけ、actor は書き込み道具だけを使える。
 * 書き込み資格は失効期限（expires_at）が必須で、無期限の actor 接続は使えない。
 */
export type McpQualification = "viewer" | "actor";

/**
 * 認証方式。道具の意味論には影響させない（§3.1）。
 * 第1段は bearer のみを実装する。
 */
export type McpAuthMethod = "bearer" | "oauth";

/** 接続レコードの状態。 */
export type McpConnectionStatus = "active" | "suspended" | "revoked";

/**
 * 認証が成功した後にサーバーが決める主体（§3.1）。
 * リクエスト本文の `member_id` 名乗りは一切反映しない。
 */
export type McpPrincipal = {
  /** 接続レコードの公開 ID。応答には出さない。 */
  connection_id: string;
  /** その接続が読めるメンバー。 */
  member_id: string;
  qualification: McpQualification;
  /** 実効の読み取り許可プロジェクト（付与 ∩ 配属 ∩ プロジェクト有効）。 */
  project_grants: string[];
  /** main 会話の読み取り可否。 */
  include_main: boolean;
  auth_method: McpAuthMethod;
};

/** 応答に載せる主体の要約（§4.2）。接続 ID や資格情報は含めない。 */
export type McpPrincipalSummary = {
  member_id: string;
  display_name: string;
  qualification: McpQualification;
};

/**
 * 道具が受け付けた後の業務上の失敗コード（§4.3）。
 * `not_implemented` は第1段の実装途中の仮置きで、`list_candidates` と `read_context` を
 * 実装に差し替えた時点で消す（§13 の段3・段4）。
 */
export type McpErrorCode =
  | "unauthorized"
  | "connection_inactive"
  | "not_found"
  | "validation_error"
  | "snapshot_changed"
  | "candidate_no_longer_available"
  | "response_too_large"
  | "rate_limited"
  | "not_implemented"
  | "already_claimed"
  | "stale_generation"
  | "cancel_requested"
  | "result_mismatch"
  | "already_finalized";

/** スナップショットの対象1件。DB に行を作らず、対象 ID と版と内容指紋から決める（§4.2）。 */
export type McpSnapshotObject = {
  type: string;
  id: string;
  version: string;
  fingerprint: string;
};

export type McpSnapshot = {
  snapshot_id: string;
  objects: McpSnapshotObject[];
};

/** 道具結果の共通外形（§4.2）。 */
export type McpEnvelope<TData> = {
  principal: McpPrincipalSummary;
  observed_at: string;
  snapshot: McpSnapshot;
  data: TData;
  next_cursor: string | null;
};

/** 道具結果の失敗形（§4.3）。本文は含めない。 */
export type McpToolError = {
  code: McpErrorCode;
  message: string;
};

export type McpToolResult<TData> =
  | { ok: true; envelope: McpEnvelope<TData> }
  | { ok: false; error: McpToolError };
