import { describe, expect, it } from "vitest";
import type { Auth } from "./auth";
import type { WorkerEnv } from "./env";
import { createApp } from "./index";

const maxBytes = 2 * 1024 * 1024;
const origin = "https://example.invalid";
const env = {
  PUBLIC_ORIGIN: origin,
  SIGNIN_RATE_LIMIT_MAX: 100,
};

function fixture() {
  let calls = 0;
  let consumed: unknown;
  const authFor = (() => ({
    api: { getSession: async () => ({ response: null, headers: new Headers() }) },
    handler: async (request: Request) => {
      calls += 1;
      consumed = await request.json();
      return Response.json({ ok: true });
    },
  })) as unknown as (bindings: WorkerEnv) => Auth;
  return { worker: createApp({ authFor }), calls: () => calls, consumed: () => consumed };
}

async function expectTooLarge(response: Response) {
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ error: "payload_too_large" });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
}

function chunkedBody(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
}

describe("Worker JSON body size guard at the real common entry", () => {
  for (const path of ["/api/v1/documents", "/api/auth/sign-in/social", "/mcp"]) {
    it.each(["POST", "PUT", "PATCH"])(
      `rejects oversized Content-Length for %s ${path}`,
      async (method) => {
        const { worker, calls } = fixture();
        const response = await worker.request(
          origin + path,
          {
            method,
            headers: {
              Origin: origin,
              "Content-Type": "application/json",
              "Content-Length": String(maxBytes + 1),
            },
            body: "{}",
          },
          env,
        );
        await expectTooLarge(response);
        expect(calls()).toBe(0);
      },
    );
  }

  it.each([undefined, "1"])(
    "rejects actual streamed bytes with absent or too-small Content-Length (%s)",
    async (declared) => {
      const { worker, calls } = fixture();
      const init = {
        method: "POST",
        // Content-Type is not trusted as a bypass: existing JSON parsers
        // accept an unlabelled or differently labelled JSON body.
        headers: {
          Origin: origin,
          "Content-Type": "application/octet-stream",
          ...(declared === undefined ? {} : { "Content-Length": declared }),
        },
        body: chunkedBody([new Uint8Array(maxBytes), new Uint8Array(1)]),
        duplex: "half",
      } as RequestInit & { duplex: "half" };
      const request = new Request(`${origin}/api/auth/sign-in/email`, init);
      await expectTooLarge(await worker.request(request, undefined, env));
      expect(calls()).toBe(0);
    },
  );

  it("counts UTF-8 bytes, not JavaScript string length", async () => {
    const { worker, calls } = fixture();
    const body = JSON.stringify({ note: "あ".repeat(Math.floor(maxBytes / 3)) });
    expect(body.length).toBeLessThan(maxBytes);
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(maxBytes);
    const init = { method: "POST", headers: { Origin: origin }, body };
    await expectTooLarge(await worker.request(`${origin}/mcp`, init, env));
    expect(calls()).toBe(0);
  });

  it("checks actual bytes at the factory entrance before JSON parsing or any DB access", async () => {
    const { worker } = fixture();
    const factoryEnv = { ...env, FACTORY_INGEST_TOKEN: "dummy-factory-token" };
    await expectTooLarge(
      await worker.request(
        `${origin}/api/v1/factory/board-cards`,
        {
          method: "POST",
          headers: { "Content-Length": "1", Authorization: "Bearer dummy-factory-token" },
          body: "a".repeat(maxBytes + 1),
        },
        factoryEnv,
      ),
    );
  });

  it("accepts the exact limit and preserves the original body for Better Auth", async () => {
    const { worker, calls, consumed } = fixture();
    const input = { note: "a".repeat(maxBytes - JSON.stringify({ note: "" }).length) };
    const body = JSON.stringify(input);
    expect(new TextEncoder().encode(body).byteLength).toBe(maxBytes);
    const response = await worker.request(
      `${origin}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: { Origin: origin, "Content-Length": String(maxBytes) },
        body,
      },
      env,
    );
    expect(response.status).toBe(200);
    expect(calls()).toBe(1);
    expect(consumed()).toEqual(input);
  });

  it("leaves non-target methods and the independent gadget route alone", async () => {
    const { worker } = fixture();
    const headers = { Origin: origin, "Content-Length": String(maxBytes + 1) };
    expect((await worker.request(`${origin}/api/v1/me`, { headers }, env)).status).toBe(401);
    expect(
      (
        await worker.request(
          `${origin}/api/v1/documents/unknown`,
          { method: "DELETE", headers },
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (await worker.request(`${origin}/gadget-link/import`, { method: "POST", headers }, env))
        .status,
    ).toBe(404);
  });
});
