import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../src/env";
import { registerRunnerJobRoutes } from "../src/jobs/runner-api";

vi.mock("../src/jobs/baton", () => ({ processPendingHandoffs: async () => {} }));
vi.mock("../src/conversations/auxiliary-context", () => ({
  assembleAuxiliaryContext: async () => ({ kind: "ok", context: null }),
}));
vi.mock("../src/web-sync-notify", () => ({ notifyConversationChanged: async () => {} }));

// D1 部分だけを置き換える。特に provider 行は SELECT した列だけを返す。
function claimDb(provider: Record<string, string | number | null>) {
  const job = {
    id: "job-u6",
    provider_id: "provider-u6",
    job_type: "chat",
    status: "queued",
    conversation_id: "conversation-u6",
    target_member_id: "member-u6",
    message_id: "message-u6",
    lease_token: null,
    attempt_generation: 0,
    turn_seq: 1,
    effective_config_hash: "test",
    history_cutoff_turn_seq: null,
    history_cutoff_server_seq: null,
    base_history_fingerprint: null,
  };
  class Stmt {
    readonly sql: string;
    constructor(sql: string) {
      this.sql = sql;
    }
    bind(..._values: unknown[]) {
      return this;
    }
    async first() {
      const match = /^SELECT (.+) FROM ai_providers WHERE id = \?$/.exec(this.sql.trim());
      if (!match?.[1]) throw new Error("unexpected first");
      return Object.fromEntries(
        match[1]
          .split(",")
          .map((s) => s.trim())
          .filter((k) => Object.hasOwn(provider, k))
          .map((k) => [k, provider[k]]),
      );
    }
    async all() {
      if (this.sql.includes("SELECT j.* FROM ai_jobs j")) return { results: [job], meta: {} };
      if (this.sql.includes("FROM messages WHERE conversation_id"))
        return { results: [], meta: {} };
      throw new Error("unexpected all");
    }
  }
  return {
    prepare: (sql: string) => new Stmt(sql),
    batch: async (stmts: Stmt[]) =>
      stmts.map(({ sql }) => {
        if (sql.includes("UPDATE tasks")) return { results: [], meta: { changes: 0 } };
        if (sql.includes("UPDATE ai_jobs AS j") && sql.includes("RETURNING *")) {
          return {
            results: [{ ...job, status: "running", attempt_generation: 1 }],
            meta: { changes: 1 },
          };
        }
        throw new Error("unexpected batch statement");
      }),
  };
}

describe("runner claim: provider replay mode", () => {
  const cases: [string, string, string | null | undefined, string][] = [
    ["generic HTTP key", "non_plan_fixture", "openai_http", "client_history_replay"],
    ["existing plan", "chatgpt_plan", null, "client_history_replay"],
    ["legacy projection without adapter_type", "chatgpt_plan", undefined, "client_history_replay"],
    ["other + NULL", "other_fixture", null, "fresh_initial"],
    ["other + absent", "other_fixture", undefined, "fresh_initial"],
  ];
  it.each(cases)("%s", async (_name, key, adapter, expected) => {
    const db = claimDb({
      provider_key: key,
      supports_server_session: 0,
      ...(adapter === undefined ? {} : { adapter_type: adapter }),
    });
    const app = new Hono<AppEnv>();
    registerRunnerJobRoutes(app);
    const response = await app.request(
      "/api/v1/runner/jobs/claim",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runner_id: "runner-u6" }),
      },
      { APP_DB: db as unknown as D1Database },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      job: { id: "job-u6", provider_key: key },
      session_plan: { mode: expected, provider_session_id: null, execution_session_id: null },
    });
  });
});
