// Runs the real Hono case/board handlers, all app migrations and an in-memory SQLite database.
// The injected test identity is NOT a substitute for the separate Better Auth / Miniflare suite.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Hono } from "hono";
import { registerBoardRoutes } from "../src/board/routes.ts";

test("case HTTP entry, replay, revision conflicts, scope, true section states, bounded SQL calls", async (t) => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  const dir = new URL("../../../migrations/app/", import.meta.url);
  for (const file of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    sql.exec(readFileSync(new URL(file, dir), "utf8"));
  sql.exec(`INSERT INTO app_users(id,auth_subject_id,display_name,created_at,updated_at) VALUES('u','u','test','t','t');
    INSERT INTO projects(id,name,created_at,updated_at) VALUES('p','test','t','t');
    INSERT INTO ai_providers(id,provider_key,display_name,adapter_type,created_at,updated_at) VALUES('provider','mock','local','mock','t','t');
    INSERT INTO ai_members(id,name,provider_id,created_at,updated_at) VALUES('member','Test','provider','t','t');
    INSERT INTO conversations(id,scope_type,project_id,created_at,updated_at) VALUES('c','project_stream','p','t','t');
    INSERT INTO messages(id,conversation_id,project_id,server_seq,turn_seq,sender_type,content_md,created_at,updated_at) VALUES('msg','c','p',1,1,'user','Test','t','t');
    INSERT INTO ai_jobs(id,message_id,project_id,conversation_id,turn_group_id,turn_seq,target_member_id,provider_id,effective_config_hash,job_type,status,created_at,updated_at)
       VALUES('job','msg','p','c','msg',1,'member','provider','test','chat_reply','manual_review','t','t');`);
  let calls = 0;
  const statement = (source, bindings = []) => {
    const stmt = sql.prepare(source);
    const all = () => {
      calls++;
      if (stmt.columns().length) return { results: stmt.all(...bindings), meta: { changes: 0 } };
      return { results: [], meta: { changes: stmt.run(...bindings).changes } };
    };
    return {
      bind: (...binds) => statement(source, binds),
      first: () => {
        calls++;
        return stmt.get(...bindings) ?? null;
      },
      all,
      run: all,
    };
  };
  const d1 = {
    prepare: statement,
    batch: (queries) => {
      sql.exec("BEGIN");
      try {
        const results = queries.map((q) => q.all());
        sql.exec("COMMIT");
        return results;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("appUserId", "u");
    await next();
  });
  registerBoardRoutes(app);
  const req = (url, method = "GET", body) =>
    app.request(
      "https://example.test/api/v1" + url,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      },
      { APP_DB: d1 },
    );
  const input = {
    title: "test",
    state: "awaiting_action",
    waiting_on: "self",
    condition_kind: "event",
    condition_text: "reply",
    operation_id: "first",
  };
  const make = await req("/cases", "POST", input);
  assert.equal(make.status, 201);
  const row = await make.json();
  assert.equal(row.revision, 1);
  assert.deepEqual(await (await req("/cases", "POST", input)).json(), row);
  assert.equal((await req("/cases", "POST", { ...input, title: "other" })).status, 409);
  assert.equal(
    (
      await req("/cases/" + row.id, "PATCH", {
        base_revision: 7,
        operation_id: "bad",
        title: "lost",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await req("/cases/" + row.id, "PATCH", {
        base_revision: 1,
        operation_id: "edit",
        title: "new",
      })
    ).status,
    200,
  );
  assert.deepEqual(
    await (
      await req("/cases/" + row.id + "/state", "POST", {
        base_revision: 2,
        operation_id: "state",
        state: "stopped",
      })
    ).json(),
    { id: row.id, revision: 3 },
  );
  assert.equal(
    (
      await req("/cases", "POST", {
        ...input,
        condition_text: "multi\nline",
        operation_id: "bad-line",
      })
    ).status,
    400,
  );
  const global = await (await req("/board")).json();
  assert.equal(global.action_required_total, 2);
  assert.deepEqual(
    global.sections.map((b) => b.section),
    ["awaiting_action", "failed", "stopped", "review", "working", "completed"],
  );
  assert.equal(global.sections[2].cards[0].member_id, null);
  assert.equal(global.sections[3].cards[0].card_key, "job");
  const project = await (await req("/projects/p/board")).json();
  assert.equal(project.action_required_total, 1);
  assert.equal(project.all_action_required_total, 2);
  sql.exec(
    "INSERT INTO tasks(id,owner_type,owner_member_id,project_id,title,status,created_at,updated_at) VALUES('ai-task','ai_member','member','p','AI','todo','t','t'), ('private-task','user',NULL,'p','Private','todo','t','t')",
  );
  for (const [state, section] of Object.entries({
    in_progress: "working",
    todo: "working",
    deferred: "working",
    done: "completed",
    cancelled: "completed",
  })) {
    sql.prepare("UPDATE tasks SET status=? WHERE id='ai-task'").run(state);
    const head = await (await req("/projects/p/board")).json();
    assert.ok(
      head.sections.find((x) => x.section === section).cards.some((c) => c.card_key === "ai-task"),
    );
    assert.ok(!head.sections.some((x) => x.cards.some((c) => c.card_key === "private-task")));
  }
  for (const [status, section] of Object.entries({
    waiting_approval: "awaiting_action",
    failed: "failed",
    unresumable: "stopped",
    manual_review: "review",
    running: "working",
    handoff: "working",
    queued: "working",
    completed: "completed",
    cancelled: "completed",
  })) {
    sql.prepare("UPDATE ai_jobs SET status=? WHERE id='job'").run(status);
    const head = await (await req("/projects/p/board")).json();
    assert.ok(
      head.sections.find((b) => b.section === section).cards.some((c) => c.card_key === "job"),
    );
    if (status === "running")
      assert.equal(head.sections[5].cards.find((c) => c.card_key === "ai-task").seat.active, true);
  }
  calls = 0;
  await req("/board");
  const baseline = calls;
  for (let n = 0; n < 50; n++)
    assert.equal(
      (await req("/cases", "POST", { ...input, operation_id: "extra" + n })).status,
      201,
    );
  calls = 0;
  const many = await (await req("/board")).json();
  assert.equal(calls, baseline);
  assert.equal(many.action_required_total, 51);
  // These are local HTTP-handler checks, not a replacement for the authenticated
  // Miniflare checks. Turn FK enforcement on explicitly for deletion semantics.
  sql.exec("PRAGMA foreign_keys=ON");
  async function withReference(op) {
    sql
      .prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES(?,?,?,?)")
      .run(op, op, "t", "t");
    const created = await req("/cases", "POST", { ...input, project_id: op, operation_id: op });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    return { id, path: "/cases/" + id };
  }
  await t.test(
    "reference deletion through SQLite rejects the old HTTP base and accepts the new one",
    async () => {
      const { id, path } = await withReference("physical");
      sql.prepare("DELETE FROM projects WHERE id=?").run("physical");
      assert.equal(sql.prepare("SELECT revision FROM board_cases WHERE id=?").get(id).revision, 2);
      assert.equal(
        sql.prepare("SELECT project_id FROM board_cases WHERE id=?").get(id).project_id,
        null,
      );
      const patch = async (rev) =>
        req(path, "PATCH", {
          base_revision: rev,
          operation_id: "after-delete-" + rev,
          title: "changed",
        });
      assert.equal((await patch(1)).status, 409);
      const response = await patch(2);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { id, revision: 3 });
    },
  );
  await t.test("explicit HTTP clearing changes the stored version only once", async () => {
    const { id, path } = await withReference("explicit");
    const response = await req(path, "PATCH", {
      base_revision: 1,
      operation_id: "clear-explicit",
      project_id: null,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id, revision: 2 });
    assert.equal(sql.prepare("SELECT revision FROM board_cases WHERE id=?").get(id).revision, 2);
  });
});
