import type { ExecutionHandle, ExecutionInput, ExecutionOutcome, ProviderAdapter } from "./adapter";
import {
  buildPreparationFailure,
  extractTurnInput,
  formatFailureDiagnostic,
  serializeAuxiliaryContext,
  toNonNegativeInt,
  utf8ByteLength,
} from "./adapter-runtime";
import { classifyOpenAiHttpError } from "./openai-http-errors";
import { type OpenAiHttpStateEvent, OpenAiHttpStateStore } from "./openai-http-state";
import {
  buildOpenAiHttpTools,
  type ContextFetcher,
  executeOpenAiHttpTool,
} from "./openai-http-tools";
import type { HistoryEntry, SessionOutcome } from "./worker-api";

export type OpenAiHttpAdapterOptions = {
  providerId: string;
  baseUrl: string;
  modelId?: string;
  apiKeySource: () => Promise<string | null>;
  fetchFn?: typeof fetch;
  timeoutMs: number;
  effortMode?: "omit" | "reasoning_effort";
  maxToolRounds?: number;
  maxHistoryTokens?: number;
  stateStore?: OpenAiHttpStateStore;
  contextFetcherFactory?: (job: {
    jobId: string;
    leaseToken: string;
    generation: number;
    signal: AbortSignal;
  }) => ContextFetcher;
  now?: () => Date;
};

type TextMessage = { role: "system" | "assistant" | "user"; content: string };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message =
  | TextMessage
  | { role: "assistant"; content: string | null; tool_calls: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}
function nonblank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}
function message(entry: HistoryEntry): TextMessage {
  return {
    role:
      entry.sender_type === "system"
        ? "system"
        : entry.sender_type === "ai_member"
          ? "assistant"
          : "user",
    content: entry.content_md,
  };
}

// Budget is shared with auxiliary context. Preserve the newest prior entry and the omission
// notice as in chatgpt: if even that minimal suffix cannot fit, do not send over budget.
function cappedHistory(history: readonly HistoryEntry[], budget: number): TextMessage[] | null {
  if (budget < 0) return null;
  const costs = history.map((e) => utf8ByteLength(e.content_md));
  let remaining = costs.reduce((a, b) => a + b, 0);
  if (remaining <= budget) return history.map(message);
  for (let dropped = 1; dropped < history.length; dropped++) {
    remaining -= costs[dropped - 1] ?? 0;
    const marker = `[older history omitted: ${dropped} entries]`;
    if (remaining + utf8ByteLength(marker) <= budget)
      return [{ role: "system", content: marker }, ...history.slice(dropped).map(message)];
  }
  return null;
}

function parseToolCalls(raw: unknown): ToolCall[] | null {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const calls: ToolCall[] = [];
  for (const value of raw) {
    const item = asRecord(value);
    const fn = asRecord(item?.function);
    const id = nonblank(item?.id);
    const name = nonblank(fn?.name);
    if (
      !id ||
      !name ||
      item?.type !== "function" ||
      typeof fn?.arguments !== "string" ||
      seen.has(id)
    )
      return null;
    seen.add(id);
    calls.push({ id, type: "function", function: { name, arguments: fn.arguments } });
  }
  return calls;
}

function readUsage(value: unknown): SessionOutcome["usage"] {
  const raw = asRecord(value);
  if (!raw) return null;
  const input = toNonNegativeInt(raw.prompt_tokens);
  const output = toNonNegativeInt(raw.completion_tokens);
  const thinking = toNonNegativeInt(asRecord(raw.completion_tokens_details)?.reasoning_tokens);
  const cached = toNonNegativeInt(asRecord(raw.prompt_tokens_details)?.cached_tokens);
  const total = toNonNegativeInt(raw.total_tokens);
  if ([input, output, thinking, cached, total].every((n) => n === undefined)) return null;
  return {
    ...(input !== undefined && { input_tokens: input }),
    ...(output !== undefined && { output_tokens: output }),
    ...(thinking !== undefined && { thinking_tokens: thinking }),
    ...(cached !== undefined && { cached_tokens: cached }),
    ...(total !== undefined && { total_tokens: total }),
  };
}

function toolLabel(name: string): string {
  if (name === "read_document") return "資料を参照";
  if (name === "read_history") return "会話履歴を参照";
  return "道具の呼び出しを確認";
}

export class OpenAiHttpAdapter implements ProviderAdapter {
  readonly providerId: string;
  private readonly store: OpenAiHttpStateStore;
  constructor(private readonly options: OpenAiHttpAdapterOptions) {
    this.providerId = options.providerId;
    this.store = options.stateStore ?? new OpenAiHttpStateStore();
  }
  healthSnapshot(): Record<string, unknown> {
    return this.store.snapshot();
  }

