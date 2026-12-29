import { DurableObject } from "cloudflare:workers";
import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { Hono } from "hono";
import type { AppEnv, WorkerEnv } from "./env";
import { SeatHub, type SeatJobCancel, type SeatJobWakeup } from "./seat-hub";
import { SEAT_HUB_NAME } from "./seat-ws";

const HUB_NAME = "primary-runner-hub";
const HUB_ORIGIN = "https://runner-hub.internal";
// 公開前に確定する仮置き値。既定の最大接続時間は 24 時間。
const DEFAULT_MAX_CONNECTION_MS = 86_400_000;

// 席宛ての判定（門番）と、合図の値の取得（§2.1 項目4）。
const SEAT_PROVIDER_KEY = "muse_gadget";
const SELECT_PROVIDER_KEY = "SELECT provider_key FROM ai_providers WHERE id = ?";
// 合図の値は、門番を通った時だけこの1クエリで読む（世代は作成行の確定値のみを使う）。
const SELECT_SEAT_SIGNAL = `SELECT j.attempt_generation, m.content_md
    FROM ai_jobs AS j
    LEFT JOIN messages AS m ON m.id = j.message_id
   WHERE j.id = ?`;

type Connection = {
  runnerId: string;
  connectedAt: number;
  expiresAt: number;
};

type QueuedJob = { job_id: string; provider_id: string; queued_at: string };
type CancelledJob = { job_id: string };
type Notification =
  | { type: "job_wakeup"; job_id: string; provider_id: string }
  | { type: "job_cancel"; job_id: string };
type CloseReason = "superseded" | "expired" | "revoked";
type SignalRow = { attempt_generation: number | null; content_md: string | null };

function closeSocket(socket: WebSocket, reason: CloseReason): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;

  try {
    socket.close(1000, reason);
    return true;
  } catch {
    // 相手側ですでに切断されていても、残りのソケットの処理を続ける。
    return false;
  }
}

function activeExpiry(socket: WebSocket): number | undefined {
  if (socket.readyState !== WebSocket.OPEN) return undefined;

  const connection = socket.deserializeAttachment() as Connection | null;
  if (!connection || !Number.isFinite(connection.expiresAt) || connection.expiresAt <= Date.now()) {
    closeSocket(socket, "expired");
    return undefined;
  }

  return connection.expiresAt;
}

export class RunnerHub extends DurableObject<WorkerEnv> {
  private readonly seat: SeatHub;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.seat = new SeatHub(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (this.isSeatInstance()) {
      if (pathname === "/seat-connect" && request.method === "GET") {
        return this.seat.connect(request);
      }
      if (request.method !== "POST") return new Response(null, { status: 404 });

      switch (pathname) {
        case "/notify-seat-job": {
          const payload = await request.json<SeatJobWakeup>();
          const delivered = await this.seat.notifyJob(payload);
          return Response.json({ delivered });
        }
        case "/notify-seat-job-cancel": {
          const payload = await request.json<SeatJobCancel>();
          const delivered = await this.seat.notifyJobCancel(payload);
          return Response.json({ delivered });
        }
        default:
          return new Response(null, { status: 404 });
      }
    }
    // /connect は WebSocket Upgrade（GET）で届く。それ以外は POST の内部操作のみ。
    if (pathname === "/connect" && request.method === "GET") {
      return this.connectRunner(request);
    }
    if (request.method !== "POST") return new Response(null, { status: 404 });

    switch (pathname) {
      case "/notify-job-queued": {
        const { job_id, provider_id } = await request.json<QueuedJob>();
        const delivered = this.broadcast({ type: "job_wakeup", job_id, provider_id });
        return Response.json({ delivered });
      }
      case "/notify-job-cancel": {
        const { job_id } = await request.json<CancelledJob>();
        const delivered = this.broadcast({ type: "job_cancel", job_id });
        return Response.json({ delivered });
      }
      case "/disconnect-all": {
        let closed = 0;
        for (const socket of this.ctx.getWebSockets()) {
          if (closeSocket(socket, "revoked")) closed++;
        }
        return Response.json({ closed });
      }
      default:
        return new Response(null, { status: 404 });
    }
  }

