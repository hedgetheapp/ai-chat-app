import { defaultWebCryptoSha256Hex, generateUuidV7, type TaskStatus } from "@ai-chat-app/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import {
  attachAuthor,
  type CompleteArtifact,
  type DocumentDetail,
  type DocumentRow,
  type DocumentWithAuthor,
  type LinkedDocumentItem,
  type LinkedTaskItem,
  type TaskDocumentLinkRow,
} from "../src/documents/types";
import {
  buildApproveRevisionWriteBatch,
  buildCreateAndLinkWriteBatch,
} from "../src/documents/write-batches";
import { createApp } from "../src/index";
import { getJobCommitHandler } from "../src/jobs/registry";
import { buildCompleteBatch } from "../src/jobs/runner-api";
import type { JobRow } from "../src/jobs/shared";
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
    rawArtifact?: Record<string, unknown>;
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
  } else if (params.rawArtifact !== undefined) {
    hashInput.artifact = {
      title: typeof params.rawArtifact.title === "string" ? params.rawArtifact.title.trim() : "",
      content_md:
        typeof params.rawArtifact.content_md === "string" ? params.rawArtifact.content_md : "",
      doc_status: params.rawArtifact.doc_status ?? "draft",
      base_document_id: params.rawArtifact.base_document_id ?? null,
      base_document_revision: params.rawArtifact.base_document_revision ?? null,
    };
  }
  const payloadHash = await defaultWebCryptoSha256Hex(JSON.stringify(hashInput));
  const payload: Record<string, unknown> = { content_md: params.contentMd };
  if (params.rawArtifact !== undefined) {
    payload.artifact = params.rawArtifact;
  } else if (params.artifact !== undefined) {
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
      const proposalBefore = await api<{ content_md: string; author: { display_name: string } }>(
        `/api/v1/documents/${proposalV2Id}/revisions/1`,
        200,
      );
      expect(proposalBefore.content_md).toBe(comparison.proposal.content_md);
      expect(proposalBefore.author.display_name).toBe("Neon");
      const baseHistory = await api<{ current_revision: number }>(
        `/api/v1/documents/${baseId}/revisions`,
        200,
      );
      expect(baseHistory.current_revision).toBe(3);
      expect(
        await api(`/api/v1/documents/${baseId}/revisions/2/restore`, 409, "POST", {
          expected_revision: 3,
        }),
      ).toEqual({ error: "archived_document_readonly" });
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
    "AI 成果物フック: draft/proposal 保存・不正元正本 409・再送重複なし・artifact 無し互換",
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
    },
    testTimeout,
  );

  test(
    "S-01 回帰: 起案後に元正本が編集された場合、基準版未指定は 400 拒否・宣言値 5 のまま保存・現行 6 承認は base_revision_mismatch で無変更",
    async () => {
      const db = harness.appDb;

      // 元正本を作成し、revision 5 まで編集する
      const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
        operation_id: nextOpId("s01-base"),
        title: "S-01 元正本",
        content_md: "rev 1",
        project_id: "proj-1",
        doc_status: "canonical",
      });
      for (let rev = 1; rev < 5; rev += 1) {
        await api(`/api/v1/documents/${base.document.id}`, 200, "PATCH", {
          expected_revision: rev,
          content_md: `rev ${rev + 1}`,
        });
      }

      // revision 5 の状態で改訂案の起案ジョブを開始
      const job = await createAndClaimJob("proj-1");

      // 起案中に利用者が元正本を revision 6 に編集
      await api(`/api/v1/documents/${base.document.id}`, 200, "PATCH", {
        expected_revision: 5,
        content_md: "rev 6 by user",
      });

      // (a) base_document_revision 未指定 → 400 で拒否され、ジョブは完了しない・成果物も保存されない
      const missingRevErr = (await completeJobRequest(
        {
          ...job,
          contentMd: "基準版未指定の改訂案",
          rawArtifact: {
            title: "S-01 未指定案",
            content_md: "stale draft",
            doc_status: "proposal",
            base_document_id: base.document.id,
            base_document_revision: null,
          },
        },
        400,
      )) as { error: string };
      expect(missingRevErr.error).toBe("validation_error");

      const jobAfterReject = await db
        .prepare("SELECT status FROM ai_jobs WHERE id = ?")
        .bind(job.jobId)
        .first<{ status: string }>();
      expect(jobAfterReject?.status).toBe("running");

      const rejectedDoc = await db
        .prepare("SELECT id FROM documents WHERE title = 'S-01 未指定案'")
        .first<{ id: string }>();
      expect(rejectedDoc).toBeNull();

      // (b) 基準版 5 を明示して complete → 5 のまま保存される（現行 6 で上書きされない）
      await completeJobRequest(
        {
          ...job,
          contentMd: "基準版 5 の改訂案を保存しました",
          artifact: {
            title: "S-01 宣言版5案",
            content_md: "based on rev 5",
            doc_status: "proposal",
            base_document_id: base.document.id,
            base_document_revision: 5,
          },
        },
        200,
      );

      const savedProposal = await db
        .prepare(
          "SELECT id, doc_status, revision, base_document_id, base_document_revision FROM documents WHERE title = 'S-01 宣言版5案'",
        )
        .first<{
          id: string;
          doc_status: string;
          revision: number;
          base_document_id: string;
          base_document_revision: number;
        }>();
      expect(savedProposal).not.toBeNull();
      expect(savedProposal?.base_document_id).toBe(base.document.id);
      expect(savedProposal?.base_document_revision).toBe(5);

      // (c) 現行 revision 6 を期待値として承認 → 409 base_revision_mismatch、両文書・監査記録とも無変更
      const approveErr = await api<{
        error: string;
        base_document_revision: number;
        current_base_revision: number;
      }>(`/api/v1/documents/${savedProposal?.id}/approve-revision`, 409, "POST", {
        expected_proposal_revision: 1,
        expected_base_revision: 6,
        approval_message_id: nextId(),
      });
      expect(approveErr.error).toBe("base_revision_mismatch");
      expect(approveErr.base_document_revision).toBe(5);
      expect(approveErr.current_base_revision).toBe(6);

      const baseAfter = await db
        .prepare("SELECT doc_status, revision, content_md FROM documents WHERE id = ?")
        .bind(base.document.id)
        .first<{ doc_status: string; revision: number; content_md: string }>();
      expect(baseAfter).toEqual({
        doc_status: "canonical",
        revision: 6,
        content_md: "rev 6 by user",
      });

      const proposalAfter = await db
        .prepare("SELECT doc_status, revision, base_document_revision FROM documents WHERE id = ?")
        .bind(savedProposal?.id)
        .first<{ doc_status: string; revision: number; base_document_revision: number }>();
      expect(proposalAfter).toEqual({
        doc_status: "proposal",
        revision: 1,
        base_document_revision: 5,
      });

      const auditCount = await db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE event_type = ? AND target_id = ?")
        .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, savedProposal?.id)
        .first<{ cnt: number }>();
      expect(auditCount?.cnt).toBe(0);
    },
    testTimeout,
  );

  test(
    "I-01: 成果物の doc_status × base 組み合わせ契約（独立提案・議事録・既定 draft 受理／不正組み合わせ 400 拒否）",
    async () => {
      const db = harness.appDb;

      const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
        operation_id: nextOpId("i01-base"),
        title: "I-01 正本",
        project_id: "proj-1",
        doc_status: "canonical",
      });

      // 受理 1: doc_status 省略 → draft として受理
      const defaultDraftJob = await createAndClaimJob("proj-1");
      await completeJobRequest(
        {
          ...defaultDraftJob,
          contentMd: "既定 draft 成果物",
          rawArtifact: {
            title: "I-01 既定draft",
            content_md: "body",
          },
        },
        200,
      );
      const savedDefault = await db
        .prepare(
          "SELECT doc_status, base_document_id, base_document_revision FROM documents WHERE title = 'I-01 既定draft'",
        )
        .first<{
          doc_status: string;
          base_document_id: string | null;
          base_document_revision: number | null;
        }>();
      expect(savedDefault).toEqual({
        doc_status: "draft",
        base_document_id: null,
        base_document_revision: null,
      });

      // 受理 2: 独立提案（proposal + base NULL）
      const independentProposalJob = await createAndClaimJob("proj-1");
      await completeJobRequest(
        {
          ...independentProposalJob,
          contentMd: "独立提案",
          artifact: {
            title: "I-01 独立提案",
            content_md: "proposal body",
            doc_status: "proposal",
            base_document_id: null,
            base_document_revision: null,
          },
        },
        200,
      );
      const savedProposal = await db
        .prepare(
          "SELECT doc_status, base_document_id, base_document_revision FROM documents WHERE title = 'I-01 独立提案'",
        )
        .first<{
          doc_status: string;
          base_document_id: string | null;
          base_document_revision: number | null;
        }>();
      expect(savedProposal).toEqual({
        doc_status: "proposal",
        base_document_id: null,
        base_document_revision: null,
      });

      // 受理 3: 議事録（minutes + base NULL）
      const minutesJob = await createAndClaimJob("proj-1");
      await completeJobRequest(
        {
          ...minutesJob,
          contentMd: "議事録",
          artifact: {
            title: "I-01 議事録",
            content_md: "minutes body",
            doc_status: "minutes",
            base_document_id: null,
            base_document_revision: null,
          },
        },
        200,
      );
      const savedMinutes = await db
        .prepare(
          "SELECT doc_status, base_document_id, base_document_revision FROM documents WHERE title = 'I-01 議事録'",
        )
        .first<{
          doc_status: string;
          base_document_id: string | null;
          base_document_revision: number | null;
        }>();
      expect(savedMinutes).toEqual({
        doc_status: "minutes",
        base_document_id: null,
        base_document_revision: null,
      });

      // 拒否ケース（すべて 400 validation_error、ジョブは running のまま）
      const rejectJob = await createAndClaimJob("proj-1");
      const invalidCases: Array<{ label: string; rawArtifact: Record<string, unknown> }> = [
        {
          label: "draft + base_document_id",
          rawArtifact: {
            title: "I-01 不正1",
            content_md: "body",
            doc_status: "draft",
            base_document_id: base.document.id,
            base_document_revision: 1,
          },
        },
        {
          label: "minutes + base_document_id",
          rawArtifact: {
            title: "I-01 不正2",
            content_md: "body",
            doc_status: "minutes",
            base_document_id: base.document.id,
            base_document_revision: 1,
          },
        },
        {
          label: "base NULL + revision のみ",
          rawArtifact: {
            title: "I-01 不正3",
            content_md: "body",
            doc_status: "draft",
            base_document_id: null,
            base_document_revision: 1,
          },
        },
        {
          label: "proposal + base あり + revision なし",
          rawArtifact: {
            title: "I-01 不正4",
            content_md: "body",
            doc_status: "proposal",
            base_document_id: base.document.id,
            base_document_revision: null,
          },
        },
      ];

      for (const tc of invalidCases) {
        const res = (await completeJobRequest(
          {
            ...rejectJob,
            contentMd: tc.label,
            rawArtifact: tc.rawArtifact,
          },
          400,
        )) as { error: string };
        expect(res.error, tc.label).toBe("validation_error");
      }

      const rejectJobStatus = await db
        .prepare("SELECT status FROM ai_jobs WHERE id = ?")
        .bind(rejectJob.jobId)
        .first<{ status: string }>();
      expect(rejectJobStatus?.status).toBe("running");
    },
    testTimeout,
  );

  test(
    "S-02 決定的競合: create-and-link の4競合ケースで副作用ゼロ・DB 読み戻し検証",
    async () => {
      const db = harness.appDb;

      const createTask = async (title: string, scheduledDate: string): Promise<TaskRow> => {
        const res = await api<{ task: TaskRow }>("/api/v1/tasks", 201, "POST", {
          operation_id: nextOpId("s02-task"),
          title,
          project_id: "proj-1",
          scheduled_date: scheduledDate,
        });
        return res.task;
      };

      const readTaskRev = async (taskId: string) =>
        (
          await db
            .prepare("SELECT revision FROM tasks WHERE id = ?")
            .bind(taskId)
            .first<{ revision: number }>()
        )?.revision;

      const readLinksForDoc = async (docId: string) =>
        (
          await db
            .prepare(
              "SELECT task_id, document_id FROM task_document_links WHERE document_id = ? ORDER BY task_id",
            )
            .bind(docId)
            .all<{ task_id: string; document_id: string }>()
        ).results ?? [];

      // --- ケース 1: 同一 ID・異なるタスク・同一内容 ---
      {
        const dateA = "2026-12-21";
        const dateB = "2026-12-22";
        const taskA = await createTask("S02-1A", dateA);
        const taskB = await createTask("S02-1B", dateB);
        const sharedDocId = nextId();
        const verBBefore = await getTaskListVersion(db, "user", dateB);

        // タスク B の事前スナップショットでバッチを構築
        const staleBatchB = await buildCreateAndLinkWriteBatch(db, {
          taskId: taskB.id,
          documentId: sharedDocId,
          projectId: taskB.project_id,
          docKind: "project_note",
          title: "共通タイトル",
          contentMd: "共通本文",
          expectedRevision: taskB.revision,
          scheduledDate: dateB,
          ownerType: "user",
          nowIso: new Date(tick()).toISOString(),
        });

        // 先行してタスク A が同 ID・同内容で作成＋紐づけを確定
        await api(`/api/v1/tasks/${taskA.id}/document-links/create-and-link`, 201, "POST", {
          document_id: sharedDocId,
          title: "共通タイトル",
          content_md: "共通本文",
          expected_revision: taskA.revision,
        });

        // 古いバッチ B を実行 → 主キー競合でバッチ全体がロールバックされる
        await expect(db.batch(staleBatchB.statements)).rejects.toThrow(
          /UNIQUE constraint failed|SQLITE_CONSTRAINT/i,
        );

        // HTTP 応答（B6 §7 規則：内容一致・リンク無し → 409 document_link_missing）
        const httpErr = await api<{ error: string }>(
          `/api/v1/tasks/${taskB.id}/document-links/create-and-link`,
          409,
          "POST",
          {
            document_id: sharedDocId,
            title: "共通タイトル",
            content_md: "共通本文",
            expected_revision: taskB.revision,
          },
        );
        expect(httpErr.error).toBe("document_link_missing");

        // DB 読み戻し検証：文書は 1 行、リンクは A のみ、B の revision と一覧版は不変
        const docRow = await db
          .prepare("SELECT id, title, content_md, revision FROM documents WHERE id = ?")
          .bind(sharedDocId)
          .first<{ id: string; title: string; content_md: string; revision: number }>();
        expect(docRow).toEqual({
          id: sharedDocId,
          title: "共通タイトル",
          content_md: "共通本文",
          revision: 1,
        });
        expect(await readLinksForDoc(sharedDocId)).toEqual([
          { task_id: taskA.id, document_id: sharedDocId },
        ]);
        expect(await readTaskRev(taskA.id)).toBe(taskA.revision + 1);
        expect(await readTaskRev(taskB.id)).toBe(taskB.revision);
        expect(await getTaskListVersion(db, "user", dateB)).toBe(verBBefore);
      }

      // --- ケース 2: 同一 ID・異なるタスク・異内容 ---
      {
        const dateA = "2026-12-23";
        const dateB = "2026-12-24";
        const taskA = await createTask("S02-2A", dateA);
        const taskB = await createTask("S02-2B", dateB);
        const sharedDocId = nextId();
        const verBBefore = await getTaskListVersion(db, "user", dateB);

        const staleBatchB = await buildCreateAndLinkWriteBatch(db, {
          taskId: taskB.id,
          documentId: sharedDocId,
          projectId: taskB.project_id,
          docKind: "project_note",
          title: "Bのタイトル",
          contentMd: "Bの本文",
          expectedRevision: taskB.revision,
          scheduledDate: dateB,
          ownerType: "user",
          nowIso: new Date(tick()).toISOString(),
        });

        await api(`/api/v1/tasks/${taskA.id}/document-links/create-and-link`, 201, "POST", {
          document_id: sharedDocId,
          title: "Aのタイトル",
          content_md: "Aの本文",
          expected_revision: taskA.revision,
        });

        await expect(db.batch(staleBatchB.statements)).rejects.toThrow(
          /UNIQUE constraint failed|SQLITE_CONSTRAINT/i,
        );

        const httpErr = await api<{ error: string }>(
          `/api/v1/tasks/${taskB.id}/document-links/create-and-link`,
          409,
          "POST",
          {
            document_id: sharedDocId,
            title: "Bのタイトル",
            content_md: "Bの本文",
            expected_revision: taskB.revision,
          },
        );
        expect(httpErr.error).toBe("document_content_mismatch");

        const docRow = await db
          .prepare("SELECT title, content_md, revision FROM documents WHERE id = ?")
          .bind(sharedDocId)
          .first<{ title: string; content_md: string; revision: number }>();
        expect(docRow).toEqual({ title: "Aのタイトル", content_md: "Aの本文", revision: 1 });
        expect(await readLinksForDoc(sharedDocId)).toEqual([
          { task_id: taskA.id, document_id: sharedDocId },
        ]);
        expect(await readTaskRev(taskA.id)).toBe(taskA.revision + 1);
        expect(await readTaskRev(taskB.id)).toBe(taskB.revision);
        expect(await getTaskListVersion(db, "user", dateB)).toBe(verBBefore);
      }

      // --- ケース 3: 通常の POST /documents との同一 ID 競合 ---
      {
        const dateT = "2026-12-25";
        const taskT = await createTask("S02-3T", dateT);
        const sharedDocId = nextId();
        const verBefore = await getTaskListVersion(db, "user", dateT);

        const staleBatch = await buildCreateAndLinkWriteBatch(db, {
          taskId: taskT.id,
          documentId: sharedDocId,
          projectId: taskT.project_id,
          docKind: "project_note",
          title: "通常作成と同名",
          contentMd: "通常作成と同本文",
          expectedRevision: taskT.revision,
          scheduledDate: dateT,
          ownerType: "user",
          nowIso: new Date(tick()).toISOString(),
        });

        await api("/api/v1/documents", 201, "POST", {
          operation_id: nextOpId("s02-plain-doc"),
          id: sharedDocId,
          title: "通常作成と同名",
          content_md: "通常作成と同本文",
          project_id: "proj-1",
          doc_status: "draft",
        });

        await expect(db.batch(staleBatch.statements)).rejects.toThrow(
          /UNIQUE constraint failed|SQLITE_CONSTRAINT/i,
        );

        const httpErr = await api<{ error: string }>(
          `/api/v1/tasks/${taskT.id}/document-links/create-and-link`,
          409,
          "POST",
          {
            document_id: sharedDocId,
            title: "通常作成と同名",
            content_md: "通常作成と同本文",
            expected_revision: taskT.revision,
          },
        );
        expect(httpErr.error).toBe("document_link_missing");

        expect(await readLinksForDoc(sharedDocId)).toEqual([]);
        expect(await readTaskRev(taskT.id)).toBe(taskT.revision);
        expect(await getTaskListVersion(db, "user", dateT)).toBe(verBefore);
      }

      // --- ケース 4: 同一タスク・同一 ID の同時再送（成功扱いで重複なし） ---
      {
        const dateS = "2026-12-26";
        const taskS = await createTask("S02-4S", dateS);
        const sharedDocId = nextId();
        const verBefore = await getTaskListVersion(db, "user", dateS);

        // 2本目の同時リクエストが事前スナップショット（revision=1）でバッチを構築
        const concurrentBatch = await buildCreateAndLinkWriteBatch(db, {
          taskId: taskS.id,
          documentId: sharedDocId,
          projectId: taskS.project_id,
          docKind: "project_note",
          title: "同時再送ノート",
          contentMd: "同時再送本文",
          expectedRevision: taskS.revision,
          scheduledDate: dateS,
          ownerType: "user",
          nowIso: new Date(tick()).toISOString(),
        });

        // 1本目が先に確定（task revision: 1 -> 2, list_version: +1）
        const firstRes = await api<{
          document: DocumentWithAuthor;
          task: TaskRow;
          link: TaskDocumentLinkRow;
          list_version: number;
        }>(`/api/v1/tasks/${taskS.id}/document-links/create-and-link`, 201, "POST", {
          document_id: sharedDocId,
          title: "同時再送ノート",
          content_md: "同時再送本文",
          expected_revision: taskS.revision,
        });
        expect(firstRes.list_version).toBe(verBefore + 1);

        // 2本目の旧バッチを実行 → タスク revision 不一致で全 statement が changes 0（副作用なし）
        const staleResults = await db.batch(concurrentBatch.statements);
        for (const r of staleResults) {
          expect(r.meta.changes).toBe(0);
        }

        // HTTP 再送は 200 で既存結果を返し、重複や追加更新なし
        const retryRes = await api<{
          document: DocumentWithAuthor;
          task: TaskRow;
          link: TaskDocumentLinkRow;
          list_version: number;
        }>(`/api/v1/tasks/${taskS.id}/document-links/create-and-link`, 200, "POST", {
          document_id: sharedDocId,
          title: "同時再送ノート",
          content_md: "同時再送本文",
          expected_revision: taskS.revision,
        });
        expect(retryRes.document.id).toBe(sharedDocId);
        expect(retryRes.task.revision).toBe(taskS.revision + 1);
        expect(retryRes.list_version).toBe(verBefore + 1);

        expect(await readLinksForDoc(sharedDocId)).toEqual([
          { task_id: taskS.id, document_id: sharedDocId },
        ]);
        expect(await readTaskRev(taskS.id)).toBe(taskS.revision + 1);
        expect(await getTaskListVersion(db, "user", dateS)).toBe(verBefore + 1);
      }
    },
    testTimeout,
  );

  test(
    "M-01 & M-03: 後継手動アーカイブ時の直接後継解決・未承認案の誤認防止・POST /documents 固定 ID 競合リプレイ",
    async () => {
      const db = harness.appDb;

      // M-01: A -> B（承認）-> B を手動アーカイブ
      const docA = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
        operation_id: nextOpId("m01-a"),
        title: "M01 A",
        content_md: "A",
        project_id: "proj-1",
        doc_status: "canonical",
      });

      // 未承認の改訂案 P を作成して手動アーカイブしても、A の後継と誤認されない
      const unapprovedPId = nextId();
      const ts1 = new Date(tick()).toISOString();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', 'M01 未承認P', 'P',
                   'ai_member', 'member-1', 'gpt-5-codex', 'medium',
                   'proposal', ?, 1, 0, 1, ?, ?)`,
        )
        .bind(unapprovedPId, docA.document.id, ts1, ts1)
        .run();
      await api(`/api/v1/documents/${unapprovedPId}/archive`, 200, "POST", {
        expected_revision: 1,
      });

      const aBeforeApproval = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${docA.document.id}`,
        200,
      );
      expect(aBeforeApproval.document.successor_document_id).toBeNull();
      expect(aBeforeApproval.document.latest_canonical_document_id).toBeNull();

      // 正式な改訂案 B を作成して承認
      const docBId = nextId();
      const ts2 = new Date(tick()).toISOString();
      await db
        .prepare(
          `INSERT INTO documents (
             id, project_id, doc_kind, title, content_md,
             author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
             doc_status, base_document_id, base_document_revision,
             is_pinned_context, revision, created_at, updated_at
           )
           VALUES (?, 'proj-1', 'ai_artifact', 'M01 B', 'B',
                   'ai_member', 'member-1', 'gpt-5-codex', 'medium',
                   'proposal', ?, 1, 0, 1, ?, ?)`,
        )
        .bind(docBId, docA.document.id, ts2, ts2)
        .run();

      await api(`/api/v1/documents/${docBId}/approve-revision`, 200, "POST", {
        expected_proposal_revision: 1,
        expected_base_revision: 1,
        approval_message_id: nextId(),
      });

      // B を後継なしで手動アーカイブ
      await api(`/api/v1/documents/${docBId}/archive`, 200, "POST", {
        expected_revision: 2,
      });

      // A の詳細では直接の後継 B が維持され、latest_canonical は null になる
      const aAfterBArchived = await api<{ document: DocumentDetail }>(
        `/api/v1/documents/${docA.document.id}`,
        200,
      );
      expect(aAfterBArchived.document.successor_document_id).toBe(docBId);
      expect(aAfterBArchived.document.latest_canonical_document_id).toBeNull();

      // M-03: POST /documents 固定 ID 競合時、同一 operation_id + fingerprint はリプレイ、別 operation_id は 409
      const fixedId = nextId();
      const opId = nextOpId("m03-fixed");
      const firstCreate = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        201,
        "POST",
        {
          operation_id: opId,
          id: fixedId,
          title: "M03 固定ID文書",
          content_md: "body",
          project_id: "proj-1",
          doc_status: "draft",
        },
      );
      const replayCreate = await api<{ document: DocumentWithAuthor }>(
        "/api/v1/documents",
        200,
        "POST",
        {
          operation_id: opId,
          id: fixedId,
          title: "M03 固定ID文書",
          content_md: "body",
          project_id: "proj-1",
          doc_status: "draft",
        },
      );
      expect(replayCreate.document.id).toBe(firstCreate.document.id);

      const conflictCreate = await api<{ error: string }>("/api/v1/documents", 409, "POST", {
        operation_id: nextOpId("m03-other-op"),
        id: fixedId,
        title: "M03 固定ID文書",
        content_md: "body",
        project_id: "proj-1",
        doc_status: "draft",
      });
      expect(conflictCreate.error).toBe("document_id_conflict");
    },
    testTimeout,
  );

  test(
    "Q-02(a)(b): 承認バッチの決定的競合（全 changes 0・監査なし）および監査 INSERT 故障注入時の全体ロールバック",
    async () => {
      const db = harness.appDb;

      // (a) 決定的競合テスト：古いスナップショットで構築した承認バッチを競合コミット後に実行
      {
        const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
          operation_id: nextOpId("q02a-base"),
          title: "Q02a 元正本",
          content_md: "v1",
          project_id: "proj-1",
          doc_status: "canonical",
        });
        const proposalId = nextId();
        const ts = new Date(tick()).toISOString();
        await db
          .prepare(
            `INSERT INTO documents (
               id, project_id, doc_kind, title, content_md,
               author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
               doc_status, base_document_id, base_document_revision,
               is_pinned_context, revision, created_at, updated_at
             )
             VALUES (?, 'proj-1', 'ai_artifact', 'Q02a 改訂案', 'v2',
                     'ai_member', 'member-1', 'gpt-5-codex', 'medium',
                     'proposal', ?, 1, 0, 1, ?, ?)`,
          )
          .bind(proposalId, base.document.id, ts, ts)
          .run();

        // 元正本 rev=1, 改訂案 rev=1 のスナップショットで承認バッチを構築
        const staleBatch = buildApproveRevisionWriteBatch(db, {
          appUserId: "owner",
          proposalId,
          baseId: base.document.id,
          projectId: "proj-1",
          baseDocumentRevision: 1,
          expectedProposalRevision: 1,
          expectedBaseRevision: 1,
          inheritPinnedContext: true,
          approvalMessageId: nextId(),
          nowIso: new Date(tick()).toISOString(),
        });

        // 承認バッチ実行前に元正本が編集されて rev=2 に進む
        await api(`/api/v1/documents/${base.document.id}`, 200, "PATCH", {
          expected_revision: 1,
          content_md: "v1-edited",
        });

        // 旧スナップショットの承認バッチを実行 → 全 statement が changes 0
        const results = await db.batch(staleBatch.statements);
        for (const r of results) {
          expect(r.meta.changes).toBe(0);
        }

        // 監査記録なし・両文書不変
        const auditRow = await db
          .prepare("SELECT id FROM audit_logs WHERE event_type = ? AND target_id = ?")
          .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, proposalId)
          .first<{ id: string }>();
        expect(auditRow).toBeNull();

        const baseAfter = await db
          .prepare("SELECT doc_status, revision, content_md FROM documents WHERE id = ?")
          .bind(base.document.id)
          .first<{ doc_status: string; revision: number; content_md: string }>();
        expect(baseAfter).toEqual({
          doc_status: "canonical",
          revision: 2,
          content_md: "v1-edited",
        });

        const proposalAfter = await db
          .prepare("SELECT doc_status, revision FROM documents WHERE id = ?")
          .bind(proposalId)
          .first<{ doc_status: string; revision: number }>();
        expect(proposalAfter).toEqual({ doc_status: "proposal", revision: 1 });
      }

      // (b) 故障注入テスト：audit_logs への INSERT を失敗させるトリガーで全体ロールバックを検証
      {
        const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
          operation_id: nextOpId("q02b-base"),
          title: "Q02b 元正本",
          content_md: "v1",
          project_id: "proj-1",
          doc_status: "canonical",
        });
        await api(`/api/v1/documents/${base.document.id}/pinned`, 200, "POST", {
          is_pinned_context: true,
          expected_revision: 1,
        });

        const proposalId = nextId();
        const ts = new Date(tick()).toISOString();
        await db
          .prepare(
            `INSERT INTO documents (
               id, project_id, doc_kind, title, content_md,
               author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
               doc_status, base_document_id, base_document_revision,
               is_pinned_context, revision, created_at, updated_at
             )
             VALUES (?, 'proj-1', 'ai_artifact', 'Q02b 改訂案', 'v2',
                     'ai_member', 'member-1', 'gpt-5-codex', 'medium',
                     'proposal', ?, 2, 0, 1, ?, ?)`,
          )
          .bind(proposalId, base.document.id, ts, ts)
          .run();

        await db
          .prepare(
            `CREATE TRIGGER test_fail_audit_insert
             BEFORE INSERT ON audit_logs
             WHEN NEW.event_type = '${AUDIT_EVENT_TYPES.documentRevisionApproved}'
             BEGIN
               SELECT RAISE(ABORT, 'injected_audit_failure');
             END`,
          )
          .run();

        try {
          const batch = buildApproveRevisionWriteBatch(db, {
            appUserId: "owner",
            proposalId,
            baseId: base.document.id,
            projectId: "proj-1",
            baseDocumentRevision: 2,
            expectedProposalRevision: 1,
            expectedBaseRevision: 2,
            inheritPinnedContext: true,
            approvalMessageId: nextId(),
            nowIso: new Date(tick()).toISOString(),
          });

          await expect(db.batch(batch.statements)).rejects.toThrow(/injected_audit_failure/i);
        } finally {
          await db.prepare("DROP TRIGGER IF EXISTS test_fail_audit_insert").run();
        }

        // 両文書とも不変、監査記録 0 件
        const baseAfter = await db
          .prepare("SELECT doc_status, revision, is_pinned_context FROM documents WHERE id = ?")
          .bind(base.document.id)
          .first<{ doc_status: string; revision: number; is_pinned_context: number }>();
        expect(baseAfter).toEqual({
          doc_status: "canonical",
          revision: 2,
          is_pinned_context: 1,
        });

        const proposalAfter = await db
          .prepare("SELECT doc_status, revision, is_pinned_context FROM documents WHERE id = ?")
          .bind(proposalId)
          .first<{ doc_status: string; revision: number; is_pinned_context: number }>();
        expect(proposalAfter).toEqual({
          doc_status: "proposal",
          revision: 1,
          is_pinned_context: 0,
        });

        const auditCount = await db
          .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE event_type = ? AND target_id = ?")
          .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, proposalId)
          .first<{ cnt: number }>();
        expect(auditCount?.cnt).toBe(0);
      }
    },
    testTimeout,
  );

  test(
    "Q-04: 同一元正本への2改訂案の連続承認拒否／complete 事前検証後の元正本無効化で全体不変",
    async () => {
      const db = harness.appDb;

      // (a) 同じ元正本に対する2つの改訂案（P1, P2）の連続承認は2件目で拒否
      {
        const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
          operation_id: nextOpId("q04a-base"),
          title: "Q04a 元正本",
          content_md: "v1",
          project_id: "proj-1",
          doc_status: "canonical",
        });

        const p1Id = nextId();
        const p2Id = nextId();
        const ts = new Date(tick()).toISOString();
        for (const [id, title] of [
          [p1Id, "Q04a 改訂案1"],
          [p2Id, "Q04a 改訂案2"],
        ] as const) {
          await db
            .prepare(
              `INSERT INTO documents (
                 id, project_id, doc_kind, title, content_md,
                 author_type, author_member_id, author_model_snapshot, author_effort_snapshot,
                 doc_status, base_document_id, base_document_revision,
                 is_pinned_context, revision, created_at, updated_at
               )
               VALUES (?, 'proj-1', 'ai_artifact', ?, 'revised',
                       'ai_member', 'member-1', 'gpt-5-codex', 'medium',
                       'proposal', ?, 1, 0, 1, ?, ?)`,
            )
            .bind(id, title, base.document.id, ts, ts)
            .run();
        }

        // 1件目 P1 の承認は成功
        await api(`/api/v1/documents/${p1Id}/approve-revision`, 200, "POST", {
          expected_proposal_revision: 1,
          expected_base_revision: 1,
          approval_message_id: nextId(),
        });

        // 2件目 P2 の承認は元正本が archived 済みのため 409 base_not_canonical で拒否
        const err2 = await api<{ error: string }>(
          `/api/v1/documents/${p2Id}/approve-revision`,
          409,
          "POST",
          {
            expected_proposal_revision: 1,
            expected_base_revision: 1,
            approval_message_id: nextId(),
          },
        );
        expect(err2.error).toBe("base_not_canonical");

        // DB 検証：P1 は canonical、P2 は proposal のまま、元正本は archived、監査は P1 の 1 件のみ
        const rows = await db
          .prepare("SELECT id, doc_status, revision FROM documents WHERE id IN (?, ?, ?)")
          .bind(base.document.id, p1Id, p2Id)
          .all<Pick<DocumentRow, "id" | "doc_status" | "revision">>();
        const byId = new Map(rows.results.map((r) => [r.id, r]));
        expect(byId.get(base.document.id)).toEqual({
          id: base.document.id,
          doc_status: "archived",
          revision: 2,
        });
        expect(byId.get(p1Id)).toEqual({ id: p1Id, doc_status: "canonical", revision: 2 });
        expect(byId.get(p2Id)).toEqual({ id: p2Id, doc_status: "proposal", revision: 1 });

        const audits = await db
          .prepare(
            "SELECT target_id FROM audit_logs WHERE event_type = ? AND json_extract(summary_json, '$.base_document_id') = ?",
          )
          .bind(AUDIT_EVENT_TYPES.documentRevisionApproved, base.document.id)
          .all<{ target_id: string }>();
        expect(audits.results).toEqual([{ target_id: p1Id }]);
      }

      // (b) complete の事前検証後に元正本が無効化された場合、返信・セッション・ジョブ・成果物がすべて不変
      {
        const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
          operation_id: nextOpId("q04b-base"),
          title: "Q04b 元正本",
          content_md: "v1",
          project_id: "proj-1",
          doc_status: "canonical",
        });

        const claimed = await createAndClaimJob("proj-1");
        const jobRow = await db
          .prepare("SELECT * FROM ai_jobs WHERE id = ?")
          .bind(claimed.jobId)
          .first<JobRow>();
        if (!jobRow) {
          throw new Error("Missing claimed jobRow");
        }

        const handler = getJobCommitHandler(jobRow.job_type);
        if (!handler) {
          throw new Error("Missing job commit handler");
        }

        const msgCountBefore = (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?")
            .bind(jobRow.conversation_id)
            .first<{ cnt: number }>()
        )?.cnt;
        const sessionCountBefore = (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM ai_execution_sessions WHERE conversation_id = ?")
            .bind(jobRow.conversation_id)
            .first<{ cnt: number }>()
        )?.cnt;

        const nowIso = new Date(tick()).toISOString();
        const artifact: CompleteArtifact = {
          title: "Q04b 競合改訂案",
          content_md: "revised",
          doc_status: "proposal",
          base_document_id: base.document.id,
          base_document_revision: 1,
        };
        const statements = await buildCompleteBatch(
          db,
          jobRow,
          {
            ownership: { leaseToken: claimed.leaseToken, generation: claimed.generation },
            resultId: `${claimed.jobId}:${claimed.generation}`,
            payloadHash: "dummy-hash",
            content: "改訂案を作成しました",
            outcome: {
              mode: "server_managed_aux",
              provider_session_id: "sess-q04b",
              discard_session_id: null,
              actual_model: "gpt-5-codex",
              actual_effort: "medium",
              observed_model: null,
              usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, total_tokens: 2 },
            },
            runtimeEnvId: null,
            artifact,
          },
          {
            provider: { provider_key: "codex_exec", supports_server_session: 1 },
            handler,
            messageId: nextId(),
            newSessionId: nextId(),
            fingerprint: "fp-q04b",
            nowIso,
          },
        );

        // 事前検証通過後、バッチ実行前に元正本がアーカイブされて無効化される
        await api(`/api/v1/documents/${base.document.id}/archive`, 200, "POST", {
          expected_revision: 1,
        });

        // バッチ実行 → 全 statement の changes が 0
        const results = await db.batch(statements);
        for (const r of results) {
          expect(r.meta.changes).toBe(0);
        }

        // 返信メッセージ・セッション・ジョブ・成果物すべて不変
        const msgCountAfter = (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?")
            .bind(jobRow.conversation_id)
            .first<{ cnt: number }>()
        )?.cnt;
        const sessionCountAfter = (
          await db
            .prepare("SELECT COUNT(*) AS cnt FROM ai_execution_sessions WHERE conversation_id = ?")
            .bind(jobRow.conversation_id)
            .first<{ cnt: number }>()
        )?.cnt;
        const jobAfter = await db
          .prepare("SELECT status, result_message_id FROM ai_jobs WHERE id = ?")
          .bind(claimed.jobId)
          .first<{ status: string; result_message_id: string | null }>();
        const artifactAfter = await db
          .prepare("SELECT id FROM documents WHERE title = 'Q04b 競合改訂案'")
          .first<{ id: string }>();

        expect(msgCountAfter).toBe(msgCountBefore);
        expect(sessionCountAfter).toBe(sessionCountBefore);
        expect(jobAfter).toEqual({ status: "running", result_message_id: null });
        expect(artifactAfter).toBeNull();
      }
    },
    testTimeout,
  );

  test(
    "Q-06 回帰 & M-05: 未来の基準版宣言（現行5に対し宣言6）は complete 409 でジョブ未完了・承認バッチの基準版不一致は RangeError",
    async () => {
      const db = harness.appDb;

      // M-05: buildApproveRevisionWriteBatch は baseDocumentRevision !== expectedBaseRevision で RangeError
      expect(() =>
        buildApproveRevisionWriteBatch(db, {
          appUserId: "owner",
          proposalId: nextId(),
          baseId: nextId(),
          projectId: "proj-1",
          baseDocumentRevision: 5,
          expectedProposalRevision: 1,
          expectedBaseRevision: 6,
          inheritPinnedContext: false,
          approvalMessageId: nextId(),
          nowIso: new Date(tick()).toISOString(),
        }),
      ).toThrow(RangeError);

      // Q-06: 元正本を作成し、revision 5 まで進める
      const base = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
        operation_id: nextOpId("q06-base"),
        title: "Q-06 元正本",
        content_md: "rev 1",
        project_id: "proj-1",
        doc_status: "canonical",
      });
      for (let rev = 1; rev < 5; rev += 1) {
        await api(`/api/v1/documents/${base.document.id}`, 200, "PATCH", {
          expected_revision: rev,
          content_md: `rev ${rev + 1}`,
        });
      }

      const job = await createAndClaimJob("proj-1");

      // 現行 revision 5 に対して未来の基準版 6 を宣言 → 409 artifact_base_invalid
      const err = (await completeJobRequest(
        {
          ...job,
          contentMd: "未来の基準版を宣言した改訂案",
          artifact: {
            title: "Q-06 未来基準版案",
            content_md: "future base revision",
            doc_status: "proposal",
            base_document_id: base.document.id,
            base_document_revision: 6,
          },
        },
        409,
      )) as { error: string };
      expect(err.error).toBe("artifact_base_invalid");

      // ジョブは完了せず running のまま、成果物も保存されていない
      const jobAfter = await db
        .prepare("SELECT status, result_message_id FROM ai_jobs WHERE id = ?")
        .bind(job.jobId)
        .first<{ status: string; result_message_id: string | null }>();
      expect(jobAfter).toEqual({ status: "running", result_message_id: null });

      const artifactAfter = await db
        .prepare("SELECT id FROM documents WHERE title = 'Q-06 未来基準版案'")
        .first<{ id: string }>();
      expect(artifactAfter).toBeNull();
    },
    testTimeout,
  );

  test(
    "M-06: create-and-link 同一文書 ID を異なる2タスクから Promise.all 同時送信した HTTP レベルの競合応答分類と最終状態",
    async () => {
      const db = harness.appDb;

      const createTask = async (title: string, scheduledDate: string): Promise<TaskRow> => {
        const res = await api<{ task: TaskRow }>("/api/v1/tasks", 201, "POST", {
          operation_id: nextOpId("m06-task"),
          title,
          project_id: "proj-1",
          scheduled_date: scheduledDate,
        });
        return res.task;
      };

      const readTaskRev = async (taskId: string) =>
        (
          await db
            .prepare("SELECT revision FROM tasks WHERE id = ?")
            .bind(taskId)
            .first<{ revision: number }>()
        )?.revision;

      const cases: Array<{
        label: string;
        dateA: string;
        dateB: string;
        titleA: string;
        contentA: string;
        titleB: string;
        contentB: string;
      }> = [
        {
          label: "同内容",
          dateA: "2026-12-27",
          dateB: "2026-12-28",
          titleA: "M06 共通タイトル",
          contentA: "M06 共通本文",
          titleB: "M06 共通タイトル",
          contentB: "M06 共通本文",
        },
        {
          label: "異内容",
          dateA: "2026-12-29",
          dateB: "2026-12-30",
          titleA: "M06 Aタイトル",
          contentA: "M06 A本文",
          titleB: "M06 Bタイトル",
          contentB: "M06 B本文",
        },
      ];

      for (const tc of cases) {
        const taskA = await createTask(`M06-${tc.label}-A`, tc.dateA);
        const taskB = await createTask(`M06-${tc.label}-B`, tc.dateB);
        const verABefore = await getTaskListVersion(db, "user", tc.dateA);
        const verBBefore = await getTaskListVersion(db, "user", tc.dateB);
        const sharedDocId = nextId();

        const [resA, resB] = await Promise.all([
          rawApi<{ error?: string; document?: DocumentWithAuthor }>(
            `/api/v1/tasks/${taskA.id}/document-links/create-and-link`,
            "POST",
            {
              document_id: sharedDocId,
              title: tc.titleA,
              content_md: tc.contentA,
              expected_revision: taskA.revision,
            },
          ),
          rawApi<{ error?: string; document?: DocumentWithAuthor }>(
            `/api/v1/tasks/${taskB.id}/document-links/create-and-link`,
            "POST",
            {
              document_id: sharedDocId,
              title: tc.titleB,
              content_md: tc.contentB,
              expected_revision: taskB.revision,
            },
          ),
        ]);

        const entries = [
          {
            task: taskA,
            date: tc.dateA,
            verBefore: verABefore,
            title: tc.titleA,
            content: tc.contentA,
            res: resA,
          },
          {
            task: taskB,
            date: tc.dateB,
            verBefore: verBBefore,
            title: tc.titleB,
            content: tc.contentB,
            res: resB,
          },
        ];

        const winners = entries.filter((e) => e.res.status === 201);
        expect(winners, JSON.stringify({ resA, resB })).toHaveLength(1);
        const winner = winners[0];
        const loser = entries.find((e) => e !== winner);
        if (!winner || !loser) {
          throw new Error("Expected exactly one winner and one loser");
        }

        // 敗者の応答は規則に基づく分類（既存結果の成功、または 409 document_link_missing / document_content_mismatch）
        if (loser.res.status === 409) {
          expect(["document_link_missing", "document_content_mismatch"]).toContain(
            loser.res.body.error,
          );
        } else {
          expect(loser.res.status).toBe(200);
        }

        // 最終状態検証：文書は 1 行だけ、勝者タスクのみリンク・revision+1・一覧版+1、敗者タスクは不変
        const docs = (
          await db
            .prepare("SELECT id, title, content_md, revision FROM documents WHERE id = ?")
            .bind(sharedDocId)
            .all<{ id: string; title: string; content_md: string; revision: number }>()
        ).results;
        expect(docs).toEqual([
          {
            id: sharedDocId,
            title: winner.title,
            content_md: winner.content,
            revision: 1,
          },
        ]);

        const links = (
          await db
            .prepare(
              "SELECT task_id, document_id FROM task_document_links WHERE document_id = ? ORDER BY task_id",
            )
            .bind(sharedDocId)
            .all<{ task_id: string; document_id: string }>()
        ).results;
        expect(links).toEqual([{ task_id: winner.task.id, document_id: sharedDocId }]);

        expect(await readTaskRev(winner.task.id)).toBe(winner.task.revision + 1);
        expect(await getTaskListVersion(db, "user", winner.date)).toBe(winner.verBefore + 1);

        expect(await readTaskRev(loser.task.id)).toBe(loser.task.revision);
        expect(await getTaskListVersion(db, "user", loser.date)).toBe(loser.verBefore);
      }
    },
    testTimeout,
  );
});

