/**
 * T-23 会話画面（S8・S9・S10 インラインスレッド・S11 スレッド返信一覧・会話小窓）Playwright E2E テスト。
 *
 * B12 受入ケースとの分担表：
 * | ケース | 本ファイル（Playwright E2E・PC 1280x800 / Android 390x844）で担保する範囲 | Vitest（`apps/web/src/conversation/`）へ分担する範囲 |
 * | --- | --- | --- |
 * | F-02 | 画面切替・リロード後の再購読（開いている会話と展開中スレッドの復元、同期位置からの差分取得）、送信箱統合（楽観行→確定行、409 別枠非統合）、過去ログ位置維持と「新着へ移動」、正常中断本文（中断済み（途中まで））と到達記録の表示 | 同期直列化・適応型ポーリング・完了遷移 1 回通知・コンポーザ送信固定／部分クリア／保存失敗元会話保持・A1 リサイズ境界 |
 * | F-03 | S8 メイン会話の横断参照つき実行表示（公開用理由・対象プロジェクト表示）、`unresumable` からの対象プロジェクト絞り込み再実行（`cross_reference_project_id` 付与の POST 検証）および S9 移動導線 | 状態ラベル・優先順・内訳保持（`labels.test.ts`）。※実バックエンドのパック計測数値内訳は判断13のとおり未担保 |
 * | O-06 | 正常中断で回収した本文、本文なしの到達通知（`本文なし`）、VM 停止で本文未回収のケースを、ページ境界（`has_more`）・差分再取得・画面復帰（`online`／`visibilitychange`）・未達送信箱行との混在で欠落・重複・順序逆転なく表示 | 3 区分解除の詳細条件（境界未到達・同期エラー・`result_message_id` 未着で経過時間切替しないこと） |
 * | J-06 | ページ境界をまたぐ同期（Page 1→Page 2 の間に状態到達記録が確定する順序）で到達記録の集合が欠落せず取得され、再構築したカーソル（`after_seq`）から後続差分を取得できること | `reset_required` 全件再取得とスナップショット置換、通信失敗時のカーソル保持（`sync-session.test.tsx`） |
 * | S11 / 小窓 | S11「さらに読み込む」「最新を取得」「スレッドを開く」（会話復帰＋スレッド展開＋対象行強調）および会話小窓の開閉・並行やり取り | S11 競合破棄・次ページ失敗保持・「スレッドを開く」失敗保持（`conversation-screen.test.tsx`）、ウィンドウ機構全般（`e2e/windows.spec.ts`） |
 *
 * 実バックエンド・LLM 実行（D1 再構築・書き込み振り分けの実反映）はモック API（`context.route`）＋実 IDB で UI 契約範囲を担保する。
 */

import { type BrowserContext, expect, type Page, test } from "@playwright/test";

