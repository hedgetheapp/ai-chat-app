import type { PushFenceBegin, PushFenceGuard, PushFenceResume } from "@ai-chat-app/shared";

export async function sha256Hex(value: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}
export type EndpointHash = (endpoint: string) => Promise<string>;

type Candidate = { id: string; endpoint: string };
export type Match = { status: "matched"; row: Candidate } | { status: "missing" | "ambiguous" };

export async function findEndpoint(
  db: D1Database,
  userId: string,
  fingerprint: string,
  hash: EndpointHash = sha256Hex,
): Promise<Match> {
  // The raw endpoints never leave the Worker. Scope the SQL read first.
  const { results } = await db
    .prepare(
      "SELECT id, endpoint FROM push_subscriptions WHERE user_id = ? AND channel = 'web_push'",
    )
    .bind(userId)
    .all<Candidate>();
  let match: Candidate | undefined;
  for (const row of results) {
    if ((await hash(row.endpoint)) !== fingerprint) continue;
    if (match) return { status: "ambiguous" };
    match = row;
  }
  return match ? { status: "matched", row: match } : { status: "missing" };
}

// 0039 is frozen. As with the existing non-deliverable manual receipts,
// use a private, namespaced inert receipt in notification_queue. It contains
// NO notification payload or provider credential. Its sent_at is non-null
// and its deliver_after cannot be a due date/lease/quiet/retry token.
// These permanent epochs MUST NOT be included in future queue retention.
const markerKind = "manual:push-fence";
const markerPrefix = "push-fence:";
export const isPushFenceKey = (key: string) => key.startsWith(markerPrefix);
type Phase = "ready" | "closing";
type Marker = { generation: number; phase: Phase; token: string };
type Fence = Marker & { key: string; exact: string | null };
type Stored = {
  id: string;
  user_id: string;
  dedupe_key: string;
  deliver_after: string;
  sent_at: string | null;
  created_at: string;
};

async function keyFor(userId: string, fingerprint: string) {
  return `${markerPrefix}${await sha256Hex(JSON.stringify([userId, fingerprint]))}`;
}
export async function readFence(
  db: D1Database,
  userId: string,
  fingerprint: string,
): Promise<Fence> {
  const key = await keyFor(userId, fingerprint);
  const { results } = await db
    .prepare(
      "SELECT id, user_id, dedupe_key, deliver_after, sent_at, created_at FROM notification_queue WHERE id = ? OR dedupe_key = ?",
    )
    .bind(key, key)
    .all<Stored>();
  if (!results.length) return { key, generation: 0, phase: "ready", token: "", exact: null };
  const [row] = results;
  if (
    results.length !== 1 ||
    !row ||
    row.id !== key ||
    row.dedupe_key !== key ||
    row.user_id !== userId ||
    row.deliver_after !== markerKind ||
    !row.sent_at
  )
    throw new Error("Invalid push fence");
  const separator = row.created_at.indexOf("#");
  if (separator < 0) throw new Error("Invalid push fence");
  const value: unknown = JSON.parse(row.created_at.slice(separator + 1));
  if (
    !value ||
    typeof value !== "object" ||
    !("generation" in value) ||
    typeof value.generation !== "number" ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !("phase" in value) ||
    (value.phase !== "ready" && value.phase !== "closing") ||
    !("token" in value) ||
    typeof value.token !== "string" ||
    !value.token
  )
    throw new Error("Invalid push fence");
  return {
    key,
    generation: value.generation,
    phase: value.phase,
    token: value.token,
    exact: row.created_at,
  };
}

export function observation(fence: Fence) {
  return { generation: fence.generation, phase: fence.phase };
}

// The guard is evaluated in the SAME write statement as registration/deletion.
// A prior JS read is not the fence. If another request advances the generation
// after this read, exact-marker CAS makes the stale mutation affect zero rows.
export function fenceGuard(userId: string, fence: Fence) {
  return fence.exact === null
    ? {
        sql: "NOT EXISTS (SELECT 1 FROM notification_queue WHERE id = ? OR dedupe_key = ?)",
        args: [fence.key, fence.key],
      }
    : {
        sql: "EXISTS (SELECT 1 FROM notification_queue WHERE id = ? AND dedupe_key = ? AND user_id = ? AND deliver_after = ? AND sent_at IS NOT NULL AND created_at = ?)",
        args: [fence.key, fence.key, userId, markerKind, fence.exact],
      };
}

function markerWrite(
  db: D1Database,
  userId: string,
  previous: Fence,
  next: Marker,
  now: number,
  returning = false,
) {
  const stamp = new Date(now).toISOString();
  const exact = `${stamp}#${JSON.stringify(next)}`;
  const suffix = returning ? " RETURNING id" : "";
  const statement =
    previous.exact === null
      ? db
          .prepare(`INSERT INTO notification_queue
       (id,user_id,kind,title,body,target_path,dedupe_key,deliver_after,sent_at,created_at)
       VALUES (?,?,'approval_waiting','','','/',?,?,?,?) ON CONFLICT DO NOTHING${suffix}`)
          .bind(previous.key, userId, previous.key, markerKind, stamp, exact)
      : db
          .prepare(
            `UPDATE notification_queue SET created_at = ? WHERE id = ? AND dedupe_key = ? AND user_id = ? AND deliver_after = ? AND sent_at IS NOT NULL AND created_at = ?${suffix}`,
          )
          .bind(exact, previous.key, previous.key, userId, markerKind, previous.exact);
  return { statement, exact };
}
async function change(db: D1Database, userId: string, previous: Fence, next: Marker, now: number) {
  const result = await markerWrite(db, userId, previous, next, now).statement.run();
  return result.meta.changes === 1;
}