describe("W2-N1 authenticated note history", () => {
  async function note() {
    const res = await api<{ document: DocumentWithAuthor }>("/api/v1/documents", 201, "POST", {
      operation_id: nextOpId("history"),
      title: "Memo",
      content_md: "alpha\nbeta",
    });
    return { path: `/api/v1/documents/${res.document.id}`, id: res.document.id };
  }
  type Page = {
    document_id: string;
    current_revision: number;
    next_before_revision: number | null;
    revisions: Array<{
      revision: number;
      title: string;
      added_lines: number;
      removed_lines: number;
      restored_from_revision: number | null;
    }>;
  };

  test(
    "identical full/partial autosave never adds a revision; stale no-op still conflicts",
    async () => {
      const { path } = await note();
      for (const fields of [
        { title: "Memo", content_md: "alpha\nbeta" },
        { title: "Memo" },
        { content_md: "alpha\nbeta" },
      ]) {
        const same = await api<{ document: DocumentWithAuthor }>(path, 200, "PATCH", {
          expected_revision: 1,
          ...fields,
        });
        expect(same.document.revision).toBe(1);
      }
      expect((await api<Page>(`${path}/revisions`, 200)).revisions).toHaveLength(1);
      expect(await api(path, 409, "PATCH", { expected_revision: 2, title: "Memo" })).toEqual({
        error: "revision_conflict",
        current_revision: 1,
      });
    },
    testTimeout,
  );

  test(
    "API pages metadata only, reads full snapshots, restores non-destructively and refuses stale writes",
    async () => {
      const { path, id } = await note();
      const edited = await api<{ document: DocumentWithAuthor }>(path, 200, "PATCH", {
        expected_revision: 1,
        title: "Next",
        content_md: "beta\ngamma",
      });
      expect(edited.document.revision).toBe(2);
      const page = await api<Page>(`${path}/revisions?limit=1`, 200);
      expect(page).toMatchObject({
        document_id: id,
        current_revision: 2,
        next_before_revision: 2,
        revisions: [{ revision: 2, title: "Next", added_lines: 1, removed_lines: 1 }],
      });
      expect(page.revisions[0]).not.toHaveProperty("content_md");
      const previous = await api<Page>(`${path}/revisions?limit=1&before_revision=2`, 200);
      expect(previous).toMatchObject({
        next_before_revision: null,
        revisions: [{ revision: 1, title: "Memo", added_lines: 2, removed_lines: 0 }],
      });
      expect(await api(`${path}/revisions/1`, 200)).toMatchObject({
        revision: 1,
        content_md: "alpha\nbeta",
        author: { type: "user" },
      });
      await api(`${path}/revisions/99`, 404);
      await api(`${path}/revisions/99/restore`, 404, "POST", { expected_revision: 2 });
      await api(`${path}/revisions/1/restore`, 400, "POST", {});
      await api(`${path}/revisions?limit=0`, 400);
      const restore = await api<{ document: DocumentDetail }>(
        `${path}/revisions/1/restore`,
        200,
        "POST",
        { expected_revision: 2 },
      );
      expect(restore.document).toMatchObject({
        id,
        revision: 3,
        title: "Memo",
        content_md: "alpha\nbeta",
        base_document: null,
      });
      const conflict = await api(`${path}/revisions/1/restore`, 409, "POST", {
        expected_revision: 2,
      });
      expect(conflict).toEqual({ error: "revision_conflict", current_revision: 3 });
      const after = await api<Page>(`${path}/revisions`, 200);
      expect(after.revisions.map((r) => [r.revision, r.restored_from_revision])).toEqual([
        [3, 1],
        [2, null],
        [1, null],
      ]);
      expect(await api(`${path}/revisions/2`, 200)).toMatchObject({ content_md: "beta\ngamma" });
    },
    testTimeout,
  );

  test(
    "two saves for one revision leave exactly one new snapshot matching the winner",
    async () => {
      const { path } = await note();
      const responses = await Promise.all(
        ["A", "B"].map((title) => rawApi(path, "PATCH", { expected_revision: 1, title })),
      );
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = await api<{ document: DocumentDetail }>(path, 200);
      const page = await api<Page>(`${path}/revisions`, 200);
      expect(page.revisions.map((r) => r.revision)).toEqual([2, 1]);
      expect(page.revisions[0]?.title).toBe(winner.document.title);
    },
    testTimeout,
  );

  test(
    "a failing document update rolls back its staged snapshot",
    async () => {
      const { path, id } = await note();
      const db = harness.appDb;
      // Only reject this fixture's CAS. Failure happens *after* staging history.
      await db
        .prepare(`CREATE TRIGGER w2n1_fixture_abort BEFORE UPDATE OF revision ON documents
      WHEN NEW.id = '${id}' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END`)
        .run();
      try {
        const res = await app.request(
          PUBLIC_ORIGIN + path,
          {
            method: "PATCH",
            headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
            body: JSON.stringify({ expected_revision: 1, title: "should not persist" }),
          },
          harness.env,
        );
        expect(res.status).toBe(500);
        expect(
          (await api<Page>(`${path}/revisions`, 200)).revisions.map((r) => r.revision),
        ).toEqual([1]);
        expect((await api<{ document: DocumentDetail }>(path, 200)).document).toMatchObject({
          title: "Memo",
          revision: 1,
        });
      } finally {
        await db.prepare("DROP TRIGGER w2n1_fixture_abort").run();
      }
    },
    testTimeout,
  );

  test(
    "a legacy document exposes only its current version and retains it on first edit",
    async () => {
      const { path, id } = await note();
      // Construct the pre-0040 shape in the isolated fixture only.
      await harness.appDb.prepare("UPDATE documents SET revision = 7 WHERE id = ?").bind(id).run();
      await harness.appDb
        .prepare("DELETE FROM document_revisions WHERE document_id = ?")
        .bind(id)
        .run();
      const before = await api<Page>(`${path}/revisions`, 200);
      expect(before.revisions.map((r) => r.revision)).toEqual([7]);
      expect(before.revisions[0]).not.toHaveProperty("content_md");
      expect(await api(`${path}/revisions/7`, 200)).toMatchObject({
        title: "Memo",
        content_md: "alpha\nbeta",
      });
      await api(`${path}/revisions/6`, 404);
      await api(path, 200, "PATCH", { expected_revision: 7, title: "New" });
      expect((await api<Page>(`${path}/revisions`, 200)).revisions.map((r) => r.revision)).toEqual([
        8, 7,
      ]);
      expect(await api(`${path}/revisions/7`, 200)).toMatchObject({ title: "Memo" });
    },
    testTimeout,
  );
});
