import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  classifyHttpResponse,
  computeBackoffMs,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  type OnlineSource,
  OutboxEngine,
  type OutboxHttpResponse,
  type OutboxTransport,
  parseRetryAfter,
} from "./index";

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createFakeOnlineSource(): { source: OnlineSource; triggerOnline: () => void } {
  const listeners = new Set<() => void>();
  return {
    source: {
      addOnlineListener(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    triggerOnline() {
      for (const cb of listeners) cb();
    },
  };
}

describe("Response classification & Retry-After parsing (B3 §6.1, O-05)", () => {
  it("parses Retry-After in seconds, future HTTP-date, past HTTP-date, invalid, and missing", () => {
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);
    // 非負秒数（30秒超も短縮しない）
    expect(parseRetryAfter("0", now)).toBe(now);
    expect(parseRetryAfter("45", now)).toBe(now + 45_000);
    // 未来の HTTP 日付（60秒後）
    const futureDate = new Date(now + 60_000).toUTCString();
    expect(parseRetryAfter(futureDate, now)).toBe(now + 60_000);
    // 過去の HTTP 日付 → 経過済み（now を返す）
    const pastDate = new Date(now - 60_000).toUTCString();
    expect(parseRetryAfter(pastDate, now)).toBe(now);
    // 不正値・負数・小数・欠落 → null
    expect(parseRetryAfter("-5", now)).toBeNull();
    expect(parseRetryAfter("3.5", now)).toBeNull();
    expect(parseRetryAfter("not-a-date", now)).toBeNull();
    expect(parseRetryAfter("", now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter(undefined, now)).toBeNull();
  });

  it("classifies every status row in B3 §6.1 accurately", () => {
    const now = 1_700_000_000_000;
    const validAck = {
      ack: true,
      message_id: "m-1",
      job_ids: ["j-1"],
      server_seq: 1,
      turn_seq: 1,
    };

    expect(classifyHttpResponse({ status: 200, body: validAck }, "m-1", now).kind).toBe("acked");
    expect(classifyHttpResponse({ status: 201, body: validAck }, "m-1", now).kind).toBe("acked");

    // 検証できない成功応答 → 一時失敗（acceptance_unknown = true）
    const badAck = classifyHttpResponse(
      { status: 200, body: { ack: true, message_id: "other" } },
      "m-1",
      now,
    );
    expect(badAck.kind).toBe("temp_failure");
    if (badAck.kind === "temp_failure") {
      expect(badAck.errorClass).toBe("invalid_ack");
      expect(badAck.acceptanceUnknown).toBe(true);
    }

    // 409 → failed_permanent
    const r409 = classifyHttpResponse(
      { status: 409, body: { error: "fingerprint_mismatch" } },
      "m-1",
      now,
    );
    expect(r409).toEqual({
      kind: "failed_permanent",
      errorClass: "http_409",
      errorCode: "fingerprint_mismatch",
      errorMessage: null,
    });

    // 429 → rate_limited
    const r429 = classifyHttpResponse(
      { status: 429, headers: { "Retry-After": "90" } },
      "m-1",
      now,
    );
    expect(r429).toEqual({ kind: "rate_limited", retryAfterUntil: now + 90_000 });

    // 401 → paused_auth
    expect(classifyHttpResponse({ status: 401 }, "m-1", now).kind).toBe("paused_auth");

    // 403 / 400 / 422 / 418 → failed_permanent
    for (const [status, expectedClass] of [
      [403, "http_403"],
      [400, "http_400"],
      [422, "http_422"],
      [418, "http_4xx_other"],
    ] as const) {
      const res = classifyHttpResponse({ status }, "m-1", now);
      expect(res.kind).toBe("failed_permanent");
      if (res.kind === "failed_permanent") expect(res.errorClass).toBe(expectedClass);
    }

    // 500 / 503 → temp_failure with acceptanceUnknown = true
    const r503 = classifyHttpResponse({ status: 503 }, "m-1", now);
    expect(r503.kind).toBe("temp_failure");
    if (r503.kind === "temp_failure") {
      expect(r503.errorClass).toBe("http_5xx");
      expect(r503.acceptanceUnknown).toBe(true);
    }
  });

  it("computes exponential backoff 1s -> 2s -> 4s -> 8s -> 16s -> 30s (capped at 30s)", () => {
    expect(computeBackoffMs(1)).toBe(1_000);
    expect(computeBackoffMs(2)).toBe(2_000);
    expect(computeBackoffMs(3)).toBe(4_000);
    expect(computeBackoffMs(4)).toBe(8_000);
    expect(computeBackoffMs(5)).toBe(16_000);
    expect(computeBackoffMs(6)).toBe(30_000);
    expect(computeBackoffMs(10)).toBe(30_000);
  });
});

describe("OutboxEngine: 401 generation guard, 403/5xx distinction, logout (O-02)", () => {
  it("pauses all conversations on 401, resumes on relogin, and ignores delayed 401 from older auth generation", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    let mode: "401" | "delayed_401" | "ok" = "401";
    let releaseDelayed401: (() => void) | null = null;
    const attempts: string[] = [];

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload): Promise<OutboxHttpResponse> {
        attempts.push(`${payload.content_md}:${mode}`);
        if (mode === "401") {
          return { status: 401, body: { error: "session_expired" } };
        }
        if (mode === "delayed_401") {
          mode = "ok";
          await new Promise<void>((r) => {
            releaseDelayed401 = r;
          });
          return { status: 401, body: { error: "stale_401" } };
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["j1"],
            server_seq: attempts.length,
            turn_seq: attempts.length,
          },
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-401-guard",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      pollIntervalMs: 30,
    });
    await engine.start();

    const r1 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "M1",
      recipients: [{ member_id: "m-1" }],
    });
    const r2 = await engine.enqueue({
      conversation_id: "conv-2",
      content_md: "M2",
      recipients: [{ member_id: "m-1" }],
    });
    if (!r1.ok || !r2.ok) return;

    // M1 が 401 を受けて paused_auth、meta.auth_paused = true。M2 は queued のまま停止
    await waitFor(() => engine.getSnapshot().meta?.auth_paused === true);
    const snap1 = engine.getSnapshot();
    expect(snap1.entries.find((e) => e.message_id === r1.entry.message_id)?.state).toBe(
      "paused_auth",
    );
    expect(snap1.entries.find((e) => e.message_id === r2.entry.message_id)?.state).toBe("queued");
    expect(attempts).toEqual(["M1:401"]);

    // 再ログイン成功 → delayed_401 シナリオへ
    mode = "delayed_401";
    await engine.notifyReloginSuccess();
    await waitFor(() => releaseDelayed401 !== null);

    // 送信中に再度再ログイン成功（認証世代が 2 → 3 に進む）
    await engine.notifyReloginSuccess();
    expect(engine.getSnapshot().meta?.auth_generation).toBe(3);

    // 世代 2 で開始した送信から遅れて 401 が返る → auth_paused を立て直さず、同一要求で再試行し ACK される
    releaseDelayed401!();

    await waitFor(() => engine.getSnapshot().entries.every((e) => e.state === "acked"));
    expect(engine.getSnapshot().meta?.auth_paused).toBe(false);
    expect(attempts).toContain("M1:ok");
    expect(attempts).toContain("M2:ok");

    engine.stop();
  });

  it("keeps acceptance_unknown set when subsequent 403/409 fails permanently, and stops on logout without deleting entries", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    let callCount = 0;

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload) {
        callCount += 1;
        if (payload.content_md === "T1" && callCount === 1) {
          // 1回目 503 → acceptance_unknown = true
          return { status: 503 };
        }
        if (payload.content_md === "T1" && callCount === 2) {
          // 2回目 403 → failed_permanent だが acceptance_unknown は下げない（B3 §6.1）
          return { status: 403, body: { error: "forbidden" } };
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["j1"],
            server_seq: callCount,
            turn_seq: callCount,
          },
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-403-logout",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      backoffBaseMs: 20,
      pollIntervalMs: 20,
    });
    await engine.start();

    const r1 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "T1",
      recipients: [{ member_id: "m-1" }],
    });
    if (!r1.ok) return;

    await waitFor(
      () =>
        engine.getSnapshot().entries.find((e) => e.message_id === r1.entry.message_id)?.state ===
        "failed_permanent",
    );
    const failedEntry = engine
      .getSnapshot()
      .entries.find((e) => e.message_id === r1.entry.message_id)!;
    expect(failedEntry.last_error_class).toBe("http_403");
    expect(failedEntry.acceptance_unknown).toBe(true);
    // 403 では auth_paused を立てない
    expect(engine.getSnapshot().meta?.auth_paused).toBe(false);

    // ログアウト通知：未達は保持したまま送信だけ止まる
    await engine.notifyLogout();
    const r2 = await engine.enqueue({
      conversation_id: "conv-2",
      content_md: "AFTER-LOGOUT",
      recipients: [{ member_id: "m-1" }],
    });
    if (!r2.ok) return;

    await new Promise((r) => setTimeout(r, 80));
    expect(
      engine.getSnapshot().entries.find((e) => e.message_id === r2.entry.message_id)?.state,
    ).toBe("queued");

    // 再ログインで再開
    await engine.notifyReloginSuccess();
    await waitFor(
      () =>
        engine.getSnapshot().entries.find((e) => e.message_id === r2.entry.message_id)?.state ===
        "acked",
    );

    engine.stop();
  });
});

