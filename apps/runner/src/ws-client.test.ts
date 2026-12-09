import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { RunnerWsClient } from "./ws-client";

const webSocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  if (payload.length >= 126) throw new RangeError("Test frame is too large");

  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

it("authenticates, receives a wakeup and reconnects until stopped", async () => {
  const server = createServer();
  const upgrades: IncomingMessage[] = [];
  const sockets = new Set<Duplex>();
  let firstSocket: Duplex | undefined;

  server.on("upgrade", (request, socket) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }

    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.resume();
    upgrades.push(request);
    firstSocket ??= socket;

    const accept = createHash("sha1")
      .update(key + webSocketGuid)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    if (upgrades.length === 1) {
      socket.write(textFrame('{"type":"job_wakeup","job_id":"job-1","provider_id":"provider-1"}'));
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  const onWakeup = vi.fn();
  const onOpen = vi.fn();
  const client = new RunnerWsClient({
    workerUrl: `http://127.0.0.1:${port}/`,
    authToken: "test-token",
    runnerId: "runner-1",
    events: { onOpen, onWakeup },
  });

  try {
    client.start();
    await vi.waitFor(() => {
      expect(onWakeup).toHaveBeenCalledExactlyOnceWith("job-1", "provider-1");
    });
    expect(upgrades[0]?.url).toBe("/api/v1/runner/ws");
    expect(upgrades[0]?.headers.authorization).toBe("Bearer test-token");
    expect(upgrades[0]?.headers["x-runner-id"]).toBe("runner-1");
    expect(client.connected).toBe(true);

    firstSocket?.destroy();
    await vi.waitFor(
      () => {
        expect(upgrades).toHaveLength(2);
        expect(onOpen).toHaveBeenCalledTimes(2);
      },
      { timeout: 3_000 },
    );

    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() => expect(client.connected).toBe(false));
    client.stop();

    await delay(1_200, undefined, { ref: false });
    expect(upgrades).toHaveLength(2);
  } finally {
    client.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 8_000);
