import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { timingSafeEqual } from "../security/runner-auth";
import { connectionInactiveFailure, type McpHttpFailure, unauthorizedFailure } from "./errors";
import { loadReadableProjects, type ReadableProject } from "./scope";
import type { McpPrincipal, McpQualification } from "./types";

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
 * 失効期限として受け付ける書式。正準形の ISO（Z 終端）とオフセット付きの ISO だけ。
 * 秒は必須。小数秒は「無し」か「ちょうど3桁」のどちらかだけを通す（M9）。
 */
const EXPIRY_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * 受理する瞬間の範囲（UTC 正規化後のエポックミリ秒）。4桁年に収まること。
 * オフセット付きの値は UTC へ直すと年が繰り上がる／繰り下がるので、
 * 壁時計が4桁でも正規化後が範囲外になる値（'9999-12-31T23:59:59-01:00' など）は通さない。
 * SQLite の strftime が表せる範囲と揃える（M9）。
 */
const MIN_EXPIRY_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_EXPIRY_MS = Date.parse("9999-12-31T23:59:59.999Z");

/**
 * 失効期限をエポックミリ秒へ。書式・範囲のどちらかが外れたら null。
 *
 * Date.parse は '2026-02-30' のような存在しない日付を翌月へ繰り上げて解釈するので、
 * それだけでは「解釈できる」と「正しい日時」がずれる。SQL 側のガード（CONNECTION_GUARD_SQL）と
 * 同じ族を通すため、ここで書式と各成分の範囲を先に確かめる。
 */
export function parseExpiryMs(value: string): number | null {
  const match = EXPIRY_PATTERN.exec(value);
  if (match === null) {
    return null;
  }
  const month = Number(value.slice(5, 7));
  if (month < 1 || month > 12) {
    return null;
  }
  const year = Number(value.slice(0, 4));
  // その月の日数（うるう年を織り込む）。Date.UTC(y, m, 0) は m 月の末日。
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Number(value.slice(8, 10));
  if (day < 1 || day > daysInMonth) {
    return null;
  }
  if (Number(value.slice(11, 13)) > 23) {
    return null;
  }
  if (Number(value.slice(14, 16)) > 59) {
    return null;
  }
  if (Number(value.slice(17, 19)) > 59) {
    return null;
  }
  // 正規表現に一致した時点で第2グループ（終端）は必ず取れる。
  const zone = match[2] ?? "Z";
  if (zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    // オフセットの範囲は |offset| ≤ 14:00。14 時は分が 00 の時だけ許す（+15:00 等は通さない）。
    if (offsetHour > 14 || offsetMinute > 59) {
      return null;
    }
    if (offsetHour === 14 && offsetMinute !== 0) {
      return null;
    }
  }
  const instantMs = Date.parse(value);
  if (!Number.isFinite(instantMs)) {
    return null;
  }
  // UTC 正規化後の年が4桁に収まること（M9）。
  if (instantMs < MIN_EXPIRY_MS || instantMs > MAX_EXPIRY_MS) {
    return null;
  }
  return instantMs;
}

/**
 * 失効期限が「切れている」か。
 * 解釈できない値（'never' など）は期限切れと同じ扱いにして、通さない。
 * 比較は実時刻の順（エポックミリ秒）で行う。文字列比較は書式の違い
 * （オフセット付き・桁数の違い）で順序が崩れるため使わない。
 */
function isExpiryUnusable(expiresAt: string | null, nowIso: string): boolean {
  if (expiresAt === null) {
    return false;
  }
  const expiresMs = parseExpiryMs(expiresAt);
  if (expiresMs === null || !Number.isFinite(expiresMs)) {
    return true;
  }
  const nowMs = Date.parse(nowIso);
  // 現在時刻が解釈できないのは想定外だが、通さない側に倒す。
  return !Number.isFinite(nowMs) || expiresMs <= nowMs;
}

/**
 * 接続が使える状態かを判定する（§3.2）。
 * 状態・失効・メンバーのアーカイブは、内容を返さない失敗として扱う。
 */
function isConnectionUsable(row: McpConnectionRow, nowIso: string): boolean {
  if (row.status !== "active") {
    return false;
  }
  if (isExpiryUnusable(row.expires_at, nowIso)) {
    return false;
  }
  if (row.member_is_archived !== 0) {
    return false;
  }
  // 資格は viewer か actor だけ（それ以外の値は接続レコード側の異常として扱う）。
  if (row.qualification !== "viewer" && row.qualification !== "actor") {
    return false;
  }
  // 書き込み資格は無期限を認めない。期限の無い actor 接続は使えない。
  if (row.qualification === "actor" && row.expires_at === null) {
    return false;
  }
  return true;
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
      qualification: row.qualification as McpQualification,
      project_grants: projects.map((project) => project.id),
      include_main: row.include_main === 1,
      // 第1段は接続ごとの Bearer だけを実装する。OAuth を足しても道具の意味論は変えない。
      auth_method: "bearer",
    },
  };
}
