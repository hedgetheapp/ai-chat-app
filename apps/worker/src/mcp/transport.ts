import { toolError } from "./errors";
import { isToolResultWithinLimit, toolReply } from "./tool-wire";
import {
  auditDispatchRefusal,
  callTool,
  MCP_WRITE_TOOL_NAMES,
  type McpToolCallContext,
  toolDefinitionsFor,
} from "./tools";

/**
 * MCP Streamable HTTP のうち、第1段で扱う操作だけを JSON 応答で完結させる（設計案 §4.1）。
 *
 * - 扱う操作：初期化と版交渉、`ping`、`tools/list`、`tools/call`
 * - サーバー発のリクエスト、sampling、roots、elicitation は使わない
 * - resources／prompts は公開しない（道具3点に閉じる）
 * - MCP セッション ID は発行しない。発行されたとしても identity・担当・lease の証拠にしない。
 *   各呼び出しは資格情報と引数と D1 の版だけで完結する（無状態）
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const MCP_SERVER_NAME = "ai-chat-app-readmouth";
export const MCP_SERVER_VERSION = "0.1.0";

/** JSON 応答で返すときの結果。202 は通知に対する空応答。 */
export type McpTransportOutcome = {
  status: 200 | 202;
  body: unknown | null;
};

type JsonRpcId = string | number | null;

const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;

function jsonRpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  // 未知の版を要求された場合は、サーバーが扱える最新版を返してクライアントに選ばせる。
  return LATEST_PROTOCOL_VERSION;
}

function isValidId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

export async function handleMcpMessage(
  payload: unknown,
  context: McpToolCallContext,
): Promise<McpTransportOutcome> {
  // JSON-RPC のバッチは第1段では扱わない（1 リクエスト 1 応答に閉じる）。
  if (Array.isArray(payload)) {
    return { status: 200, body: jsonRpcError(null, JSON_RPC_INVALID_REQUEST, "invalid request") };
  }
  if (typeof payload !== "object" || payload === null) {
    return { status: 200, body: jsonRpcError(null, JSON_RPC_INVALID_REQUEST, "invalid request") };
  }

  const message = payload as Record<string, unknown>;
  const rawId = message.id;
  if (rawId !== undefined && rawId !== null && !isValidId(rawId)) {
    return { status: 200, body: jsonRpcError(null, JSON_RPC_INVALID_REQUEST, "invalid request") };
  }
  const id: JsonRpcId = rawId === undefined ? null : (rawId as JsonRpcId);

  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return { status: 200, body: jsonRpcError(id, JSON_RPC_INVALID_REQUEST, "invalid request") };
  }

  // id のないメッセージは通知。応答本文を返さない（202）。
  if (rawId === undefined) {
    return { status: 202, body: null };
  }

  const method = message.method;
  const params = message.params;

  switch (method) {
    case "initialize": {
      const requested =
        typeof params === "object" && params !== null
          ? (params as Record<string, unknown>).protocolVersion
          : undefined;
      return {
        status: 200,
        body: jsonRpcResult(id, {
          protocolVersion: negotiateProtocolVersion(requested),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        }),
      };
    }
    case "ping":
      return { status: 200, body: jsonRpcResult(id, {}) };
    case "tools/list":
      return {
        status: 200,
        body: jsonRpcResult(id, {
          tools: toolDefinitionsFor(context.principal.qualification),
        }),
      };
    case "tools/call": {
      // Reject an unreturnable correlation ID before tool execution, without echoing it.
      if (!isToolResultWithinLimit(id, { ok: false, error: toolError("response_too_large") })) {
        return {
          status: 200,
          body: jsonRpcError(null, JSON_RPC_INVALID_REQUEST, "request id too large"),
        };
      }
      if (typeof params !== "object" || params === null) {
        return {
          status: 200,
          body: jsonRpcError(id, JSON_RPC_INVALID_PARAMS, "invalid params"),
        };
      }
      const call = params as Record<string, unknown>;
      if (typeof call.name !== "string") {
        return {
          status: 200,
          body: jsonRpcError(id, JSON_RPC_INVALID_PARAMS, "invalid params"),
        };
      }

      const args = call.arguments;
      if (
        args !== undefined &&
        (typeof args !== "object" || args === null || Array.isArray(args))
      ) {
        // 引数の形が壊れていても、書き込み道具の呼び出しなら振り分け段の拒否として1行残す。
        if (MCP_WRITE_TOOL_NAMES.has(call.name)) {
          await auditDispatchRefusal(context, call.name, "validation_error");
        }
        return {
          status: 200,
          body: toolReply(id, { ok: false, error: toolError("validation_error") }),
        };
      }

      const result = await callTool(call.name, args, { ...context, rpcId: id });
      if (result === null) {
        return {
          status: 200,
          body: jsonRpcError(id, JSON_RPC_INVALID_PARAMS, "unknown tool"),
        };
      }
      // Failure text can differ from the preflight error. On overflow return only
      // a known-to-fit error; never return a clipped success or an oversized error.
      const bounded = isToolResultWithinLimit(id, result)
        ? result
        : { ok: false as const, error: toolError("response_too_large") };
      return { status: 200, body: toolReply(id, bounded) };
    }
    default:
      return {
        status: 200,
        body: jsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, "method not found"),
      };
  }
}
