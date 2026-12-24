export const eligibleMessage = (m: string) =>
  `((${m}.sender_type='user' AND ${m}.delivery_status='accepted') OR (${m}.sender_type='ai_member' AND ${m}.delivery_status='completed'))`;
export const candidateJobs = `, jobs AS (SELECT j.id job_id,j.job_type,j.project_id,j.conversation_id,j.message_id,j.turn_seq,j.created_at,j.updated_at,
 j.effective_model,j.effective_effort,j.effective_config_hash,j.status,j.cancel_requested,t.server_seq through_server_seq,
 EXISTS(SELECT 1 FROM ai_jobs o WHERE o.conversation_id=c.id AND o.project_id IS c.project_id AND o.turn_seq<j.turn_seq
 AND o.status NOT IN ('completed','failed','cancelled','unresumable')) AS pred,
 EXISTS(SELECT 1 FROM ai_jobs o WHERE o.conversation_id=c.id AND o.project_id IS c.project_id AND o.target_member_id=j.target_member_id AND o.status='running') AS busy
 FROM ai_jobs j JOIN conv c ON c.id=j.conversation_id AND c.project_id IS j.project_id
 JOIN messages t ON t.id=j.message_id AND t.conversation_id=c.id AND t.project_id IS c.project_id AND t.turn_seq=j.turn_seq AND ${eligibleMessage("t")}
 WHERE j.target_member_id=?2) `;

/** Shared raw candidate set, before any page cursor or limit. Busy/predecessor are attributes. */
export const availableCandidate =
  "status='queued' AND cancel_requested=0 AND (?6 IS NULL OR project_id=?6)";

// Same baseline and keyset predicate as the existing list's first page.
export const candidateStartKey: [number, string, string] = [-1, "", ""];
export const afterCandidateKey = "(turn_seq,created_at,job_id)>(?7,?8,?9)";