// Preserve the existing ID-only API, including old Web clients. When an
// explicit Web Push DELETE finishes even through that API, the epoch and the
// exact row deletion commit in one D1 batch. No prepared old POST can revive it.
// The guarded multi-step W1-4 flow remains closed until its own completion.
export async function legacyWebDelete(
  db: D1Database,
  userId: string,
  row: Candidate,
  now: number,
  hash: EndpointHash,
) {
  const fingerprint = await hash(row.endpoint);
  const current = await readFence(db, userId, fingerprint);
  if (current.phase !== "ready" || current.generation === Number.MAX_SAFE_INTEGER) return false;
  const match = await findEndpoint(db, userId, fingerprint, hash);
  if (match.status !== "matched" || match.row.id !== row.id || match.row.endpoint !== row.endpoint)
    return false;
  const next: Marker = {
    generation: current.generation + 1,
    phase: "ready",
    token: crypto.randomUUID(),
  };
  const write = markerWrite(db, userId, current, next, now, true);
  const gate = fenceGuard(userId, { ...current, ...next, exact: write.exact });
  const [advanced, deleted] = await db.batch([
    write.statement,
    db
      .prepare(`DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?
      AND channel = 'web_push' AND endpoint = ? AND ${gate.sql} RETURNING id`)
      .bind(row.id, userId, row.endpoint, ...gate.args),
  ]);
  return advanced?.results.length === 1 && deleted?.results.length === 1;
}

function sameRevocation(fence: Fence, guard: PushFenceGuard) {
  return fence.generation === guard.generation && fence.token === guard.token;
}
export function ownsClosing(fence: Fence, guard: PushFenceGuard) {
  return fence.phase === "closing" && sameRevocation(fence, guard);
}

// G2 only: re-acquire the existing closing guard in a dedicated explicit
// recovery operation. Neither the epoch nor its token is changed, and the
// normal lookup never returns the token. A lost response has no side effect.
export async function resumeFence(
  db: D1Database,
  userId: string,
  input: PushFenceResume,
  hash: EndpointHash,
): Promise<PushFenceGuard | null> {
  const current = await readFence(db, userId, input.fingerprint);
  if (current.phase !== "closing" || current.generation !== input.generation) return null;
  const match = await findEndpoint(db, userId, input.fingerprint, hash);
  if (match.status !== "matched" || match.row.id !== input.id) return null;
  // Recheck the marker after the asynchronous fingerprint identification.
  // An already-completed or superseded epoch must not grant a closing guard.
  const latest = await readFence(db, userId, input.fingerprint);
  if (
    latest.exact !== current.exact ||
    !ownsClosing(latest, {
      fingerprint: input.fingerprint,
      generation: current.generation,
      token: current.token,
    })
  )
    return null;
  return { fingerprint: input.fingerprint, generation: current.generation, token: current.token };
}

export async function beginFence(
  db: D1Database,
  userId: string,
  input: PushFenceBegin,
  now: number,
  hash: EndpointHash,
) {
  const { fingerprint, expected_generation: previous, token } = input;
  if (previous === Number.MAX_SAFE_INTEGER) return null;
  const generation = previous + 1;
  const current = await readFence(db, userId, fingerprint);
  // Retrying the same operation after a lost response is safe even if its
  // cleanup already finished. A stale token can never move the epoch back.
  if (current.generation === generation && current.token === token) return observation(current);
  if (current.generation !== previous || current.phase !== "ready") return null;
  if ((await findEndpoint(db, userId, fingerprint, hash)).status === "ambiguous") return null;
  const next: Marker = { generation, phase: "closing", token };
  if (await change(db, userId, current, next, now)) return observation({ ...current, ...next });
  const latest = await readFence(db, userId, fingerprint);
  return latest.generation === generation && latest.token === token ? observation(latest) : null;
}

export async function finishFence(
  db: D1Database,
  userId: string,
  guard: PushFenceGuard,
  now: number,
  hash: EndpointHash,
) {
  const current = await readFence(db, userId, guard.fingerprint);
  if (!sameRevocation(current, guard)) return null;
  if (current.phase === "ready") return observation(current);
  // No versioned or legacy registration can write this fingerprint while
  // closing. A missing lookup stays missing until this exact CAS reopens it.
  if ((await findEndpoint(db, userId, guard.fingerprint, hash)).status !== "missing") return null;
  const next: Marker = { generation: current.generation, phase: "ready", token: current.token };
  if (await change(db, userId, current, next, now)) return observation({ ...current, ...next });
  const latest = await readFence(db, userId, guard.fingerprint);
  return sameRevocation(latest, guard) && latest.phase === "ready" ? observation(latest) : null;
}