  start(input: ExecutionInput): ExecutionHandle {
    const opt = this.options;
    const { claim } = input;
    const now = opt.now ?? (() => new Date());
    const deadline = performance.now() + opt.timeoutMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let sent = false;
    let partial: string | null = null;
    let resolve!: (outcome: ExecutionOutcome) => void;
    const completion = new Promise<ExecutionOutcome>((r) => {
      resolve = r;
    });

    const finish = (outcome: ExecutionOutcome, event?: OpenAiHttpStateEvent) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (event) this.store.apply(event);
      partial = outcome.partialContentMd ?? null;
      resolve(outcome);
    };
    const failure = (
      code: string,
      reason: string,
      stage: "prepare" | "send" | "collect",
      status?: string,
    ): ExecutionOutcome => ({
      kind: "failed",
      errorCode: code,
      errorMessage: formatFailureDiagnostic({
        stage,
        reason,
        child: "not_started",
        side_effect: sent ? "unknown" : "confirmed_not_started",
        ...(status ? { provider_status: status } : {}),
      }),
      sessionDirty: false,
      outcomeUnknown: false,
      partialContentMd: null,
    });
    const classifiedFailure = (info: Parameters<typeof classifyOpenAiHttpError>[0]) => {
      if (settled) return;
      const c = classifyOpenAiHttpError(info);
      finish(failure(c.errorCode, c.kind, "send", c.providerStatus), {
        type: "inference_failed",
        kind: c.kind,
        at: now().toISOString(),
        ...(c.retryAfterSec === undefined ? {} : { retryAfterSec: c.retryAfterSec }),
      });
    };
    const expire = () => {
      if (settled) return;
      classifiedFailure({ status: null, networkErrorName: "AbortError" });
      controller.abort();
    };
    // A single monotonic deadline includes key lookup, every HTTP body, context fetch,
    // progress callback and all rounds. Settle even if an injected operation ignores abort.
    const live = () => {
      if (!settled && performance.now() >= deadline) expire();
      return !settled;
    };
    const arm = () => {
      if (!live()) return;
      timer = setTimeout(
        arm,
        Math.min(2_147_483_647, Math.max(1, Math.ceil(deadline - performance.now()))),
      );
    };
    const gate = (): boolean => {
      if (!live()) return false;
      const state = this.store.state;
      if (state.name === "stopped_intervention") {
        finish(
          failure(
            state.reason === "model_missing" ? "PROVIDER_CONFIG_INVALID" : "PROVIDER_AUTH_REQUIRED",
            state.reason,
            "prepare",
          ),
        );
        return false;
      }
      if (
        state.name === "suspended_quota" &&
        state.retryAfterSec !== undefined &&
        now().getTime() < Date.parse(state.observedAt) + state.retryAfterSec * 1000
      ) {
        finish(failure("PROVIDER_RATE_LIMITED", "rate_limited", "prepare", "RATE_LIMITED"));
        return false;
      }
      return true;
    };
    const invalid = (reason: string) =>
      finish(failure("PROVIDER_RESPONSE_INVALID", reason, "collect"), {
        type: "inference_failed",
        kind: "unknown",
        at: now().toISOString(),
      });
    const run = async () => {
      if (!Number.isFinite(opt.timeoutMs)) {
        finish(buildPreparationFailure("invalid_timeout"));
        return;
      }
      arm();
      if (!live()) return;
      let key: string | null = null;
      try {
        key = await opt.apiKeySource();
      } catch {
        /* A key lookup exception is not an HTTP failure. */
      }
      if (!live()) return;
      if (!key?.trim()) {
        finish(failure("PROVIDER_AUTH_REQUIRED", "key_unavailable", "prepare"), {
          type: "key_load_failed",
          at: now().toISOString(),
        });
        return;
      }
      if (!gate()) return;
      const turn = extractTurnInput(claim);
      if (!turn.ok) {
        finish(turn.outcome);
        return;
      }
      const model = claim.job.effective_model?.trim();
      if (!model) {
        finish(buildPreparationFailure("effective_model_missing"));
        return;
      }
      const limit = opt.maxHistoryTokens ?? 16_384;
      const maxRounds = opt.maxToolRounds ?? 8;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 0 ||
        !Number.isSafeInteger(maxRounds) ||
        maxRounds < 0
      ) {
        finish(buildPreparationFailure("invalid_adapter_limits"));
        return;
      }
      const aux = serializeAuxiliaryContext(claim.auxiliary_context);
      const history = cappedHistory(turn.priorHistory, limit - utf8ByteLength(aux ?? ""));
      if (!history) {
        finish(buildPreparationFailure("history_limit_exceeded", "SESSION_UNRESUMABLE"));
        return;
      }

