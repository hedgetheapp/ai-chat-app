import type { McpToolResult } from "./types";
export type ToolRpcId = string | number | null;
/** 道具結果を MCP の `tools/call` 結果へ写す。業務上の失敗は機械可読コードで返す（§4.3）。 */
function toCallToolResult(result: McpToolResult<unknown>) {
  if (result.ok) {
    return {
      content: [{ type: "text", text: JSON.stringify(result.envelope) }],
      structuredContent: result.envelope,
      isError: false,
    };
  }
  const failure = { error: result.error };
  return {
    content: [{ type: "text", text: JSON.stringify(failure) }],
    structuredContent: failure,
    isError: true,
  };
}

export function toolReply(id: ToolRpcId, result: McpToolResult<unknown>) {
  return { jsonrpc: "2.0" as const, id, result: toCallToolResult(result) };
}

const encoder = new TextEncoder();
export function isToolResultWithinLimit(id: ToolRpcId, result: McpToolResult<unknown>): boolean {
  return encoder.encode(JSON.stringify(toolReply(id, result))).byteLength <= 65536;
}
