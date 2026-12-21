import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const target = "/__ui-v2-preview";
const ROOT = "/__ui-v2-authority/";
// Adapter for the EXISTING isolated deployment's auth+ACL middleware. Not a user account store.
// The revision changes on logout, owner/session/target change or revocation. The
// session deadline is authoritative. A resolver error or missing field never grants view.
export interface ExistingBoundary {
  read(
    req: IncomingMessage,
    target: string,
  ): Promise<{
    sessionUserId: string;
    ownerUserId: string;
    sessionExpiresAtMs: number;
    approvedTarget: string;
    mayView: boolean;
    revision: string;
  } | null>;
  // Must deliver session AND ACL invalidation; establish synchronously or throw.
  // Never obtain identity from caller-controlled headers, query params or browser fixture data.
  observe(req: IncomingMessage, target: string, invalidate: () => void): () => void;
}
export function scopeDecision(r: Awaited<ReturnType<ExistingBoundary["read"]>>, t: number) {
  if (
    !r ||
    typeof r.sessionUserId !== "string" ||
    !r.sessionUserId ||
    r.sessionUserId !== r.ownerUserId ||
    r.mayView !== true ||
    r.approvedTarget !== target ||
    typeof r.revision !== "string" ||
    !r.revision ||
    !Number.isSafeInteger(r.sessionExpiresAtMs) ||
    r.sessionExpiresAtMs <= t
  )
    return null;
  return {
    allowed: true,
    target,
    revision: r.revision,
    validUntil: Math.min(r.sessionExpiresAtMs, t + 15000),
  };
}
export function authorityMiddleware(boundary?: ExistingBoundary, now = Date.now) {
  return function handle(req: IncomingMessage, res: ServerResponse, next: () => void) {
    if (req.url !== ROOT + "current" && req.url !== ROOT + "events") {
      next();
      return;
    }
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("Vary", "Cookie");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (!boundary) {
      res.writeHead(503);
      res.end();
      return;
    }
    const source = boundary;
    const resolve = async () => {
      try {
        const r = await source.read(req, target),
          t = now();
        return scopeDecision(r, t);
      } catch {
        return null;
      }
    };
    if (req.url === ROOT + "current") {
      void resolve().then((v) => {
        if (res.destroyed) return;
        res.writeHead(v ? 200 : 403, { "Content-Type": "application/json" });
        res.end(JSON.stringify(v ?? { allowed: false }));
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    let active = true,
      gen = 0,
      busy = false,
      rerun = false,
      stop: (() => void) | undefined;
    let pulse: ReturnType<typeof setInterval> | undefined;
    const emit = (v: unknown) => {
      if (active && !res.destroyed) res.write("data: " + JSON.stringify(v) + "\n\n");
    };
    const done = () => {
      if (!active) return;
      active = false;
      ++gen;
      clearInterval(pulse);
      stop?.();
    };
    res.once("close", done);
    const check = async () => {
      if (!active) return;
      if (busy) {
        rerun = true;
        return;
      }
      busy = true;
      try {
        do {
          rerun = false;
          const e = gen,
            v = await resolve();
          if (active && e === gen) emit(v ?? { allowed: false });
        } while (active && rerun);
      } finally {
        busy = false;
      }
    };
    try {
      stop = source.observe(req, target, () => {
        ++gen;
        emit({ allowed: false });
        void check();
      });
      if (!active) {
        stop();
        return;
      }
      pulse = setInterval(() => void check(), 5000);
      void check();
    } catch {
      emit({ allowed: false });
      done();
      res.end();
    }
  };
}

// For an already-authorized STAGING server integration only. Do not pass a synthetic verifier.
export function serveLoopback(existing: ExistingBoundary, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 5187 || port === 4187)
    throw new Error("Invalid authority port");
  const mw = authorityMiddleware(existing);
  const server = createServer((req, res) =>
    mw(req, res, () => {
      res.writeHead(404);
      res.end();
    }),
  );
  return server.listen(port, "127.0.0.1");
}
