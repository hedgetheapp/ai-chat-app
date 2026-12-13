export type WsClientEvents = {
  onOpen?: () => void;
  onWakeup?: (jobId: string, providerId: string) => void;
  onCancel?: (jobId: string) => void;
  onStateChange?: (connected: boolean) => void;
};

type SocketEventMap = {
  open: Event;
  message: MessageEvent;
  close: Event;
  error: Event;
};

type RunnerSocket = {
  addEventListener<K extends keyof SocketEventMap>(
    type: K,
    listener: (event: SocketEventMap[K]) => void,
  ): void;
  send(data: string): void;
  close(): void;
};

export type WebSocketFactory = (
  url: string,
  options: { headers: Record<string, string> },
) => RunnerSocket;

type WsClientOptions = {
  workerUrl: string;
  authToken: string;
  runnerId: string;
  events: WsClientEvents;
  webSocketFactory?: WebSocketFactory;
};

const initialBackoffMs = 1_000;
const maxBackoffMs = 60_000;
const pingIntervalMs = 30_000;

export class RunnerWsClient {
  private readonly url: string;
  private readonly createSocket: WebSocketFactory;
  private socket?: RunnerSocket;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private running = false;
  private isConnected = false;
  private backoffMs = initialBackoffMs;

  constructor(private readonly options: WsClientOptions) {
    const url = new URL(options.workerUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new TypeError("Runner Worker URL must use HTTP or HTTPS");
    }
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/v1/runner/ws`;
    url.search = "";
    url.hash = "";
    this.url = url.href;
    this.createSocket =
      options.webSocketFactory ?? ((address, init) => new WebSocket(address, init));
  }

  get connected(): boolean {
    return this.isConnected;
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.backoffMs = initialBackoffMs;
    this.connect();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.socket) this.disconnect(this.socket);
  }

  private connect(): void {
    let socket: RunnerSocket;
    try {
      socket = this.createSocket(this.url, {
        headers: {
          Authorization: `Bearer ${this.options.authToken}`,
          "X-Runner-Id": this.options.runnerId,
        },
      });
    } catch {
      this.scheduleRetry();
      return;
    }

    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket || this.connected) return;

      this.backoffMs = initialBackoffMs;
      this.pingTimer = setInterval(() => {
        try {
          socket.send("ping");
        } catch {
          this.disconnect(socket);
        }
      }, pingIntervalMs).unref();

      this.setConnected(true);
      if (this.socket === socket) this.options.events.onOpen?.();
    });
    socket.addEventListener("message", (event) => {
      if (this.socket === socket && this.connected) this.receive(event.data);
    });
    socket.addEventListener("close", () => this.disconnect(socket, false));
    socket.addEventListener("error", () => this.disconnect(socket));
  }

  private disconnect(socket: RunnerSocket, closeSocket = true): void {
    if (this.socket !== socket) return;

    this.socket = undefined;
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    if (closeSocket) {
      try {
        socket.close();
      } catch {
        // 切断処理と再接続はソケットの close() の成否に依存しない。
      }
    }
    this.scheduleRetry();
    this.setConnected(false);
  }

  private scheduleRetry(): void {
    if (!this.running || this.retryTimer) return;

    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, this.backoffMs).unref();
    this.backoffMs = Math.min(this.backoffMs * 2, maxBackoffMs);
  }

  private setConnected(connected: boolean): void {
    if (this.isConnected === connected) return;

    this.isConnected = connected;
    this.options.events.onStateChange?.(connected);
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;

    const { type, job_id: jobId, provider_id: providerId } = parsed as Record<string, unknown>;
    if (typeof jobId !== "string" || !jobId.trim()) return;

    if (type === "job_wakeup" && typeof providerId === "string" && providerId.trim()) {
      this.options.events.onWakeup?.(jobId, providerId);
    } else if (type === "job_cancel") {
      this.options.events.onCancel?.(jobId);
    }
  }
}
