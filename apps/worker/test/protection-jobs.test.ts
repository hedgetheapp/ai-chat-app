import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { afterAll, expect, test } from "vitest";
import type { AppEnv } from "../src/env";
import { registerProtectionJobs } from "../src/settings/protection-jobs";

const db = new DatabaseSync(":memory:");
afterAll(() => db.close());
db.exec(`
CREATE TABLE ai_providers(id TEXT);
CREATE TABLE ai_members(id TEXT,name TEXT,provider_id TEXT);
CREATE TABLE projects(id TEXT,name TEXT);
CREATE TABLE messages(id TEXT,content_md TEXT);
CREATE TABLE tasks(id TEXT,project_id TEXT,linked_job_id TEXT,title TEXT);
CREATE TABLE ai_jobs(id TEXT,provider_id TEXT,target_member_id TEXT,status TEXT,created_at TEXT,started_at TEXT,project_id TEXT,message_id TEXT,job_type TEXT);
INSERT INTO ai_providers VALUES ('old'),('new'),('empty');
INSERT INTO ai_members VALUES ('m','現在名','new'),('n','他','old');
INSERT INTO projects VALUES ('p','開発');
INSERT INTO messages VALUES ('x','  抜粋  '),('w','  ');
INSERT INTO tasks VALUES ('2','p','a','後'),('1','p','a','代表'),('0','other','a','別');
INSERT INTO ai_jobs VALUES
 ('b','old','m','handoff','2','3',null,'x','chat_reply'),
 ('a','old','m','running','2','2','p','x','chat_reply'),
 ('c','old','n','queued','1',null,null,'w','chat_reply'),
 ('d','new','m','queued','3',null,null,null,'chat_reply'),
 ('e','old','m','completed','4','5','p','x','chat_reply');
`);
const app = new Hono<AppEnv>();
registerProtectionJobs(app);
const read = (target: string) =>
  app.request(
    "/api/v1/" + target + "/protection-jobs",
    {},
    {
      APP_DB: {
        prepare: (sql: string) => ({
          bind: (id: string) => ({ all: async () => ({ results: db.prepare(sql).all(id) }) }),
        }),
      },
    },
  );
test("固定接続・順序・2区分・代表タイトルと現在名", async () => {
  expect(await (await read("providers/old")).json()).toEqual({
    counts: { queued: 1, working: 2 },
    jobs: [
      {
        id: "c",
        title: "chat_reply",
        status: "queued",
        created_at: "1",
        started_at: null,
        project_name: null,
        target_member_name: "他",
      },
      {
        id: "a",
        title: "代表",
        status: "running",
        created_at: "2",
        started_at: "2",
        project_name: "開発",
        target_member_name: "現在名",
      },
      {
        id: "b",
        title: "抜粋",
        status: "handoff",
        created_at: "2",
        started_at: "3",
        project_name: null,
        target_member_name: "現在名",
      },
    ],
  });
});
test("固定メンバー・対象外除外と件数", async () => {
  expect(await (await read("members/m")).json()).toMatchObject({
    counts: { queued: 1, working: 2 },
    jobs: [{ id: "a" }, { id: "b" }, { id: "d" }],
  });
});
test("0件と不存在は異なる", async () => {
  expect(await (await read("providers/empty")).json()).toEqual({
    counts: { queued: 0, working: 0 },
    jobs: [],
  });
  expect((await read("members/missing")).status).toBe(404);
});
