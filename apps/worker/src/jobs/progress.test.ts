import { Hono } from "hono";
import { describe, expect, test, vi } from "vitest";
import type { AppEnv } from "../env";
import { registerProgressRoutes } from "./progress";

type JobRow = {
  id: string;
  conversation_id: string;
  status: string;
  lease_token: string;
  attempt_generation: number;
};

type ProgressRow = {
  job_id: string;
  attempt_generation: number;
  accepted_seq: number;
  kind: string;
  phase: string | null;
  live_text: string | null;
  updated_at: string;
};

type HubCall = { url: string; body: Record<string, unknown> };

function createFakeDb(initialJobs: JobRow[]) {
  const jobs = new Map<string, JobRow>(initialJobs.map((j) => [j.id, { ...j }]));
  const progress = new Map<string, ProgressRow>();
  let progressWrites = 0;

  const db = {
    jobs,
    progress,
    get progressWrites() {
      return progressWrites;
    },
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async all() {
          if (sql.includes("FROM app_users")) {
            return { results: [{ id: "user-1" }] };
          }
          return { results: [] };
        },
        async first() {
          if (sql.includes("FROM job_live_progress")) {
            const jobId = String(args[0]);
            const row = progress.get(jobId);
            if (!row) return null;
            if (sql.includes("attempt_generation = ?") && row.attempt_generation !== args[1]) {
              return null;
            }
            return { ...row };
          }
          if (sql.includes("FROM ai_jobs")) {
            const jobId = String(args[0]);
            const job = jobs.get(jobId);
            if (!job) return null;
            if (sql.includes("status = 'running'")) {
              const leaseToken = args[1];
              const generation = args[2];
              if (
                job.status !== "running" ||
                job.lease_token !== leaseToken ||
                job.attempt_generation !== generation
              ) {
                return null;
              }
            }
            return { conversation_id: job.conversation_id };
          }
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO job_live_progress")) {
            const [
              jobId,
              gen,
              seq,
              kind,
              phase,
              liveText,
              updatedAt,
              checkId,
              leaseToken,
              checkGen,
            ] = args as [
              string,
              number,
              number,
              string,
              string | null,
              string | null,
              string,
              string,
              string,
              number,
            ];

            const job = jobs.get(checkId);
            if (
              !job ||
              job.status !== "running" ||
              job.lease_token !== leaseToken ||
              job.attempt_generation !== checkGen
            ) {
              return { meta: { changes: 0 } };
            }

            const existing = progress.get(jobId);
            if (!existing) {
              progress.set(jobId, {
                job_id: jobId,
                attempt_generation: gen,
                accepted_seq: seq,
                kind,
                phase,
                live_text: liveText,
                updated_at: updatedAt,
              });
              progressWrites += 1;
              return { meta: { changes: 1 } };
            }

            if (sql.includes("ON CONFLICT(job_id) DO NOTHING")) {
              return { meta: { changes: 0 } };
            }

            const seqOk = existing.attempt_generation !== gen || existing.accepted_seq < seq;
            if (!seqOk) {
              return { meta: { changes: 0 } };
            }

            if (sql.includes("job_live_progress.attempt_generation IS ?")) {
              const [prevGen, prevKind, prevPhase, prevText] = args.slice(10) as [
                number,
                string,
                string | null,
                string | null,
              ];
              if (
                existing.attempt_generation !== prevGen ||
                existing.kind !== prevKind ||
                existing.phase !== prevPhase ||
                existing.live_text !== prevText
              ) {
                return { meta: { changes: 0 } };
              }
            }

            progress.set(jobId, {
              job_id: jobId,
              attempt_generation: gen,
              accepted_seq: seq,
              kind,
              phase,
              live_text: liveText,
              updated_at: updatedAt,
            });
            progressWrites += 1;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };

  return db;
}

function setup(opts: { liveMode?: string; webSyncMode?: string; initialJobs?: JobRow[] }) {
  let currentMs = Date.parse("2026-12-27T00:00:00.000Z");
  const db = createFakeDb(
    opts.initialJobs ?? [
      {
        id: "job-1",
        conversation_id: "conv-1",
        status: "running",
        lease_token: "lease-1",
        attempt_generation: 1,
      },
    ],
  );
  const hubCalls: HubCall[] = [];
  const env = {
    APP_DB: db,
    WEB_SYNC_MODE: opts.webSyncMode ?? "primary",
    ...(opts.liveMode !== undefined ? { LIVE_PROGRESS_MODE: opts.liveMode } : {}),
    WEB_SYNC_HUB: {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(url: string, init?: { body?: string }) {
          hubCalls.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
          return new Response(null, { status: 200 });
        },
      }),
    },
  } as unknown as AppEnv["Bindings"];

  const app = new Hono<AppEnv>();
  registerProgressRoutes(app, { now: () => currentMs });

  const post = async (jobId: string, body: Record<string, unknown>) => {
    const res = await app.request(
      `https://app.example.com/api/v1/runner/jobs/${jobId}/progress`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  return {
    db,
    hubCalls,
    post,
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    notifyCalls: () => hubCalls.filter((c) => c.url.endsWith("/notify")),
    liveCalls: () => hubCalls.filter((c) => c.url.endsWith("/live")),
  };
}

describe("progress route live-progress mode branches", () => {
  test("off：現行と同一の応答（snapshot 識別子なし）・毎回書込み・changed のみ通知", async () => {
    const s = setup({ liveMode: "off" });

    const r1 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 1,
      kind: "phase",
      phase: "thinking",
    });
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({ accepted: true });

    // 4秒未満でも毎回 D1 へ書く
    s.advanceMs(500);
    const r2 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 2,
      kind: "public_summary",
      text: "step 1",
    });
    expect(r2.json).toEqual({ accepted: true });
    expect(s.db.progressWrites).toBe(2);
    expect(s.notifyCalls()).toHaveLength(2);
    expect(s.liveCalls()).toHaveLength(0);
  });

  test("shadow：書込みと changed は現行どおりで Hub へ deliver:false が届き、一致計測ログが残る", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ liveMode: "shadow" });

      const r1 = await s.post("job-1", {
        lease_token: "lease-1",
        attempt_generation: 1,
        seq: 1,
        kind: "public_summary",
        text: "private-shadow-text",
      });
      expect(r1.status).toBe(200);
      expect(r1.json).toEqual({ accepted: true });
      expect(s.db.progressWrites).toBe(1);
      expect(s.notifyCalls()).toHaveLength(1);
      expect(s.liveCalls()).toHaveLength(1);
      expect(s.liveCalls()[0]?.body).toEqual({
        conversation_id: "conv-1",
        job_id: "job-1",
        attempt_generation: 1,
        seq: 1,
        kind: "public_summary",
        phase: null,
        live_text: "private-shadow-text",
        updated_at: "2026-12-27T00:00:00.000Z",
        deliver: false,
      });

      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).toContain("live_progress_shadow_match");
      expect(logged).not.toContain("private-shadow-text");
    } finally {
      spy.mockRestore();
    }
  });

  test("on：（a）初回書込み・4秒未満スキップ時の snapshot 実値・（b）4秒経過後の変化・（c）resend 書込み", async () => {
    const s = setup({ liveMode: "on", webSyncMode: "primary" });

    // (a) その世代の最初の進捗 → 書込み＋changed＋/live(deliver:true)＋snapshot実値
    const r1 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 1,
      kind: "phase",
      phase: "thinking",
    });
    expect(r1.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 1 });
    expect(s.db.progressWrites).toBe(1);
    expect(s.notifyCalls()).toHaveLength(1);
    expect(s.liveCalls()).toHaveLength(1);
    expect(s.liveCalls()[0]?.body.deliver).toBe(true);

    // 4秒未満の変化（resend なし） → D1 へ書かない・changed なし・/live は配信・snapshot は保存済み実値(1,1)
    s.advanceMs(1_000);
    const r2 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 2,
      kind: "public_summary",
      text: "step 2",
    });
    expect(r2.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 1 });
    expect(s.db.progressWrites).toBe(1);
    expect(s.notifyCalls()).toHaveLength(1);
    expect(s.liveCalls()).toHaveLength(2);
    expect(s.liveCalls()[1]?.body.seq).toBe(2);
    expect(s.liveCalls()[1]?.body.deliver).toBe(true);

    // 所有権不一致（4秒未満スキップ経路） → accepted:false、/live 送らない、snapshot は両方 null（拒否された要求へは開示しない）
    const rBad = await s.post("job-1", {
      lease_token: "wrong-lease",
      attempt_generation: 1,
      seq: 3,
      kind: "public_summary",
      text: "step 3",
    });
    expect(rBad.json).toEqual({ accepted: false, snapshot_generation: null, snapshot_seq: null });
    expect(s.db.progressWrites).toBe(1);
    expect(s.liveCalls()).toHaveLength(2);

    // (c) resend===true で保存済み seq(1) < 3 → 経過時間(1s)によらず書く
    const r3 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 3,
      kind: "public_summary",
      text: "step 3",
      resend: true,
    });
    expect(r3.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 3 });
    expect(s.db.progressWrites).toBe(2);
    expect(s.notifyCalls()).toHaveLength(2); // 表示内容が phase→public_summary へ変わったため changed
    expect(s.liveCalls()).toHaveLength(3);

    // resend===true で保存済み seq(3) === 3 → 書かない（冪等）
    const r3Dup = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 3,
      kind: "public_summary",
      text: "step 3",
      resend: true,
    });
    expect(r3Dup.json).toEqual({ accepted: false, snapshot_generation: 1, snapshot_seq: 3 });
    expect(s.db.progressWrites).toBe(2);
    expect(s.liveCalls()).toHaveLength(3);

    // 保存済み seq(3) と同値の resend でも所有権不一致なら accepted:false かつ識別子は両方 null
    const r3DupBad = await s.post("job-1", {
      lease_token: "wrong-lease",
      attempt_generation: 1,
      seq: 3,
      kind: "public_summary",
      text: "step 3",
      resend: true,
    });
    expect(r3DupBad.json).toEqual({
      accepted: false,
      snapshot_generation: null,
      snapshot_seq: null,
    });
    expect(s.db.progressWrites).toBe(2);
    expect(s.liveCalls()).toHaveLength(3);

    // 4秒経過しても表示内容が同じ（resend なし） → 書かない
    s.advanceMs(4_000);
    const r4Same = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 4,
      kind: "public_summary",
      text: "step 3",
    });
    expect(r4Same.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 3 });
    expect(s.db.progressWrites).toBe(2);
    expect(s.notifyCalls()).toHaveLength(2);
    expect(s.liveCalls()).toHaveLength(4);

    // 書込み経路の所有権不一致（4秒以上経過・新 seq・表示変化） → 書かず accepted:false かつ識別子は両方 null
    const rWriteBad = await s.post("job-1", {
      lease_token: "wrong-lease",
      attempt_generation: 1,
      seq: 5,
      kind: "public_summary",
      text: "step 5",
    });
    expect(rWriteBad.json).toEqual({
      accepted: false,
      snapshot_generation: null,
      snapshot_seq: null,
    });
    expect(s.db.progressWrites).toBe(2);
    expect(s.notifyCalls()).toHaveLength(2);
    expect(s.liveCalls()).toHaveLength(4);

    // (b) 4秒以上経過した変化 → 書込み＋changed＋snapshot 更新
    const r5 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 5,
      kind: "public_summary",
      text: "step 5",
    });
    expect(r5.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 5 });
    expect(s.db.progressWrites).toBe(3);
    expect(s.notifyCalls()).toHaveLength(3);
    expect(s.liveCalls()).toHaveLength(5);

    // (c) 経過4秒未満で表示内容が同じ resend===true（seq 6 > 5） → 書くが changed は送らない
    s.advanceMs(500);
    const r6 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 6,
      kind: "public_summary",
      text: "step 5",
      resend: true,
    });
    expect(r6.json).toEqual({ accepted: true, snapshot_generation: 1, snapshot_seq: 6 });
    expect(s.db.progressWrites).toBe(4);
    expect(s.notifyCalls()).toHaveLength(3);
    expect(s.liveCalls()).toHaveLength(6);

    // (a) 世代が新しくなった初回進捗 → 4秒未満でも書き、seq リセット可
    const job = s.db.jobs.get("job-1")!;
    job.attempt_generation = 2;
    const r7 = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 2,
      seq: 1,
      kind: "phase",
      phase: "retrying",
    });
    expect(r7.json).toEqual({ accepted: true, snapshot_generation: 2, snapshot_seq: 1 });
    expect(s.db.progressWrites).toBe(5);
    expect(s.notifyCalls()).toHaveLength(4);
    expect(s.liveCalls()).toHaveLength(7);
  });

  test("on：回復行が無い時に所有権不一致なら snapshot 識別子は両方 null", async () => {
    const s = setup({ liveMode: "on", webSyncMode: "primary" });
    const res = await s.post("job-1", {
      lease_token: "wrong-lease",
      attempt_generation: 1,
      seq: 1,
      kind: "phase",
      phase: "thinking",
    });
    expect(res.json).toEqual({
      accepted: false,
      snapshot_generation: null,
      snapshot_seq: null,
    });
    expect(s.liveCalls()).toHaveLength(0);
  });

  test("on：所有権確認の後に世代が進んだ場合、末尾の snapshot 読み取りは他世代の行を返さず両方 null", async () => {
    const s = setup({ liveMode: "on", webSyncMode: "primary" });
    s.db.progress.set("job-1", {
      job_id: "job-1",
      attempt_generation: 1,
      accepted_seq: 3,
      kind: "public_summary",
      phase: null,
      live_text: "step 3",
      updated_at: "2026-12-27T00:00:00.000Z",
    });

    const originalPrepare = s.db.prepare.bind(s.db);
    let intercepted = 0;
    s.db.prepare = (sql: string) => {
      const stmt = originalPrepare(sql);
      const isSnapshotRead =
        sql.includes("FROM job_live_progress") &&
        sql.includes("attempt_generation") &&
        sql.includes("accepted_seq") &&
        !sql.includes("live_text");
      if (!isSnapshotRead) {
        return stmt;
      }
      const originalFirst = stmt.first.bind(stmt);
      const wrapped = {
        bind(...values: unknown[]) {
          stmt.bind(...values);
          return wrapped;
        },
        all: stmt.all.bind(stmt),
        run: stmt.run.bind(stmt),
        async first() {
          intercepted += 1;
          // 所有権確認の後、末尾の snapshot 読み取り前に世代が進んで回復行が置き換わった状態を再現する。
          s.db.progress.set("job-1", {
            job_id: "job-1",
            attempt_generation: 2,
            accepted_seq: 9,
            kind: "public_summary",
            phase: null,
            live_text: "gen 2 step 9",
            updated_at: "2026-12-27T00:00:01.000Z",
          });
          return originalFirst();
        },
      };
      return wrapped;
    };

    const res = await s.post("job-1", {
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 3,
      kind: "public_summary",
      text: "step 3",
      resend: true,
    });
    expect(intercepted).toBe(1);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      accepted: false,
      snapshot_generation: null,
      snapshot_seq: null,
    });
  });

  test("LIVE_PROGRESS_MODE=on でも WEB_SYNC_MODE=shadow なら shadow 動作へ倒す", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = setup({ liveMode: "on", webSyncMode: "shadow" });
      const res = await s.post("job-1", {
        lease_token: "lease-1",
        attempt_generation: 1,
        seq: 1,
        kind: "phase",
        phase: "thinking",
      });
      expect(res.json).toEqual({ accepted: true });
      expect(s.liveCalls()).toHaveLength(1);
      expect(s.liveCalls()[0]?.body.deliver).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
