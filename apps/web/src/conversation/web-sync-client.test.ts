/**
 * 束D P-1 実装 C1（WebSyncClient）の受け入れテスト。実装より先に固定した。
 *
 * 対象 interface（調整役が契約3の具体形として固定）：
 * - createWebSyncClient(options?) が WebSyncClient を返す。
 * - subscribe(conversationId)／unsubscribe(conversationId)：購読希望の登録・解除。
 * - onChanged(listener)：変化の受け手登録。戻り値は登録解除関数。
 * - onHealth(listener)：会話ごとの健全／劣化の状態通知。戻り値は登録解除関数。
 * - disconnect()：明示的な切断。以後は再接続しない。
 * - options は url／webSocketImpl／fetchImpl／random を差し替え可能（テスト用）。
 *
 * フレーム形は設計 §4 のとおり。ack タイムアウトは5秒、再接続バックオフは
 * 1秒→2秒→4秒→…上限60秒（ジッタは random 注入で 0 に固定できる形）。
 *
 * 実装レビュー（job-20261226-054441-59bd）必須1（R1）の修正往復で追加した分：
 * subscribed ack は「現在送信済みで未確定の subscribe 要求」に対応する場合だけ
 * 確定証拠になる。ack 側の request_id は、クライアントが実際に送った
 * subscribe フレームの request_id を使って組み立てる（固定値は使わない）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWebSyncClient,
  getSharedWebSyncClient,
  type LiveProgressFrame,
  subscribeSharedWebSyncClient,
  type WebSyncHealth,
} from "./web-sync-client";

type Handler = (ev: { data?: string }) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  readyState = 0;
  sent: string[] = [];
  private handlers = new Map<string, Set<Handler>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, fn: Handler): void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)?.add(fn);
  }
  removeEventListener(type: string, fn: Handler): void {
    this.handlers.get(type)?.delete(fn);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", {});
  }
  // テスト側の駆動用
  open(): void {
    this.readyState = 1;
    this.dispatch("open", {});
  }
  serverMessage(data: string): void {
    this.dispatch("message", { data });
  }
  serverClose(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", {});
  }
  private dispatch(type: string, ev: { data?: string }): void {
    for (const fn of [...(this.handlers.get(type) ?? [])]) fn(ev);
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s) => s.startsWith("{"))
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const WS_URL = "wss://example.test/api/v1/web-sync/ws";
const convA = "conv-a";
const convB = "conv-b";

/** 指定会話について最後に送られた subscribe フレームの request_id を返す。 */
function lastSubscribeRequestId(ws: FakeWebSocket, conversationId: string): string {
  const frames = ws
    .frames()
    .filter((f) => f.type === "subscribe" && f.conversation_id === conversationId);
  const last = frames[frames.length - 1];
  if (!last || typeof last.request_id !== "string") {
    throw new Error(`no subscribe frame for ${conversationId}`);
  }
  return last.request_id;
}

function subscribedAck(requestId: string, conversationId: string, subscriptions: string[]): string {
  return JSON.stringify({
    v: 1,
    type: "subscribed",
    request_id: requestId,
    conversation_id: conversationId,
    subscription_epoch: 1,
    subscriptions,
  });
}
function changedFrame(conversationId: string): string {
  return JSON.stringify({ v: 1, type: "changed", conversation_id: conversationId });
}

function liveProgressFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    type: "live_progress",
    conversation_id: convA,
    job_id: "job-1",
    attempt_generation: 2,
    seq: 1,
    kind: "public_summary",
    phase: null,
    live_text: "調査を進めています",
    updated_at: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

function makeClient(fetchStatus = 200) {
  const fetchImpl = vi.fn(async (_url: string) => ({ status: fetchStatus }));
  const client = createWebSyncClient({
    url: WS_URL,
    webSocketImpl: FakeWebSocket as never,
    fetchImpl: fetchImpl as never,
    random: () => 0,
  });
  return { client, fetchImpl };
}

