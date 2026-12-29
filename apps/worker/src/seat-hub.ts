import type { WorkerEnv } from "./env";
import { parseExpiryMs } from "./mcp/auth";
import { timingSafeEqual } from "./security/runner-auth";

export const SEAT_TICK_INTERVAL_MS = 5000;
export const SEAT_GRID_STORAGE_KEY = "seat-grid";

export type SeatConnection = {
  kind: "seat";
  connectionId: string;
  memberId: string;
  secretHash: string;
  connectedAt: number;
  expiresAt: number;
};

export type SeatGrid = { anchorMs: number; nextTickMs: number };

/** 席へ送る起床合図の入力（§2.3 の合図の形のうち、値の部分だけを受け取る）。 */
export type SeatJobWakeup = {
  job_id: string;
  generation: number;
  request_sha256: string | null;
};

/** 席へ送る取消合図の入力。 */
export type SeatJobCancel = { job_id: string };

// 検証を通った候補。送信直前に OPEN・expiresAt・authUntil を再確認する。
type SeatCandidate = { socket: WebSocket; expiresAt: number; authUntil: number };

type SeatRow = {
  member_id: string;
  status: string;
  expires_at: string | null;
  secret_hash_current: string;
  secret_hash_next: string | null;
  qualification: string;
  member_is_archived: number;
  provider_key: string;
};

const SELECT_SEAT = `
  SELECT c.member_id AS member_id, c.status AS status, c.expires_at AS expires_at,
         c.secret_hash_current AS secret_hash_current, c.secret_hash_next AS secret_hash_next,
         c.qualification AS qualification, m.is_archived AS member_is_archived,
         p.provider_key AS provider_key
    FROM mcp_connections c
    JOIN ai_members m ON m.id = c.member_id
    JOIN ai_providers p ON p.id = m.provider_id
   WHERE c.id = ?1
`;

function close(socket: WebSocket, reason: "expired" | "revoked" | "superseded"): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.close(1000, reason);
  } catch {
    // A concurrently closed socket must not interrupt the other sockets.
  }
}

function readConnection(socket: WebSocket): SeatConnection | undefined {
  try {
    const value = socket.deserializeAttachment() as Partial<SeatConnection> | null;
    if (
      value?.kind === "seat" &&
      typeof value.connectionId === "string" &&
      value.connectionId.length > 0 &&
      typeof value.memberId === "string" &&
      value.memberId.length > 0 &&
      typeof value.secretHash === "string" &&
      value.secretHash.length > 0 &&
      typeof value.connectedAt === "number" &&
      Number.isFinite(value.connectedAt) &&
      typeof value.expiresAt === "number" &&
      Number.isFinite(value.expiresAt)
    )
      return value as SeatConnection;
  } catch {
    // An unreadable attachment is not authority to send.
  }
  return undefined;
}

// Return the authorization cutoff, or undefined for an inactive connection.
function authorizedUntil(
  row: SeatRow | null,
  seat: SeatConnection,
  now: number,
): number | undefined {
  if (
    !row ||
    row.member_id !== seat.memberId ||
    row.status !== "active" ||
    (row.qualification !== "viewer" && row.qualification !== "actor") ||
    (row.qualification === "actor" && row.expires_at === null) ||
    row.member_is_archived !== 0 ||
    row.provider_key !== "muse_gadget"
  )
    return undefined;

  const limit = row.expires_at === null ? Infinity : parseExpiryMs(row.expires_at);
  if (limit === null || limit <= now) return undefined;
  const current =
    typeof row.secret_hash_current === "string" &&
    timingSafeEqual(seat.secretHash, row.secret_hash_current);
  const next =
    typeof row.secret_hash_next === "string" &&
    timingSafeEqual(seat.secretHash, row.secret_hash_next);
  return current || next ? limit : undefined;
}

