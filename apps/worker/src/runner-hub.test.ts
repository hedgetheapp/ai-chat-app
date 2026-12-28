import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import { describe, expect, test } from "vitest";
import type { WorkerEnv } from "./env";
import { notifySeatJobCancel, notifySeatJobQueued } from "./runner-hub";
import { SEAT_HUB_NAME } from "./seat-ws";

// U1＋U2 設計書 §2.1 項目3・4 と §2.4 の単体試験。
// 門番（provider_key の主キー引き1回）、行読み（1クエリ）の有無と回数、合図の値、
// 失敗の握り方を、D1 と席スタブの呼び出しを記録して固定する。

type SignalRow = { attempt_generation: number | null; content_md: string | null };

function createDb(options: {
  providerKey?: string | null;
  signalRow?: SignalRow | null;
  throwOn?: "provider" | "signal";
}) {
  const queries: Array<{ sql: string; binds: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...binds: unknown[]) {
          return {
            async first() {
              queries.push({ sql, binds });
              const kind = sql.includes("LEFT JOIN messages") ? "signal" : "provider";
              if (options.throwOn === kind) throw new Error("D1 read failed");
              if (kind === "signal") return options.signalRow ?? null;
              return options.providerKey === undefined || options.providerKey === null
                ? null
                : { provider_key: options.providerKey };
            },
          };
        },
      };
    },
  };
  return { db, queries };
}

function createHubNamespace() {
  const calls: Array<{ name: string; url: string; body: unknown }> = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      async fetch(url: string, init?: { body?: string }) {
        calls.push({ name, url, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(null, { status: 200 });
      },
    }),
  };
  return { namespace, calls };
}

function envFor(db: unknown, namespace: unknown): WorkerEnv {
  return { APP_DB: db, RUNNER_HUB: namespace } as unknown as WorkerEnv;
}

const queued = {
  job_id: "job-1",
  provider_id: "provider-1",
  queued_at: "2026-12-28T00:00:00.000Z",
};

