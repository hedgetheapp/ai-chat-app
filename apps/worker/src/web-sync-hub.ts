import { DurableObject } from "cloudflare:workers";
import type { WorkerEnv } from "./env";
import { resolveWebSyncSession } from "./web-sync-session";

const MAX_CONNECTION_MS = 86_400_000;
const MAX_FRAME_BYTES = 4096;
const MAX_SUBSCRIPTIONS = 64;
const RATE_LIMIT_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
const AGGREGATION_WINDOW_MS = 250;
const LIVE_FLUSH_MS = 200;
const LIVE_TTL_MS = 120_000;
const MAX_LIVE_JOBS = 64;
const MAX_LIVE_PHASE_BYTES = 128;
const MAX_LIVE_TEXT_BYTES = 384;

const LIVE_KEYS = [
  "conversation_id",
  "job_id",
  "attempt_generation",
  "seq",
  "kind",
  "phase",
  "live_text",
  "updated_at",
  "deliver",
] as const;
const LIVE_CLEAR_KEYS = ["job_id"] as const;

const UTF8_ENCODER = new TextEncoder();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

type LiveProgressKind = "phase" | "public_summary";

type LiveProgressState = {
  job_id: string;
  conversation_id: string;
  attempt_generation: number;
  seq: number;
  kind: LiveProgressKind;
  phase: string | null;
  live_text: string | null;
  updated_at: string;
};

type LiveProgressEntry = {
  state: LiveProgressState;
  updatedAtMs: number;
  receivedAtMs: number;
};

type LiveProgressFrame = LiveProgressState & {
  v: 1;
  type: "live_progress";
};

type LivePayload = LiveProgressState & {
  deliver: boolean;
};

type PendingLiveBucket = {
  flushAtMs: number;
  jobs: Map<string, LiveProgressFrame>;
};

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

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_TIMESTAMP_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function utf8Length(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(value).every((key) => allowedSet.has(key));
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[]): boolean {
  const keys = Object.keys(value);
  if (keys.length !== required.length) return false;
  const requiredSet = new Set(required);
  return keys.every((key) => requiredSet.has(key));
}

