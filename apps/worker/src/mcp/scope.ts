import type { McpPrincipal } from "./types";

/**
 * 範囲の合成（設計案 §3.2）。
 * プロジェクト範囲は次の3条件の共通部分だけとする。
 *
 *   接続に付与されたプロジェクト
 *   ∩ project_members で is_active = 1 の配属
 *   ∩ projects.status = 'active' のプロジェクト
 *
 * 接続レコードの付与だけを信じず、毎回 D1 で配属とプロジェクト状態を引き直す。
 * これにより、プロジェクトから外されたメンバーやアーカイブされたプロジェクトは、
 * 接続側の設定変更を待たずに読めなくなる。
 */
export type ReadableProject = {
  id: string;
  name: string;
};

type ReadableProjectRow = {
  id: string;
  name: string;
};

const SELECT_READABLE_PROJECTS = `
  SELECT p.id AS id, p.name AS name
  FROM mcp_connection_project_grants g
  JOIN projects p ON p.id = g.project_id
  JOIN project_members pm ON pm.project_id = p.id AND pm.member_id = ?2
  WHERE g.connection_id = ?1
    AND g.is_active = 1
    AND g.revoked_at IS NULL
    AND pm.is_active = 1
    AND p.status = 'active'
  ORDER BY p.id ASC
`;

export async function loadReadableProjects(
  db: D1Database,
  connectionId: string,
  memberId: string,
): Promise<ReadableProject[]> {
  const { results } = await db
    .prepare(SELECT_READABLE_PROJECTS)
    .bind(connectionId, memberId)
    .all<ReadableProjectRow>();

  return results.map((row) => ({ id: row.id, name: row.name }));
}

export function isProjectReadable(principal: McpPrincipal, projectId: string): boolean {
  return principal.project_grants.includes(projectId);
}

/** IN 句のプレースホルダ。値そのものは bind で渡す。 */
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export type ScopedCondition = {
  /** SQL 断片。 */
  sql: string;
  /** 断片内の `?` に渡す値。 */
  params: (string | number)[];
};

/**
 * 会話の範囲条件（設計案 §3.2）。
 * - プロジェクト会話：対象自身の project_id が範囲内
 * - スレッド：スレッド行の project_id と親会話の範囲が矛盾しない場合だけ
 * - main 会話：include_main = true の接続だけ
 * - アーカイブ済みは出さない
 *
 * テーブル別名は `c`（conversations）と `parent`（親会話）を前提とする。
 */
export function buildConversationScope(
  projectIds: readonly string[],
  includeMain: boolean,
): ScopedCondition {
  const params: (string | number)[] = [];
  // プロジェクトが1件も無い場合でも `IN ()` を作らないよう、常に成立しない条件にする。
  const projectCondition = () => {
    if (projectIds.length === 0) {
      return "NULL";
    }
    params.push(...projectIds);
    return placeholders(projectIds.length);
  };

  const projectStream = projectCondition();
  const threadProject = projectCondition();
  // include_main は真偽値だけを SQL リテラルとして埋め込む（外部入力ではない）。
  const mainAllowed = includeMain ? 1 : 0;

  return { sql: predicate(projectStream, threadProject, String(mainAllowed)), params };
}

export function currentConversationPredicate(): string {
  return predicate(
    "SELECT id FROM permitted",
    "SELECT id FROM permitted",
    "(SELECT include_main FROM viewer)",
  );
}
function predicate(projectStream: string, threadProject: string, mainAllowed: string): string {
  return `
  c.is_archived = 0
  AND (
    (c.scope_type = 'project_stream' AND c.project_id IN (${projectStream}))
    OR (
      c.scope_type = 'thread'
      AND c.parent_conversation_id IS NOT NULL
      AND parent.id IS NOT NULL
      AND parent.is_archived = 0
      AND (
        (c.project_id IN (${threadProject}) AND parent.project_id = c.project_id)
        OR (
          ${mainAllowed} = 1
          AND c.project_id IS NULL
          AND parent.project_id IS NULL
          AND parent.scope_type = 'main'
        )
      )
    )
    OR (${mainAllowed} = 1 AND c.scope_type = 'main' AND c.project_id IS NULL)
  )
`;
}
