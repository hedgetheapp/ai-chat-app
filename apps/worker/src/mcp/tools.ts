import type { WorkerEnv } from "../env";
import { toolError } from "./errors";
import { runGetIndex } from "./index-tool";
import { runReadJobContext } from "./job-context-tool";
import { runReadJobSignalState } from "./job-signal-tool";
import { runListCandidates, runReadContext } from "./read-tools";
import type { ReadableProject } from "./scope";
import type { McpPrincipal, McpQualification, McpToolResult } from "./types";
import {
  auditDispatchRefusal,
  runClaimJob,
  runCompleteJob,
  runGetJobStatus,
  runListEvents,
  runReportProgress,
  runReportStarted,
} from "./write-tools";

// 呼び出し口（transport.ts）も振り分け段の拒否を監査できるよう、ここから再輸出する。
// transport.ts は tools.ts を参照しているので、循環を避けるため write-tools.ts を直接は読ませない。
export { auditDispatchRefusal } from "./write-tools";

/**
 * 公開する道具の定義と振り分け（設計案 §0・§5〜§7・RM-01）。
 * 読み取り道具5点は viewer 接続、書き込み道具6点は actor 接続にだけ公開する。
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
  {
    name: "read_job_signal_state",
    title: "Read job signal state",
    description:
      "viewer の許可範囲内で自メンバー宛てのジョブの状態分類を返す。起点が適格な queued の場合だけ世代・起点指紋・取消要求を含む。本文は返さず、claim や更新はしない。",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "string" } },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "read_job_context",
    title: "Read job context",
    description:
      "claim 済みの1ジョブについて、生成に必要な文脈（宛先メンバーの現行設定・起点発言・確定履歴・参照文書・記憶とルール）をアプリ DB の正本から1回で返す。読み取りだけを行う。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        fingerprint_only: {
          type: "boolean",
          description: "任意。真なら確定履歴の指紋と末尾の確定 ID だけを返す",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
];

/** 書き込み道具の定義。actor 資格の接続にだけ公開する。 */
export const MCP_WRITE_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "claim_job",
    title: "Claim job",
    description:
      "自分宛ての未処理ジョブ、または lease の切れたジョブを1件だけ確保する。同じ claim_request_id での再提示は、同じ実行者の生きている lease に限り成功として返す。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        executor_instance_id: {
          type: "string",
          maxLength: 128,
          description: "実行インスタンスの識別子",
        },
        claim_request_id: {
          type: "string",
          maxLength: 256,
          description: "呼び出しごとの識別子。再提示の判定にだけ使い、サーバーは指紋のみ保持する。",
        },
      },
      required: ["job_id", "executor_instance_id", "claim_request_id"],
      additionalProperties: false,
    },
  },
  {
    name: "report_started",
    title: "Report started",
    description:
      "確保した世代の開始を記録する。提示した世代と lease が現在の所有者と一致する時だけ成立する。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        attempt_generation: { type: "integer", minimum: 1, description: "claim で得た世代" },
        lease_token: { type: "string", description: "claim で得た lease" },
        executor_instance_id: {
          type: "string",
          maxLength: 128,
          description: "実行インスタンスの識別子",
        },
      },
      required: ["job_id", "attempt_generation", "lease_token", "executor_instance_id"],
      additionalProperties: false,
    },
  },
  {
    name: "get_job_status",
    title: "Get job status",
    description: "対象ジョブの現在の状態と世代を引く。書き込みは行わない。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        executor_instance_id: {
          type: "string",
          maxLength: 128,
          description: "実行インスタンスの識別子",
        },
      },
      required: ["job_id", "executor_instance_id"],
      additionalProperties: false,
    },
  },
  {
    name: "report_progress",
    title: "Report progress",
    description:
      "確保した世代の進捗を記録する。提示した世代と lease が現在の所有者と一致する時だけ成立する。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        attempt_generation: { type: "integer", minimum: 1, description: "claim で得た世代" },
        lease_token: { type: "string", description: "claim で得た lease" },
        executor_instance_id: {
          type: "string",
          maxLength: 128,
          description: "実行インスタンスの識別子",
        },
        phase: { type: "string", description: "進捗の段階" },
        live_text: { type: "string", description: "任意。実行中の表示文" },
      },
      required: ["job_id", "attempt_generation", "lease_token", "executor_instance_id", "phase"],
      additionalProperties: false,
    },
  },
  {
    name: "complete_job",
    title: "Complete job",
    description:
      "確保した世代の終了を記録する。提示した世代と lease が現在の所有者と一致する時だけ成立する。完了（completed）は結果の本文または結果文書への参照のどちらかを要する。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "対象ジョブの ID" },
        attempt_generation: { type: "integer", minimum: 1, description: "claim で得た世代" },
        lease_token: { type: "string", description: "claim で得た lease" },
        executor_instance_id: {
          type: "string",
          maxLength: 128,
          description: "実行インスタンスの識別子",
        },
        outcome: { type: "string", enum: ["completed", "failed"], description: "終了結果" },
        content_md: { type: "string", description: "任意。結果の本文" },
        document_id: { type: "string", description: "任意。結果を紐づける文書" },
        error_code: { type: "string", description: "任意。失敗時の業務コード" },
        error_message: { type: "string", description: "任意。失敗時の説明" },
        result_id: { type: "string", description: "任意。結果の識別子" },
        payload_hash: { type: "string", description: "任意。結果の指紋" },
      },
      required: ["job_id", "attempt_generation", "lease_token", "executor_instance_id", "outcome"],
      additionalProperties: false,
    },
  },
  {
    name: "list_events",
    title: "List events",
    description: "自分宛てのジョブの出来事を古い順（到着順）に一覧する。読み取りだけを行う。",
    inputSchema: {
      type: "object",
      properties: {
        cursor: { type: "string", description: "任意。前ページの続き" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
];

/** 公開する読み取り道具名。未知の名前は JSON-RPC の引数エラーとして扱う。 */
export const MCP_TOOL_NAMES = new Set(MCP_TOOL_DEFINITIONS.map((definition) => definition.name));

/** 公開する書き込み道具名。 */
export const MCP_WRITE_TOOL_NAMES = new Set(
  MCP_WRITE_TOOL_DEFINITIONS.map((definition) => definition.name),
);

/** 資格ごとに公開する道具の定義。viewer は読み取り5点、actor は書き込み6点。 */
export function toolDefinitionsFor(qualification: McpQualification): McpToolDefinition[] {
  return qualification === "actor" ? MCP_WRITE_TOOL_DEFINITIONS : MCP_TOOL_DEFINITIONS;
}

export type McpToolCallContext = {
  db: D1Database;
  rpcId?: string | number | null;
  /** web-sync 通知に使う Worker 環境。通知できなくても道具の結果は変えない。 */
  env?: WorkerEnv;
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
 * 資格に合わない道具（viewer の書き込み道具、actor の読み取り道具）は
 * 存在を明かさず not_found として返す。未知の名前だけは null を返す。
 */
export async function callTool(
  name: string,
  rawArgs: unknown,
  context: McpToolCallContext,
): Promise<McpToolResult<unknown> | null> {
  const isRead = MCP_TOOL_NAMES.has(name);
  const isWrite = MCP_WRITE_TOOL_NAMES.has(name);
  if (!isRead && !isWrite) {
    return null;
  }
  const allowed = context.principal.qualification === "actor" ? isWrite : isRead;
  if (!allowed) {
    // 書き込み道具を資格に合わない接続が呼んだ場合も、振り分け段の拒否として1行残す。
    // 読み取り道具の不一致は書き込みの試みではないので監査しない。
    if (isWrite) {
      await auditDispatchRefusal(context, name, "not_found");
    }
    return { ok: false, error: toolError("not_found") };
  }

  switch (name) {
    case "get_index":
      return runGetIndex({ ...context, rawArgs });
    case "list_candidates":
      return runListCandidates(context, rawArgs);
    case "read_context":
      return runReadContext(context, rawArgs);
    case "read_job_signal_state":
      return runReadJobSignalState(context, rawArgs);
    case "read_job_context":
      return runReadJobContext(context, rawArgs);
    case "claim_job":
      return runClaimJob(context, rawArgs);
    case "report_started":
      return runReportStarted(context, rawArgs);
    case "get_job_status":
      return runGetJobStatus(context, rawArgs);
    case "report_progress":
      return runReportProgress(context, rawArgs);
    case "complete_job":
      return runCompleteJob(context, rawArgs);
    case "list_events":
      return runListEvents(context, rawArgs);
    default:
      return null;
  }
}