export class SeatHub {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: WorkerEnv,
  ) {}

  async connect(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "upgrade_required" }, { status: 426 });
    }
    const connectionId = request.headers.get("X-Seat-Connection-Id");
    const memberId = request.headers.get("X-Seat-Member-Id");
    const secretHash = request.headers.get("X-Seat-Secret-Hash");
    if (!connectionId || !memberId || !secretHash) {
      return Response.json({ error: "seat_headers_required" }, { status: 400 });
    }

    return this.ctx.blockConcurrencyWhile(async () => {
      const configured = Number(this.env.RUNNER_WS_MAX_CONNECTION_MS);
      const maxMs = Number.isSafeInteger(configured) && configured > 0 ? configured : 86_400_000;
      const connectedAt = Date.now();
      const expiresAt = connectedAt + maxMs;
      let grid = await this.ctx.storage.get<SeatGrid>(SEAT_GRID_STORAGE_KEY);
      if (!grid) {
        grid = { anchorMs: connectedAt, nextTickMs: connectedAt + SEAT_TICK_INTERVAL_MS };
        await this.ctx.storage.put(SEAT_GRID_STORAGE_KEY, grid);
      }
      for (const old of this.ctx.getWebSockets(connectionId)) close(old, "superseded");
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, [connectionId]);
      server.serializeAttachment({
        kind: "seat",
        connectionId,
        memberId,
        secretHash,
        connectedAt,
        expiresAt,
      } satisfies SeatConnection);
      await this.schedule(grid);
      return new Response(null, { status: 101, webSocket: client });
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const grid = await this.ctx.storage.get<SeatGrid>(SEAT_GRID_STORAGE_KEY);
      if (!grid) return;
      const now = Date.now();
      const tickDue = grid.nextTickMs <= now;
      while (grid.nextTickMs <= now) grid.nextTickMs += SEAT_TICK_INTERVAL_MS;

      // Validate the entire batch before sending. A later failed D1 read
      // must not leave an earlier socket with a tick from this alarm.
      const validated: Array<{ socket: WebSocket; expiresAt: number; authUntil: number }> = [];
      try {
        for (const socket of this.ctx.getWebSockets()) {
          if (socket.readyState !== WebSocket.OPEN) continue;
          const seat = readConnection(socket);
          if (!seat) {
            close(socket, "revoked");
            continue;
          }
          if (seat.expiresAt <= now) {
            close(socket, "expired");
            continue;
          }
          const row = await this.env.APP_DB.prepare(SELECT_SEAT)
            .bind(seat.connectionId)
            .first<SeatRow>();
          const authUntil = authorizedUntil(row, seat, now);
          if (authUntil === undefined) close(socket, "revoked");
          else validated.push({ socket, expiresAt: seat.expiresAt, authUntil });
        }
      } catch {
        validated.length = 0;
        for (const socket of this.ctx.getWebSockets()) close(socket, "revoked");
      }

      for (const { socket, expiresAt, authUntil } of validated) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const sendTime = Date.now();
        if (expiresAt <= sendTime) close(socket, "expired");
        else if (authUntil <= sendTime) close(socket, "revoked");
        else if (tickDue) {
          try {
            socket.send("tick");
          } catch {
            // An individual delivery failure does not block other sockets.
          }
        }
      }

      if (!this.ctx.getWebSockets().some((socket) => socket.readyState === WebSocket.OPEN)) {
        await this.ctx.storage.delete(SEAT_GRID_STORAGE_KEY);
        return;
      }
      await this.ctx.storage.put(SEAT_GRID_STORAGE_KEY, grid);
      await this.schedule(grid);
    });
  }

  private async schedule(grid: SeatGrid): Promise<void> {
    let next = grid.nextTickMs;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const seat = readConnection(socket);
      if (seat) next = Math.min(next, seat.expiresAt);
      else close(socket, "revoked");
    }
    await this.ctx.storage.setAlarm(next);
  }

  /**
   * U1: ジョブ作成の起床合図（§2.2 の送信契約）。合図は権限を持たない起床のヒントであり、
   * 検証は「全件検証してから送る」を守る。接続を閉じる判断はここでは持たない
   * （閉じるのは alarm と connect の経路だけ）。
   */
  notifyJob(payload: SeatJobWakeup): Promise<number> {
    return this.deliver(
      JSON.stringify({
        type: "seat_job_wakeup",
        job_id: payload.job_id,
        generation: payload.generation,
        request_sha256: payload.request_sha256,
      }),
    );
  }

  /** U2: 取消合図（§2.2 の送信契約は起床と同じ）。 */
  notifyJobCancel(payload: SeatJobCancel): Promise<number> {
    return this.deliver(JSON.stringify({ type: "seat_job_cancel", job_id: payload.job_id }));
  }

  /** 戻り値は配信できた接続数。呼び出し側は結果に依存しない。 */
  private async deliver(message: string): Promise<number> {
    // 検証フェーズ。ここでは1件も送らず、どの接続も閉じない。
    const candidates: SeatCandidate[] = [];
    try {
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const seat = readConnection(socket);
        if (!seat) continue;
        const now = Date.now();
        if (seat.expiresAt <= now) continue;
        const row = await this.env.APP_DB.prepare(SELECT_SEAT)
          .bind(seat.connectionId)
          .first<SeatRow>();
        const authUntil = authorizedUntil(row, seat, now);
        if (authUntil === undefined) continue;
        candidates.push({ socket, expiresAt: seat.expiresAt, authUntil });
      }
    } catch {
      // D1 の読み取りが失敗した回は、全件送信ゼロ・切断ゼロで終える。
      // 認可の持ち越しにはならない（次の alarm／合図が最新の照合をやり直す）。
      return 0;
    }

    // 送信フェーズ。送信の直前に OPEN と2つの期限を再確認し、個別の送信例外は握る。
    let delivered = 0;
    for (const { socket, expiresAt, authUntil } of candidates) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const sendTime = Date.now();
      if (expiresAt <= sendTime) continue;
      if (authUntil <= sendTime) continue;
      try {
        socket.send(message);
        delivered++;
      } catch {
        // 個別ソケットへの送信失敗が他の候補に影響しないようにする。
      }
    }
    return delivered;
  }
}
