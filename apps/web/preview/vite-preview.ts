import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { authorityMiddleware } from "./authority";

const stem = "/__ui-v2-fixture/",
  marker = "c1-fixture-v1";
export function previewPlugin(hasAuthorityUpstream: boolean): Plugin {
  // No forwarded app data, no general API proxy. Synthetic reads only.
  const denyAuthority = authorityMiddleware(); // default local Vite cannot attest a session
  const handle = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const p = req.url ?? "";
    if (p === "/__ui-v2-preview" || p === "/__ui-v2-preview/") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405);
        res.end();
        return;
      }
      req.url = "/ui-v2-preview.html";
      next();
      return;
    }
    if (p.startsWith("/__ui-v2-authority/")) {
      if (
        !["/__ui-v2-authority/current", "/__ui-v2-authority/events"].includes(p) ||
        req.method !== "GET"
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (hasAuthorityUpstream) {
        next();
        return;
      }
      denyAuthority(req, res, next);
      return;
    }
    if (!p.startsWith(stem)) {
      next();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const at = new Date().toISOString();
    const data =
      p === stem + "manifest"
        ? { id: marker }
        : p === stem + "runner"
          ? {
              judged_at: at,
              online_window_sec: 150,
              runners: [
                {
                  runner_id: "fixture-local",
                  host_label: "合成 VM",
                  last_heartbeat_at: at,
                  age_sec: 0,
                  status: "online",
                },
              ],
            }
          : p === stem + "providers"
            ? { providers: [{ id: "fixture-provider", is_enabled: 1 }] }
            : null;
    if (!data) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-UI-V2-Feed": marker,
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(data));
  };
  return {
    name: "c1-isolated-fixtures",
    configureServer(s) {
      s.middlewares.use(handle);
    },
    configurePreviewServer(s) {
      s.middlewares.use(handle);
    },
  };
}