describe("WebSyncClient (C1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("購読 ack 前の changed はコールバックへ出ない", () => {
    const { client } = makeClient();
    const changed = vi.fn();
    client.onChanged(changed);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws).toBeTruthy();
    ws.open();
    ws.serverMessage(changedFrame(convA));
    expect(changed).not.toHaveBeenCalled();
    client.disconnect();
  });

  it("ack 後の changed は1回だけ出て、健全が通知される", () => {
    const { client } = makeClient();
    const changed = vi.fn();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onChanged(changed);
    client.onHealth(health);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));
    expect(health).toHaveBeenCalledWith(convA, "healthy");
    ws.serverMessage(changedFrame(convA));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(convA);
    client.disconnect();
  });

  it("ack の購読集合に希望が欠けていれば、欠けた会話の subscribe が再送される", () => {
    const { client } = makeClient();
    client.subscribe(convA);
    client.subscribe(convB);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const subscribesFor = (id: string) =>
      ws.frames().filter((f) => f.type === "subscribe" && f.conversation_id === id).length;
    expect(subscribesFor(convA)).toBe(1);
    expect(subscribesFor(convB)).toBe(1);
    // A の ack が「購読集合は A だけ」と返した = B が欠けている。
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));
    expect(subscribesFor(convB)).toBe(2);
    client.disconnect();
  });

  it("ack が5秒以内に返らない会話は劣化として通知される", async () => {
    const { client } = makeClient();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onHealth(health);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(health).toHaveBeenCalledWith(convA, "degraded");
    client.disconnect();
  });

  it("切断後はバックオフを置いて再接続し、希望集合を再購読する", async () => {
    const { client, fetchImpl } = makeClient(200);
    client.subscribe(convA);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.serverMessage(subscribedAck(lastSubscribeRequestId(ws1, convA), convA, [convA]));
    ws1.serverClose();
    // バックオフ（初回1秒）が明けるまでは新しい接続は作られない。
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWebSocket.instances.length).toBe(1);
    await vi.advanceTimersByTimeAsync(600);
    // 再接続の前にセッション確認が走り、通れば新しい接続が作られる。
    expect(fetchImpl).toHaveBeenCalled();
    expect(FakeWebSocket.instances.length).toBe(2);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    const resub = ws2.frames().filter((f) => f.type === "subscribe" && f.conversation_id === convA);
    expect(resub.length).toBe(1);
    client.disconnect();
  });

  it("セッション確認が 401 の場合は再接続しない", async () => {
    const { client } = makeClient(401);
    client.subscribe(convA);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.serverMessage(subscribedAck(lastSubscribeRequestId(ws1, convA), convA, [convA]));
    ws1.serverClose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    client.disconnect();
  });

  it("明示的な切断の後は再接続しない", async () => {
    const { client } = makeClient(200);
    client.subscribe(convA);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.serverMessage(subscribedAck(lastSubscribeRequestId(ws1, convA), convA, [convA]));
    client.disconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it("R1：現在の要求に対応しない request_id の ack は確定証拠にしない", () => {
    const { client } = makeClient();
    const changed = vi.fn();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onChanged(changed);
    client.onHealth(health);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    // 送信した覚えのない request_id の ack は、型が正しくても採用しない。
    ws.serverMessage(subscribedAck("11111111-1111-4111-8111-111111111111", convA, [convA]));
    expect(health).not.toHaveBeenCalledWith(convA, "healthy");
    ws.serverMessage(changedFrame(convA));
    expect(changed).not.toHaveBeenCalled();
    // 現在の要求に対応する ack は従来どおり確定する。
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));
    expect(health).toHaveBeenCalledWith(convA, "healthy");
    ws.serverMessage(changedFrame(convA));
    expect(changed).toHaveBeenCalledTimes(1);
    client.disconnect();
  });

  it("R1：解除・再登録で差し替わった古い要求への ack は採用しない", () => {
    const { client } = makeClient();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onHealth(health);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const firstRequestId = lastSubscribeRequestId(ws, convA);
    client.unsubscribe(convA);
    client.subscribe(convA);
    const secondRequestId = lastSubscribeRequestId(ws, convA);
    expect(secondRequestId).not.toBe(firstRequestId);
    // 古い要求への遅延 ack は現在の登録の証拠にならない。
    ws.serverMessage(subscribedAck(firstRequestId, convA, [convA]));
    expect(health).not.toHaveBeenCalledWith(convA, "healthy");
    // 現在の要求への ack は確定する。
    ws.serverMessage(subscribedAck(secondRequestId, convA, [convA]));
    expect(health).toHaveBeenCalledWith(convA, "healthy");
    client.disconnect();
  });

  it("R1：ack の購読集合に対象会話が含まれなければ健全にせず再送する", () => {
    const { client } = makeClient();
    const changed = vi.fn();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onChanged(changed);
    client.onHealth(health);
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const subscribesFor = (id: string) =>
      ws.frames().filter((f) => f.type === "subscribe" && f.conversation_id === id).length;
    expect(subscribesFor(convA)).toBe(1);
    // 現在の要求に対応するが、購読集合に対象会話が入っていない ack。
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convB]));
    expect(health).not.toHaveBeenCalledWith(convA, "healthy");
    ws.serverMessage(changedFrame(convA));
    expect(changed).not.toHaveBeenCalled();
    // 未確定のままにせず、subscribe を送り直す。
    expect(subscribesFor(convA)).toBe(2);
    // 送り直した要求への正しい ack で確定する。
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));
    expect(health).toHaveBeenCalledWith(convA, "healthy");
    client.disconnect();
  });

  it("R1：ack の conversation_id が保留中の要求と一致しなければ採用しない", () => {
    const { client } = makeClient();
    const changed = vi.fn();
    const health = vi.fn((_id: string, _h: WebSyncHealth) => {});
    client.onChanged(changed);
    client.onHealth(health);
    client.subscribe(convA);
    client.subscribe(convB);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const requestIdA = lastSubscribeRequestId(ws, convA);
    // A の request_id を名乗りながら B の ack として返る応答は、B の証拠にならない。
    ws.serverMessage(subscribedAck(requestIdA, convB, [convA, convB]));
    expect(health).not.toHaveBeenCalledWith(convB, "healthy");
    ws.serverMessage(changedFrame(convB));
    expect(changed).not.toHaveBeenCalledWith(convB);
    // B 自身の要求への ack は確定する。
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convB), convB, [convA, convB]));
    expect(health).toHaveBeenCalledWith(convB, "healthy");
    client.disconnect();
  });

  it("live_progress：購読確定済みの正しい phase / public_summary フレームだけ通り、解除後は通知されない", () => {
    const { client } = makeClient();
    const received: LiveProgressFrame[] = [];
    const unsubscribe = client.onLiveProgress?.((frame) => received.push(frame));
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));

    const phase = liveProgressFrame({
      seq: 1,
      kind: "phase",
      phase: "コードを確認中",
      live_text: null,
    });
    const summary = liveProgressFrame({
      seq: 2,
      kind: "public_summary",
      phase: null,
      live_text: "差分を確認しています",
    });
    const emptySummary = liveProgressFrame({
      seq: 3,
      kind: "public_summary",
      phase: null,
      live_text: "",
    });
    ws.serverMessage(JSON.stringify(phase));
    ws.serverMessage(JSON.stringify(summary));
    ws.serverMessage(JSON.stringify(emptySummary));

    expect(received).toEqual([phase, summary, emptySummary]);
    expect(ws.readyState).toBe(1);

    unsubscribe?.();
    ws.serverMessage(JSON.stringify(liveProgressFrame({ seq: 4 })));
    expect(received).toHaveLength(3);
    client.disconnect();
  });

  it("live_progress：キー過不足・v 不正・seq/世代不正・kind/フィールド対応違反は黙って捨てられ切断されない", () => {
    const { client } = makeClient();
    const received: LiveProgressFrame[] = [];
    client.onLiveProgress?.((frame) => received.push(frame));
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));

    const missingKey = liveProgressFrame();
    delete missingKey.updated_at;

    const invalidFrames: Record<string, unknown>[] = [
      missingKey,
      liveProgressFrame({ extra: true }),
      liveProgressFrame({ v: 2 }),
      liveProgressFrame({ seq: 0 }),
      liveProgressFrame({ seq: -1 }),
      liveProgressFrame({ seq: 1.5 }),
      liveProgressFrame({ seq: Number.MAX_SAFE_INTEGER + 1 }),
      liveProgressFrame({ seq: "1" }),
      liveProgressFrame({ attempt_generation: 0 }),
      liveProgressFrame({ attempt_generation: -2 }),
      liveProgressFrame({ attempt_generation: 2.1 }),
      liveProgressFrame({ attempt_generation: Number.MAX_SAFE_INTEGER + 1 }),
      liveProgressFrame({ kind: "unknown" }),
      liveProgressFrame({ kind: "phase", phase: "確認中", live_text: "余計な本文" }),
      liveProgressFrame({ kind: "phase", phase: "", live_text: null }),
      liveProgressFrame({ kind: "phase", phase: null, live_text: null }),
      liveProgressFrame({ kind: "public_summary", phase: "余計な工程", live_text: "要約" }),
      liveProgressFrame({ kind: "public_summary", phase: null, live_text: null }),
      liveProgressFrame({ job_id: "" }),
      liveProgressFrame({ updated_at: "" }),
    ];

    for (const frame of invalidFrames) {
      ws.serverMessage(JSON.stringify(frame));
    }

    expect(received).toHaveLength(0);
    expect(ws.readyState).toBe(1);

    // 不正フレーム後も正常フレームは継続して受信できる。
    const valid = liveProgressFrame({ seq: 10 });
    ws.serverMessage(JSON.stringify(valid));
    expect(received).toEqual([valid]);
    client.disconnect();
  });

  it("live_progress：UTF-8 バイト上限（phase 128B / live_text 384B）超過は捨てられ、上限ちょうどは通る", () => {
    const { client } = makeClient();
    const received: LiveProgressFrame[] = [];
    client.onLiveProgress?.((frame) => received.push(frame));
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));

    // 3B 日本語文字（"あ"）で境界を検証する。
    const phaseOkAscii = liveProgressFrame({
      seq: 1,
      kind: "phase",
      phase: "a".repeat(128),
      live_text: null,
    });
    const phaseTooLongAscii = liveProgressFrame({
      seq: 2,
      kind: "phase",
      phase: "a".repeat(129),
      live_text: null,
    });
    const phaseTooLongUtf8 = liveProgressFrame({
      seq: 3,
      kind: "phase",
      phase: "あ".repeat(43), // 129B
      live_text: null,
    });
    const textOkUtf8 = liveProgressFrame({
      seq: 4,
      kind: "public_summary",
      phase: null,
      live_text: "あ".repeat(128), // 384B
    });
    const textTooLongUtf8 = liveProgressFrame({
      seq: 5,
      kind: "public_summary",
      phase: null,
      live_text: "あ".repeat(129), // 387B
    });
    const textTooLongAscii = liveProgressFrame({
      seq: 6,
      kind: "public_summary",
      phase: null,
      live_text: "b".repeat(385),
    });

    for (const frame of [
      phaseOkAscii,
      phaseTooLongAscii,
      phaseTooLongUtf8,
      textOkUtf8,
      textTooLongUtf8,
      textTooLongAscii,
    ]) {
      ws.serverMessage(JSON.stringify(frame));
    }

    expect(received).toEqual([phaseOkAscii, textOkUtf8]);
    expect(ws.readyState).toBe(1);
    client.disconnect();
  });

  it("live_progress：未購読・ack 前・購読解除後の会話のフレームは黙って捨てられ切断されない", () => {
    const { client } = makeClient();
    const received: LiveProgressFrame[] = [];
    client.onLiveProgress?.((frame) => received.push(frame));
    client.subscribe(convA);
    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    // ack 前
    ws.serverMessage(JSON.stringify(liveProgressFrame({ conversation_id: convA, seq: 1 })));
    // 未購読の会話
    ws.serverMessage(JSON.stringify(liveProgressFrame({ conversation_id: convB, seq: 1 })));
    expect(received).toHaveLength(0);

    // ack 後は A のみ通る
    ws.serverMessage(subscribedAck(lastSubscribeRequestId(ws, convA), convA, [convA]));
    ws.serverMessage(JSON.stringify(liveProgressFrame({ conversation_id: convB, seq: 2 })));
    expect(received).toHaveLength(0);
    const valid = liveProgressFrame({ conversation_id: convA, seq: 2 });
    ws.serverMessage(JSON.stringify(valid));
    expect(received).toEqual([valid]);

    // 購読解除後は A も捨てる
    client.unsubscribe(convA);
    ws.serverMessage(JSON.stringify(liveProgressFrame({ conversation_id: convA, seq: 3 })));
    expect(received).toHaveLength(1);
    expect(ws.readyState).toBe(1);
    client.disconnect();
  });

  it("onInvalidated：再接続時の 401/403 と disconnect() で通知される", async () => {
    const reasons401: string[] = [];
    const client401 = makeClient(401).client;
    client401.onInvalidated?.((reason) => reasons401.push(reason));
    client401.subscribe(convA);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.serverMessage(subscribedAck(lastSubscribeRequestId(ws1, convA), convA, [convA]));
    ws1.serverClose();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reasons401).toEqual(["session_invalid"]);
    client401.disconnect();
    expect(reasons401).toEqual(["session_invalid", "disconnected"]);

    const reasonsDisconnect: string[] = [];
    const clientOk = makeClient(200).client;
    clientOk.onInvalidated?.((reason) => reasonsDisconnect.push(reason));
    clientOk.disconnect();
    expect(reasonsDisconnect).toEqual(["disconnected"]);
  });
});

