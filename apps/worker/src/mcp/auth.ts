import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { timingSafeEqual } from "../security/runner-auth";
import { connectionInactiveFailure, type McpHttpFailure, unauthorizedFailure } from "./errors";
import { loadReadableProjects, type ReadableProject } from "./scope";
import type { McpPrincipal } from "./types";

/**
 * 主体解決（設計案 §2.2・§3.1）。
 *
 * - 資格情報は `Authorization` ヘッダーの Bearer だけを受け取る（URL クエリへ載せない）
 * - リクエスト本文の `member_id` 名乗りは一切使わない
 * - 1接続は1メンバーに束縛する
 * - 秘密そのものは D1 に置かない。検証用ハッシュ（SHA-256 hex）だけを照合する
 */

const BEARER_PATTERN = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i;

export type McpConnectionRow = {
  id: string;
  member_id: string;
  qualification: string;
  status: string;
  include_main: number;
  secret_hash_current: string;
  secret_hash_next: string | null;
  expires_at: string | null;
  member_name: string;
  member_is_archived: number;
};

export type McpAuthOutcome =
  | { ok: true; principal: McpPrincipal; displayName: string; projects: ReadableProject[] }
  | { ok: false; failure: McpHttpFailure };

const SELECT_CONNECTION_BY_SECRET_HASH = `
  SELECT
    c.id AS id,
    c.member_id AS member_id,
    c.qualification AS qualification,
    c.status AS status,
    c.include_main AS include_main,
    c.secret_hash_current AS secret_hash_current,
    c.secret_hash_next AS secret_hash_next,
    c.expires_at AS expires_at,
    m.name AS member_name,
    m.is_archived AS member_is_archived
  FROM mcp_connections c
  JOIN ai_members m ON m.id = c.member_id
  WHERE c.secret_hash_current = ?1 OR c.secret_hash_next = ?1
  ORDER BY c.id ASC
`;

export function extractBearerToken(authorization: string | undefined): string | null {
  if (!authorization) {
    return null;
  }
  return BEARER_PATTERN.exec(authorization)?.[1] ?? null;
}

/**
 * 提示された秘密のハッシュと接続レコードのハッシュを照合する。
 * 索引で候補行を引き、最後の一致判定は runner-auth と同じ定数時間比較で行う。
 */
async function matchConnection(db: D1Database, token: string): Promise<McpConnectionRow | null> {
  const presentedHash = await defaultWebCryptoSha256Hex(token);
  const { results } = await db
    .prepare(SELECT_CONNECTION_BY_SECRET_HASH)
    .bind(presentedHash)
    .all<McpConnectionRow>();

  let matched: McpConnectionRow | null = null;
  for (const row of results) {
    const currentMatch = timingSafeEqual(presentedHash, row.secret_hash_current);
    const nextMatch =
      row.secret_hash_next !== null && timingSafeEqual(presentedHash, row.secret_hash_next);
    // 最初の一致だけを採用する。複数行に一致する状態は管理側の誤りなので、
    // 曖昧なまま主体を決めずに失敗させる（§2.8）。
    if (currentMatch || nextMatch) {
      if (matched !== null) {
        return null;
      }
      matched = row;
    }
  }

  return matched;
}

/**
 * 接続が使える状態かを判定する（§3.2）。
 * 状態・失効・メンバーのアーカイブは、内容を返さない失敗として扱う。
 */
function isConnectionUsable(row: McpConnectionRow, nowIso: string): boolean {
  if (row.status !== "active") {
    return false;
  }
  if (row.expires_at !== null && row.expires_at <= nowIso) {
    return false;
  }
  if (row.member_is_archived !== 0) {
    return false;
  }
  // 第1段の資格は viewer だけ（それ以外の値は接続レコード側の異常として扱う）。
  return row.qualification === "viewer";
}

export async function resolveMcpPrincipal(
  db: D1Database,
  authorization: string | undefined,
  nowIso: string,
): Promise<McpAuthOutcome> {
  const token = extractBearerToken(authorization);
  if (token === null) {
    return { ok: false, failure: unauthorizedFailure() };
  }

  const row = await matchConnection(db, token);
  if (row === null) {
    return { ok: false, failure: unauthorizedFailure() };
  }

  if (!isConnectionUsable(row, nowIso)) {
    return { ok: false, failure: connectionInactiveFailure() };
  }

  const projects = await loadReadableProjects(db, row.id, row.member_id);

  return {
    ok: true,
    displayName: row.member_name,
    projects,
    principal: {
      connection_id: row.id,
      member_id: row.member_id,
      qualification: "viewer",
      project_grants: projects.map((project) => project.id),
      include_main: row.include_main === 1,
      // 第1段は接続ごとの Bearer だけを実装する。OAuth を足しても道具の意味論は変えない。
      auth_method: "bearer",
    },
  };
}