  private connectRunner(request: Request): Promise<Response> {
    const runnerId = request.headers.get("X-Runner-Id");
    if (!runnerId) {
      return Promise.resolve(Response.json({ error: "runner_id_required" }, { status: 400 }));
    }

    // Alarm の読み取りと更新、同一タグの接続の入れ替えを直列化する。
    return this.ctx.blockConcurrencyWhile(async () => {
      const configured = Number(this.env.RUNNER_WS_MAX_CONNECTION_MS);
      const maxConnectionMs =
        Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_MAX_CONNECTION_MS;
      const existingAlarm = await this.ctx.storage.getAlarm();
      const connectedAt = Date.now();
      const expiresAt = connectedAt + maxConnectionMs;

      if (existingAlarm === null || expiresAt < existingAlarm) {
        await this.ctx.storage.setAlarm(expiresAt);
      }

      const { 0: client, 1: server } = new WebSocketPair();
      for (const socket of this.ctx.getWebSockets(runnerId)) {
        closeSocket(socket, "superseded");
      }
      this.ctx.acceptWebSocket(server, [runnerId]);
      server.serializeAttachment({ runnerId, connectedAt, expiresAt } satisfies Connection);

      return new Response(null, { status: 101, webSocket: client });
    });
  }

  private broadcast(notification: Notification): number {
    const message = JSON.stringify(notification);
    let delivered = 0;

    for (const socket of this.ctx.getWebSockets()) {
      if (activeExpiry(socket) === undefined) continue;

      try {
        socket.send(message);
        delivered++;
      } catch {
        // 個別ソケットへの送信失敗が他の接続に影響しないようにする。
      }
    }

    return delivered;
  }

  override webSocketMessage(socket: WebSocket): void {
    // ping は自動応答で処理される。それ以外のフレームは無視する。
    activeExpiry(socket);
  }

  override webSocketClose(): void {}

  override webSocketError(): void {}

  private isSeatInstance(): boolean {
    return this.ctx.id.name === SEAT_HUB_NAME;
  }

  override async alarm(): Promise<void> {
    if (this.isSeatInstance()) {
      await this.seat.alarm();
      return;
    }

    let nextExpiry = Infinity;
    for (const socket of this.ctx.getWebSockets()) {
      const expiresAt = activeExpiry(socket);
      if (expiresAt !== undefined) nextExpiry = Math.min(nextExpiry, expiresAt);
    }

    if (nextExpiry !== Infinity) {
      await this.ctx.storage.setAlarm(nextExpiry);
    }
  }
}

function hubStub(namespace: DurableObjectNamespace): DurableObjectStub {
  return namespace.get(namespace.idFromName(HUB_NAME));
}

function seatStub(namespace: DurableObjectNamespace): DurableObjectStub {
  return namespace.get(namespace.idFromName(SEAT_HUB_NAME));
}