describe("getSharedWebSyncClient (R1)", () => {
  afterEach(() => {
    getSharedWebSyncClient().disconnect();
  });

  it("returns the same instance when called twice", () => {
    const first = getSharedWebSyncClient();
    const second = getSharedWebSyncClient();
    expect(second).toBe(first);
  });

  it("returns a new instance after the current shared instance is disconnected", () => {
    const first = getSharedWebSyncClient();
    first.disconnect();
    const second = getSharedWebSyncClient();
    expect(second).not.toBe(first);

    // 破棄済み旧実体の disconnect 再呼び出しは、新しい共有実体の保持を解除しない。
    first.disconnect();
    expect(getSharedWebSyncClient()).toBe(second);
  });

  it("notifies subscribers only when the held generation actually changes and supports unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSharedWebSyncClient(listener);

    try {
      const first = getSharedWebSyncClient();
      expect(listener).toHaveBeenCalledTimes(1);

      // 同一世代の再取得では通知しない。
      expect(getSharedWebSyncClient()).toBe(first);
      expect(listener).toHaveBeenCalledTimes(1);

      // disconnect による保持解除で 1 回通知する。
      first.disconnect();
      expect(listener).toHaveBeenCalledTimes(2);

      // すでに解除済みの旧実体への再 disconnect では通知しない。
      first.disconnect();
      expect(listener).toHaveBeenCalledTimes(2);

      // 次世代の新規生成で 1 回通知する。
      const second = getSharedWebSyncClient();
      expect(second).not.toBe(first);
      expect(listener).toHaveBeenCalledTimes(3);

      // 解除後は通知しない。
      unsubscribe();
      second.disconnect();
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
  });
});
