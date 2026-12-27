import { describe, expect, it, vi } from "vitest";
import type { ExecutionInput } from "./adapter";
import { OpenAiHttpAdapter } from "./adapter-openai-http";
import { OpenAiHttpStateStore } from "./openai-http-state";

// Claim construction and tool schemas are outside this gate test.
vi.mock("./adapter-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./adapter-runtime")>()),
  extractTurnInput: () => ({
    ok: true,
    priorHistory: [],
    currentTurn: { sender_type: "human", content_md: "test turn" },
  }),
}));
vi.mock("./openai-http-tools", () => ({
  buildOpenAiHttpTools: () => [],
  executeOpenAiHttpTool: () => {
    throw new Error("unexpected tool call");
  },
}));

describe("OpenAI HTTP send gate after quota re-observation", () => {
  it("blocks without a fetch until the original deadline, then sends at equality", async () => {
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const stamp = (ms: number) => new Date(start + ms).toISOString();
    const stateStore = new OpenAiHttpStateStore();
    stateStore.apply({
      type: "inference_failed",
      kind: "rate_limited",
      retryAfterSec: 120,
      at: stamp(0),
    });
    stateStore.apply({ type: "usage_observed", quotaExhausted: true, at: stamp(5000) });

    let elapsed = 10000;
    let sends = 0;
    const adapter = new OpenAiHttpAdapter({
      providerId: "fixture",
      baseUrl: "https://unused.invalid",
      stateStore,
      apiKeySource: async () => "fixture-only",
      timeoutMs: 10000,
      now: () => new Date(start + elapsed),
      fetchFn: async () => {
        sends++;
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
      },
    });
    const input = {
      jobId: "fixture",
      claim: { job: { effective_model: "fixture-model" } },
    } as unknown as ExecutionInput;
    for (const ms of [10000, 119999]) {
      elapsed = ms;
      const outcome = await adapter.start(input).completion;
      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") expect(outcome.errorCode).toBe("PROVIDER_RATE_LIMITED");
      expect(sends).toBe(0);
    }
    elapsed = 120000;
    expect((await adapter.start(input).completion).kind).toBe("completed");
    expect(sends).toBe(1);
  });
});
