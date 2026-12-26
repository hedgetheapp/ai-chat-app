import { DurableObject } from "cloudflare:workers";
import type { WorkerEnv } from "./env";
import { resolveWebSyncSession } from "./web-sync-session";

const MAX_CONNECTION_MS = 86_400_000;
const MAX_FRAME_BYTES = 4096;
const MAX_SUBSCRIPTIONS = 64;
const RATE_LIMIT_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const AGGREGATION_WINDOW_MS = 250;

const UTF8_ENCODER = new TextEncoder();
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PendingChanged = {
  windowEndMs: number;
  trailing: boolean;
};

type WebSyncConnection = {
  kind: "web-sync";
  appUserId: string;
  connectionId: string;
  sessionHash: string;
  sessionExpiresAtMs: number;
  connectedAt: number;
  expiresAtMs: number;
  subscriptions: string[];
  epochs: Record<string, number>;
  pending: Record<string, PendingChanged>;
  rateWindowStartMs: number;
  rateCount: number;
};

type RateResult = {
  allowed: boolean;
  rateWindowStartMs: number;
  rateCount: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(value).every((key) => allowedSet.has(key));
}

function extractRequestId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return isNonEmptyString(value.request_id) ? value.request_id : undefined;
}

function closeSocket(socket: WebSocket, code: number): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.close(code);
  } catch {
    // A concurrently closed socket must not interrupt the remaining sockets.
  }
}

function readConnection(socket: WebSocket): WebSyncConnection | undefined {
  try {
    const value = socket.deserializeAttachment() as unknown;
    if (!isRecord(value) || value.kind !== "web-sync") return undefined;

    if (
      !isNonEmptyString(value.appUserId) ||
      !isNonEmptyString(value.connectionId) ||
      !isNonEmptyString(value.sessionHash) ||
      !isFiniteNumber(value.sessionExpiresAtMs) ||
      !isFiniteNumber(value.connectedAt) ||
      !isFiniteNumber(value.expiresAtMs) ||
      !isFiniteNumber(value.rateWindowStartMs) ||
      !isFiniteNumber(value.rateCount) ||
      value.rateCount < 0
    ) {
      return undefined;
    }

    if (
      !Array.isArray(value.subscriptions) ||
      !value.subscriptions.every((id) => isNonEmptyString(id))
    ) {
      return undefined;
    }

    if (!isRecord(value.epochs)) return undefined;
    for (const epoch of Object.values(value.epochs)) {
      if (!isFiniteNumber(epoch) || epoch < 0) return undefined;
    }

    if (!isRecord(value.pending)) return undefined;
    for (const entry of Object.values(value.pending)) {
      if (
        !isRecord(entry) ||
        !isFiniteNumber(entry.windowEndMs) ||
        typeof entry.trailing !== "boolean"
      ) {
        return undefined;
      }
    }

    return value as unknown as WebSyncConnection;
  } catch {
    return undefined;
  }
}

function consumeRate(
  connection: WebSyncConnection,
  now: number,
  exempt: boolean,
): RateResult {
  let rateWindowStartMs = connection.rateWindowStartMs;
  let rateCount = connection.rateCount;

  if (now < rateWindowStartMs || now - rateWindowStartMs >= RATE_WINDOW_MS) {
    rateWindowStartMs = now;
    rateCount = 0;
  }

  if (!exempt && rateCount >= RATE_LIMIT_PER_MINUTE) {
    return { allowed: false, rateWindowStartMs, rateCount };
  }

  rateCount += 1;
  return { allowed: true, rateWindowStartMs, rateCount };
}