describe("OutboxEngine: 429 shared rate limit, online recovery, timeout, prolonged failure (O-05, O-07)", () => {
  it("enforces 429 shared rate_limit_until > 30s without truncation, keeps it across online event, and survives leader handover", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const online = createFakeOnlineSource();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;
    const sent: string[] = [];

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload) {
        sent.push(payload.content_md);
        if (sent.length === 1) {
          // 45秒指定（30秒上限で短縮しない）
          return { status: 429, headers: { "Retry-After": "45" } };
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["j1"],
            server_seq: sent.length,
            turn_seq: sent.length,
          },
        };
      },
    };

    const tab1 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-429-shared",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      onlineSource: online.source,
      now,
      pollIntervalMs: 30,
    });
    await tab1.start();

    await tab1.enqueue({
      conversation_id: "conv-1",
      content_md: "RL-1",
      recipients: [{ member_id: "m-1" }],
    });
    await tab1.enqueue({
      conversation_id: "conv-2",
      content_md: "RL-2",
      recipients: [{ member_id: "m-1" }],
    });

    await waitFor(() => tab1.getSnapshot().meta?.rate_limit_until !== null);
    const rateLimitUntil = tab1.getSnapshot().meta!.rate_limit_until!;
    expect(rateLimitUntil).toBe(currentTime + 45_000);

    // online 復帰でも 429 停止期限は解除されない（conv-2 も送られない）
    online.triggerOnline();
    await new Promise((r) => setTimeout(r, 80));
    expect(sent).toEqual(["RL-1"]);

    // リーダー交代しても IDB にコミット済みの 429 停止期限を引き継ぐ
    tab1.stop();
    const tab2 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-429-shared",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      now,
      pollIntervalMs: 30,
    });
    await tab2.start();
    await new Promise((r) => setTimeout(r, 80));
    expect(sent).toEqual(["RL-1"]);

    // 45秒経過で再開し、RL-1, RL-2 ともに ACK される
    currentTime += 45_001;
    await waitFor(() => tab2.getSnapshot().entries.every((e) => e.state === "acked"));
    expect(sent).toEqual(["RL-1", "RL-1", "RL-2"]);

    tab2.stop();
  });

  it("clears normal backoff on online event, handles HTTP timeout, and pauses on prolonged failure (>=10m) until manual resume", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const online = createFakeOnlineSource();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;
    let behavior: "timeout" | "500" | "ok" = "timeout";
    let attempts = 0;

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload, { signal }) {
        attempts += 1;
        if (behavior === "timeout") {
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        }
        if (behavior === "500") {
          return { status: 500 };
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["j1"],
            server_seq: 1,
            turn_seq: 1,
          },
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-timeout-prolonged",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      onlineSource: online.source,
      now,
      httpTimeoutMs: 40,
      backoffBaseMs: 30_000,
      backoffMaxMs: 30_000,
      prolongedFailureThresholdMs: 10 * 60 * 1000,
      pollIntervalMs: 30,
    });
    await engine.start();

    const r1 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "LONG-FAIL",
      recipients: [{ member_id: "m-1" }],
    });
    if (!r1.ok) return;

    // 1回目：タイムアウト → queued, last_error_class="timeout", acceptance_unknown=true
    await waitFor(() => {
      const e = engine.getSnapshot().entries[0];
      return e?.state === "queued" && e.attempt_count === 1;
    });
    const afterTimeout = engine.getSnapshot().entries[0]!;
    expect(afterTimeout.last_error_class).toBe("timeout");
    expect(afterTimeout.acceptance_unknown).toBe(true);
    expect(afterTimeout.next_attempt_at).toBe(currentTime + 30_000);

    // 10分経過した時点で online 復帰 → 通常バックオフ解除して2回目試行(500) → 長期障害一時停止が立つ
    behavior = "500";
    currentTime += 10 * 60 * 1000;
    online.triggerOnline();

    await waitFor(() => engine.getSnapshot().meta?.prolonged_failure_paused === true);
    const attemptsAtPause = attempts;

    // 長期停止中は online 復帰でも再ログインでも再開しない（仕上げ §1 停止合成規則）
    behavior = "ok";
    online.triggerOnline();
    await engine.notifyReloginSuccess();
    await new Promise((r) => setTimeout(r, 80));
    expect(attempts).toBe(attemptsAtPause);

    // 手動再開で解除され、送信が成功する
    await engine.resumeProlongedFailure();
    await waitFor(() => engine.getSnapshot().entries[0]?.state === "acked");
    expect(engine.getSnapshot().meta?.prolonged_failure_paused).toBe(false);

    engine.stop();
  });
});
