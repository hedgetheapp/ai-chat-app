import { describe, expect, test, vi } from "vitest";
import type { WorkerEnv } from "./env";

// 束D P-1 実装 S2（通知ヘルパ）の受け入れテスト。実装より先に固定した。
// モジュール内の解決キャッシュの影響を受けないよう、テストごとに読み直す。

const appUserId = "websync-notify-app-user";

type FetchCall = { name: string; url: string; init: any };

function fakeDb(appUserRows: Array<{ id: string }> | { rows: Array<{ id: string }> }) {
  const current = () => (Array.isArray(appUserRows) ? appUserRows : appUserRows.rows);
  return {
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (sql.includes("app_users")) return current()[0] ?? null;
          return null;
        },
        async all() {
          if (sql.includes("app_users")) return { results: current() };
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
    },
  };
}

function fakeHub(calls: FetchCall[], opts: { fail?: boolean } = {}) {
  return {
    idFromName(name: string) {
      return name;
    },
    get(id: string) {
      return {
        async fetch(url: string, init: any) {
          calls.push({ name: id, url, init });
          if (opts.fail) throw new Error("stub fetch failed");
          return new Response(null, { status: 200 });
        },
      };
    },
  };
}

function fakeDbSequence(reads: Array<Array<{ id: string }>>) {
  let i = 0;
  const take = () => reads[Math.min(i, reads.length - 1)] ?? [];
  return {
    prepare(sql: string) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (sql.includes("app_users")) return take()[0] ?? null;
          return null;
        },
        async all() {
          if (sql.includes("app_users")) {
            const rows = take();
            i++;
            return { results: rows };
          }
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
    },
  };
}

async function load() {
  vi.resetModules();
  return await import("./web-sync-notify");
}

function envFor(overrides: Record<string, unknown>): WorkerEnv {
  return overrides as unknown as WorkerEnv;
}

describe("notifyConversationChanged (S2)", () => {
  test("重複は畳まれ、{conversation_id} だけが正しい宛先へ渡る", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDb([{ id: appUserId }]),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, ["conv-1", "conv-1", "conv-2"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.name).toBe(`web-sync:${appUserId}`);
    expect(calls[0]?.url).toBe("https://web-sync-hub.internal/notify");
    expect(JSON.parse(calls[0]?.init?.body)).toEqual({ conversation_id: "conv-1" });
    expect(JSON.parse(calls[1]?.init?.body)).toEqual({ conversation_id: "conv-2" });
  });

  test("空配列では配送ゼロ", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDb([{ id: appUserId }]),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, []);
    expect(calls).toHaveLength(0);
  });

  test("binding が無ければ配送ゼロで例外も出ない", async () => {
    const { notifyConversationChanged } = await load();
    const env = envFor({
      APP_DB: fakeDb([{ id: appUserId }]),
      WEB_SYNC_MODE: "primary",
    });
    await expect(notifyConversationChanged(env, ["conv-1"])).resolves.toBeUndefined();
  });

  test("モード off と未設定では配送ゼロ", async () => {
    const { notifyConversationChanged } = await load();
    for (const mode of ["off", undefined]) {
      const calls: FetchCall[] = [];
      const env = envFor({
        APP_DB: fakeDb([{ id: appUserId }]),
        WEB_SYNC_HUB: fakeHub(calls),
        ...(mode === undefined ? {} : { WEB_SYNC_MODE: mode }),
      });
      await notifyConversationChanged(env, ["conv-1"]);
      expect(calls).toHaveLength(0);
    }
  });

  test("app_users がちょうど1行でなければ配送ゼロ", async () => {
    const { notifyConversationChanged } = await load();
    for (const rows of [[], [{ id: "a" }, { id: "b" }]]) {
      const calls: FetchCall[] = [];
      const env = envFor({
        APP_DB: fakeDb(rows),
        WEB_SYNC_HUB: fakeHub(calls),
        WEB_SYNC_MODE: "primary",
      });
      await notifyConversationChanged(env, ["conv-1"]);
      expect(calls).toHaveLength(0);
    }
  });

  test("R1: 解決後に宛先行が消えた／増えたら、同じモジュールでも送信しない", async () => {
    const { notifyConversationChanged } = await load();
    const state = { rows: [{ id: appUserId }] as Array<{ id: string }> };
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDb(state),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, ["conv-1"]);
    expect(calls).toHaveLength(1);

    state.rows = [];
    await notifyConversationChanged(env, ["conv-1"]);
    expect(calls).toHaveLength(1);

    state.rows = [{ id: "a" }, { id: "b" }];
    await notifyConversationChanged(env, ["conv-1"]);
    expect(calls).toHaveLength(1);
  });

  test("R2: 例外の自由文が集計ログへ残らない", async () => {
    const { notifyConversationChanged } = await load();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const calls: FetchCall[] = [];
      const failingHub = {
        idFromName(name: string) {
          return name;
        },
        get(id: string) {
          return {
            async fetch(url: string, init: any) {
              calls.push({ name: id, url, init });
              throw new Error("FICTIONAL-SECRET-xyz123 private free text");
            },
          };
        },
      };
      const env = envFor({
        APP_DB: fakeDb([{ id: appUserId }]),
        WEB_SYNC_HUB: failingHub,
        WEB_SYNC_MODE: "primary",
      });
      await notifyConversationChanged(env, ["conv-1"]);
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain("FICTIONAL-SECRET-xyz123");
      expect(logged).not.toContain("private free text");
    } finally {
      spy.mockRestore();
    }
  });

  test("R3: HTTP 非正常応答は失敗として記録され、呼び出しは正常終了する", async () => {
    const { notifyConversationChanged } = await load();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const httpHub = {
        idFromName(name: string) {
          return name;
        },
        get(_id: string) {
          return {
            async fetch() {
              return new Response("fictional failure body", { status: 500 });
            },
          };
        },
      };
      const env = envFor({
        APP_DB: fakeDb([{ id: appUserId }]),
        WEB_SYNC_HUB: httpHub,
        WEB_SYNC_MODE: "primary",
      });
      await expect(notifyConversationChanged(env, ["conv-1"])).resolves.toBeUndefined();
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
      const logged = JSON.stringify(spy.mock.calls);
      expect(logged).not.toContain("fictional failure body");
    } finally {
      spy.mockRestore();
    }
  });

  test("R1残余: 解決直後の再確認で宛先行が消えていたら、最初の送信もしない", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDbSequence([[{ id: appUserId }], []]),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, ["conv-1"]);
    expect(calls).toHaveLength(0);
  });

  test("R1残余: 再確認で宛先が別の行に変わっていたら送信しない", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDbSequence([[{ id: appUserId }], [{ id: "someone-else" }]]),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, ["conv-1"]);
    expect(calls).toHaveLength(0);
  });

  test("R1残余: 複数IDの途中で宛先が不明になったら、残りを送らない", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDbSequence([[{ id: appUserId }], [{ id: appUserId }], []]),
      WEB_SYNC_HUB: fakeHub(calls),
      WEB_SYNC_MODE: "primary",
    });
    await notifyConversationChanged(env, ["conv-1", "conv-2"]);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.init?.body)).toEqual({ conversation_id: "conv-1" });
  });

  test("配送先が例外を返しても呼び出しは正常終了する", async () => {
    const { notifyConversationChanged } = await load();
    const calls: FetchCall[] = [];
    const env = envFor({
      APP_DB: fakeDb([{ id: appUserId }]),
      WEB_SYNC_HUB: fakeHub(calls, { fail: true }),
      WEB_SYNC_MODE: "shadow",
    });
    await expect(notifyConversationChanged(env, ["conv-1"])).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
