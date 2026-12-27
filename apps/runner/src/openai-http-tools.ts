import {
  type ClaimResponse,
  type RunnerContextRequest,
  type RunnerContextResult,
  WorkerApiError,
} from "./worker-api";

export type ContextFetcher = (request: RunnerContextRequest) => Promise<RunnerContextResult>;

export type OpenAiHttpToolDefinition = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export const OPENAI_HTTP_TOOLS: readonly OpenAiHttpToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_document",
      description: "ピン留めされた文書の本文を取得します。",
      parameters: {
        type: "object",
        properties: { document_id: { type: "string", minLength: 1 } },
        required: ["document_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_history",
      description: "会話履歴を1ページ取得します。",
      parameters: {
        type: "object",
        properties: { cursor: { type: "string", minLength: 1 } },
        additionalProperties: false,
      },
    },
  },
];

export function buildOpenAiHttpTools(claim: ClaimResponse): OpenAiHttpToolDefinition[] {
  const docs = claim.auxiliary_context?.project_documents ?? [];
  return OPENAI_HTTP_TOOLS.flatMap((template) => {
    if (template.function.name === "read_document" && docs.length === 0) return [];
    const tool = structuredClone(template);
    if (tool.function.name === "read_document") {
      tool.function.description += `\n対象（ID・タイトル）: ${JSON.stringify(docs.map(({ id, title }) => ({ id, title })))}`;
    }
    return [tool];
  });
}

type Reply = { content: string; isError: boolean };
const fail = (content: string): Reply => ({ content, isError: true });
const ok = (content: string): Reply => ({ content, isError: false });
const invalid = () => fail("引数の形式が正しくありません。");
const unavailable = () => fail("文脈を取得できませんでした。");
const lost = () => fail("この文脈を取得する資格がありません。");
const conflict = () => fail("処理の所有権が変更されました。");

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function format(result: RunnerContextResult, request: RunnerContextRequest): Reply {
  if (result.kind === "conflict") return conflict();
  if (result.kind !== "ok" || !record(result.body)) return unavailable();
  const b = result.body;
  if ("error" in b) {
    if (b.error === "qualification_lost") return lost();
    if (b.error === "document_too_large") return fail("文書が大きすぎるため取得できません。");
    return unavailable();
  }
  if (request.kind === "document") {
    const doc = b.document;
    return b.kind === "document" &&
      record(doc) &&
      doc.id === request.documentId &&
      typeof doc.content_md === "string"
      ? ok(doc.content_md)
      : unavailable();
  }
  if (
    b.kind !== "history_full" ||
    !Array.isArray(b.entries) ||
    !(b.next_cursor === null || (typeof b.next_cursor === "string" && b.next_cursor.length > 0))
  ) {
    return unavailable();
  }
  const lines: string[] = [];
  for (const entry of b.entries) {
    if (
      !record(entry) ||
      typeof entry.turn_seq !== "number" ||
      !Number.isSafeInteger(entry.turn_seq) ||
      typeof entry.sender_type !== "string" ||
      typeof entry.content_md !== "string"
    )
      return unavailable();
    lines.push(`[${entry.turn_seq} / ${entry.sender_type}] ${entry.content_md}`);
  }
  if (b.next_cursor !== null) lines.push(`続きがあります。cursor: ${b.next_cursor}`);
  return ok(lines.join("\n"));
}

// 3引数の生の fetcher は claim を持たない。履歴は可、文書は必ず拒否。
// モデル入力から claim を作らない。通常は下の factory に受理済み claim を一度だけ渡す。
export async function executeOpenAiHttpTool(
  name: string,
  argumentsJson: string,
  fetcher: ContextFetcher,
  claim?: ClaimResponse,
): Promise<Reply> {
  try {
    if (name !== "read_document" && name !== "read_history") return fail("未対応のツールです。");
    let args: unknown;
    try {
      args = JSON.parse(argumentsJson);
    } catch {
      return invalid();
    }
    if (!record(args)) return invalid();
    const keys = Object.keys(args);
    let request: RunnerContextRequest;
    if (name === "read_document") {
      if (
        keys.length !== 1 ||
        keys[0] !== "document_id" ||
        typeof args.document_id !== "string" ||
        !args.document_id.trim()
      )
        return invalid();
      const id = args.document_id;
      if (!claim?.auxiliary_context?.project_documents?.some((doc) => doc.id === id)) {
        return fail("この文書は参照対象ではありません。");
      }
      request = { kind: "document", documentId: id };
    } else {
      if (keys.some((key) => key !== "cursor")) return invalid();
      const cursor = args.cursor;
      if (cursor !== undefined && (typeof cursor !== "string" || !cursor.trim())) return invalid();
      request = cursor === undefined ? { kind: "history_full" } : { kind: "history_full", cursor };
    }
    return format(await fetcher(request), request);
  } catch (error) {
    return error instanceof WorkerApiError && error.status === 409 ? conflict() : unavailable();
  }
}

export function createOpenAiHttpToolExecutor(claim: ClaimResponse, fetcher: ContextFetcher) {
  return (name: string, argumentsJson: string) =>
    executeOpenAiHttpTool(name, argumentsJson, fetcher, claim);
}
