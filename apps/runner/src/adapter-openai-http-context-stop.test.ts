import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionInput } from "./adapter";
import { OpenAiHttpAdapter } from "./adapter-openai-http";
import * as runtime from "./adapter-runtime";
import { WorkerApi } from "./worker-api";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("openai_http: cancellation reaches the in-flight Worker context request", () => {
  for (const mode of ["stop", "deadline"] as const) {
    it(mode, async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const turn = {
        id: "turn",
        turn_seq: 1,
        server_seq: 1,
        sender_type: "user" as const,
        sender_member_id: null,
        content_md: "fixture",
      };
      // This regression exercises execution lifetime, not turn extraction.
      vi.spyOn(runtime, "extractTurnInput").mockReturnValue({
        ok: true,
        currentTurn: turn,
        priorHistory: [],
      } as Extract<ReturnType<typeof runtime.extractTurnInput>, { ok: true }>);
      const input = {
        jobId: "job",
        claim: {
          job: { id: "job", effective_model: "fixture", message_id: turn.id },
          lease_token: "fixture-lease",
          attempt_generation: 1,
          confirmed_history: [turn],
        },
      } as ExecutionInput;
      let entered!: (wire: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const worker = new WorkerApi({
        baseUrl: "https://worker.invalid",
        authToken: "fixture",
        timeoutMs: 60_000,
        fetchFn: (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            const wire = init?.signal;
            if (!wire) throw new Error("signal missing");
            release = () => resolve(new Response("{}", { status: 409 }));
            wire.addEventListener("abort", () => reject(wire.reason), { once: true });
            entered(wire);
          }),
      });
      const provider = vi.fn<typeof fetch>().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    tool_calls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: { name: "read_history", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
            }),
          ),
      );
      const adapter = new OpenAiHttpAdapter({
        providerId: "fixture",
        timeoutMs: 100,
        baseUrl: "https://provider.invalid",
        apiKeySource: async () => "fixture",
        fetchFn: provider,
        contextFetcherFactory:
          ({ jobId, leaseToken, generation, signal }) =>
          (req) =>
            worker.fetchContext(jobId, { leaseToken, generation }, req, signal),
      });
      const handle = adapter.start(input);
      const wire = await started;
      try {
        expect(wire.aborted).toBe(false);
        if (mode === "stop") await handle.stop(0, 0);
        else await vi.advanceTimersByTimeAsync(100);
        expect(wire.aborted).toBe(true); // Worker transport, not just late-send suppression
        await expect(handle.completion).resolves.toMatchObject({
          kind: "failed",
          errorCode: mode === "stop" ? "EXECUTION_STOPPED" : "PROVIDER_TEMPORARILY_UNAVAILABLE",
        });
        expect(provider).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    });
  }
});
