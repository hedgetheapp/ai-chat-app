import { defaultWebCryptoSha256Hex as sha } from "@ai-chat-app/shared";
import {
  afterCandidateKey,
  availableCandidate,
  candidateStartKey,
  candidateJobs as jobs,
  eligibleMessage as ok,
} from "./candidate-scope";
import { bundle } from "./read-bundle";
import {
  binding,
  type C,
  cursor,
  fit,
  guarded,
  int,
  obj,
  position,
  q,
  type R,
  type Row,
  readCursor,
  readPosition,
  reject,
  result,
  snap,
  str,
  type V,
} from "./read-common";
import { canonicalJson, fingerprintOf } from "./snapshot";

const fields =
  "m.id,m.content_md,m.sender_type,m.sender_member_id,m.server_seq,m.turn_seq,m.created_at,m.job_id";
const hist = ` SELECT j.job_id AS owner,${fields} FROM selected j JOIN messages m ON m.conversation_id=j.conversation_id AND m.project_id IS j.project_id
 WHERE j.status='queued' AND j.cancel_requested=0 AND m.server_seq<=j.through_server_seq AND (m.turn_seq<j.turn_seq OR m.id=j.message_id)
 AND ${ok("m")} ORDER BY j.job_id,m.turn_seq,m.server_seq`;