interface MockMessage {
  readonly id: string;
  readonly conversation_id: string;
  readonly project_id: string | null;
  readonly server_seq: number;
  readonly turn_seq: number;
  readonly sender_type: "user" | "ai_member" | "system";
  readonly sender_member_id: string | null;
  readonly content_md: string;
  readonly delivery_status: "accepted" | "completed" | "cancelled" | "failed";
  readonly job_id: string | null;
  readonly structured_actions_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MockJobSnapshot {
  readonly job_id: string;
  readonly message_id: string;
  readonly turn_seq: number;
  readonly status:
    | "queued"
    | "running"
    | "handoff"
    | "waiting_approval"
    | "manual_review"
    | "unresumable"
    | "failed"
    | "completed"
    | "cancelled";
  readonly cancel_requested: boolean;
  readonly baton_source_type: "user_instruction" | "user_approval" | "ai_handoff" | "routine";
  readonly baton_source_member_id: string | null;
  readonly baton_source_job_id: string | null;
  readonly result_message_id: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly updated_at: string;
}

interface MockThreadReply {
  readonly id: string;
  readonly conversation_id: string;
  readonly project_id: string | null;
  readonly server_seq: number;
  readonly turn_seq: number;
  readonly sender_type: "user" | "ai_member" | "system";
  readonly sender_member_id: string | null;
  readonly content_md: string;
  readonly delivery_status: "accepted" | "completed" | "cancelled" | "failed";
  readonly job_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly thread_title: string;
  readonly thread_is_archived: 0 | 1;
  readonly root_message_id: string | null;
}

interface RecordedPostPayload {
  readonly conversationId: string;
  readonly message_id: string;
  readonly content_md: string;
  readonly recipients: ReadonlyArray<{ readonly member_id: string }>;
  readonly cross_reference_project_id?: string;
}

const MOCK_PROJECTS = [
  { id: "proj-alpha", name: "Alpha プロジェクト", status: "active", sort_order: 1 },
  { id: "proj-beta", name: "Beta プロジェクト", status: "active", sort_order: 2 },
] as const;

const MOCK_MEMBERS = [
  {
    id: "mem-alice",
    name: "アリス",
    role_title: "設計担当",
    icon_preset_id: "preset-01",
    is_archived: 0,
  },
  {
    id: "mem-bob",
    name: "ボブ",
    role_title: "実装担当",
    icon_preset_id: "preset-02",
    is_archived: 0,
  },
] as const;

function makeMessage(overrides: Partial<MockMessage> & { readonly id: string }): MockMessage {
  return {
    conversation_id: "conv-main",
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    content_md: "メッセージ本文",
    delivery_status: "accepted",
    job_id: null,
    structured_actions_json: null,
    created_at: "2026-12-15T01:00:00.000Z",
    updated_at: "2026-12-15T01:00:00.000Z",
    ...overrides,
  };
}

function makeJob(
  overrides: Partial<MockJobSnapshot> & { readonly job_id: string; readonly message_id: string },
): MockJobSnapshot {
  return {
    turn_seq: 1,
    status: "completed",
    cancel_requested: false,
    baton_source_type: "user_instruction",
    baton_source_member_id: null,
    baton_source_job_id: null,
    result_message_id: null,
    error_code: null,
    error_message: null,
    started_at: "2026-12-15T01:00:00.000Z",
    ended_at: "2026-12-15T01:00:10.000Z",
    updated_at: "2026-12-15T01:00:10.000Z",
    ...overrides,
  };
}

interface SyncTrace {
  readonly conversationId: string;
  readonly callIndex: number;
  readonly afterSeq: number;
  readonly turns: number[];
  readonly jobs: string[];
  readonly requestedAt: number;
  releasedAt?: number;
  fulfilledAt?: number;
}

interface ConversationMockController {
  setSyncGate(fn: ((entry: SyncTrace) => Promise<void>) | null): void;
  setProjects(
    projects: ReadonlyArray<
      | (typeof MOCK_PROJECTS)[number]
      | {
          id: string;
          name: string;
          status: "active";
          sort_order: number;
        }
    >,
  ): void;
  readonly postedMessages: RecordedPostPayload[];
  setThread(id: string, root: string, archived?: boolean): void;
  setTurnFilter(): void;
  resetNextSync(id: string): void;
  readonly syncRequests: Array<{ readonly conversationId: string; readonly afterSeq: number }>;
  setMessages(conversationId: string, messages: MockMessage[]): void;
  appendMessage(conversationId: string, message: MockMessage): void;
  setJobs(conversationId: string, jobs: MockJobSnapshot[]): void;
  setThreadReplyCounts(
    conversationId: string,
    counts: Array<{ conversation_id: string; root_message_id: string; reply_count: number }>,
  ): void;
  setPageSize(conversationId: string, size: number | null): void;
  setOnSyncHook(
    fn: ((info: { conversationId: string; afterSeq: number; callIndex: number }) => void) | null,
  ): void;
  setPostRule(
    fn:
      | ((
          conversationId: string,
          payload: RecordedPostPayload,
        ) =>
          | { readonly kind: "ok" }
          | { readonly kind: "hold"; readonly gate: Promise<void> }
          | { readonly kind: "conflict_with_server_body"; readonly serverBody: string }
          | { readonly kind: "status"; readonly status: number; readonly body: unknown })
      | null,
  ): void;
  setThreadReplies(params: {
    readonly initialPages: readonly (readonly MockThreadReply[])[];
    readonly refreshedPage?: readonly MockThreadReply[];
  }): void;
  enableRefreshedThreadReplies(): void;
}

async function installConversationMockApi(
  context: BrowserContext,
): Promise<ConversationMockController> {
  let projects: Parameters<ConversationMockController["setProjects"]>[0] = MOCK_PROJECTS;
  const messagesByConv = new Map<string, MockMessage[]>();
  const jobsByConv = new Map<string, MockJobSnapshot[]>();
  const replyCountsByConv = new Map<
    string,
    Array<{ conversation_id: string; root_message_id: string; reply_count: number }>
  >();
  const pageSizeByConv = new Map<string, number>();
  const syncCallCountByConv = new Map<string, number>();
  const resets = new Set<string>();
  let filterByTurn = false;
  let gate: ((entry: SyncTrace) => Promise<void>) | null = null;
  const postedMessages: RecordedPostPayload[] = [];
  const syncRequests: Array<{ readonly conversationId: string; readonly afterSeq: number }> = [];

  let onSyncHook:
    | ((info: { conversationId: string; afterSeq: number; callIndex: number }) => void)
    | null = null;
  let postRule:
    | ((
        conversationId: string,
        payload: RecordedPostPayload,
      ) =>
        | { readonly kind: "ok" }
        | { readonly kind: "hold"; readonly gate: Promise<void> }
        | { readonly kind: "conflict_with_server_body"; readonly serverBody: string }
        | { readonly kind: "status"; readonly status: number; readonly body: unknown })
    | null = null;

  let threadRepliesConfig: {
    readonly initialPages: readonly (readonly MockThreadReply[])[];
    readonly refreshedPage?: readonly MockThreadReply[];
  } = { initialPages: [[]] };
  let useRefreshedThreadReplies = false;

  const conversationDetails = new Map<string, Record<string, unknown>>([
    [
      "conv-main",
      {
        id: "conv-main",
        scope_type: "main",
        project_id: null,
        parent_conversation_id: null,
        root_message_id: null,
        title: "メイン会話",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T00:00:00.000Z",
        updated_at: "2026-12-15T00:00:00.000Z",
        project_status: null,
        project_is_archived: false,
      },
    ],
    [
      "conv-proj-alpha",
      {
        id: "conv-proj-alpha",
        scope_type: "project_stream",
        project_id: "proj-alpha",
        parent_conversation_id: null,
        root_message_id: null,
        title: "Alpha プロジェクト",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T00:00:00.000Z",
        updated_at: "2026-12-15T00:00:00.000Z",
        project_status: "active",
        project_is_archived: false,
      },
    ],
    [
      "conv-proj-beta",
      {
        id: "conv-proj-beta",
        scope_type: "project_stream",
        project_id: "proj-beta",
        parent_conversation_id: null,
        root_message_id: null,
        title: "Beta プロジェクト",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T00:00:00.000Z",
        updated_at: "2026-12-15T00:00:00.000Z",
        project_status: "active",
        project_is_archived: false,
      },
    ],
    [
      "thread-main-1",
      {
        id: "thread-main-1",
        scope_type: "thread",
        project_id: null,
        parent_conversation_id: "conv-main",
        root_message_id: "msg-main-root",
        title: "検証スレッド",
        reply_count: 1,
        last_server_seq: 1,
        last_turn_seq: 1,
        last_message_at: "2026-12-15T01:05:00.000Z",
        is_archived: 0,
        created_at: "2026-12-15T01:01:00.000Z",
        updated_at: "2026-12-15T01:05:00.000Z",
        project_status: null,
        project_is_archived: false,
      },
    ],
    [
      "thread-alpha-1",
      {
        id: "thread-alpha-1",
        scope_type: "thread",
        project_id: "proj-alpha",
        parent_conversation_id: "conv-proj-alpha",
        root_message_id: "msg-alpha-root",
        title: "設計レビュー",
        reply_count: 2,
        last_server_seq: 2,
        last_turn_seq: 2,
        last_message_at: "2026-12-15T02:00:00.000Z",
        is_archived: 0,
        created_at: "2026-12-15T01:00:00.000Z",
        updated_at: "2026-12-15T02:00:00.000Z",
        project_status: "active",
        project_is_archived: false,
      },
    ],
  ]);

  await context.route("**/api/v1/runner/status", async (route) => {
    const now = Date.now();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        judged_at: new Date(now).toISOString(),
        online_window_sec: 150,
        runners: [
          {
            runner_id: "runner-e2e-1",
            host_label: "vm-e2e-01",
            last_heartbeat_at: new Date(now - 5_000).toISOString(),
            age_sec: 5,
            status: "online",
          },
        ],
      }),
    });
  });

  await context.route("**/api/v1/providers*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: [
          {
            id: "prov-claude",
            provider_key: "claude-code",
            display_name: "Claude Code",
            adapter_type: "claude_code_cli",
            is_enabled: 1,
          },
        ],
      }),
    });
  });

  const projectApi = ({ pathname }: URL) => /^\/api\/v1\/projects(?:\/|$)/.test(pathname);
  await context.route(projectApi, async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;

    // GET /api/v1/projects/:projectId/members
    const membersMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/members$/);
    if (membersMatch) {
      const projectId = decodeURIComponent(membersMatch[1] ?? "proj-alpha");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          assignments: MOCK_MEMBERS.map((member, idx) => ({
            id: `assign-${projectId}-${idx}`,
            project_id: projectId,
            member_id: member.id,
            is_active: 1,
            member,
          })),
        }),
      });
      return;
    }

    // POST /api/v1/projects/:projectId/thread-replies/query
    const repliesQueryMatch = pathname.match(
      /^\/api\/v1\/projects\/([^/]+)\/thread-replies\/query$/,
    );
    if (repliesQueryMatch) {
      const projectId = decodeURIComponent(repliesQueryMatch[1] ?? "proj-alpha");
      const body = route.request().postDataJSON() as { cursor?: string; boundary_token?: string };
      const pageIdx = Number(body.cursor?.replace("cursor-page-", "") ?? "1");
      const items = threadRepliesConfig.initialPages[pageIdx] ?? [];
      const hasMore = pageIdx + 1 < threadRepliesConfig.initialPages.length;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          project_id: projectId,
          items,
          boundary_token: body.boundary_token ?? "b-1",
          next_cursor: hasMore ? `cursor-page-${pageIdx + 1}` : null,
          has_more: hasMore,
        }),
      });
      return;
    }

    // GET /api/v1/projects/:projectId/thread-replies
    const repliesMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/thread-replies$/);
    if (repliesMatch) {
      const projectId = decodeURIComponent(repliesMatch[1] ?? "proj-alpha");
      const useRefreshed = useRefreshedThreadReplies && Boolean(threadRepliesConfig.refreshedPage);
      const items = useRefreshed
        ? (threadRepliesConfig.refreshedPage ?? [])
        : (threadRepliesConfig.initialPages[0] ?? []);
      const hasMore = !useRefreshed && threadRepliesConfig.initialPages.length > 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          project_id: projectId,
          items,
          boundary_token: useRefreshed ? "b-refreshed" : "b-1",
          next_cursor: hasMore ? "cursor-page-1" : null,
          has_more: hasMore,
        }),
      });
      return;
    }

    // GET /api/v1/projects
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects }),
    });
  });

  await context.route("**/api/v1/members*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ members: MOCK_MEMBERS }),
    });
  });

  const conversationApi = ({ pathname }: URL) => /^\/api\/v1\/conversations(?:\/|$)/.test(pathname);
  await context.route(conversationApi, async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const method = route.request().method();

    // GET/POST /api/v1/conversations/main
    if (pathname === "/api/v1/conversations/main") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(conversationDetails.get("conv-main")),
      });
      return;
    }

    // POST /api/v1/conversations/:id/messages
    const messagesMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
    if (messagesMatch && method === "POST") {
      const convId = decodeURIComponent(messagesMatch[1] ?? "");
      const raw = route.request().postDataJSON() as {
        message_id: string;
        content_md: string;
        recipients: Array<{ member_id: string }>;
        cross_reference_project_id?: string;
      };
      const payload: RecordedPostPayload = {
        conversationId: convId,
        message_id: raw.message_id,
        content_md: raw.content_md,
        recipients: raw.recipients,
        ...(raw.cross_reference_project_id
          ? { cross_reference_project_id: raw.cross_reference_project_id }
          : {}),
      };
      postedMessages.push(payload);

      const rule = postRule ? postRule(convId, payload) : { kind: "ok" as const };
      if (rule.kind === "hold") {
        await rule.gate;
      } else if (rule.kind === "status") {
        await route.fulfill({
          status: rule.status,
          contentType: "application/json",
          body: JSON.stringify(rule.body),
        });
        return;
      } else if (rule.kind === "conflict_with_server_body") {
        const list = messagesByConv.get(convId) ?? [];
        if (!list.some((m) => m.id === raw.message_id)) {
          const nextSeq = list.reduce((max, m) => Math.max(max, m.server_seq), 0) + 1;
          list.push(
            makeMessage({
              id: raw.message_id,
              conversation_id: convId,
              server_seq: nextSeq,
              turn_seq: nextSeq,
              content_md: rule.serverBody,
            }),
          );
          messagesByConv.set(convId, list);
        }
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: "idempotency_conflict",
            message: "同じメッセージ ID で別の内容が受付済みです",
          }),
        });
        return;
      }

      const list = messagesByConv.get(convId) ?? [];
      const existing = list.find((m) => m.id === raw.message_id);
      const seq = existing
        ? existing.server_seq
        : list.reduce((max, m) => Math.max(max, m.server_seq), 0) + 1;
      if (!existing) {
        list.push(
          makeMessage({
            id: raw.message_id,
            conversation_id: convId,
            server_seq: seq,
            turn_seq: seq,
            content_md: raw.content_md,
            structured_actions_json: raw.cross_reference_project_id
              ? JSON.stringify({
                  cross_reference_project_id: raw.cross_reference_project_id,
                  recipients: raw.recipients,
                })
              : null,
          }),
        );
        messagesByConv.set(convId, list);
      }

      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          ack: true,
          message_id: raw.message_id,
          job_ids: [`job-${convId}-${seq}`],
          server_seq: seq,
          turn_seq: seq,
        }),
      });
      return;
    }

    // POST /api/v1/conversations/:id/threads
    const threadsMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/threads$/);
    if (threadsMatch && method === "POST") {
      const parentId = decodeURIComponent(threadsMatch[1] ?? "");
      const body = route.request().postDataJSON() as { root_message_id: string };
      const found = Array.from(conversationDetails.values()).find(
        (c) => c.parent_conversation_id === parentId && c.root_message_id === body.root_message_id,
      );
      const detail = found ?? {
        id: `thread-${body.root_message_id}`,
        scope_type: "thread",
        project_id: parentId === "conv-proj-alpha" ? "proj-alpha" : null,
        parent_conversation_id: parentId,
        root_message_id: body.root_message_id,
        title: "新規スレッド",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T01:00:00.000Z",
        updated_at: "2026-12-15T01:00:00.000Z",
        project_status: parentId === "conv-proj-alpha" ? "active" : null,
        project_is_archived: false,
      };
      await route.fulfill({
        status: found ? 200 : 201,
        contentType: "application/json",
        body: JSON.stringify(detail),
      });
      return;
    }

    // GET /api/v1/conversations/:id/sync
    const syncMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/sync$/);
    if (syncMatch) {
      const convId = decodeURIComponent(syncMatch[1] ?? "conv-main");
      const afterSeq = Number(url.searchParams.get("after_seq") ?? "0");
      const callIndex = (syncCallCountByConv.get(convId) ?? 0) + 1;
      syncCallCountByConv.set(convId, callIndex);
      syncRequests.push({ conversationId: convId, afterSeq });

      onSyncHook?.({ conversationId: convId, afterSeq, callIndex });

      const turns = new Set(
        (url.searchParams.get("visible_turn_seqs") ?? "").split(",").map(Number),
      );
      const allMessages = [...(messagesByConv.get(convId) ?? [])].sort(
        (a, b) => a.server_seq - b.server_seq,
      );
      const boundarySeq = allMessages.reduce((max, m) => Math.max(max, m.server_seq), 0);
      const reset = resets.delete(convId);
      const delta = allMessages.filter((m) => reset || m.server_seq > afterSeq);
      const pageSize = pageSizeByConv.get(convId);
      const pageMessages = pageSize ? delta.slice(0, pageSize) : delta;
      const hasMore = pageSize ? delta.length > pageSize : false;
      const appliedLastSeq =
        pageMessages.length > 0
          ? (pageMessages[pageMessages.length - 1]?.server_seq ?? afterSeq)
          : afterSeq > 0
            ? afterSeq
            : null;

      const jobs = (jobsByConv.get(convId) ?? []).filter(
        (job) => !filterByTurn || turns.has(job.turn_seq),
      );
      const trace: SyncTrace = {
        conversationId: convId,
        callIndex,
        afterSeq,
        turns: [...turns].filter((n) => n > 0),
        jobs: jobs.map((job) => job.job_id),
        requestedAt: Date.now(),
      };
      if (gate) await gate(trace);
      trace.releasedAt = Date.now();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conversation_id: convId,
          boundary_seq: boundarySeq,
          applied_last_seq: appliedLastSeq,
          has_more: hasMore,
          reset_required: reset,
          messages: pageMessages,
          job_snapshot: jobs,
          summary: { needs_attention: false, auto_progressing: false },
          thread_reply_counts: replyCountsByConv.get(convId) ?? [],
        }),
      });
      trace.fulfilledAt = Date.now();
      return;
    }

    // GET /api/v1/conversations
    if (pathname === "/api/v1/conversations") {
      const projectId = url.searchParams.get("project_id");
      const parentId = url.searchParams.get("parent_conversation_id");
      const list = Array.from(conversationDetails.values()).filter((c) => {
        if (projectId && c.project_id !== projectId) return false;
        if (parentId && c.parent_conversation_id !== parentId) return false;
        if (projectId && !parentId && c.scope_type !== "project_stream") return false;
        return true;
      });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ conversations: list }),
      });
      return;
    }

    // GET /api/v1/conversations/:id
    const detailMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)$/);
    if (detailMatch) {
      const convId = decodeURIComponent(detailMatch[1] ?? "");
      const detail = conversationDetails.get(convId);
      if (!detail) {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "not_found" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(detail),
      });
      return;
    }

    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "not_found" }),
    });
  });

  return {
    setProjects(next) {
      projects = next;
    },
    postedMessages,
    syncRequests,
    setSyncGate(fn) {
      gate = fn;
    },
    setTurnFilter() {
      filterByTurn = true;
    },
    resetNextSync(id) {
      resets.add(id);
    },
    setThread(id, root, archived = false) {
      conversationDetails.set(id, {
        ...conversationDetails.get("thread-main-1"),
        id,
        root_message_id: root,
        title: `会話 ${id}`,
        is_archived: archived ? 1 : 0,
      });
    },
    setMessages(conversationId, messages) {
      messagesByConv.set(conversationId, [...messages]);
    },
    appendMessage(conversationId, message) {
      const list = messagesByConv.get(conversationId) ?? [];
      list.push(message);
      messagesByConv.set(conversationId, list);
    },
    setJobs(conversationId, jobs) {
      jobsByConv.set(conversationId, [...jobs]);
    },
    setThreadReplyCounts(conversationId, counts) {
      replyCountsByConv.set(conversationId, [...counts]);
    },
    setPageSize(conversationId, size) {
      if (size === null) {
        pageSizeByConv.delete(conversationId);
      } else {
        pageSizeByConv.set(conversationId, size);
      }
    },
    setOnSyncHook(fn) {
      onSyncHook = fn;
    },
    setPostRule(fn) {
      postRule = fn;
    },
    setThreadReplies(config) {
      threadRepliesConfig = config;
      useRefreshedThreadReplies = false;
    },
    enableRefreshedThreadReplies() {
      useRefreshedThreadReplies = true;
    },
  };
}