      const messages: Message[] = [];
      const instructions = nonblank(claim.job.effective_custom_prompt);
      if (instructions) messages.push({ role: "system", content: instructions });
      for (const prior of history) messages.push(prior);
      if (aux) messages.push({ role: "user", content: aux });
      messages.push(message(turn.currentTurn));
      const definitions = buildOpenAiHttpTools(claim);
      const allowedDocuments = new Set(
        (claim.auxiliary_context?.project_documents ?? []).map((d) => d.id),
      );
      const rawFetch = opt.contextFetcherFactory?.({
        jobId: input.jobId,
        leaseToken: claim.lease_token,
        generation: claim.attempt_generation,
        signal: controller.signal,
      });
      const contextFetch: ContextFetcher = async (req) => {
        if (
          !live() ||
          !rawFetch ||
          (req.kind === "document" && !allowedDocuments.has(req.documentId))
        )
          return { kind: "conflict", reason: "context_unavailable" };
        return rawFetch(req);
      };
      const effort = claim.job.effective_effort?.trim();
      const url = `${opt.baseUrl.replace(/\/+$/, "")}/chat/completions`;
      for (let round = 0; gate(); round++) {
        const payload = {
          model,
          messages,
          ...(definitions.length ? { tools: definitions, tool_choice: "auto" } : {}),
          ...(opt.effortMode === "reasoning_effort" && effort ? { reasoning_effort: effort } : {}),
        };
        const body = JSON.stringify(payload);
        if (!live()) return;
        sent = true;
        const response = await (opt.fetchFn ?? globalThis.fetch)(url, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          signal: controller.signal,
          body,
        });
        if (!live()) return;
        if (!response.ok) {
          // A broken optional error body does not erase a known status (notably 429/401).
          let bodyText: string | undefined;
          try {
            bodyText = await response.text();
          } catch {
            /* classify on HTTP status */
          }
          if (live())
            classifiedFailure({
              status: response.status,
              bodyText,
              retryAfterHeader: response.headers.get("retry-after"),
            });
          return;
        }
        const text = await response.text();
        if (!live()) return;
        let data: Record<string, unknown> | undefined;
        try {
          data = asRecord(JSON.parse(text));
        } catch {
          /* malformed provider reply */
        }
        if (!live()) return;
        const first = Array.isArray(data?.choices) ? asRecord(data.choices[0]) : undefined;
        const msg = asRecord(first?.message);
        if (!msg) {
          invalid("invalid_response");
          return;
        }
        const calls = parseToolCalls(msg.tool_calls);
        if (!calls) {
          invalid("invalid_tool_calls");
          return;
        }
        if (!calls.length) {
          const content = nonblank(msg.content);
          if (!content) {
            invalid("empty_response");
            return;
          }
          if (!live()) return;
          finish(
            {
              kind: "completed",
              contentMd: content,
              partialContentMd: content,
              sessionOutcome: {
                mode: "client_history_replay",
                provider_session_id: null,
                actual_model: nonblank(data?.model) ?? nonblank(opt.modelId) ?? model,
                usage: readUsage(data?.usage),
              },
            },
            { type: "inference_succeeded", at: now().toISOString() },
          );
          return;
        }
        if (round >= maxRounds) {
          invalid("tool_round_limit");
          return;
        }
        messages.push({
          role: "assistant",
          content: typeof msg.content === "string" ? msg.content : null,
          tool_calls: calls,
        });
        for (const call of calls) {
          if (!gate()) return;
          input.onProgress?.({
            kind: "public_summary",
            text: toolLabel(call.function.name),
            stepKind: "summary",
          });
          if (!gate()) return;
          const result = await executeOpenAiHttpTool(
            call.function.name,
            call.function.arguments,
            contextFetch,
            claim,
          );
          if (!live()) return;
          messages.push({ role: "tool", tool_call_id: call.id, content: result.content });
        }
      }
    };
    void run().catch((error) => {
      if (!live()) return;
      classifiedFailure({
        status: null,
        networkErrorName:
          error instanceof Error && error.name === "AbortError" ? "AbortError" : undefined,
      });
    });
    return {
      completion,
      partialContent: () => partial,
      cancellationOutcomeUnknown: () => false,
      async stop() {
        if (!settled) {
          finish(failure("EXECUTION_STOPPED", "execution_stopped", sent ? "send" : "prepare"));
          controller.abort();
        }
        return "exited";
      },
    };
  }
}
