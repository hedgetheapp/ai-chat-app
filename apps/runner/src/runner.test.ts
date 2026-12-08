import { describe, expect, it } from "vitest";
import { startRunner } from "./runner";

describe("startRunner", () => {
  it("starts and resolves waitUntilStopped when stop is called", async () => {
    const handle = startRunner();
    expect(handle.service).toBe("ai-chat-app-runner");
    expect(handle.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    handle.stop();
    await expect(handle.waitUntilStopped()).resolves.toBeUndefined();
  });
});
