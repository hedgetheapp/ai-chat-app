import { defaultWebCryptoSha256Hex, generateUuidV7, type TaskStatus } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import {
  attachAuthor,
  type CompleteArtifact,
  type DocumentDetail,
  type DocumentWithAuthor,
  type LinkedDocumentItem,
  type LinkedTaskItem,
  type TaskDocumentLinkRow,
} from "../src/documents/types";
import { createApp } from "../src/index";
import { AUDIT_EVENT_TYPES } from "../src/observability/audit";
import { getTaskListVersion } from "../src/tasks/list-versions";
import type { TaskRow } from "../src/tasks/routes";
import { createHarness, type Harness, PUBLIC_ORIGIN, RUNNER_AUTH_TOKEN } from "./harness";

const hookTimeout = 120_000;
const testTimeout = 60_000;

let harness: Harness;
let app: ReturnType<typeof createApp>;
let cookie: string;
let clock = Date.parse("2026-12-13T01:00:00.000Z");
let opSeq = 0;

function tick(ms = 1000): number {
  clock += ms;
  return clock;
}

function nextId(): string {
  return generateUuidV7({
    timestampMs: tick(),
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

function nextOpId(prefix = "doc-op"): string {
  opSeq += 1;
  return `${prefix}-${opSeq}`;
}

async function rawApi<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
  runner = false,
): Promise<{ status: number; body: T }> {
  const response = await app.request(
    `${PUBLIC_ORIGIN}${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(runner
          ? { Authorization: `Bearer ${RUNNER_AUTH_TOKEN}` }
          : { Cookie: cookie, Origin: PUBLIC_ORIGIN }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    harness.env,
  );
  return { status: response.status, body: (await response.json()) as T };
}

async function api<T = unknown>(
  path: string,
  expectedStatus: number,
  method = "GET",
  body?: unknown,
  runner = false,
): Promise<T> {
  const { status, body: json } = await rawApi<T>(path, method, body, runner);
  expect(status, JSON.stringify(json)).toBe(expectedStatus);
  return json;
}

const seedTimestamp = "2026-12-13T00:00:00.000Z";

beforeAll(async () => {
  harness = await createHarness();
  app = createApp({ now: () => clock });

  const email = "b6-documents@example.com";
  const password = "owner-test-password-1234";
  const { user } = await createAuth(harness.env, { allowSignUp: true }).api.signUpEmail({
    body: { email, password, name: "Owner" },
  });

  const signIn = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(signIn.status).toBe(200);
  const session = signIn.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) {
    throw new Error("Missing session cookie");
  }
  cookie = session.split(";")[0] ?? "";

  const db = harness.appDb;
  await db.batch([
    db
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES ('owner', ?, 'Owner', ?, ?)`,
      )
      .bind(user.id, seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO ai_providers
           (id, provider_key, display_name, adapter_type,
            supports_model_selection, supports_effort_selection, supports_server_session,
            created_at, updated_at)
         VALUES ('prov-1', 'codex_exec', 'Codex', 'codex', 1, 1, 1, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db.prepare(
      `INSERT INTO ai_provider_models
           (id, provider_id, model_slug, display_name, allowed_efforts_json, is_default, is_enabled, sort_order)
         VALUES ('pm-model-1', 'prov-1', 'gpt-5-codex', 'GPT-5 Codex', '["low","medium","high"]', 1, 1, 0)`,
    ),
    db
      .prepare(
        `INSERT INTO ai_members
           (id, name, provider_id, default_model, default_effort, created_at, updated_at)
         VALUES ('member-1', 'Neon', 'prov-1', 'gpt-5-codex', 'medium', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-1', 'Project One', '', 'active', 0, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-2', 'Project Two', '', 'active', 1, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO project_members (id, project_id, member_id, created_at, updated_at)
         VALUES ('pm-1', 'proj-1', 'member-1', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
  ]);
}, hookTimeout);

afterAll(async () => {
  await harness?.dispose();
}, hookTimeout);

type ClaimResponse = {
  job: { id: string };
  lease_token: string;
  attempt_generation: number;
};

async function createAndClaimJob(projectId: string | null): Promise<{
  jobId: string;
  leaseToken: string;
  generation: number;
}> {
  const db = harness.appDb;
  const conversationId = nextId();
  const nowIso = new Date(tick()).toISOString();
  await db
    .prepare(
      `INSERT INTO conversations (id, scope_type, project_id, title, last_server_seq, created_at, updated_at)
       VALUES (?, ?, ?, 'Conv', 0, ?, ?)`,
    )
    .bind(conversationId, projectId ? "project" : "main", projectId, nowIso, nowIso)
    .run();

  const accepted = await api<{ job_ids: string[] }>(
    `/api/v1/conversations/${conversationId}/messages`,
    200,
    "POST",
    {
      message_id: nextId(),
      content_md: "成果物を作成してください",
      recipients: [{ member_id: "member-1" }],
    },
  );
  const jobId = accepted.job_ids[0];
  if (!jobId) {
    throw new Error("Missing job_id");
  }

  const claimed = await api<ClaimResponse>(
    "/api/v1/runner/jobs/claim",
    200,
    "POST",
    { runner_id: "runner-1", capabilities: ["codex_exec"] },
    true,
  );
  expect(claimed.job.id).toBe(jobId);

  await api(
    `/api/v1/runner/jobs/${jobId}/started`,
    200,
    "POST",
    { lease_token: claimed.lease_token, attempt_generation: claimed.attempt_generation },
    true,
  );

  return {
    jobId,
    leaseToken: claimed.lease_token,
    generation: claimed.attempt_generation,
  };
}

async function completeJobRequest(
  params: {
    jobId: string;
    leaseToken: string;
    generation: number;
    contentMd: string;
    actualModel?: string | null;
    artifact?: CompleteArtifact;
  },
  expectedStatus: number,
) {
  const resultId = `${params.jobId}:${params.generation}`;
  const outcome = {
    mode: "server_managed_aux",
    provider_session_id: "sess-1",
    discard_session_id: null,
    actual_model: params.actualModel ?? null,
    actual_effort: "high",
    observed_model: null,
    usage: { input_tokens: 10, output_tokens: 20, thinking_tokens: 0, total_tokens: 30 },
  };
  const hashInput: Record<string, unknown> = {
    content_md: params.contentMd,
    runtime_env_id: null,
    session_outcome: outcome,
  };
  if (params.artifact !== undefined) {
    hashInput.artifact = params.artifact;
  }
  const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
  const payload: Record<string, unknown> = { content_md: params.contentMd };
  if (params.artifact !== undefined) {
    payload.artifact = params.artifact;
  }
  return api(
    `/api/v1/runner/jobs/${params.jobId}/complete`,
    expectedStatus,
    "POST",
    {
      lease_token: params.leaseToken,
      attempt_generation: params.generation,
      result_id: resultId,
      payload_hash: payloadHash,
      payload,
      runtime_env_id: null,
      session_outcome: outcome,
    },
    true,
  );
}

describe("B6 ドキュメント領域・改訂案承認・双方向リンク・AI 成果物フック", () => {
  test(
    "N-01: 文書作成・冪等再送・一覧並び順・作成者現在名解決・フォールバック・後継連鎖",
    async () => {
      // 利用者文書作成（operation_id 冪等）
      const opId = nextOpId("create-doc");
      const createBody = {
        operation_id: opId,
        title: "設計メモ",
        content_md: "# 概要\n本文",
        project_id: "proj-1",
        doc_kind: "project_primary",
        doc_status: "canonical",
      };
      const created = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        createBody,
      );
      expect(created.document.doc_kind).toBe("project_primary");
      expect(created.document.doc_status).toBe("canonical");
      expect(created.document.is_pinned_context).toBe(0);
      expect(created.document.author).toEqual({
        type: "user",
        member_id: null,
        display_name: null,
        model_snapshot: null,
        effort_snapshot: null,
      });

      // 同一 operation_id・同内容の再送は 200 で保存済み応答を返す
      const replayed = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        200,
        "POST",
        createBody,
      );
      expect(replayed.document.id).toBe(created.document.id);

      // 同一 operation_id・異内容は 409 fingerprint_mismatch
      const mismatch = await api<{ error: string }>("/api/v1/documents", 409, "POST", {
        ...createBody,
        title: "別のタイトル",
      });
      expect(mismatch.error).toBe("fingerprint_mismatch");

      // ai_artifact は利用者作成で 400
      await api("/api/v1/documents", 400, "POST", {
        operation_id: nextOpId(),
        title: "不正種別",
        project_id: "proj-1",
        doc_kind: "ai_artifact",
      });

      // 存在しないプロジェクトは 404
      const missingProj = await api<{ error: string }>("/api/v1/documents", 404, "POST", {
        operation_id: nextOpId(),
        title: "不明プロジェクト",
        project_id: "no-such-proj",
      });
      expect(missingProj.error).toBe("project_not_found");

      // 明示 id 指定と衝突検出（409 document_id_conflict）
      const explicitId = nextId();
      await api("/api/v1/documents", 201, "POST", {
        operation_id: nextOpId(),
        id: explicitId,
        title: "未所属ノート",
      });
      const idConflict = await api<{ error: string }>("/api/v1/documents", 409, "POST", {
        operation_id: nextOpId(),
        id: explicitId,
        title: "衝突ノート",
      });
      expect(idConflict.error).toBe("document_id_conflict");

      // 未所属一覧
      const unaffiliated = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/documents/unaffiliated",
        200,
      );
      expect(unaffiliated.documents.some((d) => d.id === explicitId)).toBe(true);

      // pin 切り替えと並び順（pinned が先頭に来る）
      const pinned = await api<{ document: DocumentWithAuthor }>(
        `/api/v1/documents/${created.document.id}/pinned`,
        200,
        "POST",
        { expected_revision: 1, is_pinned_context: true },
      );
      expect(pinned.document.is_pinned_context).toBe(1);
      expect(pinned.document.revision).toBe(2);

      // 同じ値での pin 再送は revision を進めない
      const pinnedSame = await api<{ document: DocumentWithAuthor }>(
        `/api/v1/documents/${created.document.id}/pinned`,
        200,
        "POST",
        { expected_revision: 2, is_pinned_context: true },
      );
      expect(pinnedSame.document.revision).toBe(2);

      // 未所属文書は pin 不可（409 pin_not_allowed）
      const pinErr = await api<{ error: string }>(
        `/api/v1/documents/${explicitId}/pinned`,
        409,
        "POST",
        { expected_revision: 1, is_pinned_context: true },
      );
      expect(pinErr.error).toBe("pin_not_allowed");

      // AI 作成文書を直接 DB に用意し、メンバー改名後の現在名解決とスナップショット保持を確認
      const aiDocId = nextId();
      const nowIso = new Date(tick()).toISOString();
      await harness.appDb
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', 'AI下書き', 'body',
                   'ai_member', 'member-1', 'gpt-5-codex', 'high',
                   'draft', 0, 1, ?, ?)`,
        )
        .bind(aiDocId, nowIso, nowIso)
        .run();

      const beforeRename = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${aiDocId}`,
        200,
      );
      expect(beforeRename.document.author).toEqual({
        type: "ai_member",
        member_id: "member-1",
        display_name: "Neon",
        model_snapshot: "gpt-5-codex",
        effort_snapshot: "high",
      });

      // メンバー改名後に詳細を取得すると新しい現在名になり、スナップショットは維持される
      await harness.appDb
        .prepare("UPDATE ai_members SET name = 'Neon-Renamed' WHERE id = 'member-1'")
        .run();
      const afterRename = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${aiDocId}`,
        200,
      );
      expect(afterRename.document.author.display_name).toBe("Neon-Renamed");
      expect(afterRename.document.author.model_snapshot).toBe("gpt-5-codex");
      expect(afterRename.document.author.effort_snapshot).toBe("high");

      // メンバー名を戻す
      await harness.appDb
        .prepare("UPDATE ai_members SET name = 'Neon' WHERE id = 'member-1'")
        .run();

      // メンバー行が解決できない場合のフォールバック表記（HTTP 経路＋attachAuthor 直接検証）
      const orphanDocId = nextId();
      await harness.appDb
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', '孤立AI文書', 'body',
                   'ai_member', NULL, 'old-model', 'low',
                   'draft', 0, 1, ?, ?)`,
        )
        .bind(orphanDocId, nowIso, nowIso)
        .run();

      const orphanDetail = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${orphanDocId}`,
        200,
      );
      expect(orphanDetail.document.author.display_name).toBe("AI メンバー（ID：）");
      expect(orphanDetail.document.author.model_snapshot).toBe("old-model");

      const ghostAuthor = attachAuthor({
        ...orphanDetail.document,
        author_member_id: "ghost-member-99",
        author_member_name: null,
      });
      expect(ghostAuthor.author.display_name).toBe("AI メンバー（ID：ghost-member-99）");

      // プロジェクト文書一覧の並び（pinned 先頭）と include_archived 切替
      const projList = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/projects/proj-1/documents",
        200,
      );
      expect(projList.documents[0]?.id).toBe(created.document.id);

      // アーカイブと include_archived=true
      const archived = await api<{ document: DocumentWithAuthor }>(
        `/api/v1/documents/${aiDocId}/archive`,
        200,
        "POST",
        { expected_revision: 1 },
      );
      expect(archived.document.doc_status).toBe("archived");
      expect(archived.document.is_pinned_context).toBe(0);

      const listActive = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/projects/proj-1/documents",
        200,
      );
      expect(listActive.documents.some((d) => d.id === aiDocId)).toBe(false);

      const listAll = await api<{ documents: DocumentWithAuthor[] }>(
        "/api/v1/projects/proj-1/documents?include_archived=true",
        200,
      );
      expect(listAll.documents.some((d) => d.id === aiDocId)).toBe(true);

      // アーカイブ済みへの PATCH は 409 document_archived
      const patchArchived = await api<{ error: string }>(
        `/api/v1/documents/${aiDocId}`,
        409,
        "PATCH",
        { expected_revision: 2, title: "変更不可" },
      );
      expect(patchArchived.error).toBe("document_archived");
    },
    testTimeout,
  );

  test(
    "N-02 + D-02 + D-5b: 改訂案承認の正常系・pin継承選択・各種競合・監査記録・後継解決",
    async () => {
      const db = harness.appDb;

      // 元正本を作成して pin=1 にする
      const baseCreated = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextOpId(),
          title: "規約 v1",
          content_md: "旧本文",
          project_id: "proj-1",
          doc_kind: "project_primary",
          doc_status: "canonical",
        },
      );
      const basePinned = await api<{ document: DocumentWithAuthor }>(
        `/api/v1/documents/${baseCreated.document.id}/pinned`,
        200,
        "POST",
        { expected_revision: 1, is_pinned_context: true },
      );
      const baseId = basePinned.document.id;
      expect(basePinned.document.revision).toBe(2);

      // base_document_revision が NULL の改訂案 → 409 base_revision_missing
      const nullRevProposalId = nextId();
      const t0 = new Date(tick()).toISOString();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, doc_status,
             base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', '基準版欠落案', 'new',
                   'ai_member', 'member-1', 'proposal',
                   ?, NULL, 0, 1, ?, ?)`,
        )
        .bind(nullRevProposalId, baseId, t0, t0)
        .run();

      // base_document_id がある文書の promote は 409 use_approve_revision
      const promoteErr = await api<{ error: string }>(
        `/api/v1/documents/${nullRevProposalId}/promote`,
        409,
        "POST",
        { expected_revision: 1 },
      );
      expect(promoteErr.error).toBe("use_approve_revision");

      const nullRevErr = await api<{ error: string }>(
        `/api/v1/documents/${nullRevProposalId}/approve-revision`,
        409,
        "POST",
        {
          expected_proposal_revision: 1,
          expected_base_revision: 2,
          approval_message_id: "msg-null-rev",
        },
      );
      expect(nullRevErr.error).toBe("base_revision_missing");

      // base_document_revision 不一致（起案時 rev=1、現行 rev=2）→ 409 base_revision_mismatch
      const staleBaseProposalId = nextId();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, doc_status,
             base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', '古い基準版案', 'new',
                   'ai_member', 'member-1', 'proposal',
                   ?, 1, 0, 1, ?, ?)`,
        )
        .bind(staleBaseProposalId, baseId, t0, t0)
        .run();

      const mismatchErr = await api<{ error: string }>(
        `/api/v1/documents/${staleBaseProposalId}/approve-revision`,
        409,
        "POST",
        {
          expected_proposal_revision: 1,
          expected_base_revision: 2,
          approval_message_id: "msg-mismatch",
        },
      );
      expect(mismatchErr.error).toBe("base_revision_mismatch");

      // 失敗した承認では audit_logs に記録が残らない
      const auditsBefore = await db
        .prepare("SELECT * FROM audit_logs WHERE event_type = ? AND trace_id IN (?, ?)")
        .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, "msg-null-rev", "msg-mismatch")
        .all();
      expect(auditsBefore.results).toHaveLength(0);

      // 正常な改訂案 v2（base_document_revision = 2）を作成
      const proposalV2Id = nextId();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', '規約 v2', '改訂本文 v2',
                   'ai_member', 'member-1', 'gpt-5-codex', 'high',
                   'proposal', ?, 2, 0, 1, ?, ?)`,
        )
        .bind(proposalV2Id, baseId, t0, t0)
        .run();

      // 比較 API が proposal と base の全文＋author を返す
      const comparison = await api<{ proposal: DocumentWithAuthor; base: DocumentWithAuthor }>(
        `/api/v1/documents/${proposalV2Id}/revision-comparison`,
        200,
      );
      expect(comparison.proposal.id).toBe(proposalV2Id);
      expect(comparison.base.id).toBe(baseId);
      expect(comparison.proposal.author.display_name).toBe("Neon");

      // 照合後に元文書が更新された場合（expected_base_revision が古い）→ 409 で部分更新なし
      const staleExpected = await api<{ error: string }>(
        `/api/v1/documents/${proposalV2Id}/approve-revision`,
        409,
        "POST",
        {
          expected_proposal_revision: 1,
          expected_base_revision: 1,
          approval_message_id: "msg-stale-expected",
        },
      );
      expect(staleExpected.error).toBe("revision_conflict");

      // 正常承認（既定 inherit_pinned_context=true で pin=1 を引き継ぐ）
      const approved = await api<{
        document: DocumentWithAuthor;
        base_document: { id: string; revision: number; doc_status: string };
      }>(`/api/v1/documents/${proposalV2Id}/approve-revision`, 200, "POST", {
        expected_proposal_revision: 1,
        expected_base_revision: 2,
        approval_message_id: "msg-approve-v2",
      });
      expect(approved.document.doc_status).toBe("canonical");
      expect(approved.document.is_pinned_context).toBe(1);
      expect(approved.document.revision).toBe(2);
      expect(approved.base_document).toEqual({
        id: baseId,
        revision: 3,
        doc_status: "archived",
      });

      // 元正本は archived かつ is_pinned_context=0 になっている
      const baseAfter = await api<{ document: DocumentDetail }>(`/api/v1/documents/${baseId}`, 200);
      expect(baseAfter.document.doc_status).toBe("archived");
      expect(baseAfter.document.is_pinned_context).toBe(0);
      expect(baseAfter.document.successor_document_id).toBe(proposalV2Id);
      expect(baseAfter.document.latest_canonical_document_id).toBe(proposalV2Id);

      // D-5b: audit_logs に承認記録が1行だけ残る
      const auditRows = await db
        .prepare("SELECT * FROM audit_logs WHERE event_type = ? AND target_id = ?")
        .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, proposalV2Id)
        .all<{ trace_id: string; summary_json: string; actor_id: string }>();
      expect(auditRows.results).toHaveLength(1);
      expect(auditRows.results[0]?.trace_id).toBe("msg-approve-v2");
      expect(auditRows.results[0]?.actor_id).toBe("owner");
      const summary = JSON.parse(auditRows.results[0]?.summary_json ?? "{}") as Record<
        string,
        unknown
      >;
      expect(summary.base_document_id).toBe(baseId);
      expect(summary.approval_message_id).toBe("msg-approve-v2");
      expect(typeof summary.approved_at).toBe("string");
      expect(summary.inherit_pinned_context).toBe(true);

      // 承認の再送 → 409 で余分な更新なし・監査記録も増えない
      const replayApprove = await api<{ error: string }>(
        `/api/v1/documents/${proposalV2Id}/approve-revision`,
        409,
        "POST",
        {
          expected_proposal_revision: 1,
          expected_base_revision: 2,
          approval_message_id: "msg-approve-v2",
        },
      );
      expect(replayApprove.error).toBe("not_a_revision_proposal");
      const auditAfterReplay = await db
        .prepare("SELECT * FROM audit_logs WHERE event_type = ? AND target_id = ?")
        .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, proposalV2Id)
        .all();
      expect(auditAfterReplay.results).toHaveLength(1);

      // 2段階目の改訂案 v3 を inherit_pinned_context=false で承認 → 後継連鎖を確認
      const proposalV3Id = nextId();
      const t1 = new Date(tick()).toISOString();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, doc_status,
             base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', '規約 v3', '改訂本文 v3',
                   'ai_member', 'member-1', 'proposal',
                   ?, 2, 0, 1, ?, ?)`,
        )
        .bind(proposalV3Id, proposalV2Id, t1, t1)
        .run();

      const approvedV3 = await api<{ document: DocumentWithAuthor }>(
        `/api/v1/documents/${proposalV3Id}/approve-revision`,
        200,
        "POST",
        {
          expected_proposal_revision: 1,
          expected_base_revision: 2,
          inherit_pinned_context: false,
          approval_message_id: "msg-approve-v3",
        },
      );
      expect(approvedV3.document.doc_status).toBe("canonical");
      expect(approvedV3.document.is_pinned_context).toBe(0);

      // v1 の詳細から v2（直接後継）と v3（末端の現正本）の両方が解決される
      const v1Detail = await api<{ document: DocumentDetail }>(`/api/v1/documents/${baseId}`, 200);
      expect(v1Detail.document.successor_document_id).toBe(proposalV2Id);
      expect(v1Detail.document.latest_canonical_document_id).toBe(proposalV3Id);
    },
    testTimeout,
  );

  test(
    "N-03: 双方向リンクの追加・解除・冪等性・revision/一覧版連動・横断リンク",
    async () => {
      const scheduledDate = "2026-12-20";
      const taskCreated = await api<{ task: TaskRow; list_version: number }>(
        "/api/v1/tasks",
        201,
        "POST",
        {
          operation_id: nextOpId("task"),
          title: "リンク対象タスク",
          project_id: "proj-1",
          scheduled_date: scheduledDate,
        },
      );
      const taskId = taskCreated.task.id;
      const initialListVer = taskCreated.list_version;

      // 別プロジェクト（proj-2）の文書を作成（直接操作での横断リンク確認用）
      const otherProjDoc = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextOpId("doc"),
          title: "別プロジェクトの資料",
          project_id: "proj-2",
        },
      );
      const docId = otherProjDoc.document.id;

      // revision 不一致 → 409、部分更新なし
      const badRev = await api<{ error: string }>(
        `/api/v1/tasks/${taskId}/document-links`,
        409,
        "POST",
        { document_id: docId, expected_revision: 99 },
      );
      expect(badRev.error).toBe("revision_conflict");
      expect(await getTaskListVersion(harness.appDb, "user", scheduledDate)).toBe(initialListVer);

      // リンク追加（横断リンク成功）→ タスク revision と一覧版が同時に +1
      const linked = await api<{
        task: TaskRow;
        link: TaskDocumentLinkRow;
        list_version: number;
      }>(`/api/v1/tasks/${taskId}/document-links`, 201, "POST", {
        document_id: docId,
        expected_revision: 1,
      });
      expect(linked.task.revision).toBe(2);
      expect(linked.list_version).toBe(initialListVer + 1);
      expect(linked.link.link_type).toBe("manual");
      expect(linked.link.created_by_type).toBe("user");

      // タスク側・文書側の両方の一覧に現れる
      const taskLinks = await api<{ documents: LinkedDocumentItem[] }>(
        `/api/v1/tasks/${taskId}/document-links`,
        200,
      );
      expect(taskLinks.documents.map((d) => d.id)).toEqual([docId]);

      const docLinks = await api<{ tasks: LinkedTaskItem[] }>(
        `/api/v1/documents/${docId}/task-links`,
        200,
      );
      expect(docLinks.tasks).toHaveLength(1);
      expect(docLinks.tasks[0]?.id).toBe(taskId);
      expect(docLinks.tasks[0]?.task_status).toBe("todo" satisfies TaskStatus);
      expect(docLinks.tasks[0]?.owner_type).toBe("user");

      // 既存リンクの再追加（古い revision でも既存チェック優先で成功、版は進まない）
      const reAdd = await api<{ task: TaskRow; list_version: number }>(
        `/api/v1/tasks/${taskId}/document-links`,
        200,
        "POST",
        { document_id: docId, expected_revision: 1 },
      );
      expect(reAdd.task.revision).toBe(2);
      expect(reAdd.list_version).toBe(initialListVer + 1);

      // リンク解除（revision 不一致は 409 で部分更新なし）
      await api(`/api/v1/tasks/${taskId}/document-links/${docId}`, 409, "DELETE", {
        expected_revision: 1,
      });

      // リンク解除（正常）→ revision と一覧版が +1
      const removed = await api<{ task: TaskRow; removed: boolean; list_version: number }>(
        `/api/v1/tasks/${taskId}/document-links/${docId}`,
        200,
        "DELETE",
        { expected_revision: 2 },
      );
      expect(removed.removed).toBe(true);
      expect(removed.task.revision).toBe(3);
      expect(removed.list_version).toBe(initialListVer + 2);

      // 未存在リンクの再解除 → 成功で何も進まない
      const reRemove = await api<{ task: TaskRow; removed: boolean; list_version: number }>(
        `/api/v1/tasks/${taskId}/document-links/${docId}`,
        200,
        "DELETE",
        { expected_revision: 1 },
      );
      expect(reRemove.removed).toBe(false);
      expect(reRemove.task.revision).toBe(3);
      expect(reRemove.list_version).toBe(initialListVer + 2);

      // 両側の一覧から消えている
      const taskLinksAfter = await api<{ documents: LinkedDocumentItem[] }>(
        `/api/v1/tasks/${taskId}/document-links`,
        200,
      );
      expect(taskLinksAfter.documents).toHaveLength(0);
    },
    testTimeout,
  );

  test(
    "N-04: create-and-link の作成・冪等再送・内容不一致・解除後リンク欠落拒否",
    async () => {
      const scheduledDate = "2026-12-21";
      const taskCreated = await api<{ task: TaskRow; list_version: number }>(
        "/api/v1/tasks",
        201,
        "POST",
        {
          operation_id: nextOpId("task-cal"),
          title: "ノート同時作成タスク",
          project_id: "proj-1",
          scheduled_date: scheduledDate,
        },
      );
      const taskId = taskCreated.task.id;
      const listVerBefore = taskCreated.list_version;
      const docId = nextId();

      // 初回作成＋リンク
      const created = await api<{
        document: DocumentWithAuthor;
        task: TaskRow;
        link: TaskDocumentLinkRow;
        list_version: number;
      }>(`/api/v1/tasks/${taskId}/document-links/create-and-link`, 201, "POST", {
        document_id: docId,
        title: "作業メモ",
        content_md: "初期内容",
        expected_revision: 1,
      });
      expect(created.document.id).toBe(docId);
      expect(created.document.project_id).toBe("proj-1");
      expect(created.document.doc_kind).toBe("project_note");
      expect(created.document.doc_status).toBe("draft");
      expect(created.document.is_pinned_context).toBe(0);
      expect(created.task.revision).toBe(2);
      expect(created.list_version).toBe(listVerBefore + 1);

      // 再送（同 ID・同内容・リンク有り）→ 200 で重複なし、版も進まない
      const replayed = await api<{
        document: DocumentWithAuthor;
        task: TaskRow;
        list_version: number;
      }>(`/api/v1/tasks/${taskId}/document-links/create-and-link`, 200, "POST", {
        document_id: docId,
        title: "作業メモ",
        content_md: "初期内容",
        expected_revision: 1,
      });
      expect(replayed.document.id).toBe(docId);
      expect(replayed.task.revision).toBe(2);
      expect(replayed.list_version).toBe(listVerBefore + 1);

      // 同 ID・異内容 → 409 document_content_mismatch
      const contentMismatch = await api<{ error: string }>(
        `/api/v1/tasks/${taskId}/document-links/create-and-link`,
        409,
        "POST",
        {
          document_id: docId,
          title: "作業メモ",
          content_md: "書き換えた内容",
          expected_revision: 2,
        },
      );
      expect(contentMismatch.error).toBe("document_content_mismatch");

      // リンクを解除したあとに再送 → 409 document_link_missing（リンクを復活させない）
      await api(`/api/v1/tasks/${taskId}/document-links/${docId}`, 200, "DELETE", {
        expected_revision: 2,
      });
      const linkMissing = await api<{ error: string }>(
        `/api/v1/tasks/${taskId}/document-links/create-and-link`,
        409,
        "POST",
        {
          document_id: docId,
          title: "作業メモ",
          content_md: "初期内容",
          expected_revision: 3,
        },
      );
      expect(linkMissing.error).toBe("document_link_missing");
    },
    testTimeout,
  );

  test(
    "AI 成果物フック: draft/proposal 保存・フォールバック基準版・不正元正本 409・再送重複なし・artifact 無し互換",
    async () => {
      const db = harness.appDb;

      // 1. artifact 無しの complete（従来ハッシュ互換）
      const plainJob = await createAndClaimJob("proj-1");
      await completeJobRequest(
        {
          ...plainJob,
          contentMd: "通常の応答のみ",
        },
        200,
      );

      // 2. draft 成果物付き complete → ジョブ完了と同一単位で保存され、再送で重複しない
      const draftJob = await createAndClaimJob("proj-1");
      const draftArtifact: CompleteArtifact = {
        title: "AI 調査メモ",
        content_md: "調査結果",
        doc_status: "draft",
        base_document_id: null,
        base_document_revision: null,
      };
      await completeJobRequest(
        {
          ...draftJob,
          contentMd: "調査メモを保存しました",
          actualModel: "gpt-5.2-codex",
          artifact: draftArtifact,
        },
        200,
      );

      // 再送（リプレイ）→ 200 ACK、文書は重複しない
      await completeJobRequest(
        {
          ...draftJob,
          contentMd: "調査メモを保存しました",
          actualModel: "gpt-5.2-codex",
          artifact: draftArtifact,
        },
        200,
      );

      const savedDrafts = await db
        .prepare("SELECT * FROM documents WHERE title = 'AI 調査メモ'")
        .all<{
          doc_kind: string;
          author_type: string;
          author_member_id: string;
          author_model_snapshot: string;
          author_effort_snapshot: string;
          doc_status: string;
          is_pinned_context: number;
        }>();
      expect(savedDrafts.results).toHaveLength(1);
      expect(savedDrafts.results[0]?.doc_kind).toBe("ai_artifact");
      expect(savedDrafts.results[0]?.author_type).toBe("ai_member");
      expect(savedDrafts.results[0]?.author_member_id).toBe("member-1");
      expect(savedDrafts.results[0]?.author_model_snapshot).toBe("gpt-5.2-codex");
      expect(savedDrafts.results[0]?.author_effort_snapshot).toBe("medium");
      expect(savedDrafts.results[0]?.doc_status).toBe("draft");
      expect(savedDrafts.results[0]?.is_pinned_context).toBe(0);

      // 3. proposal 成果物：不正な元正本（別プロジェクト・非 canonical）は 409 でジョブが完了しない
      const otherProjCanonical = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextOpId(),
          title: "proj-2 正本",
          project_id: "proj-2",
          doc_status: "canonical",
        },
      );
      const sameProjDraft = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextOpId(),
          title: "proj-1 下書き",
          project_id: "proj-1",
          doc_status: "draft",
        },
      );

      const badProposalJob = await createAndClaimJob("proj-1");
      const crossProjErr = (await completeJobRequest(
        {
          ...badProposalJob,
          contentMd: "別プロジェクトへの改訂案",
          artifact: {
            title: "不正改訂案1",
            content_md: "body",
            doc_status: "proposal",
            base_document_id: otherProjCanonical.document.id,
            base_document_revision: 1,
          },
        },
        409,
      )) as { error: string };
      expect(crossProjErr.error).toBe("artifact_base_invalid");

      const nonCanonicalErr = (await completeJobRequest(
        {
          ...badProposalJob,
          contentMd: "下書きへの改訂案",
          artifact: {
            title: "不正改訂案2",
            content_md: "body",
            doc_status: "proposal",
            base_document_id: sameProjDraft.document.id,
            base_document_revision: 1,
          },
        },
        409,
      )) as { error: string };
      expect(nonCanonicalErr.error).toBe("artifact_base_invalid");

      // ジョブはまだ running のまま
      const stillRunning = await db
        .prepare("SELECT status FROM ai_jobs WHERE id = ?")
        .bind(badProposalJob.jobId)
        .first<{ status: string }>();
      expect(stillRunning?.status).toBe("running");

      // 4. 正当な proposal（宣言 base_document_revision とフォールバックの両方を確認）
      const validBase = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: nextOpId(),
          title: "AI改訂対象の正本",
          content_md: "v1",
          project_id: "proj-1",
          doc_status: "canonical",
        },
      );
      // 1回編集して revision=2 にする
      await api(`/api/v1/documents/${validBase.document.id}`, 200, "PATCH", {
        expected_revision: 1,
        content_md: "v2",
      });

      // 4a. 宣言値あり（base_document_revision: 2）
      await completeJobRequest(
        {
          ...badProposalJob,
          contentMd: "改訂案を作成しました（宣言版あり）",
          artifact: {
            title: "改訂案（宣言版あり）",
            content_md: "v3",
            doc_status: "proposal",
            base_document_id: validBase.document.id,
            base_document_revision: 2,
          },
        },
        200,
      );
      const savedDeclared = await db
        .prepare("SELECT base_document_id, base_document_revision FROM documents WHERE title = ?")
        .bind("改訂案（宣言版あり）")
        .first<{ base_document_id: string; base_document_revision: number }>();
      expect(savedDeclared).toEqual({
        base_document_id: validBase.document.id,
        base_document_revision: 2,
      });

      // 4b. 宣言値なし（null）→ 保存時点の元正本 revision（2）がフォールバック記録される
      const fallbackJob = await createAndClaimJob("proj-1");
      await completeJobRequest(
        {
          ...fallbackJob,
          contentMd: "改訂案を作成しました（フォールバック）",
          artifact: {
            title: "改訂案（フォールバック）",
            content_md: "v3-fb",
            doc_status: "proposal",
            base_document_id: validBase.document.id,
            base_document_revision: null,
          },
        },
        200,
      );
      const savedFallback = await db
        .prepare("SELECT base_document_id, base_document_revision FROM documents WHERE title = ?")
        .bind("改訂案（フォールバック）")
        .first<{ base_document_id: string; base_document_revision: number }>();
      expect(savedFallback).toEqual({
        base_document_id: validBase.document.id,
        base_document_revision: 2,
      });
    },
    testTimeout,
  );
});