function parseLivePayload(value: unknown): LivePayload | null {
  if (!isRecord(value) || !hasExactKeys(value, LIVE_KEYS)) return null;

  const {
    conversation_id,
    job_id,
    attempt_generation,
    seq,
    kind,
    phase,
    live_text,
    updated_at,
    deliver,
  } = value;

  if (
    !isNonEmptyString(conversation_id) ||
    !isNonEmptyString(job_id) ||
    !isPositiveSafeInteger(attempt_generation) ||
    !isPositiveSafeInteger(seq) ||
    !isIsoTimestamp(updated_at) ||
    typeof deliver !== "boolean"
  ) {
    return null;
  }

  if (kind === "phase") {
    if (
      !isNonEmptyString(phase) ||
      utf8Length(phase) > MAX_LIVE_PHASE_BYTES ||
      live_text !== null
    ) {
      return null;
    }
    return {
      conversation_id,
      job_id,
      attempt_generation,
      seq,
      kind,
      phase,
      live_text: null,
      updated_at,
      deliver,
    };
  }

  if (kind === "public_summary") {
    if (
      typeof live_text !== "string" ||
      utf8Length(live_text) > MAX_LIVE_TEXT_BYTES ||
      phase !== null
    ) {
      return null;
    }
    return {
      conversation_id,
      job_id,
      attempt_generation,
      seq,
      kind,
      phase: null,
      live_text,
      updated_at,
      deliver,
    };
  }

  return null;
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

function consumeRate(connection: WebSyncConnection, now: number, exempt: boolean): RateResult {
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
  private liveByJob = new Map<string, LiveProgressEntry>();
  private pendingLive = new Map<WebSocket, PendingLiveBucket>();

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
      if (pathname === "/live" && request.method === "POST") {
        return await this.runExclusive(() => this.handleLive(request));
      }
      if (pathname === "/live-clear" && request.method === "POST") {
        return await this.runExclusive(() => this.handleLiveClear(request));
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

    const expiresAtMs = Math.min(connectedAt + MAX_CONNECTION_MS, session.expiresAtMs);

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

  private removePendingLiveJob(jobId: string): void {
    for (const [socket, bucket] of this.pendingLive) {
      if (!bucket.jobs.delete(jobId)) continue;
      if (bucket.jobs.size === 0) {
        this.pendingLive.delete(socket);
      }
    }
  }

  private removePendingLiveConversation(socket: WebSocket, conversationId: string): void {
    const bucket = this.pendingLive.get(socket);
    if (!bucket) return;
    for (const [jobId, frame] of bucket.jobs) {
      if (frame.conversation_id === conversationId) {
        bucket.jobs.delete(jobId);
      }
    }
    if (bucket.jobs.size === 0) {
      this.pendingLive.delete(socket);
    }
  }

  private evictOldestLiveIfNeeded(): string | null {
    if (this.liveByJob.size <= MAX_LIVE_JOBS) return null;

    let oldestJobId: string | null = null;
    let oldestUpdatedAtMs = Infinity;
    for (const [jobId, entry] of this.liveByJob) {
      if (entry.updatedAtMs < oldestUpdatedAtMs) {
        oldestUpdatedAtMs = entry.updatedAtMs;
        oldestJobId = jobId;
      }
    }

    if (oldestJobId !== null) {
      this.liveByJob.delete(oldestJobId);
      this.removePendingLiveJob(oldestJobId);
    }
    return oldestJobId;
  }

  private async handleLive(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return new Response(null, { status: 400 });
    }

    const parsed = parseLivePayload(raw);
    if (!parsed) {
      return new Response(null, { status: 400 });
    }

    const existing = this.liveByJob.get(parsed.job_id);
    if (existing) {
      if (parsed.attempt_generation < existing.state.attempt_generation) {
        return new Response(null, { status: 200 });
      }
      if (
        parsed.attempt_generation === existing.state.attempt_generation &&
        parsed.seq <= existing.state.seq
      ) {
        return new Response(null, { status: 200 });
      }
    }

    const now = Date.now();
    const state: LiveProgressState = {
      job_id: parsed.job_id,
      conversation_id: parsed.conversation_id,
      attempt_generation: parsed.attempt_generation,
      seq: parsed.seq,
      kind: parsed.kind,
      phase: parsed.phase,
      live_text: parsed.live_text,
      updated_at: parsed.updated_at,
    };

    this.liveByJob.set(parsed.job_id, {
      state,
      updatedAtMs: Date.parse(parsed.updated_at),
      receivedAtMs: now,
    });

    const evictedJobId = this.evictOldestLiveIfNeeded();
    if (evictedJobId === parsed.job_id) {
      await this.schedule();
      return new Response(null, { status: 200 });
    }

    if (!parsed.deliver) {
      this.removePendingLiveJob(parsed.job_id);
      await this.schedule();
      return new Response(null, { status: 200 });
    }

    const frame: LiveProgressFrame = {
      v: 1,
      type: "live_progress",
      ...state,
    };

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) {
        this.pendingLive.delete(socket);
        continue;
      }

      const connection = readConnection(socket);
      if (!connection) {
        this.pendingLive.delete(socket);
        closeSocket(socket, 1000);
        continue;
      }

      if (now >= connection.expiresAtMs) {
        this.closeAndDiscard(socket);
        continue;
      }

      if (!connection.subscriptions.includes(parsed.conversation_id)) continue;

      let bucket = this.pendingLive.get(socket);
      if (!bucket) {
        bucket = { flushAtMs: now + LIVE_FLUSH_MS, jobs: new Map() };
        this.pendingLive.set(socket, bucket);
      }
      bucket.jobs.set(parsed.job_id, frame);
    }

    await this.schedule();
    return new Response(null, { status: 200 });
  }

  private async handleLiveClear(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response(null, { status: 400 });
    }

    if (
      !isRecord(payload) ||
      !hasExactKeys(payload, LIVE_CLEAR_KEYS) ||
      !isNonEmptyString(payload.job_id)
    ) {
      return new Response(null, { status: 400 });
    }

    this.liveByJob.delete(payload.job_id);
    this.removePendingLiveJob(payload.job_id);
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
      const row = await this.env.APP_DB.prepare("SELECT id FROM conversations WHERE id = ?1")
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
        await this.sendError(socket, rateConnection, "rate_limited", requestId);
        return;
      }

      await this.sendError(socket, rateConnection, "not_found", requestId);
      return;
    }

    if (isNew && connection.subscriptions.length >= MAX_SUBSCRIPTIONS) {
      await this.sendError(socket, connection, "too_many_subscriptions", requestId, 1008);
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

    const subscriptions = rateConnection.subscriptions.filter((id) => id !== conversationId);
    const pending = { ...rateConnection.pending };
    delete pending[conversationId];
    this.removePendingLiveConversation(socket, conversationId);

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

  private async handleMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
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
      await this.handleSubscribe(socket, connection, parsed.request_id, parsed.conversation_id);
    } else {
      await this.handleUnsubscribe(socket, connection, parsed.request_id, parsed.conversation_id);
    }
  }

  private async validateSocketSession(
    socket: WebSocket,
    connection: WebSyncConnection,
    invalidCloseCode = 1000,
  ): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN) return false;

    const session = await resolveWebSyncSession(
      this.env,
      connection.appUserId,
      connection.sessionHash,
    );
    const now = Date.now();

    if (!session || session.expiresAtMs <= now || now >= connection.expiresAtMs) {
      this.discardPending(socket);
      closeSocket(socket, invalidCloseCode);
      return false;
    }

    if (socket.readyState !== WebSocket.OPEN) {
      this.discardPending(socket);
      closeSocket(socket, invalidCloseCode);
      return false;
    }

    return true;
  }

  private sendPrevalidated(
    socket: WebSocket,
    payload: unknown,
  ): boolean {
    if (socket.readyState !== WebSocket.OPEN) {
      this.discardPending(socket);
      closeSocket(socket, 1000);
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

  private async sendValidated(
    socket: WebSocket,
    connection: WebSyncConnection,
    payload: unknown,
    invalidCloseCode = 1000,
  ): Promise<boolean> {
    const valid = await this.validateSocketSession(socket, connection, invalidCloseCode);
    if (!valid) return false;
    return this.sendPrevalidated(socket, payload);
  }

  private persist(socket: WebSocket, connection: WebSyncConnection): boolean {
    try {
      socket.serializeAttachment(connection);
      return true;
    } catch {
      this.pendingLive.delete(socket);
      closeSocket(socket, 1000);
      return false;
    }
  }

  private discardPending(socket: WebSocket): void {
    this.pendingLive.delete(socket);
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

  private async rejectFrame(socket: WebSocket, requestId?: string): Promise<void> {
    const connection = readConnection(socket);
    if (connection) {
      await this.sendError(socket, connection, "invalid_frame", requestId, 1008);
    }
    this.discardPending(socket);
    closeSocket(socket, 1008);
  }

  private pruneClosedPendingLive(openSockets: Set<WebSocket>): void {
    for (const socket of this.pendingLive.keys()) {
      if (!openSockets.has(socket)) {
        this.pendingLive.delete(socket);
      }
    }
  }

  private async schedule(): Promise<void> {
    let next = Infinity;
    const openSockets = new Set<WebSocket>();

    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      const connection = readConnection(socket);
      if (!connection) {
        this.pendingLive.delete(socket);
        closeSocket(socket, 1000);
        continue;
      }

      openSockets.add(socket);

      if (connection.expiresAtMs < next) {
        next = connection.expiresAtMs;
      }

      for (const entry of Object.values(connection.pending)) {
        if (entry.windowEndMs < next) {
          next = entry.windowEndMs;
        }
      }
    }

    this.pruneClosedPendingLive(openSockets);

    for (const bucket of this.pendingLive.values()) {
      if (bucket.flushAtMs < next) {
        next = bucket.flushAtMs;
      }
    }

    for (const entry of this.liveByJob.values()) {
      const expiresAtMs = entry.receivedAtMs + LIVE_TTL_MS;
      if (expiresAtMs < next) {
        next = expiresAtMs;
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

    for (const [jobId, entry] of this.liveByJob) {
      if (now - entry.receivedAtMs >= LIVE_TTL_MS) {
        this.liveByJob.delete(jobId);
        this.removePendingLiveJob(jobId);
      }
    }

    const openSockets = new Set<WebSocket>();
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN) {
        openSockets.add(socket);
      }
    }
    this.pruneClosedPendingLive(openSockets);

    for (const socket of openSockets) {
      if (socket.readyState !== WebSocket.OPEN) continue;

      const connection = readConnection(socket);
      if (!connection) {
        this.pendingLive.delete(socket);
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

      for (const [conversationId, entry] of Object.entries(connection.pending)) {
        if (entry.windowEndMs > now) continue;

        hasDue = true;
        delete pending[conversationId];
        if (entry.trailing) {
          trailingConversations.push(conversationId);
        }
      }

      let updated: WebSyncConnection = connection;
      if (hasDue) {
        updated = { ...connection, pending };
        if (!this.persist(socket, updated)) continue;
      }

      const liveFrames: LiveProgressFrame[] = [];
      const bucket = this.pendingLive.get(socket);
      if (bucket && bucket.flushAtMs <= now) {
        this.pendingLive.delete(socket);
        for (const frame of bucket.jobs.values()) {
          if (updated.subscriptions.includes(frame.conversation_id)) {
            liveFrames.push(frame);
          }
        }
      }

      if (trailingConversations.length === 0 && liveFrames.length === 0) continue;

      const valid = await this.validateSocketSession(socket, updated);
      if (!valid) continue;

      let ok = true;
      for (const conversationId of trailingConversations) {
        if (
          !this.sendPrevalidated(socket, {
            v: 1,
            type: "changed",
            conversation_id: conversationId,
          })
        ) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      for (const frame of liveFrames) {
        if (!this.sendPrevalidated(socket, frame)) break;
      }
    }

    await this.schedule();
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.runExclusive(() => this.handleMessage(socket, message)).catch(() => {
      closeSocket(socket, 1000);
    });
  }

  override webSocketClose(socket?: WebSocket): void {
    if (socket) this.pendingLive.delete(socket);
  }

  override webSocketError(socket?: WebSocket): void {
    if (socket) this.pendingLive.delete(socket);
  }

  override async alarm(): Promise<void> {
    await this.runExclusive(() => this.handleAlarm());
  }
}