export class WebSyncHub extends DurableObject<WorkerEnv> {
  private queue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  override async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    try {
      if (pathname === "/connect" && request.method === "GET") {
        return await this.runExclusive(() => this.handleConnect(request));
      }
      if (pathname === "/notify" && request.method === "POST") {
        return await this.runExclusive(() => this.handleNotify(request));
      }
      return new Response(null, { status: 404 });
    } catch {
      return new Response(null, { status: 500 });
    }
  }

  private async handleConnect(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "upgrade_required" }, { status: 426 });
    }

    const appUserId = request.headers.get("X-WebSync-App-User-Id");
    const connectionId = request.headers.get("X-WebSync-Connection-Id");
    const sessionHash = request.headers.get("X-WebSync-Session-Hash");
    if (!appUserId || !connectionId || !sessionHash) {
      return Response.json({ error: "headers_required" }, { status: 400 });
    }

    const session = await resolveWebSyncSession(this.env, appUserId, sessionHash);
    if (!session) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const connectedAt = Date.now();
    if (session.expiresAtMs <= connectedAt) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const expiresAtMs = Math.min(
      connectedAt + MAX_CONNECTION_MS,
      session.expiresAtMs,
    );

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [connectionId]);

    const connection: WebSyncConnection = {
      kind: "web-sync",
      appUserId,
      connectionId,
      sessionHash,
      sessionExpiresAtMs: session.expiresAtMs,
      connectedAt,
      expiresAtMs,
      subscriptions: [],
      epochs: {},
      pending: {},
      rateWindowStartMs: connectedAt,
      rateCount: 0,
    };

    try {
      server.serializeAttachment(connection);
    } catch {
      closeSocket(server, 1000);
      return new Response(null, { status: 500 });
    }

    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleNotify(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response(null, { status: 400 });
    }

    if (!isRecord(payload) || !isNonEmptyString(payload.conversation_id)) {
      return new Response(null, { status: 400 });
    }

    const conversationId = payload.conversation_id;
    const changedFrame = {
      v: 1,
      type: "changed",
      conversation_id: conversationId,
    };

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      const connection = readConnection(socket);
      if (!connection) {
        closeSocket(socket, 1000);
        continue;
      }

      const now = Date.now();
      if (now >= connection.expiresAtMs) {
        this.closeAndDiscard(socket);
        continue;
      }

      if (!connection.subscriptions.includes(conversationId)) continue;

      const pending = { ...connection.pending };
      const existing = pending[conversationId];

      if (!existing || existing.windowEndMs <= now) {
        const sent = await this.sendValidated(socket, connection, changedFrame);
        if (!sent) continue;

        pending[conversationId] = {
          windowEndMs: Date.now() + AGGREGATION_WINDOW_MS,
          trailing: false,
        };

        const updated: WebSyncConnection = { ...connection, pending };
        this.persist(socket, updated);
      } else if (!existing.trailing) {
        pending[conversationId] = { ...existing, trailing: true };
        const updated: WebSyncConnection = { ...connection, pending };
        this.persist(socket, updated);
      }
    }

    await this.schedule();
    return new Response(null, { status: 200 });
  }

  private async handleSubscribe(
    socket: WebSocket,
    connection: WebSyncConnection,
    requestId: string,
    conversationId: string,
  ): Promise<void> {
    const now = Date.now();
    if (now >= connection.expiresAtMs) {
      this.closeAndDiscard(socket);
      return;
    }

    const isNew = !connection.subscriptions.includes(conversationId);

    let exists = false;
    try {
      const row = await this.env.APP_DB.prepare(
        "SELECT id FROM conversations WHERE id = ?1",
      )
        .bind(conversationId)
        .first<{ id: string }>();
      exists = row !== null;
    } catch {
      exists = false;
    }

    if (!exists) {
      const rate = consumeRate(connection, now, false);
      const rateConnection: WebSyncConnection = {
        ...connection,
        rateWindowStartMs: rate.rateWindowStartMs,
        rateCount: rate.rateCount,
      };
      if (!this.persist(socket, rateConnection)) return;

      if (!rate.allowed) {
        await this.sendError(
          socket,
          rateConnection,
          "rate_limited",
          requestId,
        );
        return;
      }

      await this.sendError(socket, rateConnection, "not_found", requestId);
      return;
    }

    if (isNew && connection.subscriptions.length >= MAX_SUBSCRIPTIONS) {
      await this.sendError(
        socket,
        connection,
        "too_many_subscriptions",
        requestId,
        1008,
      );
      this.discardPending(socket);
      closeSocket(socket, 1008);
      return;
    }

    const rate = consumeRate(connection, now, isNew);
    const rateConnection: WebSyncConnection = {
      ...connection,
      rateWindowStartMs: rate.rateWindowStartMs,
      rateCount: rate.rateCount,
    };

    if (!rate.allowed) {
      if (!this.persist(socket, rateConnection)) return;
      await this.sendError(socket, rateConnection, "rate_limited", requestId);
      return;
    }

    const subscriptions = isNew
      ? [...rateConnection.subscriptions, conversationId]
      : [...rateConnection.subscriptions];

    const epochs = { ...rateConnection.epochs };
    const nextEpoch = (epochs[conversationId] ?? 0) + 1;
    epochs[conversationId] = nextEpoch;

    const pending = { ...rateConnection.pending };
    if (isNew) delete pending[conversationId];

    const updated: WebSyncConnection = {
      ...rateConnection,
      subscriptions,
      epochs,
      pending,
    };

    if (!this.persist(socket, updated)) return;

    await this.sendValidated(socket, updated, {
      v: 1,
      type: "subscribed",
      request_id: requestId,
      conversation_id: conversationId,
      subscription_epoch: nextEpoch,
      subscriptions,
    });
  }

  private async handleUnsubscribe(
    socket: WebSocket,
    connection: WebSyncConnection,
    requestId: string,
    conversationId: string,
  ): Promise<void> {
    const now = Date.now();
    if (now >= connection.expiresAtMs) {
      this.closeAndDiscard(socket);
      return;
    }

    const rate = consumeRate(connection, now, false);
    const rateConnection: WebSyncConnection = {
      ...connection,
      rateWindowStartMs: rate.rateWindowStartMs,
      rateCount: rate.rateCount,
    };

    if (!rate.allowed) {
      if (!this.persist(socket, rateConnection)) return;
      await this.sendError(socket, rateConnection, "rate_limited", requestId);
      return;
    }

    const subscriptions = rateConnection.subscriptions.filter(
      (id) => id !== conversationId,
    );
    const pending = { ...rateConnection.pending };
    delete pending[conversationId];

    const updated: WebSyncConnection = {
      ...rateConnection,
      subscriptions,
      pending,
    };

    if (!this.persist(socket, updated)) return;

    await this.sendValidated(socket, updated, {
      v: 1,
      type: "unsubscribed",
      request_id: requestId,
      conversation_id: conversationId,
    });

    await this.schedule();
  }

  private async handleMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (socket.readyState !== WebSocket.OPEN) return;

    if (typeof message === "string" && message === "ping") {
      try {
        socket.send("pong");
      } catch {
        // The automatic response normally handles ping frames.
      }
      return;
    }

    if (typeof message !== "string") {
      await this.rejectFrame(socket);
      return;
    }

    if (UTF8_ENCODER.encode(message).byteLength > MAX_FRAME_BYTES) {
      await this.rejectFrame(socket);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      await this.rejectFrame(socket);
      return;
    }

    if (!isRecord(parsed)) {
      await this.rejectFrame(socket);
      return;
    }

    const requestIdForError = extractRequestId(parsed);

    if (parsed.v !== 1) {
      await this.rejectFrame(socket, requestIdForError);
      return;
    }

    const type = parsed.type;
    if (type !== "subscribe" && type !== "unsubscribe") {
      await this.rejectFrame(socket, requestIdForError);
      return;
    }

    if (
      !isUuid(parsed.request_id) ||
      !isNonEmptyString(parsed.conversation_id) ||
      !hasOnlyKeys(parsed, ["v", "type", "request_id", "conversation_id"])
    ) {
      await this.rejectFrame(socket, requestIdForError);
      return;
    }

    const connection = readConnection(socket);
    if (!connection) {
      closeSocket(socket, 1000);
      return;
    }

    if (type === "subscribe") {
      await this.handleSubscribe(
        socket,
        connection,
        parsed.request_id,
        parsed.conversation_id,
      );
    } else {
      await this.handleUnsubscribe(
        socket,
        connection,
        parsed.request_id,
        parsed.conversation_id,
      );
    }
  }

  private async sendValidated(
    socket: WebSocket,
    connection: WebSyncConnection,
    payload: unknown,
    invalidCloseCode = 1000,
  ): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN) return false;

    const session = await resolveWebSyncSession(
      this.env,
      connection.appUserId,
      connection.sessionHash,
    );
    const now = Date.now();

    if (
      !session ||
      session.expiresAtMs <= now ||
      now >= connection.expiresAtMs
    ) {
      this.discardPending(socket);
      closeSocket(socket, invalidCloseCode);
      return false;
    }

    if (socket.readyState !== WebSocket.OPEN) {
      this.discardPending(socket);
      closeSocket(socket, invalidCloseCode);
      return false;
    }

    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      this.discardPending(socket);
      closeSocket(socket, 1000);
      return false;
    }
  }

  private persist(
    socket: WebSocket,
    connection: WebSyncConnection,
  ): boolean {
    try {
      socket.serializeAttachment(connection);
      return true;
    } catch {
      closeSocket(socket, 1000);
      return false;
    }
  }

  private discardPending(socket: WebSocket): void {
    const connection = readConnection(socket);
    if (!connection) return;
    if (Object.keys(connection.pending).length === 0) return;

    try {
      socket.serializeAttachment({
        ...connection,
        pending: {},
      } satisfies WebSyncConnection);
    } catch {
      // The socket is closing; pending state is no longer relevant.
    }
  }

  private closeAndDiscard(socket: WebSocket): void {
    this.discardPending(socket);
    closeSocket(socket, 1000);
  }

  private async sendError(
    socket: WebSocket,
    connection: WebSyncConnection,
    code: string,
    requestId?: string,
    invalidCloseCode = 1000,
  ): Promise<boolean> {
    const payload: Record<string, unknown> = {
      v: 1,
      type: "error",
      code,
    };
    if (requestId !== undefined && requestId.length > 0) {
      payload.request_id = requestId;
    }
    return this.sendValidated(socket, connection, payload, invalidCloseCode);
  }

  private async rejectFrame(
    socket: WebSocket,
    requestId?: string,
  ): Promise<void> {
    const connection = readConnection(socket);
    if (connection) {
      await this.sendError(
        socket,
        connection,
        "invalid_frame",
        requestId,
        1008,
      );
    }
    this.discardPending(socket);
    closeSocket(socket, 1008);
  }

  private async schedule(): Promise<void> {
    let next = Infinity;

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      const connection = readConnection(socket);
      if (!connection) {
        closeSocket(socket, 1000);
        continue;
      }

      if (connection.expiresAtMs < next) {
        next = connection.expiresAtMs;
      }

      for (const entry of Object.values(connection.pending)) {
        if (entry.windowEndMs < next) {
          next = entry.windowEndMs;
        }
      }
    }

    if (!Number.isFinite(next)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    await this.ctx.storage.setAlarm(next);
  }

  private async handleAlarm(): Promise<void> {
    const now = Date.now();

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      const connection = readConnection(socket);
      if (!connection) {
        closeSocket(socket, 1000);
        continue;
      }

      if (now >= connection.expiresAtMs) {
        this.closeAndDiscard(socket);
        continue;
      }

      const pending = { ...connection.pending };
      const trailingConversations: string[] = [];
      let hasDue = false;

      for (const [conversationId, entry] of Object.entries(
        connection.pending,
      )) {
        if (entry.windowEndMs > now) continue;

        hasDue = true;
        delete pending[conversationId];
        if (entry.trailing) {
          trailingConversations.push(conversationId);
        }
      }

      if (!hasDue) continue;

      const updated: WebSyncConnection = { ...connection, pending };
      if (!this.persist(socket, updated)) continue;

      if (trailingConversations.length === 0) continue;

      for (const conversationId of trailingConversations) {
        const sent = await this.sendValidated(socket, updated, {
          v: 1,
          type: "changed",
          conversation_id: conversationId,
        });
        if (!sent) break;
      }
    }

    await this.schedule();
  }

  override webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    return this.runExclusive(() => this.handleMessage(socket, message)).catch(
      () => {
        closeSocket(socket, 1000);
      },
    );
  }

  override webSocketClose(): void {}

  override webSocketError(): void {}

  override async alarm(): Promise<void> {
    await this.runExclusive(() => this.handleAlarm());
  }
}