async function triggerOnlineSync(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.dispatchEvent(new Event("online"));
  });
}

// テスト専用リンクを組み立てず、S21 が実際に描画した Link をクリックする。
async function followOutboxLink(
  page: Page,
  id: string,
  purpose: "403" | "409" | "acked",
  conversation: string,
) {
  await expect(page).toHaveURL(/\/outbox(?:[?#].*)?$/);
  const link = page
    .locator(`a[href*="message=${id}"][href$="#outbox:${purpose}:${conversation}"]`)
    .first();
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  if (!href) throw new Error("S21 link missing");
  const expected = new URL(href, page.url());
  expect(expected.pathname).toBe("/");
  expect(expected.searchParams.get("message")).toBe(id);
  expect(expected.hash).toBe(`#outbox:${purpose}:${conversation}`);
  await link.click();
  await expect(page).toHaveURL(expected.href);
}

async function landingFrame(page: Page, id: string, wait = false) {
  return page.evaluate(
    async ({ id, wait }) => {
      if (wait)
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      const row = document.querySelector<HTMLElement>(`[data-testid="message-row-${id}"]`);
      const status = document.querySelector<HTMLElement>(`[data-testid="job-status-bar-${id}"]`);
      const rect = status?.getBoundingClientRect();
      let top = Math.max(0, rect?.top ?? 0);
      let bottom = Math.min(innerHeight, rect?.bottom ?? 0);
      const frames = [];
      for (
        let frame = status?.closest("[data-sync-viewport]");
        frame;
        frame = frame.parentElement?.closest("[data-sync-viewport]")
      ) {
        const bounds = frame.getBoundingClientRect();
        const start = bounds.top + frame.clientTop;
        const end = start + frame.clientHeight;
        top = Math.max(top, start);
        bottom = Math.min(bottom, end);
        frames.push({ id: frame.getAttribute("data-testid"), start, end, scroll: frame.scrollTop });
      }
      return {
        at: Date.now(),
        id,
        conversation: row?.dataset.conversation,
        kind: row?.dataset.rowKind,
        row: !!row?.isConnected,
        status: !!status?.isConnected,
        focus: document.activeElement?.getAttribute("data-testid"),
        focused: !!status && document.activeElement === status,
        visible: bottom > top,
        rect: rect && [rect.top, rect.bottom],
        frames,
      };
    },
    { id, wait },
  );
}

const VIEWPORTS = [
  { name: "PC 1280x800", width: 1280, height: 800, isAndroid: false },
  { name: "Android 390x844", width: 390, height: 844, isAndroid: true },
] as const;

for (const vp of VIEWPORTS) {
  test.describe(`T-23 Conversation E2E (${vp.name})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("A1 checks the measured width, pane bounds and last operated pane", async ({
      context,
      page,
    }) => {
      test.skip(vp.isAndroid, "Desktop two-pane layout");
      await installConversationMockApi(context);
      await page.goto("/projects/proj-alpha");
      const area = page.getByTestId("a1-pane-area");
      const pane = page.getByTestId("s9-conversation-pane");
      const board = page.getByTestId("s9-board-pane");
      const divider = page.getByTestId("a1-pane-divider");
      await expect(pane.getByTestId("composer-input-conv-proj-alpha")).toBeVisible();
      const width = async (px: number) => {
        await area.evaluate((el, w) => {
          el.style.width = `${w}px`;
        }, px);
        await expect.poll(async () => (await area.boundingBox())?.width).toBe(px);
      };
      const expectPaneBounds = async (expected: number) => {
        await expect(divider).toBeVisible();
        const [a, p, d, b] = await Promise.all([
          area.boundingBox(),
          pane.boundingBox(),
          divider.boundingBox(),
          board.boundingBox(),
        ]);
        if (!a || !p || !d || !b) throw new Error("pane bounds unavailable");
        expect(a.width).toBe(expected);
        expect(p.width).toBeGreaterThanOrEqual(340);
        expect(b.width).toBeGreaterThanOrEqual(588);
        expect(d.width).toBe(1);
        expect(d.x).toBeCloseTo(p.x + p.width, 0);
        expect(b.x).toBeCloseTo(d.x + d.width, 0);
        expect(b.x + b.width).toBeCloseTo(a.x + a.width, 0);
        expect(await area.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      };
      await width(1100);
      await expectPaneBounds(1100);
      const line = await divider.boundingBox();
      if (!line) throw new Error("divider bounds unavailable");
      await page.mouse.move(line.x + 0.5, line.y + 32);
      await page.mouse.down();
      await page.mouse.move(line.x - 500, line.y + 32);
      await page.mouse.up();
      await expect.poll(async () => (await pane.boundingBox())?.width).toBe(340);
      await expectPaneBounds(1100);
      await width(929);
      await expectPaneBounds(929);
      await expect.poll(async () => (await pane.boundingBox())?.width).toBe(340);
      await page.getByTestId("project-tab-conversation").click();
      await board.getByTestId("placeholder-s14-board").click();
      await width(928);
      await expect(divider).toHaveCount(0);
      await expect(pane).toBeHidden();
      await expect(board).toBeVisible();
      expect(await area.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    });

    test("compact conversation surface reaches the last candidate, notice and send control", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setProjects([
        ...MOCK_PROJECTS,
        ...Array.from({ length: 24 }, (_, i) => ({
          id: `additional-${i}`,
          name: `候補 ${i + 1}`,
          status: "active" as const,
          sort_order: i + 3,
        })),
      ]);
      mock.setMessages("conv-proj-alpha", [
        makeMessage({
          id: "mini-origin",
          conversation_id: "conv-proj-alpha",
          project_id: "proj-alpha",
        }),
      ]);
      const jobs = Array.from({ length: 8 }, (_, i) =>
        makeJob({
          job_id: `mini-job-${i}`,
          message_id: "mini-origin",
          status: "running",
          ended_at: null,
        }),
      );
      mock.setJobs("conv-proj-alpha", jobs);
      await page.goto("/");
      await page.getByTestId("open-mini-window-menu-conv-main").click();
      await page.getByRole("menuitem", { name: "Alpha プロジェクト" }).click();
      const mini = page.getByTestId("window-panel-conversation:conv-proj-alpha");
      const surface = mini.getByTestId("conversation-view-conv-proj-alpha");
      await expect(surface).toBeVisible();
      if (!vp.isAndroid) {
        // Fix the rendered conversation content box, not the app's window geometry store.
        await surface.evaluate((el) =>
          Object.assign(el.style, {
            height: "280px",
            width: "360px",
            flex: "none",
            boxSizing: "border-box",
          }),
        );
        await expect.poll(async () => (await surface.boundingBox())?.height).toBe(280);
        await expect.poll(async () => (await surface.boundingBox())?.width).toBe(360);
      }
      await expect(surface.getByTestId("job-cancel-mini-job-7")).toBeAttached();
      mock.setJobs(
        "conv-proj-alpha",
        jobs.map((job) => ({ ...job, status: "completed" })),
      );
      await triggerOnlineSync(page);
      const notices = surface.getByTestId("completed-notices-conv-proj-alpha");
      await expect(notices.getByRole("button", { name: "閉じる" })).toHaveCount(8);
      await expect
        .poll(() => notices.evaluate((el) => el.scrollHeight > el.clientHeight))
        .toBe(true);
      await notices.getByRole("button", { name: "閉じる" }).last().click();
      await expect(notices.getByRole("button", { name: "閉じる" })).toHaveCount(7);
      const menuButton = surface.getByTestId("open-mini-window-menu-conv-proj-alpha");
      await menuButton.click();
      const menu = surface.getByRole("menu", { name: "小窓で開く会話" });
      const last = menu.getByRole("menuitem", { name: "候補 24", exact: true });
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      await expect.poll(() => menu.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await menuButton.click();
      await surface.getByTestId("composer-recipient-conv-proj-alpha").selectOption("mem-alice");
      await surface.getByTestId("composer-input-conv-proj-alpha").fill("モック内の到達確認");
      const send = surface.getByTestId("composer-submit-conv-proj-alpha");
      await send.scrollIntoViewIfNeeded();
      await expect(send).toBeInViewport();
      await expect(send).toBeEnabled();
      expect(mock.postedMessages).toHaveLength(0);
    });

    test("S11 uses known expanded child jobs without starting conversation sync", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      const childId = "thread-alpha-1";
      mock.setMessages("conv-proj-alpha", [
        makeMessage({
          id: "msg-alpha-root",
          conversation_id: "conv-proj-alpha",
          project_id: "proj-alpha",
        }),
      ]);
      mock.setThreadReplyCounts("conv-proj-alpha", [
        {
          conversation_id: childId,
          root_message_id: "msg-alpha-root",
          reply_count: 2,
        },
      ]);
      const replies = ["known-job", "unobserved-job"].map((jobId, index) => ({
        ...makeMessage({
          id: `s11-${index}`,
          conversation_id: childId,
          project_id: "proj-alpha",
          server_seq: index + 1,
          turn_seq: index + 1,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          job_id: jobId,
          delivery_status: "completed",
        }),
        thread_title: "設計レビュー",
        thread_is_archived: 0 as const,
        root_message_id: "msg-alpha-root",
      }));
      mock.setMessages(childId, replies);
      mock.setJobs(childId, [
        makeJob({ job_id: "known-job", message_id: "s11-0", status: "manual_review" }),
      ]);
      mock.setThreadReplies({ initialPages: [replies] });
      await page.goto("/projects/proj-alpha");
      await page.getByTestId("project-tab-replies").click();
      await expect(page.getByTestId("thread-reply-row-s11-0")).not.toContainText("要確認停止");
      expect(mock.syncRequests.filter((item) => item.conversationId === childId)).toHaveLength(0);
      await page.getByTestId("project-tab-conversation").click();
      await page.getByTestId("thread-toggle-msg-alpha-root").click();
      await expect(page.getByTestId("job-status-item-known-job")).toContainText("ジョブ詳細");
      await expect(page.getByTestId("composer-input-thread-alpha-1")).toBeAttached();
      await page.getByTestId("project-tab-replies").click();
      await expect(page.getByTestId("thread-reply-row-s11-0")).toContainText("要確認停止");
      await expect(page.getByTestId("thread-reply-row-s11-1")).not.toContainText("要確認停止");
      const childrenBefore = mock.syncRequests.filter(
        (item) => item.conversationId === childId,
      ).length;
      await page.getByRole("button", { name: "最新を取得" }).click();
      await expect(page.getByTestId("thread-reply-row-s11-0")).toContainText("要確認停止");
      expect(mock.syncRequests.filter((item) => item.conversationId === childId)).toHaveLength(
        childrenBefore,
      );
    });

    test("child offset survives reflow and reopen in the same session", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      const id = "thread-main-1";
      mock.setMessages("conv-main", [makeMessage({ id: "msg-main-root" })]);
      mock.setThreadReplyCounts("conv-main", [
        {
          conversation_id: id,
          root_message_id: "msg-main-root",
          reply_count: 16,
        },
      ]);
      mock.setMessages(
        id,
        Array.from({ length: 16 }, (_, i) =>
          makeMessage({
            id: `offset-${i}`,
            conversation_id: id,
            server_seq: i + 1,
            turn_seq: i + 1,
            content_md: `行 ${i}\n\n折り返し確認用の本文`,
          }),
        ),
      );
      await page.goto("/");
      const toggle = page.getByTestId("thread-toggle-msg-main-root");
      await toggle.click();
      const list = page.getByTestId("thread-message-list-thread-main-1");
      const anchor = page.getByTestId("message-row-offset-7");
      await expect(anchor).toBeAttached();
      const offset = () =>
        anchor.evaluate((row) => {
          const viewport = row.closest("[data-sync-viewport]");
          if (!viewport) throw new Error("missing child viewport");
          return Math.round(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top);
        });
      await anchor.evaluate((row) => {
        const el = row.closest("[data-sync-viewport]");
        if (!el) throw new Error("missing child viewport");
        el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top + 12;
      });
      // 復元の実装上の許容は 1px（restoreScrollPosition の閾値）。小数レイアウトでは
      // 丸めた実測が ±1 ずれるため、厳密一致ではなく許容幅で「相対位置が保たれた」ことを見る。
      const offsetKept = async () => Math.abs((await offset()) + 12) <= 1;
      await expect.poll(offsetKept).toBe(true);
      await list.getByTestId("message-row-offset-0").evaluate((el) => {
        el.style.minHeight = "350px";
      });
      await expect.poll(offsetKept).toBe(true);
      await toggle.click();
      await expect(list).toHaveCount(0);
      await toggle.click();
      await expect(anchor).toBeAttached();
      await expect.poll(offsetKept).toBe(true);
      // 同じ ID を再利用する再構成後は、以前の -12px を引き継がない。
      const rebuilt = Array.from({ length: 16 }, (_, i) =>
        makeMessage({
          id: `offset-${i}`,
          conversation_id: id,
          server_seq: i + 1,
          turn_seq: i + 1,
          content_md: `再構成後 ${i}`,
        }),
      );
      mock.setMessages(id, rebuilt);
      mock.resetNextSync(id);
      await triggerOnlineSync(page);
      await expect(anchor).toContainText("再構成後 7");
      await toggle.click();
      await expect(list).toHaveCount(0);
      await toggle.click();
      await expect(anchor).toBeAttached();
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
      expect(await offsetKept()).toBe(false);
    });

    test("M to P to M shares the ongoing read and only one notice", async ({ context, page }) => {
      const mock = await installConversationMockApi(context);
      mock.setMessages("conv-main", [makeMessage({ id: "m" })]);
      mock.setJobs("conv-main", [makeJob({ job_id: "j", message_id: "m", status: "running" })]);
      await page.goto("/");
      const base = page.getByTestId("screen-s8-main-conversation");
      await expect(base.getByTestId("job-cancel-j")).toBeVisible();
      await base.getByTestId("open-mini-window-menu-conv-main").click();
      await base.getByRole("menuitem", { name: "Alpha プロジェクト" }).click();
      const project = page.getByTestId("window-panel-conversation:conv-proj-alpha");
      await expect(project).toBeVisible();
      const before = mock.syncRequests.filter((r) => r.conversationId === "conv-main").length;
      await project.getByTestId("open-mini-window-menu-conv-proj-alpha").click();
      await project.getByRole("menuitem", { name: "メイン会話" }).click();
      const mini = page.getByTestId("window-panel-conversation:conv-main");
      await expect(mini.getByTestId("job-cancel-j")).toBeAttached();
      await mini.getByTestId("composer-input-conv-main").fill("共有下書き");
      await expect(base.getByTestId("composer-input-conv-main")).toHaveValue("共有下書き");
      mock.setJobs("conv-main", [makeJob({ job_id: "j", message_id: "m", status: "completed" })]);
      await triggerOnlineSync(page);
      await expect(page.getByText("返答が完了しました", { exact: true })).toHaveCount(1);
      expect(mock.syncRequests.filter((r) => r.conversationId === "conv-main")).toHaveLength(
        before + 1,
      );
      await page
        .getByTestId(
          vp.isAndroid
            ? "window-sheet-back-conversation:conv-main"
            : "window-close-conversation:conv-main",
        )
        .click();
      await expect(mini).toHaveCount(0);
      await expect(base.getByTestId("composer-input-conv-main")).toHaveValue("共有下書き");
    });

    test("late ACK without online or an expanded thread wakes the accepted row", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mock.setPostRule(() => ({ kind: "hold", gate }));
      await page.goto("/");
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-bob");
      await page.getByTestId("composer-input-conv-main").fill("遅延受付");
      await page.getByTestId("composer-submit-conv-main").click();
      await expect.poll(() => mock.postedMessages.length).toBe(1);
      const id = mock.postedMessages[0]?.message_id;
      await expect(page.getByTestId(`message-row-local-${id}`)).toBeAttached();
      const before = mock.syncRequests.length;
      release();
      await expect(page.getByTestId(`message-row-${id}`)).toContainText("遅延受付");
      expect(mock.syncRequests.length).toBeGreaterThan(before);
      expect(mock.postedMessages).toHaveLength(1);
    });

    test("one, two and restored inline sessions settle, including typing and scrolling", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      const ids = ["thread-main-1", "late"];
      const roots = ["msg-main-root", "second"];
      mock.setThread("late", "second", true);
      mock.setMessages(
        "conv-main",
        roots.map((id, i) => makeMessage({ id, server_seq: i + 1, turn_seq: i + 1 })),
      );
      const counts = ids.map((id, i) => ({
        conversation_id: id,
        root_message_id: roots[i] ?? "",
        reply_count: 1,
      }));
      mock.setThreadReplyCounts("conv-main", counts);
      for (const id of ids)
        mock.setMessages(id, [makeMessage({ id: `body-${id}`, conversation_id: id })]);
      mock.setJobs("late", [
        makeJob({ job_id: "stop-me", message_id: "body-late", status: "running" }),
      ]);
      const settle = async () => {
        await page.waitForTimeout(350);
        const n = mock.syncRequests.length;
        await page.getByTestId("composer-input-conv-main").fill(`入力${n}`);
        await page.getByTestId("message-list-conv-main").evaluate((el) => {
          el.scrollTop = 0;
        });
        await page.waitForTimeout(450);
        expect(mock.syncRequests).toHaveLength(n);
      };
      await page.goto("/");
      for (const [i, root] of roots.entries()) {
        await page.getByTestId(`thread-toggle-${root}`).click();
        await expect(page.getByTestId(`message-row-body-${ids[i]}`)).toBeAttached();
        await settle();
      }
      await expect(page.getByTestId("conversation-readonly-late")).toBeAttached();
      await expect(page.getByTestId("composer-submit-late")).toHaveCount(0);
      await expect(page.getByTestId("job-cancel-stop-me")).toBeEnabled();
      await page.reload();
      await expect(page.getByTestId("message-row-body-late")).toBeAttached();
      await expect(page.getByTestId("message-row-body-thread-main-1")).toBeAttached();
      await settle();
      const child = "thread-main-1";
      await page.getByTestId(`composer-recipient-${child}`).selectOption("mem-alice");
      await page.getByTestId(`composer-input-${child}`).fill("返信追加");
      mock.setThreadReplyCounts(
        "conv-main",
        counts.map((row) => (row.conversation_id === child ? { ...row, reply_count: 2 } : row)),
      );
      await page.getByTestId(`composer-submit-${child}`).click();
      await expect(page.getByTestId("thread-toggle-msg-main-root")).toContainText("返信 2件");
      await settle();
    });

    test("R3 A: actual 403 link reaches an existing local row while sync is 503", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setPostRule(() => ({
        kind: "status",
        status: 403,
        body: { error: "forbidden", message: "送信禁止" },
      }));
      await page.goto("/");
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await page.getByTestId("composer-input-conv-main").fill("403の保留本文");
      await page.getByTestId("composer-submit-conv-main").click();
      await expect.poll(() => mock.postedMessages.length).toBe(1);
      const id = mock.postedMessages[0]?.message_id;
      if (!id) throw new Error("POST missing");
      const row = page.getByTestId(`message-row-local-${id}`);
      await row.getByRole("link", { name: "送信箱で対応する" }).click();
      let failures = 0;
      await page.route("**/api/v1/conversations/conv-main/sync*", async (route) => {
        failures++;
        await route.fulfill({ status: 503, json: { error: "unavailable" } });
      });
      await followOutboxLink(page, id, "403", "conv-main");
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      await expect(row).toHaveAttribute("data-row-kind", "local");
      await expect(row).toHaveAttribute("data-conversation", "conv-main");
      await triggerOnlineSync(page);
      await expect.poll(() => failures).toBeGreaterThanOrEqual(2);
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      await expect(page.getByText("指定されたメッセージを取得できませんでした")).toHaveCount(0);
    });

    // 409 の負例は、サーバーに同一 ID の確定行が実在する競合で成立させる。
    // 確定行がどこにも無い設定では S21 の確認が "found" にならず、409 リンク自体が
    // 描画されない（実フロー上の前提）。リンクを実フローで描画したうえで、着地側の
    // 読取だけを 503 にし、confirmed として到達できず local 行も代替されないことを示す。
    test("R3 A: 409 never substitutes a local row for a confirmed one", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setPostRule(() => ({
        kind: "conflict_with_server_body",
        serverBody: "確定した別の本文",
      }));
      await page.goto("/");
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await page.getByTestId("composer-input-conv-main").fill("未照合の入力");
      await page.getByTestId("composer-submit-conv-main").click();
      await expect.poll(() => mock.postedMessages.length).toBe(1);
      const id = mock.postedMessages[0]?.message_id;
      if (!id) throw new Error("POST missing");
      const local = page.getByTestId(`message-row-local-${id}`);
      await local.getByRole("link", { name: "送信箱で対応する" }).click();
      // S21 の実フロー：確認を押して "found" になって初めて 409 リンクが描画される。
      const outboxRow = page.getByTestId(`outbox-row-${id}`);
      await outboxRow.getByRole("button", { name: "既存の受付メッセージを確認する" }).click();
      await expect(page.getByTestId(`outbox-row-conflict-check-${id}`)).toContainText(
        "サーバーで受付済みのメッセージがあります",
      );
      let failures = 0;
      await page.route("**/api/v1/conversations/conv-main/sync*", async (route) => {
        failures++;
        await route.fulfill({ status: 503, json: { error: "unavailable" } });
      });
      await followOutboxLink(page, id, "409", "conv-main");
      await expect(page.getByText("指定されたメッセージを取得できませんでした")).toBeVisible();
      await expect.poll(() => failures).toBeGreaterThanOrEqual(1);
      await expect(local).toHaveAttribute("data-row-kind", "local");
      await expect(local).not.toBeFocused();
      const confirmed = page.getByTestId(`message-row-${id}`);
      if ((await confirmed.count()) > 0) await expect(confirmed).not.toBeFocused();
      await page.unroute("**/api/v1/conversations/conv-main/sync*");
      await page.getByRole("button", { name: "再試行", exact: true }).click();
      await expect(confirmed).toHaveAttribute("data-row-kind", "confirmed");
      await expect(confirmed).toBeFocused();
      await expect(confirmed).toBeInViewport();
    });

    test("R3 A: acked never substitutes a local row for a confirmed one", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setPostRule((_, payload) => ({
        kind: "status",
        status: 201,
        body: {
          ack: true,
          message_id: payload.message_id,
          job_ids: ["remote"],
          server_seq: 1,
          turn_seq: 1,
        },
      }));
      await page.goto("/");
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await page.getByTestId("composer-input-conv-main").fill("未照合の入力");
      await page.getByTestId("composer-submit-conv-main").click();
      await expect.poll(() => mock.postedMessages.length).toBe(1);
      const id = mock.postedMessages[0]?.message_id;
      if (!id) throw new Error("POST missing");
      const local = page.getByTestId(`message-row-local-${id}`);
      await expect(local).toContainText("同期中");
      await page.goto("/outbox");
      await followOutboxLink(page, id, "acked", "conv-main");
      await expect(page.getByText("指定されたメッセージを取得できませんでした")).toBeVisible();
      await expect(local).toHaveAttribute("data-row-kind", "local");
      await expect(local).not.toBeFocused();
      await expect(page.getByTestId(`message-row-${id}`)).toHaveCount(0);
      mock.setMessages("conv-main", [makeMessage({ id })]);
      await page.getByRole("button", { name: "再試行", exact: true }).click();
      const confirmed = page.getByTestId(`message-row-${id}`);
      await expect(confirmed).toHaveAttribute("data-row-kind", "confirmed");
      await expect(confirmed).toBeFocused();
      await expect(confirmed).toBeInViewport();
    });

    test("R3 B: real 409 child link overrides the saved offset through a delayed child refresh", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      const child = "thread-main-1";
      mock.setMessages("conv-main", [makeMessage({ id: "msg-main-root" })]);
      mock.setThreadReplyCounts("conv-main", [
        { root_message_id: "msg-main-root", conversation_id: child, reply_count: 80 },
      ]);
      mock.setMessages(
        child,
        Array.from({ length: 80 }, (_, i) =>
          makeMessage({
            id: `saved-${i}`,
            conversation_id: child,
            server_seq: i + 1,
            turn_seq: i + 1,
          }),
        ),
      );
      mock.setPostRule((_, payload) => {
        mock.setJobs(child, [
          makeJob({ job_id: "conflict", message_id: payload.message_id, turn_seq: 81 }),
        ]);
        return { kind: "conflict_with_server_body", serverBody: "確定した別の本文" };
      });
      await page.goto("/");
      await page.getByTestId("thread-toggle-msg-main-root").click();
      await page.getByTestId(`composer-recipient-${child}`).selectOption("mem-alice");
      await page.getByTestId(`composer-input-${child}`).fill("競合入力");
      await page.getByTestId(`composer-submit-${child}`).click();
      await expect.poll(() => mock.postedMessages.length).toBe(1);
      const id = mock.postedMessages[0]?.message_id;
      if (!id) throw new Error("POST missing");
      const local = page.getByTestId(`message-row-local-${id}`);
      await expect(local).toContainText("重複競合");
      await triggerOnlineSync(page);
      await expect(page.getByTestId(`message-row-${id}`)).toBeAttached();
      const list = page.getByTestId(`thread-message-list-${child}`);
      await list.evaluate((el) => {
        el.scrollTop = 50;
        el.dispatchEvent(new Event("scroll"));
      });
      await expect(page.getByTestId(`job-status-bar-${id}`)).not.toBeInViewport();
      // 実リンクのクリック。Playwright の自動スクロールで退避位置を再び末尾にしない。
      await local.getByRole("link", { name: "送信箱で対応する" }).evaluate((el) => {
        if (!(el instanceof HTMLAnchorElement)) throw new Error("not a link");
        el.click();
      });
      await expect(page).toHaveURL(/\/outbox(?:[?#].*)?$/);
      // S21 の実フロー：409 リンクは確認を押して "found" になって初めて描画される。
      const outboxRow = page.getByTestId(`outbox-row-${id}`);
      await outboxRow.getByRole("button", { name: "既存の受付メッセージを確認する" }).click();
      await expect(page.getByTestId(`outbox-row-conflict-check-${id}`)).toContainText(
        "サーバーで受付済みのメッセージがあります",
      );
      await followOutboxLink(page, id, "409", child);
      const target = page.getByTestId(`job-status-bar-${id}`);
      await expect(target).toBeFocused();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = false;
      mock.appendMessage(
        child,
        makeMessage({ id: "after-landing", conversation_id: child, turn_seq: 82, server_seq: 82 }),
      );
      mock.setSyncGate(async (entry) => {
        if (entry.conversationId === child) {
          waiting = true;
          await gate;
        }
      });
      try {
        await triggerOnlineSync(page);
        await expect.poll(() => waiting).toBe(true);
        await expect(target).toBeFocused();
      } finally {
        release();
      }
      await expect(page.getByTestId("message-row-after-landing")).toBeAttached();
      const final = await landingFrame(page, id, true);
      expect(final).toMatchObject({
        kind: "confirmed",
        conversation: child,
        row: true,
        status: true,
        focused: true,
        visible: true,
      });
      expect(final.frames.map((f) => f.id)).toEqual([
        `thread-message-list-${child}`,
        "message-list-conv-main",
      ]);
      await expect(local).not.toBeFocused();
    });

    test("R3 old-turn: ordered responses with per-read and two-frame evidence", async ({
      context,
      page,
    }, testInfo) => {
      const mock = await installConversationMockApi(context);
      mock.setTurnFilter();
      const rows = Array.from({ length: 80 }, (_, i) =>
        makeMessage({ id: `long-${i}`, server_seq: i + 1, turn_seq: i + 1 }),
      );
      mock.setMessages("conv-main", rows);
      mock.setJobs("conv-main", [
        makeJob({ job_id: "past", message_id: "long-0", status: "completed", turn_seq: 1 }),
      ]);
      mock.setThread("thread-main-1", "long-1");
      mock.setThread("last", "long-2");
      mock.setMessages(
        "last",
        rows.map((m) => ({ ...m, id: `child-${m.id}`, conversation_id: "last" })),
      );
      mock.setJobs("last", [
        makeJob({ job_id: "child-past", message_id: "child-long-0", turn_seq: 1 }),
      ]);
      const trace: SyncTrace[] = [];
      const samples: Awaited<ReturnType<typeof landingFrame>>[] = [];
      const pending: Array<{ entry: SyncTrace; release: () => void }> = [];
      mock.setSyncGate((entry) => {
        trace.push(entry);
        return new Promise<void>((release) => pending.push({ entry, release }));
      });
      try {
        for (const [id, conversation, job] of [
          ["long-0", "conv-main", "past"],
          ["child-long-0", "last", "child-past"],
        ] as const) {
          const child = conversation === "last";
          const begin = trace.length;
          await page.goto(`/?message=${id}`);
          // 1 回に 1 応答。最初の子→後方の子、対象ターンの返却→focus→遅れた子再読を固定。
          let sawFocus = false;
          let late: SyncTrace | undefined;
          await expect
            .poll(
              async () => {
                const frame = await landingFrame(page, id);
                samples.push(frame);
                sawFocus ||= frame.focused;
                const reads = trace.slice(begin);
                const targetRead = reads.find(
                  (r) =>
                    r.conversationId === conversation &&
                    r.turns.includes(1) &&
                    r.jobs.includes(job) &&
                    r.fulfilledAt,
                );
                const order = child ? ["conv-main", "thread-main-1", "last"] : ["conv-main"];
                const candidate = order
                  .map((key) => pending.findIndex((p) => p.entry.conversationId === key))
                  .find((i) => i >= 0);
                if (candidate !== undefined) {
                  const waiting = pending[candidate];
                  if (waiting) {
                    const { entry, release } = waiting;
                    const isLate = child && entry.conversationId === "last" && !!targetRead;
                    if (!isLate || sawFocus) {
                      pending.splice(candidate, 1);
                      if (isLate) late = entry;
                      release();
                    }
                  }
                }
                return (
                  !!targetRead && frame.focused && frame.visible && (!child || !!late?.fulfilledAt)
                );
              },
              { timeout: 5000, intervals: [16] },
            )
            .toBe(true);
          const final = await landingFrame(page, id, true);
          samples.push(final);
          expect(final).toMatchObject({
            row: true,
            status: true,
            focused: true,
            visible: true,
            kind: "confirmed",
            conversation,
          });
          expect(final.frames.map((f) => f.id)).toEqual(
            child
              ? ["thread-message-list-last", "message-list-conv-main"]
              : ["message-list-conv-main"],
          );
          if (child) {
            const first = trace.slice(begin).findIndex((r) => r.conversationId === "thread-main-1");
            expect(first).toBeGreaterThanOrEqual(0);
            expect(
              trace.slice(begin).findIndex((r) => r.conversationId === "last"),
            ).toBeGreaterThan(first);
          }
        }
        await expect(page.getByTestId("inline-thread-thread-main-1")).toHaveCount(0);
        await expect(page.getByTestId("inline-thread-last")).toBeAttached();
      } finally {
        mock.setSyncGate(null);
        for (const wait of pending.splice(0)) wait.release();
        await testInfo.attach("old-turn-order-and-focus", {
          contentType: "application/json",
          body: JSON.stringify({ trace, samples }, null, 2),
        });
      }
    });

    test("old-turn landing asks for the target snapshot, survives restore and finds later children", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setTurnFilter();
      const rows = Array.from({ length: 80 }, (_, i) =>
        makeMessage({ id: `long-${i}`, server_seq: i + 1, turn_seq: i + 1 }),
      );
      mock.setMessages("conv-main", rows);
      mock.setJobs("conv-main", [
        makeJob({ job_id: "past", message_id: "long-0", status: "completed", turn_seq: 1 }),
      ]);
      mock.setThread("thread-main-1", "long-1");
      mock.setThread("last", "long-2");
      mock.setMessages(
        "last",
        rows.map((m) => ({ ...m, id: `child-${m.id}`, conversation_id: "last" })),
      );
      mock.setJobs("last", [
        makeJob({ job_id: "child-past", message_id: "child-long-0", turn_seq: 1 }),
      ]);
      for (const id of ["long-0", "child-long-0"]) {
        await page.goto(`/?message=${id}`);
        const target = page.getByTestId(`job-status-bar-${id}`);
        await expect(target).toBeFocused();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        await expect(target).toBeInViewport();
        await expect(target).toBeFocused();
      }
      await expect(page.getByTestId("inline-thread-thread-main-1")).toHaveCount(0);
      await expect(page.getByTestId("inline-thread-last")).toBeAttached();
    });

    test("F-02: reload/navigation resubscription, thread restore, outbox merge & 409 separate, past-log scroll & jump-to-latest, partial cancelled & notice", async ({
      context,
      page,
    }) => {
      test.setTimeout(60_000);
      const mock = await installConversationMockApi(context);

      // 過去ログスクロールが確実にオーバーフローするよう複数発言＋中断本文＋到達通知を投入
      const seededMessages: MockMessage[] = [
        ...Array.from({ length: 10 }, (_, i) =>
          makeMessage({
            id: `msg-hist-${i + 1}`,
            server_seq: i + 1,
            turn_seq: i + 1,
            content_md: `過去ログメッセージ ${i + 1}\n\nスクロール高さを確保するための複数行本文です。`,
          }),
        ),
        makeMessage({
          id: "msg-main-root",
          server_seq: 11,
          turn_seq: 11,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          content_md: "分岐元の **完了済み** 返答",
          delivery_status: "completed",
        }),
        makeMessage({
          id: "msg-partial-1",
          server_seq: 12,
          turn_seq: 12,
          sender_type: "ai_member",
          sender_member_id: "mem-bob",
          content_md: "途中で停止された回収本文",
          delivery_status: "cancelled",
          job_id: "job-partial-1",
        }),
        makeMessage({
          id: "msg-notice-1",
          server_seq: 13,
          turn_seq: 12,
          sender_type: "system",
          sender_member_id: null,
          content_md: "",
          delivery_status: "completed",
          job_id: "job-partial-1",
          structured_actions_json: JSON.stringify({
            job_id: "job-partial-1",
            status: "cancelled",
            error_code: "user_cancelled",
            error_message: "停止要求により中断しました",
          }),
        }),
      ];
      mock.setMessages("conv-main", seededMessages);
      mock.setThreadReplyCounts("conv-main", [
        { conversation_id: "thread-main-1", root_message_id: "msg-main-root", reply_count: 1 },
      ]);
      mock.setMessages("thread-main-1", [
        makeMessage({
          id: "th-reply-1",
          conversation_id: "thread-main-1",
          server_seq: 1,
          turn_seq: 1,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          content_md: "スレッド内の初回返信",
          delivery_status: "completed",
        }),
      ]);

      let releaseNormalPost!: () => void;
      const normalPostGate = new Promise<void>((resolve) => {
        releaseNormalPost = resolve;
      });
      mock.setPostRule((_convId, payload) => {
        if (payload.content_md === "楽観統合メッセージ") {
          return { kind: "hold", gate: normalPostGate };
        }
        if (payload.content_md === "409競合ローカル本文") {
          return { kind: "conflict_with_server_body", serverBody: "サーバー受付済みの別内容" };
        }
        return { kind: "ok" };
      });

      await page.goto("/");
      await expect(page.getByTestId("conversation-view-conv-main")).toBeVisible();

      // 正常中断本文と到達記録の表示
      await expect(page.getByTestId("message-row-msg-partial-1")).toContainText(
        "中断済み（途中まで）",
      );
      await expect(page.getByTestId("message-row-msg-partial-1")).toContainText(
        "途中で停止された回収本文",
      );
      await expect(page.getByTestId("message-row-system-msg-notice-1")).toContainText("中断済み");
      await expect(page.getByTestId("message-row-system-msg-notice-1")).toContainText(
        "停止要求により中断しました",
      );

      // スレッドを展開
      await page.getByTestId("thread-toggle-msg-main-root").click();
      await expect(page.getByTestId("inline-thread-thread-main-1")).toBeVisible();
      await expect(page.getByTestId("message-row-th-reply-1")).toContainText(
        "スレッド内の初回返信",
      );

      // 1) 楽観行 → 確定行への統合
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await page.getByTestId("composer-input-conv-main").fill("楽観統合メッセージ");
      await page.getByTestId("composer-submit-conv-main").click();

      const optimisticRow = page
        .locator('[data-testid^="message-row-local-"]')
        .filter({ hasText: "楽観統合メッセージ" });
      await expect(optimisticRow).toBeVisible();

      releaseNormalPost();
      // 確定行へ統合され、ローカル行は消える（POST 完了を待ってから即時同期で照合）
      await expect
        .poll(() => mock.postedMessages.some((p) => p.content_md === "楽観統合メッセージ"))
        .toBe(true);
      await triggerOnlineSync(page);
      await expect(
        page
          .locator('[data-testid^="message-row-"]:not([data-testid^="message-row-local-"])')
          .filter({
            hasText: "楽観統合メッセージ",
          }),
      ).toBeVisible();
      await expect(optimisticRow).toHaveCount(0);

      // 2) 409 重複競合行は確定行と統合されず別枠のまま残る
      await page.getByTestId("composer-input-conv-main").fill("409競合ローカル本文");
      await page.getByTestId("composer-submit-conv-main").click();

      const conflictLocalRow = page
        .locator('[data-testid^="message-row-local-"]')
        .filter({ hasText: "409競合ローカル本文" });
      await expect(conflictLocalRow).toContainText("重複競合（別枠保持）", { timeout: 10_000 });

      await triggerOnlineSync(page);
      await expect(
        page
          .locator('[data-testid^="message-row-"]:not([data-testid^="message-row-local-"])')
          .filter({
            hasText: "サーバー受付済みの別内容",
          }),
      ).toBeVisible();
      await expect(conflictLocalRow).toBeVisible();

      // 3) 過去ログ閲覧位置の維持と「新着へ移動」導線
      const listEl = page.getByTestId("message-list-conv-main");
      await listEl.evaluate((el) => {
        el.scrollTop = 20;
        el.dispatchEvent(new Event("scroll"));
      });
      const scrollBefore = await listEl.evaluate((el) => el.scrollTop);
      expect(scrollBefore).toBeLessThan(100);

      mock.appendMessage(
        "conv-main",
        makeMessage({
          id: "msg-new-arrival",
          server_seq: 99,
          turn_seq: 99,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          content_md: "過去ログ閲覧中に届いた新着",
          delivery_status: "completed",
        }),
      );
      await triggerOnlineSync(page);

      await expect(page.getByTestId("message-row-msg-new-arrival")).toBeAttached();
      const jumpBtn = page.getByTestId("jump-to-latest-conv-main");
      await expect(jumpBtn).toBeVisible();
      const scrollAfterNew = await listEl.evaluate((el) => el.scrollTop);
      expect(Math.abs(scrollAfterNew - scrollBefore)).toBeLessThan(50);

      await jumpBtn.click();
      await expect(jumpBtn).toHaveCount(0);

      // 4) 画面切替（タスク → メイン会話）で同期位置から差分取得される
      const syncCountBeforeNav = mock.syncRequests.filter(
        (r) => r.conversationId === "conv-main",
      ).length;
      if (vp.isAndroid) {
        await page.getByTestId("c1-bottomnav").getByRole("link", { name: "タスク" }).click();
        await expect(page).toHaveURL(/\/tasks$/);
        await page.getByTestId("c1-bottomnav").getByRole("link", { name: "メイン会話" }).click();
      } else {
        await page.getByTestId("c1-sidebar").getByRole("link", { name: "タスク" }).click();
        await expect(page).toHaveURL(/\/tasks$/);
        await page.getByTestId("c1-sidebar").getByRole("link", { name: "メイン会話" }).click();
      }
      await expect(page.getByTestId("conversation-view-conv-main")).toBeVisible();
      await expect
        .poll(() =>
          mock.syncRequests
            .filter((r) => r.conversationId === "conv-main")
            .slice(syncCountBeforeNav)
            .some((r) => r.afterSeq >= 99),
        )
        .toBe(true);

      // 5) リロード後の再購読：メイン会話・展開中スレッド・409 ローカル行（実 IDB）が復元される
      await page.reload();
      await expect(page.getByTestId("conversation-view-conv-main")).toBeVisible();
      await expect(page.getByTestId("inline-thread-thread-main-1")).toBeVisible();
      await expect(page.getByTestId("message-row-th-reply-1")).toContainText(
        "スレッド内の初回返信",
      );
      await expect(page.getByTestId("message-row-msg-new-arrival")).toBeAttached();
      await expect(
        page
          .locator('[data-testid^="message-row-local-"]')
          .filter({ hasText: "409競合ローカル本文" }),
      ).toContainText("重複競合（別枠保持）");
    });

    test("F-03: displays main cross-reference job reason, reruns with cross_reference_project_id, and navigates to S9", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);

      mock.setMessages("conv-main", [
        makeMessage({
          id: "msg-xref-origin",
          server_seq: 1,
          turn_seq: 1,
          content_md: "全プロジェクトの進捗を横断確認してください",
          structured_actions_json: JSON.stringify({
            cross_reference_project_id: "proj-beta",
            recipients: [{ member_id: "mem-bob" }],
          }),
        }),
      ]);
      mock.setJobs("conv-main", [
        makeJob({
          job_id: "job-xref-unresumable",
          message_id: "msg-xref-origin",
          turn_seq: 1,
          status: "unresumable",
          error_code: "context_limit_exceeded",
          error_message: "横断参照パックが上限を超過したため対象プロジェクトを絞ってください",
        }),
      ]);

      await page.goto("/");
      await expect(page.getByTestId("conversation-view-conv-main")).toBeVisible();

      const statusBar = page.getByTestId("job-status-bar-msg-xref-origin");
      await expect(statusBar).toContainText("再開不能");
      await expect(statusBar).toContainText("横断参照対象：Beta プロジェクト");
      await expect(statusBar).toContainText(
        "理由：横断参照パックが上限を超過したため対象プロジェクトを絞ってください",
      );

      mock.setThread("thread-main-1", "msg-xref-origin");
      mock.setThreadReplyCounts("conv-main", [
        { conversation_id: "thread-main-1", root_message_id: "msg-xref-origin", reply_count: 0 },
      ]);
      await triggerOnlineSync(page);
      const actionsBox = page.getByTestId("s8-unresumable-actions-job-xref-unresumable");
      const follow = actionsBox.getByRole("button", { name: "スレッドで続ける" });
      await follow.click();
      const thread = page.getByTestId("inline-thread-thread-main-1");
      const childInput = thread.getByTestId("composer-input-thread-main-1");
      await expect(childInput).toBeFocused();
      await childInput.fill("スレッドの下書き");
      await follow.click();
      await expect(thread).toHaveCount(1);
      await expect(childInput).toBeFocused();
      await expect(childInput).toHaveValue("スレッドの下書き");

      // 対象プロジェクトを Alpha に絞って再実行 → POST に cross_reference_project_id が付与される
      await actionsBox.getByLabel("絞り込み対象プロジェクト").selectOption("proj-alpha");
      await actionsBox.getByRole("button", { name: "対象を絞って再実行" }).click();

      await expect
        .poll(() =>
          mock.postedMessages.find(
            (p) =>
              p.conversationId === "conv-main" &&
              p.cross_reference_project_id === "proj-alpha" &&
              p.recipients.length === 1 &&
              p.recipients[0]?.member_id === "mem-bob" &&
              p.content_md === "全プロジェクトの進捗を横断確認してください",
          ),
        )
        .toBeDefined();

      expect(mock.postedMessages).toHaveLength(1);
      await expect(statusBar).toContainText("横断参照パックの内訳は取得できません");
      // S9 への移動導線（「対象プロジェクトを開く」）
      await actionsBox.getByRole("link", { name: "対象プロジェクトを開く" }).click();
      await expect(page).toHaveURL(/\/projects\/proj-alpha$/);
      await expect(page.getByTestId("screen-s9-project-workspace")).toBeVisible();
      await expect(page.getByTestId("conversation-view-conv-proj-alpha")).toBeVisible();
    });

    test("O-06: displays partial cancelled body, body-less notice, and VM-stopped unrecovered job across pagination, visibility return, and pending outbox without loss/duplication/inversion", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setPageSize("conv-main", 2);

      mock.setMessages("conv-main", [
        makeMessage({ id: "m-1", server_seq: 1, turn_seq: 1, content_md: "起点1（正常中断）" }),
        makeMessage({
          id: "m-2-partial",
          server_seq: 2,
          turn_seq: 1,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          content_md: "正常中断で回収した途中本文",
          delivery_status: "cancelled",
          job_id: "job-1",
        }),
        makeMessage({ id: "m-3", server_seq: 3, turn_seq: 2, content_md: "起点2（本文なし終端）" }),
        makeMessage({
          id: "m-4-notice-nobody",
          server_seq: 4,
          turn_seq: 2,
          sender_type: "system",
          sender_member_id: null,
          content_md: "",
          delivery_status: "completed",
          job_id: "job-2",
          structured_actions_json: JSON.stringify({
            job_id: "job-2",
            status: "cancelled",
            error_code: "cancelled_before_output",
            error_message: "出力開始前に中断されました",
          }),
        }),
        makeMessage({ id: "m-5", server_seq: 5, turn_seq: 3, content_md: "起点3（VM停止未回収）" }),
        makeMessage({
          id: "m-6-notice-vmstop",
          server_seq: 6,
          turn_seq: 3,
          sender_type: "system",
          sender_member_id: null,
          content_md: "",
          delivery_status: "completed",
          job_id: "job-3",
          structured_actions_json: JSON.stringify({
            job_id: "job-3",
            status: "failed",
            error_code: "runner_down",
            error_message: "VM 停止のため本文を回収できませんでした",
          }),
        }),
      ]);

      mock.setJobs("conv-main", [
        makeJob({ job_id: "job-1", message_id: "m-1", turn_seq: 1, status: "cancelled" }),
        makeJob({
          job_id: "job-2",
          message_id: "m-3",
          turn_seq: 2,
          status: "cancelled",
          result_message_id: null,
        }),
        makeJob({
          job_id: "job-3",
          message_id: "m-5",
          turn_seq: 3,
          status: "failed",
          result_message_id: null,
          error_code: "runner_down",
          error_message: "VM 停止のため本文を回収できませんでした",
        }),
      ]);

      // 未達行を混在させるため POST は一時失敗（503）
      mock.setPostRule(() => ({
        kind: "status",
        status: 503,
        body: { error: "service_unavailable" },
      }));

      await page.goto("/");
      await expect(page.getByTestId("message-row-system-m-6-notice-vmstop")).toBeVisible();

      // 未達ローカル行を混在投入
      await page.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await page.getByTestId("composer-input-conv-main").fill("未達混在メッセージ");
      await page.getByTestId("composer-submit-conv-main").click();
      await expect(
        page
          .locator('[data-testid^="message-row-local-"]')
          .filter({ hasText: "未達混在メッセージ" }),
      ).toBeVisible();

      // 画面復帰＋差分追加（server_seq=7）
      mock.appendMessage(
        "conv-main",
        makeMessage({
          id: "m-7-after-return",
          server_seq: 7,
          turn_seq: 4,
          sender_type: "ai_member",
          sender_member_id: "mem-bob",
          content_md: "画面復帰後の差分返答",
          delivery_status: "completed",
        }),
      );
      await triggerOnlineSync(page);
      await expect(page.getByTestId("message-row-m-7-after-return")).toBeVisible();

      // 3ケースの表示確認
      await expect(page.getByTestId("message-row-m-2-partial")).toContainText(
        "中断済み（途中まで）",
      );
      await expect(page.getByTestId("job-status-bar-m-3")).toContainText("本文なし");
      await expect(page.getByTestId("message-row-system-m-4-notice-nobody")).toContainText(
        "出力開始前に中断されました",
      );
      await expect(page.getByTestId("message-row-system-m-6-notice-vmstop")).toContainText(
        "VM 停止のため本文を回収できませんでした",
      );

      // 欠落・重複・順序逆転がないこと（確定 7 件が昇順＋末尾に未達 1 件）
      const renderedIds = await page
        .locator('[data-testid="message-list-conv-main"] [data-message-id]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-message-id")));
      const expectedConfirmed = [
        "m-1",
        "m-2-partial",
        "m-3",
        "m-4-notice-nobody",
        "m-5",
        "m-6-notice-vmstop",
        "m-7-after-return",
      ];
      expect(renderedIds.slice(0, expectedConfirmed.length)).toEqual(expectedConfirmed);
      expect(renderedIds).toHaveLength(expectedConfirmed.length + 1);
      expect(new Set(renderedIds).size).toBe(renderedIds.length);
    });

    test("J-06: collects every status arrival record committed across page boundaries without omission and fetches delta from reconstructed cursor", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);
      mock.setPageSize("conv-main", 2);

      // 初期状態は seq 1〜3（1 ページ 2 件なので Page 1 は seq 1,2 を返し has_more: true）
      mock.setMessages("conv-main", [
        makeMessage({ id: "j06-m1", server_seq: 1, turn_seq: 1, content_md: "ジョブ起点1" }),
        makeMessage({
          id: "j06-notice-1",
          server_seq: 2,
          turn_seq: 1,
          sender_type: "system",
          content_md: "",
          delivery_status: "completed",
          structured_actions_json: JSON.stringify({
            job_id: "j06-job-1",
            status: "completed",
            error_message: "到達記録1",
          }),
        }),
        makeMessage({ id: "j06-m3", server_seq: 3, turn_seq: 2, content_md: "ジョブ起点2" }),
      ]);

      let injectedBetweenPages = false;
      mock.setOnSyncHook(({ conversationId, afterSeq }) => {
        // Page 1（after_seq=0）取得後、Page 2（after_seq=2）取得のタイミングで新たな状態到達記録（seq 4）が確定する順序を作る
        if (conversationId === "conv-main" && afterSeq === 2 && !injectedBetweenPages) {
          injectedBetweenPages = true;
          mock.appendMessage(
            "conv-main",
            makeMessage({
              id: "j06-notice-2",
              server_seq: 4,
              turn_seq: 2,
              sender_type: "system",
              content_md: "",
              delivery_status: "completed",
              structured_actions_json: JSON.stringify({
                job_id: "j06-job-2",
                status: "failed",
                error_message: "ページ境界間で確定した到達記録2",
              }),
            }),
          );
        }
      });

      await page.goto("/");
      await expect(page.getByTestId("message-row-system-j06-notice-2")).toBeVisible();

      // 期待する到達記録の集合と比較（欠落なし）
      const noticeIds = await page
        .locator('[data-testid^="message-row-system-"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-message-id")));
      expect(noticeIds.sort()).toEqual(["j06-notice-1", "j06-notice-2"]);

      // 再構築したカーソル（after_seq=4）から後続差分（seq=5）を取得できること
      mock.appendMessage(
        "conv-main",
        makeMessage({
          id: "j06-notice-3",
          server_seq: 5,
          turn_seq: 3,
          sender_type: "system",
          content_md: "",
          delivery_status: "completed",
          structured_actions_json: JSON.stringify({
            job_id: "j06-job-3",
            status: "cancelled",
            error_message: "カーソル復帰後の差分到達記録3",
          }),
        }),
      );
      await triggerOnlineSync(page);

      await expect(page.getByTestId("message-row-system-j06-notice-3")).toBeVisible();
      const afterSeqs = mock.syncRequests
        .filter((r) => r.conversationId === "conv-main")
        .map((r) => r.afterSeq);
      expect(afterSeqs).toContain(4);

      const finalNoticeIds = await page
        .locator('[data-testid^="message-row-system-"]')
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-message-id")));
      expect(finalNoticeIds.sort()).toEqual(["j06-notice-1", "j06-notice-2", "j06-notice-3"]);
    });

    test("S11 thread replies (load more, refresh, open thread) and conversation mini-window parallel exchange", async ({
      context,
      page,
    }) => {
      const mock = await installConversationMockApi(context);

      mock.setMessages("conv-proj-alpha", [
        makeMessage({
          id: "msg-alpha-root",
          conversation_id: "conv-proj-alpha",
          project_id: "proj-alpha",
          server_seq: 1,
          turn_seq: 1,
          content_md: "Alpha プロジェクトの分岐元メッセージ",
        }),
      ]);
      mock.setMessages("thread-alpha-1", [
        makeMessage({
          id: "reply-p1",
          conversation_id: "thread-alpha-1",
          project_id: "proj-alpha",
          server_seq: 1,
          turn_seq: 1,
          sender_type: "ai_member",
          sender_member_id: "mem-alice",
          content_md: "1ページ目の返信本文",
          delivery_status: "completed",
        }),
        makeMessage({
          id: "reply-p2",
          conversation_id: "thread-alpha-1",
          project_id: "proj-alpha",
          server_seq: 2,
          turn_seq: 2,
          sender_type: "ai_member",
          sender_member_id: "mem-bob",
          content_md: "2ページ目の返信本文",
          delivery_status: "completed",
        }),
        makeMessage({
          id: "reply-fresh",
          conversation_id: "thread-alpha-1",
          project_id: "proj-alpha",
          server_seq: 3,
          turn_seq: 3,
          sender_type: "user",
          sender_member_id: null,
          content_md: "最新取得で見える返信",
          delivery_status: "accepted",
        }),
      ]);

      mock.setThreadReplies({
        initialPages: [
          [
            {
              id: "reply-p1",
              conversation_id: "thread-alpha-1",
              project_id: "proj-alpha",
              server_seq: 1,
              turn_seq: 1,
              sender_type: "ai_member",
              sender_member_id: "mem-alice",
              content_md: "1ページ目の返信本文",
              delivery_status: "completed",
              job_id: null,
              created_at: "2026-12-15T01:10:00.000Z",
              updated_at: "2026-12-15T01:10:00.000Z",
              thread_title: "設計レビュー",
              thread_is_archived: 0,
              root_message_id: "msg-alpha-root",
            },
          ],
          [
            {
              id: "reply-p2",
              conversation_id: "thread-alpha-1",
              project_id: "proj-alpha",
              server_seq: 2,
              turn_seq: 2,
              sender_type: "ai_member",
              sender_member_id: "mem-bob",
              content_md: "2ページ目の返信本文",
              delivery_status: "completed",
              job_id: null,
              created_at: "2026-12-15T01:05:00.000Z",
              updated_at: "2026-12-15T01:05:00.000Z",
              thread_title: "設計レビュー",
              thread_is_archived: 0,
              root_message_id: "msg-alpha-root",
            },
          ],
        ],
        refreshedPage: [
          {
            id: "reply-fresh",
            conversation_id: "thread-alpha-1",
            project_id: "proj-alpha",
            server_seq: 3,
            turn_seq: 3,
            sender_type: "user",
            sender_member_id: null,
            content_md: "最新取得で見える返信",
            delivery_status: "accepted",
            job_id: null,
            created_at: "2026-12-15T01:20:00.000Z",
            updated_at: "2026-12-15T01:20:00.000Z",
            thread_title: "設計レビュー",
            thread_is_archived: 0,
            root_message_id: "msg-alpha-root",
          },
        ],
      });

      await page.goto("/projects/proj-alpha");
      await expect(page.getByTestId("screen-s9-project-workspace")).toBeVisible();

      // S11 タブへ切替 → 1 ページ目 → さらに読み込む → 最新を取得 → スレッドを開く
      await page.getByTestId("project-tab-replies").click();
      await expect(page.getByTestId("thread-reply-row-reply-p1")).toBeVisible();

      await page.getByTestId("thread-replies-load-more").click();
      await expect(page.getByTestId("thread-reply-row-reply-p2")).toBeVisible();

      mock.enableRefreshedThreadReplies();
      await page.getByTestId("thread-replies-refresh").click();
      await expect(page.getByTestId("thread-reply-row-reply-fresh")).toBeVisible();

      await page.getByTestId("open-thread-reply-reply-fresh").click();
      const expandedThread = page.getByTestId("inline-thread-thread-alpha-1");
      await expect(expandedThread).toBeVisible();
      await expect(expandedThread.getByTestId("message-row-reply-fresh")).toHaveClass(/ring-2/);

      const fresh = expandedThread.getByTestId("message-row-reply-fresh");
      await expect(fresh).toBeFocused();
      await page.getByTestId("project-tab-replies").click();
      await page.getByTestId("open-thread-reply-reply-fresh").click();
      await expect(fresh).toBeFocused();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(fresh).toBeInViewport();
      await expect(fresh).toBeFocused();

      // 会話小窓：メイン会話を小窓で開き、並行やり取りして閉じる
      await page.getByTestId("open-mini-window-menu-conv-proj-alpha").click();
      await page
        .getByTestId("mini-window-menu")
        .getByRole("menuitem", { name: "メイン会話" })
        .click();

      const miniPanel = page.getByTestId("window-panel-conversation:conv-main");
      await expect(miniPanel).toBeVisible();

      // 小窓側で送信
      await miniPanel.getByTestId("composer-recipient-conv-main").selectOption("mem-alice");
      await miniPanel.getByTestId("composer-input-conv-main").fill("小窓からの送信");
      await miniPanel.getByTestId("composer-submit-conv-main").click();
      await expect(
        miniPanel
          .locator('[data-testid^="message-row-"]:not([data-testid^="message-row-local-"])')
          .filter({ hasText: "小窓からの送信" }),
      ).toBeVisible();

      if (vp.isAndroid) {
        // Android は全画面シートのため戻ってからプロジェクト会話側へ送信
        await page.getByTestId("window-sheet-back-conversation:conv-main").click();
        await expect(miniPanel).toHaveCount(0);
      } else {
        // PC はフローティング小窓へ切替えた状態で背面のプロジェクト会話側でも並行送信し、その後閉じる
        await page.getByTestId("window-switch-floating-conversation:conv-main").click();
        const projPane = page.getByTestId("s9-conversation-pane");
        await projPane.getByTestId("composer-recipient-conv-proj-alpha").selectOption("mem-bob");
        await projPane
          .getByTestId("composer-input-conv-proj-alpha")
          .fill("背面プロジェクト会話への並行送信");
        await projPane.getByTestId("composer-submit-conv-proj-alpha").click();
        await expect(
          projPane
            .locator('[data-testid^="message-row-"]:not([data-testid^="message-row-local-"])')
            .filter({ hasText: "背面プロジェクト会話への並行送信" }),
        ).toBeVisible();

        await page.getByTestId("window-close-conversation:conv-main").click();
        await expect(miniPanel).toHaveCount(0);
      }

      if (vp.isAndroid) {
        const projPane = page.getByTestId("s9-conversation-pane");
        await projPane.getByTestId("composer-recipient-conv-proj-alpha").selectOption("mem-bob");
        await projPane
          .getByTestId("composer-input-conv-proj-alpha")
          .fill("プロジェクト会話への送信");
        await projPane.getByTestId("composer-submit-conv-proj-alpha").click();
        await expect(
          projPane
            .locator('[data-testid^="message-row-"]:not([data-testid^="message-row-local-"])')
            .filter({ hasText: "プロジェクト会話への送信" }),
        ).toBeVisible();
      }
    });
  });
}
