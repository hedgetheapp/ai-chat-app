/** S11 read projection; same authenticated GET as the existing conversation list.
 * No writes, no event history, no internal steps. One SELECT = one SQLite snapshot. */
export const threadIndexSql = `
WITH threads AS (
 SELECT t.id, t.title, t.project_id, p.name AS project_name, t.parent_conversation_id AS parent_id,
        t.root_message_id AS root_id, t.created_at, t.is_archived
 FROM conversations t JOIN conversations parent ON parent.id=t.parent_conversation_id
 JOIN messages root ON root.id=t.root_message_id AND root.conversation_id=parent.id AND root.project_id IS t.project_id
 LEFT JOIN projects p ON p.id=t.project_id
 WHERE t.scope_type='thread' AND parent.project_id IS t.project_id
 AND ((parent.scope_type='main' AND t.project_id IS NULL)
   OR (parent.scope_type='project_stream' AND p.id IS NOT NULL))
 AND ((root.sender_type='user' AND root.delivery_status='accepted')
   OR (root.sender_type='ai_member' AND root.delivery_status='completed'))
), pub AS (
 SELECT m.id,m.conversation_id,m.sender_type,m.sender_member_id,m.server_seq,m.turn_seq,m.created_at,
        substr(m.content_md,1,200) AS excerpt,m.delivery_status,m.job_id,m.structured_actions_json
 FROM messages m JOIN threads t ON t.id=m.conversation_id
 WHERE m.project_id IS t.project_id AND ((m.sender_type='user' AND m.delivery_status='accepted')
 OR (m.sender_type='ai_member' AND m.delivery_status IN ('completed','cancelled')))
), newest AS (
 SELECT *,row_number() OVER (PARTITION BY conversation_id ORDER BY server_seq DESC,id DESC) AS rn,
 count(*) OVER (PARTITION BY conversation_id) AS n FROM pub
), latest_request AS (
 -- U-28 §2.7: 状態判定用の最新依頼は turn_seq 優先、同一ターン内は server_seq 順。
 -- 生成した承認発言は元ジョブの turn_seq を持つため、承認前に投稿された通常ターンが
 -- 最新依頼として正しく残る。表示上の最新発言・返信数の対象は変えない。
 SELECT conversation_id,seq FROM (
  SELECT conversation_id,server_seq AS seq,
         row_number() OVER (PARTITION BY conversation_id ORDER BY turn_seq DESC,server_seq DESC) AS rn
  FROM pub WHERE sender_type='user'
 ) WHERE rn=1
), jobs AS (
 SELECT j.conversation_id,
 max(j.status='waiting_approval') AS approval,
 max(j.status IN ('manual_review','unresumable','failed')) AS attention,
 max(j.status IN ('running','queued','handoff')) AS active,
 min(CASE WHEN j.status='running' THEN j.started_at END) AS started_at,
 max(j.status='running') AS running,
 max(CASE WHEN j.status IS NULL OR j.status NOT IN ('queued','running','handoff','waiting_approval','manual_review','unresumable','completed','failed','cancelled') THEN 1 ELSE 0 END) AS unknown_status,
 -- U-28 §2.7-1: 承認連鎖が確認できる user_approval 後継は unmatched に数えない。
 -- 連鎖 = 元ジョブを job_id で指す approval_grant 発言が同一会話内に存在すること。
 max(CASE WHEN o.id IS NULL AND NOT (
   j.baton_source_type='user_approval' AND EXISTS (
     SELECT 1 FROM pub g WHERE g.conversation_id=t.id AND g.sender_type='user'
     AND json_extract(g.structured_actions_json,'$.kind')='approval_grant'
     AND json_extract(g.structured_actions_json,'$.job_id')=j.baton_source_job_id
   )
 ) THEN 1 ELSE 0 END) AS unmatched_request,
 -- U-28 §2.7-2: 最新依頼が approval_grant の場合、対応するジョブはその承認から
 -- 生まれた後継ジョブ（baton_source_job_id が grant の job_id と一致するもの）。
 sum(CASE WHEN (o.server_seq=req.seq AND j.message_id=o.id) OR (
   j.baton_source_type='user_approval' AND gm.id IS NOT NULL
   AND json_extract(gm.structured_actions_json,'$.kind')='approval_grant'
   AND json_extract(gm.structured_actions_json,'$.job_id')=j.baton_source_job_id
 ) THEN 1 ELSE 0 END) AS last_jobs,
 sum(CASE WHEN ((o.server_seq=req.seq AND j.message_id=o.id) OR (
   j.baton_source_type='user_approval' AND gm.id IS NOT NULL
   AND json_extract(gm.structured_actions_json,'$.kind')='approval_grant'
   AND json_extract(gm.structured_actions_json,'$.job_id')=j.baton_source_job_id
 )) AND j.status='completed' AND r.id IS NOT NULL THEN 1 ELSE 0 END) AS last_proven
 FROM ai_jobs j JOIN threads t ON t.id=j.conversation_id
 LEFT JOIN latest_request req ON req.conversation_id=t.id
 LEFT JOIN pub o ON o.id=j.message_id AND o.conversation_id=t.id AND o.sender_type='user'
 LEFT JOIN pub gm ON gm.conversation_id=t.id AND gm.sender_type='user' AND gm.server_seq=req.seq
 LEFT JOIN pub r ON r.id=j.result_message_id AND r.conversation_id=t.id AND r.job_id=j.id
 AND r.sender_type='ai_member' AND r.delivery_status='completed' AND r.server_seq>COALESCE(o.server_seq,gm.server_seq)
 GROUP BY j.conversation_id
), speakers AS (
 SELECT conversation_id, CASE WHEN sender_type='user' THEN 'user' ELSE 'member:'||sender_member_id END AS actor,
 min(server_seq) AS first_seq FROM pub GROUP BY conversation_id,actor
), actors AS (
 SELECT conversation_id,json_group_array(actor) AS actor_json
 FROM (SELECT * FROM speakers WHERE actor IS NOT NULL ORDER BY conversation_id,first_seq,actor)
 GROUP BY conversation_id
)
SELECT t.id,t.parent_id,t.root_id,t.title,t.project_id,t.project_name,t.is_archived,
 COALESCE(n.n,0) AS replies,COALESCE(n.created_at,t.created_at) AS updated,
 n.excerpt,n.sender_type,n.sender_member_id,COALESCE(a.actor_json,'[]') AS actor_json,j.started_at,
 CASE WHEN j.approval=1 THEN 'approval' WHEN j.attention=1 THEN 'attention'
 WHEN j.running=1 THEN 'running' WHEN j.active=1 THEN 'queued'
 WHEN j.unknown_status=1 OR j.unmatched_request=1 THEN 'unknown'
 WHEN j.last_jobs>0 AND j.last_proven=j.last_jobs AND n.delivery_status='completed'
 AND n.sender_type='ai_member' AND (EXISTS (
 SELECT 1 FROM ai_jobs lastj JOIN pub reqm ON reqm.id=lastj.message_id AND reqm.conversation_id=t.id AND reqm.sender_type='user'
 JOIN latest_request lr ON lr.conversation_id=t.id AND reqm.server_seq=lr.seq
 WHERE lastj.conversation_id=t.id AND lastj.id=n.job_id AND lastj.result_message_id=n.id AND lastj.status='completed'
 ) OR EXISTS (
 -- U-28 §2.7-3: 最新結果を生成したジョブが承認連鎖を確認できる user_approval
 -- 後継の場合は、対応先の利用者発言を当該後継を生んだ approval_grant として扱う。
 SELECT 1 FROM ai_jobs lastj
 JOIN latest_request lr ON lr.conversation_id=t.id
 JOIN pub gm ON gm.conversation_id=t.id AND gm.sender_type='user' AND gm.server_seq=lr.seq
 WHERE lastj.conversation_id=t.id AND lastj.id=n.job_id AND lastj.result_message_id=n.id AND lastj.status='completed'
 AND lastj.baton_source_type='user_approval'
 AND json_extract(gm.structured_actions_json,'$.kind')='approval_grant'
 AND json_extract(gm.structured_actions_json,'$.job_id')=lastj.baton_source_job_id
 )) THEN 'complete' ELSE 'unknown' END AS state
FROM threads t LEFT JOIN newest n ON n.conversation_id=t.id AND n.rn=1
LEFT JOIN jobs j ON j.conversation_id=t.id LEFT JOIN actors a ON a.conversation_id=t.id
ORDER BY updated DESC,t.id ASC LIMIT 1001`;

export async function readThreadIndex(db: D1Database, now: () => number): Promise<Response> {
  const { results } = await db.prepare(threadIndexSql).all<Record<string, unknown>>();
  const headers = { "Cache-Control": "private, no-store" };
  if (results.length > 1000)
    return Response.json({ error: "thread_index_too_large" }, { status: 422, headers });
  return Response.json(
    {
      version: 1,
      as_of: new Date(now()).toISOString(),
      items: results.map((row) => {
        const { actor_json, ...rest } = row;
        return { ...rest, actors: JSON.parse(String(actor_json)) };
      }),
    },
    { headers },
  );
}
