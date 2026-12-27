import { DatabaseSync } from "node:sqlite";
import { extractDocumentSummary } from "@ai-chat-app/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleAuxiliaryContext } from "../src/conversations/auxiliary-context";
import type { JobRow } from "../src/jobs/shared";

// Use real SQL selection and ordering, but no Worker binding or live database.
// Lesson selection is orthogonal; mount its empty fixture at the module boundary.
vi.mock("../src/lessons/recall", () => ({
  listRecallCandidates: async () => ({ eligible: true, index: [], auto: [], auto_overflow: [] }),
}));

const bytes = (v: string) => Buffer.byteLength(v, "utf8");
const cap = 65536;
const time = "2026-01-01T00:00:00Z";
const scopeId = "p";
type Row = { id: string; title: string; content_md: string; updated_at: string; revision: number };
function row(id: string, content_md: string, title = id, updated_at = time): Row {
  return { id, title, content_md, updated_at, revision: 7 };
}
function bodyOf(n: number): string {
  const start = '日本語😀"\\';
  return start + "x".repeat(n - bytes(start));
}
const legacy = ({ id, title, content_md, updated_at }: Row) => ({
  id,
  title,
  content_md,
  updated_at,
});
const meta = ({ id, title, content_md, revision }: Row) => ({
  id,
  title,
  revision,
  content_bytes: bytes(content_md),
});
const full = (r: Row) => ({
  ...meta(r),
  content_mode: "full",
  content_md: r.content_md,
  updated_at: r.updated_at,
});
const summary = (r: Row) => ({
  ...meta(r),
  content_mode: "summary",
  summary: extractDocumentSummary(r.content_md),
  updated_at: r.updated_at,
});
const root = { id: "root", sender_type: "user", sender_member_id: null, content_md: "root text" };

let sql: DatabaseSync;
beforeEach(() => {
  sql = new DatabaseSync(":memory:");
  sql.exec(
    [
      "CREATE TABLE conversations (id, scope_type, project_id, parent_conversation_id, root_message_id)",
      "CREATE TABLE messages (id, structured_actions_json, conversation_id, project_id, sender_type, sender_member_id, content_md)",
      "CREATE TABLE project_members (project_id, member_id, is_active)",
      "CREATE TABLE documents (id, project_id, doc_status, is_pinned_context, title, content_md, updated_at, revision)",
      "INSERT INTO conversations VALUES ('c','project_stream','p',NULL,NULL)",
      "INSERT INTO messages VALUES ('msg',NULL,'c','p','user',NULL,'msg text'),('root',NULL,'parent','p','user',NULL,'root text')",
      "INSERT INTO project_members VALUES ('p','m',1)",
    ].join(";"),
  );
});
afterEach(() => sql.close());

function add(r: Row) {
  sql
    .prepare("INSERT INTO documents VALUES (?,?,'canonical',1,?,?,?,?)")
    .run(r.id, scopeId, r.title, r.content_md, r.updated_at, r.revision);
}
async function assemble(gate?: boolean) {
  function bind(query: string) {
    return {
      bind:
        (...args: string[]) =>
        () =>
          sql.prepare(query).all(...args),
    };
  }
  const db = {
    prepare: bind,
    batch: async (statements: (() => unknown[])[]) =>
      statements.map((read) => ({ results: read() })),
  } as unknown as D1Database;
  const job = {
    conversation_id: "c",
    message_id: "msg",
    project_id: scopeId,
    target_member_id: "m",
  } as JobRow;
  const result = await assembleAuxiliaryContext(
    db,
    job,
    gate === undefined ? undefined : { pinnedCaps: gate, contextFetch: false, crossrefV2: false },
  );
  if (result.kind !== "ok") throw new Error(`unexpected claim failure: ${result.reason}`);
  return result;
}
function thread() {
  sql.exec(
    "UPDATE conversations SET scope_type='thread',parent_conversation_id='parent',root_message_id='root'",
  );
}