describe("notifySeatJobQueued（門番・行読み・合図の値）", () => {
  test("席宛てでないジョブは門番の1クエリだけで、席スタブへ送らず行読みもしない", async () => {
    const { db, queries } = createDb({
      providerKey: "codex_exec",
      signalRow: { attempt_generation: 0, content_md: "本文" },
    });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobQueued(envFor(db, namespace), queued);

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe("SELECT provider_key FROM ai_providers WHERE id = ?");
    expect(queries[0]?.binds).toEqual(["provider-1"]);
    expect(calls).toEqual([]);
  });

  test("プロバイダ行が無い場合は送らない", async () => {
    const { db, queries } = createDb({
      providerKey: null,
      signalRow: { attempt_generation: 0, content_md: "本文" },
    });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobQueued(envFor(db, namespace), queued);

    expect(queries).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test("席宛てのジョブは行読みを1回だけ行い、世代と指紋を載せて席スタブへ送る", async () => {
    const content = "  # 依頼\n本文  \n";
    const { db, queries } = createDb({
      providerKey: "muse_gadget",
      signalRow: { attempt_generation: 3, content_md: content },
    });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobQueued(envFor(db, namespace), queued);

    expect(queries).toHaveLength(2);
    expect(queries[1]?.binds).toEqual(["job-1"]);
    expect(queries[1]?.sql).toContain("LEFT JOIN messages AS m ON m.id = j.message_id");
    expect(queries[1]?.sql).toContain("j.attempt_generation");
    expect(calls).toEqual([
      {
        name: SEAT_HUB_NAME,
        url: "https://runner-hub.internal/notify-seat-job",
        body: {
          job_id: "job-1",
          generation: 3,
          // 指紋は EV-1a と同じ定義（保存済み本文のバイト列そのものへの SHA-256）。
          request_sha256: await defaultWebCryptoSha256Hex(content),
        },
      },
    ]);
  });

  test("保存した本文を渡した場合は行読みの content_md より優先し、世代は行読みの値を使う", async () => {
    const saved = "受付で保存した本文";
    const { db, queries } = createDb({
      providerKey: "muse_gadget",
      signalRow: { attempt_generation: 1, content_md: "別の本文" },
    });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobQueued(envFor(db, namespace), queued, saved);

    // 本文を渡しても世代取得の行読みは発生する（§2.1 項目4）。
    expect(queries).toHaveLength(2);
    expect(calls).toEqual([
      {
        name: SEAT_HUB_NAME,
        url: "https://runner-hub.internal/notify-seat-job",
        body: {
          job_id: "job-1",
          generation: 1,
          request_sha256: await defaultWebCryptoSha256Hex(saved),
        },
      },
    ]);
  });

  test("起点メッセージが無い（content_md が null）場合は request_sha256 を null にして送る", async () => {
    const { db } = createDb({
      providerKey: "muse_gadget",
      signalRow: { attempt_generation: 2, content_md: null },
    });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobQueued(envFor(db, namespace), queued);

    expect(calls).toEqual([
      {
        name: SEAT_HUB_NAME,
        url: "https://runner-hub.internal/notify-seat-job",
        body: { job_id: "job-1", generation: 2, request_sha256: null },
      },
    ]);
  });

  test("行が引けない・世代が取れない場合は合図を送らない", async () => {
    for (const signalRow of [null, { attempt_generation: null, content_md: "本文" }] as const) {
      const { db, queries } = createDb({ providerKey: "muse_gadget", signalRow });
      const { namespace, calls } = createHubNamespace();

      await notifySeatJobQueued(envFor(db, namespace), queued);

      expect(queries).toHaveLength(2);
      expect(calls).toEqual([]);
    }
  });

  test("門番・行読み・送信の失敗は例外を投げず、既存通知へ波及させない", async () => {
    for (const throwOn of ["provider", "signal"] as const) {
      const { db } = createDb({ providerKey: "muse_gadget", throwOn });
      const { namespace, calls } = createHubNamespace();
      await expect(notifySeatJobQueued(envFor(db, namespace), queued)).resolves.toBeUndefined();
      expect(calls).toEqual([]);
    }

    const { db } = createDb({
      providerKey: "muse_gadget",
      signalRow: { attempt_generation: 0, content_md: "本文" },
    });
    const failing = {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch() {
          throw new Error("seat hub unavailable");
        },
      }),
    };
    await expect(notifySeatJobQueued(envFor(db, failing), queued)).resolves.toBeUndefined();
  });

  test("RUNNER_HUB が無い場合は D1 も読まず何もしない", async () => {
    const { db, queries } = createDb({
      providerKey: "muse_gadget",
      signalRow: { attempt_generation: 0, content_md: "本文" },
    });

    await expect(notifySeatJobQueued(envFor(db, undefined), queued)).resolves.toBeUndefined();
    expect(queries).toEqual([]);
  });
});

describe("notifySeatJobCancel（保持している provider_id で宛先を決める）", () => {
  test("席宛ての取消は門番の1クエリだけで送る（job の再読み・行読みはしない）", async () => {
    const { db, queries } = createDb({ providerKey: "muse_gadget" });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobCancel(envFor(db, namespace), {
      job_id: "job-1",
      provider_id: "provider-1",
    });

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe("SELECT provider_key FROM ai_providers WHERE id = ?");
    expect(queries[0]?.binds).toEqual(["provider-1"]);
    expect(calls).toEqual([
      {
        name: SEAT_HUB_NAME,
        url: "https://runner-hub.internal/notify-seat-job-cancel",
        body: { job_id: "job-1" },
      },
    ]);
  });

  test("他プロバイダ宛ての取消では席スタブへ送らない", async () => {
    const { db, queries } = createDb({ providerKey: "dots" });
    const { namespace, calls } = createHubNamespace();

    await notifySeatJobCancel(envFor(db, namespace), {
      job_id: "job-1",
      provider_id: "provider-1",
    });

    expect(queries).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test("門番の読み取り失敗・送信失敗は例外を投げない", async () => {
    const { db } = createDb({ providerKey: "muse_gadget", throwOn: "provider" });
    const { namespace, calls } = createHubNamespace();
    await expect(
      notifySeatJobCancel(envFor(db, namespace), { job_id: "job-1", provider_id: "provider-1" }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([]);

    const ok = createDb({ providerKey: "muse_gadget" });
    const failing = {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch() {
          throw new Error("seat hub unavailable");
        },
      }),
    };
    await expect(
      notifySeatJobCancel(envFor(ok.db, failing), { job_id: "job-1", provider_id: "provider-1" }),
    ).resolves.toBeUndefined();
  });
});
