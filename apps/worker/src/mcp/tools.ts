import { runGetIndex } from "./index-tool";
import { runListCandidates, runReadContext } from "./read-tools";
import type { ReadableProject } from "./scope";
import type { McpPrincipal, McpToolResult } from "./types";

/**
 * 公開する道具の定義と振り分け（設計案 §0・§5〜§7・RM-01）。
 * 第1段で出すのは読み取り道具3点だけであり、書き込み道具は出さない。
 */

export type McpToolDefinition = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "list_candidates",
    title: "List candidates",
    description:
      "接続したメンバー宛ての未処理候補（ai_jobs.status='queued' かつ取消要求なし）を一覧する。読んでも既読・予約・claim にはならない。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "任意。省略時は許可範囲全体" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        cursor: { type: "string", description: "任意。前ページの続き" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_context",
    title: "Read context",
    description:
      "目次または候補で得た参照を使い、対象と版を指定して本文を引く。対象と版を再検証し、確定した対象だけ返す。",
    inputSchema: {
      type: "object",
      properties: {
        subject: {
          type: "object",
          description:
            "対象。kind は candidate | conversation | document | project_bundle のいずれか。",
          properties: {
            kind: {
              type: "string",
              enum: ["candidate", "conversation", "document", "project_bundle"],
            },
          },
          required: ["kind"],
        },
        page: { type: "object" },
        part: { type: "object" },
      },
      required: ["subject"],
      additionalProperties: false,
    },
  },
  {
    name: "get_index",
    title: "Get index",
    description:
      "正本の全体像と所在（目次）を引く。本文は返さない。対象ごとの版は目次項目に載せる。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "任意。省略時は許可範囲全体" },
        object_types: {
          type: "array",
          description: "任意。省略時は全種別",
          items: {
            type: "string",
            enum: ["project", "conversation", "document", "member_settings", "task", "candidate"],
          },
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
        cursor: { type: "string", description: "任意。前ページの続き" },
      },
      additionalProperties: false,
    },
  },
];

/** 公開する道具名。未知の名前は JSON-RPC の引数エラーとして扱う。 */
export const MCP_TOOL_NAMES = new Set(MCP_TOOL_DEFINITIONS.map((definition) => definition.name));

export type McpToolCallContext = {
  db: D1Database;
  rpcId?: string | number | null;
  /** Server-only key capability; never part of principal, tool output or D1. */
  readPageKey?: () => Promise<CryptoKey>;
  principal: McpPrincipal;
  displayName: string;
  projects: readonly ReadableProject[];
  observedAt: string;
};

/**
 * 道具の実行。引数は JSON-RPC の `tools/call` の `arguments` をそのまま受け取る。
 * 読み取り処理では D1 へ一切書き込まない（§2.4・§3.4）。
 */
export async function callTool(
  name: string,
  rawArgs: unknown,
  context: McpToolCallContext,
): Promise<McpToolResult<unknown> | null> {
  switch (name) {
    case "get_index":
      return runGetIndex({ ...context, rawArgs });
    case "list_candidates":
      return runListCandidates(context, rawArgs);
    case "read_context":
      return runReadContext(context, rawArgs);
    default:
      return null;
  }
}
