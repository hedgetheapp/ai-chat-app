export type WebSyncHealth = "healthy" | "degraded";
export type WebSyncInvalidationReason = "session_invalid" | "disconnected";
export type LiveProgressKind = "phase" | "public_summary";

export interface LiveProgressFrame {
  readonly v: 1;
  readonly type: "live_progress";
  readonly conversation_id: string;
  readonly job_id: string;
  readonly attempt_generation: number;
  readonly seq: number;
  readonly kind: LiveProgressKind;
  readonly phase: string | null;
  readonly live_text: string | null;
  readonly updated_at: string;
}

export interface WebSyncClientOptions {
  url?: string;
  webSocketImpl?: typeof WebSocket;
  fetchImpl?: (url: string) => Promise<{ status: number }>;
  random?: () => number;
}

export interface WebSyncClient {
  subscribe(conversationId: string): void;
  unsubscribe(conversationId: string): void;
  onChanged(listener: (conversationId: string) => void): () => void;
  onLiveProgress?(listener: (frame: LiveProgressFrame) => void): () => void;
  onInvalidated?(listener: (reason: WebSyncInvalidationReason) => void): () => void;
  onHealth(listener: (conversationId: string, health: WebSyncHealth) => void): () => void;
  disconnect(): void;
}

const ACK_TIMEOUT_MS = 5_000;
const PING_INTERVAL_MS = 30_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_LIVE_PHASE_BYTES = 128;
const MAX_LIVE_TEXT_BYTES = 384;
const LIVE_PROGRESS_KEYS: ReadonlySet<string> = new Set([
  "v",
  "type",
  "conversation_id",
  "job_id",
  "attempt_generation",
  "seq",
  "kind",
  "phase",
  "live_text",
  "updated_at",
]);
const utf8Encoder = new TextEncoder();

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDefaultUrl(): string {
  try {
    if (typeof globalThis.location !== "undefined") {
      const location = globalThis.location;
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${location.host}/api/v1/web-sync/ws`;
    }
  } catch {
    // ignore
  }
  return "ws://localhost/api/v1/web-sync/ws";
}

function createRequestId(): string {
  return globalThis.crypto.randomUUID();
}

export function createWebSyncClient(options?: WebSyncClientOptions): WebSyncClient {
  const opts = options ?? {};

  const url = opts.url ?? resolveDefaultUrl();
  const webSocketImpl: typeof WebSocket | undefined =
    opts.webSocketImpl ??
    (typeof globalThis.WebSocket !== "undefined" ? globalThis.WebSocket : undefined);
  const fetchImpl: (url: string) => Promise<{ status: number }> =
    opts.fetchImpl ?? ((input: string) => globalThis.fetch(input));
  const random: () => number = opts.random ?? Math.random;

  const desired = new Set<string>();
  const acked = new Set<string>();
  const healthStates = new Map<string, WebSyncHealth>();
  const ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSubscribeRequests = new Map<string, string>();

  const changedListeners = new Set<(conversationId: string) => void>();
  const liveProgressListeners = new Set<(frame: LiveProgressFrame) => void>();
  const invalidatedListeners = new Set<(reason: WebSyncInvalidationReason) => void>();
  const healthListeners = new Set<(conversationId: string, health: WebSyncHealth) => void>();

  let currentSocket: WebSocket | null = null;
  let currentSocketOpen = false;

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = INITIAL_BACKOFF_MS;
  let sessionCheckInFlight = false;
  let reconnectStopped = false;

  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let awaitingPong = false;
  let missedPongs = 0;

  let offline = false;
  let disconnected = false;

  const win: Window | undefined = typeof window !== "undefined" ? window : undefined;

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearPingTimer(): void {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function clearAckTimer(conversationId: string): void {
    const timer = ackTimers.get(conversationId);
    if (timer !== undefined) {
      clearTimeout(timer);
      ackTimers.delete(conversationId);
    }
  }

  function clearAllAckTimers(): void {
    for (const timer of ackTimers.values()) {
      clearTimeout(timer);
    }
    ackTimers.clear();
  }

  function notifyChanged(conversationId: string): void {
    if (disconnected) return;
    const snapshot = [...changedListeners];
    for (const listener of snapshot) {
      if (disconnected) return;
      try {
        listener(conversationId);
      } catch {
        // ignore listener errors
      }
    }
  }

  function notifyLiveProgress(frame: LiveProgressFrame): void {
    if (disconnected) return;
    const snapshot = [...liveProgressListeners];
    for (const listener of snapshot) {
      if (disconnected) return;
      try {
        listener(frame);
      } catch {
        // ignore listener errors
      }
    }
  }

  function notifyInvalidated(reason: WebSyncInvalidationReason): void {
    const snapshot = [...invalidatedListeners];
    for (const listener of snapshot) {
      try {
        listener(reason);
      } catch {
        // ignore listener errors
      }
    }
  }

  function setHealth(conversationId: string, health: WebSyncHealth): void {
    if (disconnected) return;
    if (!desired.has(conversationId)) return;
    if (healthStates.get(conversationId) === health) return;

    healthStates.set(conversationId, health);
    const snapshot = [...healthListeners];
    for (const listener of snapshot) {
      if (disconnected) return;
      try {
        listener(conversationId, health);
      } catch {
        // ignore listener errors
      }
    }
  }

  function startAckTimer(conversationId: string): void {
    clearAckTimer(conversationId);
    const timer = setTimeout(() => {
      ackTimers.delete(conversationId);
      if (disconnected) return;
      if (!desired.has(conversationId)) return;
      if (!currentSocketOpen) return;
      if (acked.has(conversationId)) return;
      setHealth(conversationId, "degraded");
    }, ACK_TIMEOUT_MS);
    ackTimers.set(conversationId, timer);
  }

  function sendSubscribe(conversationId: string): void {
    const ws = currentSocket;
    if (ws === null || !currentSocketOpen) return;

    let requestId: string;
    try {
      requestId = createRequestId();
    } catch {
      return;
    }

    for (const [pendingRequestId, pendingConversationId] of pendingSubscribeRequests) {
      if (pendingConversationId === conversationId) {
        pendingSubscribeRequests.delete(pendingRequestId);
      }
    }
    pendingSubscribeRequests.set(requestId, conversationId);

    let frame: string;
    try {
      frame = JSON.stringify({
        v: 1,
        type: "subscribe",
        request_id: requestId,
        conversation_id: conversationId,
      });
    } catch {
      return;
    }

    try {
      ws.send(frame);
    } catch {
      handleConnectionLoss(ws, true);
      return;
    }

    startAckTimer(conversationId);
  }

  function sendUnsubscribe(conversationId: string): void {
    const ws = currentSocket;
    if (ws === null || !currentSocketOpen) return;

    let requestId: string;
    try {
      requestId = createRequestId();
    } catch {
      return;
    }

    let frame: string;
    try {
      frame = JSON.stringify({
        v: 1,
        type: "unsubscribe",
        request_id: requestId,
        conversation_id: conversationId,
      });
    } catch {
      return;
    }

    try {
      ws.send(frame);
    } catch {
      handleConnectionLoss(ws, true);
    }
  }

  function startPing(ws: WebSocket): void {
    clearPingTimer();
    awaitingPong = false;
    missedPongs = 0;

    pingTimer = setInterval(() => {
      try {
        if (ws !== currentSocket || !currentSocketOpen) return;

        if (awaitingPong) {
          missedPongs += 1;
          if (missedPongs >= 2) {
            handleConnectionLoss(ws, true);
            return;
          }
        }

        awaitingPong = true;
        ws.send("ping");
      } catch {
        handleConnectionLoss(ws, true);
      }
    }, PING_INTERVAL_MS);
  }

  function handleOpen(ws: WebSocket): void {
    if (ws !== currentSocket) return;
    if (currentSocketOpen) return;

    currentSocketOpen = true;
    backoffMs = INITIAL_BACKOFF_MS;

    startPing(ws);

    for (const conversationId of [...desired]) {
      acked.delete(conversationId);
      sendSubscribe(conversationId);
    }
  }

  function handleSubscribedFrame(ws: WebSocket, frame: Record<string, unknown>): void {
    if (typeof frame.request_id !== "string") return;
    if (typeof frame.conversation_id !== "string") return;
    if (typeof frame.subscription_epoch !== "number") return;

    const rawSubscriptions = frame.subscriptions;
    if (!Array.isArray(rawSubscriptions)) return;

    const subscriptionSet = new Set<string>();
    for (const item of rawSubscriptions as unknown[]) {
      if (typeof item !== "string") return;
      subscriptionSet.add(item);
    }

    const pendingConversationId = pendingSubscribeRequests.get(frame.request_id);
    if (pendingConversationId === undefined) return;
    if (pendingConversationId !== frame.conversation_id) return;
    pendingSubscribeRequests.delete(frame.request_id);

    const conversationId = frame.conversation_id;
    if (!desired.has(conversationId)) return;

    if (subscriptionSet.has(conversationId)) {
      clearAckTimer(conversationId);
      acked.add(conversationId);
      setHealth(conversationId, "healthy");
    } else {
      acked.delete(conversationId);
      if (healthStates.get(conversationId) === "healthy") {
        setHealth(conversationId, "degraded");
      }
    }

    if (ws !== currentSocket || !currentSocketOpen) return;

    const desiredIds = [...desired];
    for (const desiredId of desiredIds) {
      if (ws !== currentSocket || !currentSocketOpen) break;
      if (!desired.has(desiredId)) continue;
      if (subscriptionSet.has(desiredId)) continue;

      acked.delete(desiredId);
      if (healthStates.get(desiredId) === "healthy") {
        setHealth(desiredId, "degraded");
      }
      sendSubscribe(desiredId);
    }
  }

  function handleChangedFrame(frame: Record<string, unknown>): void {
    if (typeof frame.conversation_id !== "string") return;
    const conversationId = frame.conversation_id;
    if (!desired.has(conversationId)) return;
    if (!acked.has(conversationId)) return;
    notifyChanged(conversationId);
  }

  function handleLiveProgressFrame(frame: Record<string, unknown>): void {
    // 検証に落ちたフレームは黙って捨てる（接続は切らない）。
    const keys = Object.keys(frame);
    if (keys.length !== LIVE_PROGRESS_KEYS.size) return;
    for (const key of keys) {
      if (!LIVE_PROGRESS_KEYS.has(key)) return;
    }

    if (frame.v !== 1) return;
    if (frame.type !== "live_progress") return;

    const conversationId = frame.conversation_id;
    if (typeof conversationId !== "string" || conversationId.length === 0) return;
    if (!desired.has(conversationId) || !acked.has(conversationId)) return;

    const jobId = frame.job_id;
    if (typeof jobId !== "string" || jobId.length === 0) return;

    const attemptGeneration = frame.attempt_generation;
    if (!isPositiveSafeInteger(attemptGeneration)) return;

    const seq = frame.seq;
    if (!isPositiveSafeInteger(seq)) return;

    const kind = frame.kind;
    if (kind !== "phase" && kind !== "public_summary") return;

    const updatedAt = frame.updated_at;
    if (typeof updatedAt !== "string" || updatedAt.length === 0) return;

    let phase: string | null = null;
    let liveText: string | null = null;
    if (kind === "phase") {
      if (frame.live_text !== null) return;
      if (typeof frame.phase !== "string" || frame.phase.length === 0) return;
      if (utf8ByteLength(frame.phase) > MAX_LIVE_PHASE_BYTES) return;
      phase = frame.phase;
    } else {
      if (frame.phase !== null) return;
      if (typeof frame.live_text !== "string") return;
      if (utf8ByteLength(frame.live_text) > MAX_LIVE_TEXT_BYTES) return;
      liveText = frame.live_text;
    }

    notifyLiveProgress({
      v: 1,
      type: "live_progress",
      conversation_id: conversationId,
      job_id: jobId,
      attempt_generation: attemptGeneration,
      seq,
      kind,
      phase,
      live_text: liveText,
      updated_at: updatedAt,
    });
  }

  function handleErrorFrame(frame: Record<string, unknown>): void {
    if (typeof frame.code !== "string") return;
    if (frame.request_id !== undefined && typeof frame.request_id !== "string") return;
    if (typeof frame.request_id !== "string") return;

    const conversationId = pendingSubscribeRequests.get(frame.request_id);
    if (conversationId === undefined) return;
    if (!desired.has(conversationId)) return;

    clearAckTimer(conversationId);
    acked.delete(conversationId);
    setHealth(conversationId, "degraded");
  }

  function handleMessage(ws: WebSocket, data: unknown): void {
    if (ws !== currentSocket || !currentSocketOpen) return;
    if (typeof data !== "string") return;

    if (data === "pong") {
      awaitingPong = false;
      missedPongs = 0;
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }

    if (!isRecord(parsed)) return;
    if (parsed.v !== 1) return;

    const type = parsed.type;
    if (type === "subscribed") {
      handleSubscribedFrame(ws, parsed);
      return;
    }
    if (type === "unsubscribed") {
      return;
    }
    if (type === "changed") {
      handleChangedFrame(parsed);
      return;
    }
    if (type === "live_progress") {
      handleLiveProgressFrame(parsed);
      return;
    }
    if (type === "error") {
      handleErrorFrame(parsed);
      return;
    }
  }

  function handleConnectionLoss(ws: WebSocket, closeSocket: boolean): void {
    if (ws !== currentSocket) return;

    currentSocket = null;
    currentSocketOpen = false;

    clearPingTimer();
    clearAllAckTimers();
    awaitingPong = false;
    missedPongs = 0;
    acked.clear();
    pendingSubscribeRequests.clear();

    if (!disconnected) {
      for (const conversationId of [...desired]) {
        setHealth(conversationId, "degraded");
      }
    }

    if (closeSocket) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }

    if (!disconnected && !offline && !reconnectStopped) {
      scheduleReconnect();
    }
  }

  function scheduleReconnect(): void {
    if (disconnected || offline || reconnectStopped) return;
    if (desired.size === 0) return;
    if (reconnectTimer !== null) return;

    let jitter = 1;
    try {
      jitter = 1 + 0.25 * random();
    } catch {
      jitter = 1;
    }

    const delay = backoffMs * jitter;
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void attemptReconnect();
    }, delay);
  }

  async function attemptReconnect(): Promise<void> {
    if (disconnected || offline || reconnectStopped) return;
    if (desired.size === 0) return;
    if (currentSocket !== null) return;
    if (sessionCheckInFlight) return;

    sessionCheckInFlight = true;
    try {
      let status: number;
      try {
        const response = await fetchImpl("/api/v1/me");
        status = typeof response?.status === "number" ? response.status : 500;
      } catch {
        if (!disconnected && !offline && !reconnectStopped) {
          scheduleReconnect();
        }
        return;
      }

      if (disconnected || offline || reconnectStopped) return;
      if (desired.size === 0) return;

      if (status === 401 || status === 403) {
        reconnectStopped = true;
        clearReconnectTimer();
        notifyInvalidated("session_invalid");
        return;
      }

      if (status < 500) {
        connect();
      } else {
        scheduleReconnect();
      }
    } finally {
      sessionCheckInFlight = false;
    }
  }

  function connect(): void {
    if (disconnected || offline || reconnectStopped) return;
    if (currentSocket !== null) return;

    if (webSocketImpl === undefined) {
      for (const conversationId of [...desired]) {
        setHealth(conversationId, "degraded");
      }
      scheduleReconnect();
      return;
    }

    let ws: WebSocket;
    try {
      ws = new webSocketImpl(url);
    } catch {
      for (const conversationId of [...desired]) {
        setHealth(conversationId, "degraded");
      }
      scheduleReconnect();
      return;
    }

    currentSocket = ws;
    currentSocketOpen = false;

    ws.addEventListener("open", () => {
      handleOpen(ws);
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      handleMessage(ws, ev.data);
    });
    ws.addEventListener("close", () => {
      handleConnectionLoss(ws, false);
    });
    ws.addEventListener("error", () => {
      handleConnectionLoss(ws, true);
    });
  }

  function handleOffline(): void {
    offline = true;
    clearReconnectTimer();

    const ws = currentSocket;
    if (ws !== null) {
      handleConnectionLoss(ws, true);
    }
  }

  function handleOnline(): void {
    offline = false;
    if (disconnected || reconnectStopped) return;

    backoffMs = INITIAL_BACKOFF_MS;
    clearReconnectTimer();

    if (desired.size === 0) return;
    if (currentSocket !== null) return;

    void attemptReconnect();
  }

  function subscribe(conversationId: string): void {
    try {
      if (disconnected) return;
      if (typeof conversationId !== "string") return;
      if (desired.has(conversationId)) return;

      desired.add(conversationId);

      if (currentSocket !== null && currentSocketOpen) {
        acked.delete(conversationId);
        sendSubscribe(conversationId);
        return;
      }

      if (
        currentSocket === null &&
        reconnectTimer === null &&
        !sessionCheckInFlight &&
        !offline &&
        !reconnectStopped
      ) {
        connect();
      }
    } catch {
      // ignore
    }
  }

  function unsubscribe(conversationId: string): void {
    try {
      if (typeof conversationId !== "string") return;
      if (!desired.has(conversationId)) return;

      desired.delete(conversationId);
      acked.delete(conversationId);
      clearAckTimer(conversationId);
      healthStates.delete(conversationId);

      for (const [requestId, pendingConversationId] of pendingSubscribeRequests) {
        if (pendingConversationId === conversationId) {
          pendingSubscribeRequests.delete(requestId);
        }
      }

      if (currentSocket !== null && currentSocketOpen) {
        sendUnsubscribe(conversationId);
      }
    } catch {
      // ignore
    }
  }

  function onChanged(listener: (conversationId: string) => void): () => void {
    try {
      if (disconnected) return () => {};
      changedListeners.add(listener);
      return () => {
        changedListeners.delete(listener);
      };
    } catch {
      return () => {};
    }
  }

  function onLiveProgress(listener: (frame: LiveProgressFrame) => void): () => void {
    try {
      if (disconnected) return () => {};
      liveProgressListeners.add(listener);
      return () => {
        liveProgressListeners.delete(listener);
      };
    } catch {
      return () => {};
    }
  }

  function onInvalidated(listener: (reason: WebSyncInvalidationReason) => void): () => void {
    try {
      if (disconnected) return () => {};
      invalidatedListeners.add(listener);
      return () => {
        invalidatedListeners.delete(listener);
      };
    } catch {
      return () => {};
    }
  }

  function onHealth(listener: (conversationId: string, health: WebSyncHealth) => void): () => void {
    try {
      if (disconnected) return () => {};
      healthListeners.add(listener);
      return () => {
        healthListeners.delete(listener);
      };
    } catch {
      return () => {};
    }
  }

  function disconnect(): void {
    try {
      if (disconnected) return;

      disconnected = true;
      reconnectStopped = true;

      clearReconnectTimer();
      clearPingTimer();
      clearAllAckTimers();

      if (win !== undefined) {
        win.removeEventListener("offline", handleOffline);
        win.removeEventListener("online", handleOnline);
      }

      const ws = currentSocket;
      currentSocket = null;
      currentSocketOpen = false;

      awaitingPong = false;
      missedPongs = 0;
      acked.clear();
      pendingSubscribeRequests.clear();
      desired.clear();
      healthStates.clear();
      notifyInvalidated("disconnected");
      changedListeners.clear();
      liveProgressListeners.clear();
      invalidatedListeners.clear();
      healthListeners.clear();

      if (ws !== null) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  if (win !== undefined) {
    win.addEventListener("offline", handleOffline);
    win.addEventListener("online", handleOnline);
  }

  return {
    subscribe,
    unsubscribe,
    onChanged,
    onLiveProgress,
    onInvalidated,
    onHealth,
    disconnect,
  };
}

let sharedWebSyncClient: WebSyncClient | null = null;
const sharedWebSyncClientListeners = new Set<() => void>();

function notifySharedWebSyncClientListeners(): void {
  const snapshot = [...sharedWebSyncClientListeners];
  for (const listener of snapshot) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

/**
 * 共有 WebSyncClient の世代変更（新規生成・disconnect による保持解除）を購読する。
 */
export function subscribeSharedWebSyncClient(listener: () => void): () => void {
  sharedWebSyncClientListeners.add(listener);
  return () => {
    sharedWebSyncClientListeners.delete(listener);
  };
}

/**
 * タブ内で共有する単一の WebSyncClient を返す。
 * disconnect が呼ばれたら保持を解除し、次回呼び出し時に新しい実体を生成する。
 */
export function getSharedWebSyncClient(): WebSyncClient {
  if (sharedWebSyncClient !== null) return sharedWebSyncClient;

  const client = createWebSyncClient();
  const origDisconnect = client.disconnect;
  client.disconnect = () => {
    const released = sharedWebSyncClient === client;
    if (released) {
      sharedWebSyncClient = null;
    }
    origDisconnect.call(client);
    if (released) {
      notifySharedWebSyncClientListeners();
    }
  };
  sharedWebSyncClient = client;
  notifySharedWebSyncClientListeners();
  return client;
}