async function notify(
  env: WorkerEnv,
  path: "/notify-job-queued" | "/notify-job-cancel",
  payload: QueuedJob | CancelledJob,
): Promise<void> {
  if (!env.RUNNER_HUB) return;

  try {
    await hubStub(env.RUNNER_HUB).fetch(`${HUB_ORIGIN}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // D1 に確定した受付・取消は通知の失敗に影響されない。
  }
}

export async function notifyJobQueued(env: WorkerEnv, payload: QueuedJob): Promise<void> {
  await notify(env, "/notify-job-queued", payload);
}

export async function notifyJobCancel(env: WorkerEnv, payload: CancelledJob): Promise<void> {
  await notify(env, "/notify-job-cancel", payload);
}

// 門番：対象ジョブの宛先プロバイダが席（muse_gadget）の時だけ合図を送る。
async function isSeatProvider(db: D1Database, providerId: string): Promise<boolean> {
  const row = await db
    .prepare(SELECT_PROVIDER_KEY)
    .bind(providerId)
    .first<{ provider_key: string }>();
  return row?.provider_key === SEAT_PROVIDER_KEY;
}

async function sendSeatSignal(
  env: WorkerEnv,
  path: "/notify-seat-job" | "/notify-seat-job-cancel",
  payload: SeatJobWakeup | SeatJobCancel,
): Promise<void> {
  if (!env.RUNNER_HUB) return;

  await seatStub(env.RUNNER_HUB).fetch(`${HUB_ORIGIN}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/**
 * U1: 席（muse_gadget）宛てのジョブ作成を、席へ即時に知らせる合図（§2.1 項目3・4）。
 * 宛先の判定は provider_id から provider_key を1回引いて行い、席宛ての時だけ
 * 合図の値（作成行の世代と起点本文）を1クエリで読む。世代は行読みの確定値だけを使い、
 * 呼び出し地点の推測値では代用しない。本文は保存した本文を持つ地点（acceptance）に限り
 * 任意引数で渡せる（渡された場合は行読みの content_md の代わりに使う）。
 * 本文が定義できない時は request_sha256 を null にして合図自体は送る。
 */
export async function notifySeatJobQueued(
  env: WorkerEnv,
  payload: QueuedJob,
  savedContentMd?: string,
): Promise<void> {
  if (!env.RUNNER_HUB) return;

  try {
    if (!(await isSeatProvider(env.APP_DB, payload.provider_id))) return;
    const row = await env.APP_DB.prepare(SELECT_SEAT_SIGNAL)
      .bind(payload.job_id)
      .first<SignalRow>();
    const generation = row?.attempt_generation;
    // 行が引けない・世代が取れない場合は合図を送らない。
    if (typeof generation !== "number" || !Number.isFinite(generation)) return;
    const body = savedContentMd ?? row?.content_md ?? null;
    await sendSeatSignal(env, "/notify-seat-job", {
      job_id: payload.job_id,
      generation,
      request_sha256: body === null ? null : await defaultWebCryptoSha256Hex(body),
    });
  } catch {
    // 席経路の失敗は既存の受付・runner 通知・画面通知・業務応答へ波及させない。
  }
}

/**
 * U2: 席（muse_gadget）宛てのジョブ取消を席へ知らせる合図（§2.4）。
 * 宛先の正本は呼び出し地点が保持している job 行の provider_id で、ここで job を読み直さない。
 * 合図に載せるのは job_id だけなので、世代・指紋の行読みも行わない。
 */
export async function notifySeatJobCancel(
  env: WorkerEnv,
  payload: CancelledJob & { provider_id: string },
): Promise<void> {
  if (!env.RUNNER_HUB) return;

  try {
    if (!(await isSeatProvider(env.APP_DB, payload.provider_id))) return;
    await sendSeatSignal(env, "/notify-seat-job-cancel", { job_id: payload.job_id });
  } catch {
    // 席経路の失敗は確定済みの取消・runner 通知・画面通知へ波及させない。
  }
}

export function registerRunnerHubRoutes(app: Hono<AppEnv>): void {
  app.get("/api/v1/runner/ws", (c) => {
    if (c.req.raw.method !== "GET") return c.notFound();
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "upgrade_required" }, 426);
    }
    if (!c.req.header("X-Runner-Id")) {
      return c.json({ error: "runner_id_required" }, 400);
    }

    const namespace = c.env.RUNNER_HUB;
    if (!namespace) return c.json({ error: "runner_hub_unavailable" }, 503);

    // Upgrade 要求は元の要求（GET＋Upgrade ヘッダ）をそのまま DO へ転送する。
    // メソッドを POST に変えると workerd が 101 応答を返さない。
    return hubStub(namespace).fetch(new Request(`${HUB_ORIGIN}/connect`, c.req.raw));
  });

  app.post("/api/v1/runner/ws/disconnect-all", (c) => {
    const namespace = c.env.RUNNER_HUB;
    if (!namespace) return c.json({ error: "runner_hub_unavailable" }, 503);

    return hubStub(namespace).fetch(`${HUB_ORIGIN}/disconnect-all`, { method: "POST" });
  });
}