describe("S2: pinned payload from claim assembly", () => {
  it("uses original UTF-8 bytes, respects SQL priority, and does not charge summaries", async () => {
    const at = row("z", bodyOf(32768), "at", "2026-01-02T00:00:00Z");
    const over = row("a", bodyOf(32769));
    const small = row("b", bodyOf(24));
    [small, over, at].forEach(add);
    const result = await assemble(true);
    expect(result.context).toEqual({ project_documents: [full(at), summary(over), full(small)] });
    expect(result.pinned_snapshot).toEqual(
      [at, over, small].map(({ id, revision }) => ({ id, revision })),
    );
  });

  it("keeps exactly 48 KiB, skips the one-byte-over candidate and still fits a later document", async () => {
    const a = row("a", bodyOf(32768));
    const b = row("b", bodyOf(16385));
    const c = row("c", bodyOf(16384));
    const d = row("d", "x");
    [a, b, c, d].forEach(add);
    expect((await assemble(true)).context).toEqual({
      project_documents: [full(a), summary(b), full(c), summary(d)],
    });
  });

  it("keeps explicit null for a document without an extractable summary", async () => {
    const r = row("a", `# ${bodyOf(32768)}`);
    add(r);
    const result = await assemble(true);
    expect(result.context).toEqual({
      project_documents: [{ ...meta(r), content_mode: "summary", summary: null, updated_at: time }],
    });
  });

  it.each([0, 1])("measures the exact compact JSON array at 65536 + %i bytes", async (extra) => {
    const a = row("a", bodyOf(1000));
    const b = row("b", bodyOf(2000), '境界"\\');
    const gap = cap - bytes(JSON.stringify([full(a), full(b)]));
    b.title += "k".repeat(gap + extra);
    expect(bytes(JSON.stringify([full(a), full(b)]))).toBe(cap + extra);
    add(b);
    add(a);
    const result = await assemble(true);
    expect(result.context).toEqual({ project_documents: [full(a), extra ? summary(b) : full(b)] });
    expect(bytes(JSON.stringify(result.context?.project_documents))).toBeLessThanOrEqual(cap);
  });

  it("demotes tail full entries before removing any, including when escaping inflates body JSON", async () => {
    const a = row("a", bodyOf(32768));
    const b = row("b", '"\\'.repeat(8150));
    const c = row("c", "終".repeat(32769));
    [a, b, c].forEach(add);
    expect(bytes(JSON.stringify([full(a), full(b), summary(c)]))).toBeGreaterThan(cap);
    expect((await assemble(true)).context).toEqual({
      project_documents: [full(a), summary(b), summary(c)],
    });
  });

  it.each(["project_stream", "thread"])(
    "removes only tail metadata in %s; no omitted bodies anywhere",
    async (scope) => {
      if (scope === "thread") thread();
      // Realistic short titles; many rows push the serialized summary array over budget.
      const all = Array.from({ length: 250 }, (_, i) => {
        const id = `d${String(i).padStart(3, "0")}`;
        return row(id, `[[BODY-${id}]] ${bodyOf(400)}`, `資料${id}`);
      });
      all.slice().reverse().forEach(add);
      const output = await assemble(true);
      const expected = all.map(summary);
      let keep = expected.length;
      while (keep && bytes(JSON.stringify(expected.slice(0, keep))) > cap) --keep;
      expect(keep).toBeGreaterThan(0);
      expect(keep).toBeLessThan(all.length - 1);
      expect(output.context).toEqual({
        ...(scope === "thread" ? { root_message: root } : {}),
        project_documents: expected.slice(0, keep),
        project_documents_omitted: all.slice(keep).map(meta),
      });
      expect(output.pinned_snapshot).toEqual(all.map(({ id, revision }) => ({ id, revision })));
      const wire = JSON.stringify(output.context);
      for (const r of all.slice(keep)) expect(wire).not.toContain(`[[BODY-${r.id}]]`);
      expect(bytes(JSON.stringify(output.context?.project_documents))).toBeLessThanOrEqual(cap);
    },
  );

  it("omits even the first summary when it cannot fit; claim is still usable", async () => {
    const a = row("a", "private-body-marker", "名".repeat(22000));
    add(a);
    const result = await assemble(true);
    expect(result.context).toEqual({ project_documents: [], project_documents_omitted: [meta(a)] });
    expect(JSON.stringify(result)).not.toContain(a.content_md);
  });

  it.each(["project_stream", "thread"])(
    "legacy %s is byte-equivalent with false and absent gate",
    async (scope) => {
      if (scope === "thread") thread();
      const a = row("a", bodyOf(33000));
      const b = row("b", bodyOf(33000));
      [b, a].forEach(add);
      const expected = {
        ...(scope === "thread" ? { root_message: root } : {}),
        project_documents: [legacy(a), legacy(b)],
      };
      for (const gate of [false, undefined]) {
        const result = await assemble(gate);
        expect(result.context).toEqual(expected);
        expect(JSON.stringify(result.context)).toBe(JSON.stringify(expected));
        expect(result.pinned_snapshot).toEqual(
          [a, b].map(({ id, revision }) => ({ id, revision })),
        );
      }
    },
  );

  it("does not leak unassigned documents or create an empty project block", async () => {
    expect(await assemble(true)).toEqual({ kind: "ok", context: null });
    add(row("a", "secret"));
    sql.exec("UPDATE project_members SET is_active=0");
    expect(await assemble(true)).toEqual({ kind: "ok", context: null });
    thread();
    expect(await assemble(true)).toEqual({ kind: "ok", context: { root_message: root } });
  });
});
