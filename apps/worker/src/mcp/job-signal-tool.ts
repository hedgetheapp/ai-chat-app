import { defaultWebCryptoSha256Hex as sha } from "@ai-chat-app/shared";
import { eligibleMessage } from "./candidate-scope";
import { type C, guarded, obj, q, reject, result, snap, str } from "./read-common";

// Keep the recipient and the conversation/project checks inside the live-grant query.
// The nonqueued arm never needs a messages row, even if the origin is no longer eligible.
const signalState = `, scoped AS (
 SELECT j.id,j.status,j.attempt_generation,j.cancel_requested,j.updated_at,
        j.message_id,j.conversation_id,j.project_id,j.turn_seq
 FROM ai_jobs j JOIN conv c ON c.id=j.conversation_id AND c.project_id IS j.project_id
 WHERE j.id=?6 AND j.target_member_id=?2)
 SELECT j.id,j.status,j.attempt_generation,j.updated_at,j.cancel_requested,m.content_md
 FROM scoped j JOIN messages m ON m.id=j.message_id AND m.conversation_id=j.conversation_id
 AND m.project_id IS j.project_id AND m.turn_seq=j.turn_seq AND ${eligibleMessage("m")}
 WHERE j.status='queued'
 UNION ALL
 SELECT j.id,j.status,j.attempt_generation,j.updated_at,NULL,NULL FROM scoped j
 WHERE j.status IN ('running','completed','failed','cancelled','unresumable','handoff','waiting_approval','manual_review')`;

type SignalRow = {
  id: string;
  status: string;
  attempt_generation: number;
  updated_at: string;
  cancel_requested: number | null;
  content_md: string | null;
};

export function runReadJobSignalState(c: C, raw: unknown) {
  return guarded(async () => {
    if (c.principal.qualification !== "viewer") reject("not_found");
    const id = str(obj(raw, ["job_id"]).job_id);
    const [read] = await c.db.batch<SignalRow>([q(c, signalState, id)]);
    const row = read?.results[0];
    if (!row) return reject("not_found");
    let data: Record<string, unknown>;
    if (row.status === "queued") {
      if (
        typeof row.content_md !== "string" ||
        !Number.isSafeInteger(row.attempt_generation) ||
        row.attempt_generation < 0 ||
        (row.cancel_requested !== 0 && row.cancel_requested !== 1)
      )
        return reject("snapshot_changed");
      data = {
        job_id: id,
        state: "queued",
        attempt_generation: row.attempt_generation,
        origin_fingerprint: await sha(row.content_md),
        cancel_requested: row.cancel_requested === 1,
      };
    } else {
      const state =
        row.status === "running"
          ? "claimed"
          : ["completed", "failed", "cancelled", "unresumable"].includes(row.status)
            ? "terminal"
            : "other";
      data = { job_id: id, state };
    }
    // Version the job on all three fields without exposing the raw generation or
    // underlying status in snapshot.objects for a classification-only response.
    const version = await sha(JSON.stringify([row.status, row.attempt_generation, row.updated_at]));
    return result(c, [await snap("job", id, version, data)], data, null);
  });
}