async function chain(rows: Row[], trigger: unknown) {
  let h = await sha("");
  for (const m of rows)
    if (m.id !== trigger)
      h = await sha(
        h +
          canonicalJson([
            m.id,
            m.turn_seq,
            m.sender_type,
            m.sender_member_id,
            await sha(String(m.content_md)),
          ]),
      );
  return h;
}
export function runListCandidates(c: C, raw: unknown) {
  return guarded(async () => {
    const a = obj(raw ?? {}, ["project_id", "limit", "cursor"]),
      pid = a.project_id === undefined ? null : str(a.project_id),
      lim = int(a.limit ?? 20, 1, 50);
    const bind = await binding(c, ["list", pid]),
      pos = position(a.cursor, "list", bind);
    let last = candidateStartKey;
    if (pos !== null) {
      let key: unknown;
      try {
        key = JSON.parse(pos);
      } catch {
        reject("validation_error");
      }
      if (!Array.isArray(key) || key.length !== 3) reject("validation_error");
      last = [int(key[0], 0), str(key[1]), str(key[2])];
    }
    const sql =
      jobs +
      `,selected AS (SELECT * FROM jobs WHERE ${availableCandidate}
 AND ${afterCandidateKey} ORDER BY turn_seq,created_at,job_id LIMIT ?10) `;
    const args: V[] = [pid, ...last, lim + 1];
    const b = await c.db.batch<Row>([
      q(c, "SELECT 1 AS ok FROM viewer WHERE ?6 IS NULL OR ?6 IN (SELECT id FROM permitted)", pid),
      q(c, sql + "SELECT * FROM selected ORDER BY turn_seq,created_at,job_id", ...args),
      q(c, sql + hist, ...args),
    ]);
    if (!b[0]?.results.length) reject("not_found");
    const js = b[1]!.results,
      hs = b[2]!.results;
    const items = await Promise.all(
      js.slice(0, lim).map(async (j) => {
        const { pred, busy, through_server_seq, cancel_requested, ...rest } = j;
        const ref = {
          kind: "candidate",
          job_id: j.job_id,
          conversation_id: j.conversation_id,
          trigger_message_id: j.message_id,
          through_server_seq,
          history_fingerprint: await chain(
            hs.filter((m) => m.owner === j.job_id),
            j.message_id,
          ),
        };
        return {
          ...rest,
          blocked_by_predecessor: !!pred,
          blocked_by_same_member: !!busy,
          context_ref: ref,
        };
      }),
    );
    return fit(items.length, async (n) => {
      const kept = items.slice(0, n),
        lastJob = js[n - 1];
      return result(
        c,
        await Promise.all(
          kept.map((x, i) =>
            snap("candidate", String(js[i]!.job_id), String(js[i]!.updated_at), x),
          ),
        ),
        { source: "operational", items: kept },
        js.length > n && lastJob
          ? cursor(
              "list",
              bind,
              JSON.stringify([lastJob.turn_seq, lastJob.created_at, lastJob.job_id]),
            )
          : null,
      );
    });
  });
}
async function readMessages(c: C, s: R, p: R) {
  const cand = s.kind === "candidate",
    id = str(cand ? s.job_id : s.conversation_id),
    limit = int(p.limit ?? 50, 1, 100),
    after = int(p.after_server_seq ?? 0, 0);
  if ((cand || after > 0 || p.cursor !== undefined) && s.through_server_seq === undefined)
    reject("validation_error");
  const wanted = s.through_server_seq === undefined ? null : int(s.through_server_seq, 0);
  let rows: Row[], through: number, fp: string, convId: string;
  if (cand) {
    const expected = str(s.history_fingerprint),
      sql = jobs + ",selected AS (SELECT * FROM jobs WHERE job_id=?6) ";
    const b = await c.db.batch<Row>([
      q(c, sql + "SELECT * FROM selected", id),
      q(c, sql + hist, id),
    ]);
    const j = b[0]?.results[0];
    if (!j) reject("not_found");
    if (j.status !== "queued" || j.cancel_requested !== 0) reject("candidate_no_longer_available");
    through = Number(j.through_server_seq);
    convId = String(j.conversation_id);
    if (
      wanted !== through ||
      (s.conversation_id !== undefined && s.conversation_id !== convId) ||
      (s.trigger_message_id !== undefined && s.trigger_message_id !== j.message_id)
    )
      reject("snapshot_changed");
    rows = b[1]!.results.map(({ owner, ...m }) => m);
    fp = await chain(rows, j.message_id);
    if (fp !== expected || !rows.some((m) => m.id === j.message_id)) reject("snapshot_changed");
  } else {
    const b = await c.db.batch<Row>([
      q(c, "SELECT last_server_seq FROM conv WHERE id=?6", id),
      q(
        c,
        `SELECT ${fields} FROM conv c JOIN messages m ON c.id=m.conversation_id AND c.project_id IS m.project_id
 WHERE c.id=?6 AND m.server_seq<=COALESCE(?7,c.last_server_seq) AND ${ok("m")} ORDER BY m.turn_seq,m.server_seq`,
        id,
        wanted,
      ),
    ]);
    const cv = b[0]?.results[0];
    if (!cv) reject("not_found");
    const current = Number(cv.last_server_seq);
    through = wanted ?? current;
    if (through > current) reject("snapshot_changed");
    convId = id;
    rows = b[1]!.results;
    fp = await fingerprintOf(rows);
  }
  const kind = cand ? "candidate" : "conversation",
    v = await snap(kind, id, `through_server_seq=${through}`, {
      fp,
      body: await fingerprintOf(rows),
    });
  const bind = await binding(c, [kind, id, v]),
    at = await readPosition(c, p.cursor, kind, bind),
    seq = at === null ? after : int(Number(at), 1);
  if (at !== null && p.after_server_seq !== undefined && after !== seq) reject("validation_error");
  // Anchor the tuple in sorted history; server_seq alone need not be monotonic in turn order.
  const i = seq === 0 ? -1 : rows.findIndex((r) => r.server_seq === seq);
  if (seq !== 0 && i < 0) reject("snapshot_changed");
  const start = i + 1;
  return fit(Math.min(limit, rows.length - start), async (n) => {
    const messages = rows.slice(start, start + n);
    return result(
      c,
      [v],
      {
        kind,
        source: "app_db_canonical",
        conversation_id: convId,
        through_server_seq: through,
        ...(cand ? { job_id: id, history_fingerprint: fp } : {}),
        messages,
      },
      start + n < rows.length
        ? await readCursor(c, kind, bind, String(messages[n - 1]!.server_seq))
        : null,
    );
  });
}
async function document(c: C, s: R, p: R) {
  const id = str(s.document_id),
    rev = int(s.expected_revision, 1),
    limit = int(p.line_limit ?? 200, 1, 500);
  const d = await q(
    c,
    "SELECT d.id,d.project_id,d.title,d.doc_kind,d.revision,d.updated_at,d.content_md FROM documents d JOIN permitted p ON p.id=d.project_id WHERE d.doc_status='canonical' AND d.id=?6",
    id,
  ).first<Row>();
  if (!d) reject("not_found");
  if (d.revision !== rev) reject("snapshot_changed");
  const { content_md, ...meta } = d,
    body = String(content_md),
    digest = await sha(body),
    lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const v = await snap("document", id, `revision=${rev}`, { digest, ...meta });
  const bind = await binding(c, ["document", id, v]);
  const pos = await readPosition(c, p.cursor, "document", bind);
  // An explicit line range without a token is the existing §6.4 random-access form.
  // If a token is supplied it is mandatory evidence, never ignored or downgraded.
  const start = pos === null ? int(p.start_line ?? 1, 1) : int(Number(pos), 1);
  if (pos !== null && p.start_line !== undefined && int(p.start_line, 1) !== start)
    reject("validation_error");
  if (start > Math.max(1, lines.length)) reject("validation_error");
  const off = start - 1;
  return fit(Math.min(limit, lines.length - off), async (n) =>
    result(
      c,
      [v],
      {
        source: "app_db_canonical",
        ...meta,
        sha256: digest,
        total_lines: lines.length,
        start_line: start,
        line_count: n,
        content_md: lines.slice(off, off + n).join(""),
        next_start_line: off + n < lines.length ? start + n : null,
      },
      off + n < lines.length ? await readCursor(c, "document", bind, String(start + n)) : null,
    ),
  );
}
export function runReadContext(c: C, raw: unknown) {
  return guarded(async () => {
    const a = obj(raw, ["subject", "page", "part"]);
    if (!a.subject || typeof a.subject !== "object" || Array.isArray(a.subject))
      reject("validation_error");
    const k = (a.subject as R).kind;
    if (k === "document") {
      if (a.page !== undefined) reject("validation_error");
      return document(
        c,
        obj(a.subject, ["kind", "document_id", "expected_revision"]),
        obj(a.part ?? {}, ["start_line", "line_limit", "cursor"]),
      );
    }
    if (a.part !== undefined) reject("validation_error");
    if (k === "project_bundle")
      return bundle(
        c,
        obj(a.subject, ["kind", "project_id", "expected_config_hash", "expected_version"]),
        obj(a.page ?? {}, ["cursor", "limit"]),
      );
    if (k !== "candidate" && k !== "conversation") reject("validation_error");
    return readMessages(
      c,
      obj(
        a.subject,
        k === "candidate"
          ? [
              "kind",
              "job_id",
              "conversation_id",
              "trigger_message_id",
              "through_server_seq",
              "history_fingerprint",
            ]
          : ["kind", "conversation_id", "through_server_seq"],
      ),
      obj(a.page ?? {}, ["after_server_seq", "limit", "cursor"]),
    );
  });
}
