import { describe, expect, it } from "vitest";
import {
  CANONICAL_JOB_STATUS_LABELS,
  CANONICAL_JOB_STATUSES,
  CanonicalJobStatusSchema,
  CONTINUITY_STATES,
  CONVERSATION_SCOPE_TYPES,
  ContinuityStateSchema,
  ConversationScopeTypeSchema,
  DISPLAY_JOB_STATUSES,
  DisplayJobStatusSchema,
  DOCUMENT_KINDS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUSES,
  DocumentKindSchema,
  DocumentStatusSchema,
  EXP_EVENT_TYPES,
  EXP_SOURCE_REF_TYPES,
  EXP_TARGET_TYPES,
  ExpEventTypeSchema,
  ExpSourceRefTypeSchema,
  ExpTargetTypeSchema,
  getJobStatusMeta,
  isActionRequiredJobStatus,
  isTerminalJobStatus,
  JOB_ERROR_CODES,
  JOB_REPORT_CONFLICT_REASONS,
  JOB_STATUS_META,
  JOB_STATUSES,
  JobErrorCodeSchema,
  JobReportConflictReasonSchema,
  JobStatusSchema,
  MESSAGE_DELIVERY_STATUSES,
  MESSAGE_SENDER_TYPES,
  MessageDeliveryStatusSchema,
  MessageSenderTypeSchema,
  OUTBOX_STATUSES,
  OutboxStatusSchema,
  PROVIDER_KEYS,
  ProviderCapabilitiesSchema,
  ProviderKeySchema,
  RETRY_POLICIES,
  RetryPolicySchema,
  RPG_FRAME_TIERS,
  RpgFrameTierSchema,
  SESSION_RECOVERY_MODES,
  SessionRecoveryModeSchema,
  TASK_STATUSES,
  TaskStatusSchema,
  toCanonicalJobStatus,
} from "./index.js";

describe("enums and Zod schemas", () => {
  it("defines all 9 job statuses and maps them (plus queued_local) to the canonical 5 states", () => {
    expect(JOB_STATUSES).toHaveLength(9);
    expect(DISPLAY_JOB_STATUSES).toHaveLength(10);
    expect(CANONICAL_JOB_STATUSES).toHaveLength(5);

    for (const status of JOB_STATUSES) {
      expect(JobStatusSchema.parse(status)).toBe(status);
    }
    expect(JobStatusSchema.safeParse("queued_local").success).toBe(false);
    expect(DisplayJobStatusSchema.parse("queued_local")).toBe("queued_local");
    expect(JobStatusSchema.safeParse("unknown").success).toBe(false);

    for (const canonical of CANONICAL_JOB_STATUSES) {
      expect(CanonicalJobStatusSchema.parse(canonical)).toBe(canonical);
      expect(CANONICAL_JOB_STATUS_LABELS[canonical]).toBeTruthy();
    }

    expect(toCanonicalJobStatus("queued_local")).toBe("waiting");
    expect(toCanonicalJobStatus("queued")).toBe("waiting");
    expect(toCanonicalJobStatus("running")).toBe("working");
    expect(toCanonicalJobStatus("handoff")).toBe("working");
    expect(toCanonicalJobStatus("waiting_approval")).toBe("awaiting_action");
    expect(toCanonicalJobStatus("manual_review")).toBe("awaiting_action");
    expect(toCanonicalJobStatus("unresumable")).toBe("awaiting_action");
    expect(toCanonicalJobStatus("failed")).toBe("failed");
    expect(toCanonicalJobStatus("completed")).toBe("completed");
    expect(toCanonicalJobStatus("cancelled")).toBe("completed");

    // B5 §7: cancelled maps to 完了 canonical bucket with B5 category "完了系"
    expect(getJobStatusMeta("cancelled").canonicalLabel).toBe("完了");
    expect(getJobStatusMeta("cancelled").b5CategoryLabel).toBe("完了系");
    expect(getJobStatusMeta("cancelled").displayLabel).toBe("中断済み");

    // B1 §2 terminal statuses: unresumable, completed, failed, cancelled
    expect(isTerminalJobStatus("queued")).toBe(false);
    expect(isTerminalJobStatus("running")).toBe(false);
    expect(isTerminalJobStatus("handoff")).toBe(false);
    expect(isTerminalJobStatus("waiting_approval")).toBe(false);
    expect(isTerminalJobStatus("manual_review")).toBe(false);
    expect(isTerminalJobStatus("unresumable")).toBe(true);
    expect(isTerminalJobStatus("completed")).toBe(true);
    expect(isTerminalJobStatus("failed")).toBe(true);
    expect(isTerminalJobStatus("cancelled")).toBe(true);

    // Action-required statuses
    expect(isActionRequiredJobStatus("queued")).toBe(false);
    expect(isActionRequiredJobStatus("running")).toBe(false);
    expect(isActionRequiredJobStatus("waiting_approval")).toBe(true);
    expect(isActionRequiredJobStatus("manual_review")).toBe(true);
    expect(isActionRequiredJobStatus("unresumable")).toBe(true);
    expect(isActionRequiredJobStatus("failed")).toBe(true);
    expect(isActionRequiredJobStatus("completed")).toBe(false);
    expect(isActionRequiredJobStatus("cancelled")).toBe(false);

    // Every display status has metadata
    expect(Object.keys(JOB_STATUS_META)).toHaveLength(10);
  });

  it("validates task 5 statuses", () => {
    expect(TASK_STATUSES).toEqual(["todo", "in_progress", "done", "deferred", "cancelled"]);
    for (const status of TASK_STATUSES) {
      expect(TaskStatusSchema.parse(status)).toBe(status);
    }
    expect(TaskStatusSchema.safeParse("archived").success).toBe(false);
  });

  it("validates document 4 kinds and 5 statuses", () => {
    expect(DOCUMENT_KINDS).toEqual([
      "standalone",
      "project_note",
      "project_primary",
      "ai_artifact",
    ]);
    expect(DOCUMENT_STATUSES).toEqual(["canonical", "draft", "proposal", "minutes", "archived"]);

    for (const kind of DOCUMENT_KINDS) {
      expect(DocumentKindSchema.parse(kind)).toBe(kind);
    }
    for (const status of DOCUMENT_STATUSES) {
      expect(DocumentStatusSchema.parse(status)).toBe(status);
      expect(DOCUMENT_STATUS_LABELS[status]).toBeTruthy();
    }
    expect(DOCUMENT_STATUS_LABELS).toEqual({
      canonical: "正本",
      draft: "下書き",
      proposal: "提案",
      minutes: "議事録",
      archived: "アーカイブ",
    });
    expect(DocumentKindSchema.safeParse("note").success).toBe(false);
    expect(DocumentStatusSchema.safeParse("published").success).toBe(false);
  });

  it("validates outbox 5 statuses", () => {
    expect(OUTBOX_STATUSES).toEqual([
      "queued",
      "sending",
      "acked",
      "paused_auth",
      "failed_permanent",
    ]);
    for (const status of OUTBOX_STATUSES) {
      expect(OutboxStatusSchema.parse(status)).toBe(status);
    }
    expect(OutboxStatusSchema.safeParse("retrying").success).toBe(false);
  });

  it("validates all 11 job error codes (B1 §6)", () => {
    expect(JOB_ERROR_CODES).toHaveLength(11);
    expect(JOB_ERROR_CODES).toEqual([
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "CLI_TIMEOUT",
      "CLI_RESPONSE_INVALID",
      "CLI_INCOMPATIBLE",
      "PROVIDER_CONFIG_INVALID",
      "PROVIDER_AUTH_REQUIRED",
      "INPUT_LIMIT_EXCEEDED",
      "ATTEMPTS_EXHAUSTED",
      "EXECUTION_OUTCOME_UNKNOWN",
      "SESSION_UNRESUMABLE",
      "BATON_HOP_LIMIT",
    ]);
    for (const code of JOB_ERROR_CODES) {
      expect(JobErrorCodeSchema.parse(code)).toBe(code);
    }
    expect(JobErrorCodeSchema.safeParse("UNKNOWN_ERROR").success).toBe(false);
  });

  it("validates all 4 report 409 conflict reason codes (B1 §3.3)", () => {
    expect(JOB_REPORT_CONFLICT_REASONS).toEqual([
      "generation_superseded",
      "already_disposed",
      "cancel_requested",
      "result_mismatch",
    ]);
    for (const reason of JOB_REPORT_CONFLICT_REASONS) {
      expect(JobReportConflictReasonSchema.parse(reason)).toBe(reason);
    }
    expect(JobReportConflictReasonSchema.safeParse("lease_expired").success).toBe(false);
  });

  it("validates supporting protocol and domain enums", () => {
    expect(MESSAGE_SENDER_TYPES.every((v) => MessageSenderTypeSchema.safeParse(v).success)).toBe(
      true,
    );
    expect(
      MESSAGE_DELIVERY_STATUSES.every((v) => MessageDeliveryStatusSchema.safeParse(v).success),
    ).toBe(true);
    expect(PROVIDER_KEYS.every((v) => ProviderKeySchema.safeParse(v).success)).toBe(true);
    expect(
      CONVERSATION_SCOPE_TYPES.every((v) => ConversationScopeTypeSchema.safeParse(v).success),
    ).toBe(true);
    expect(CONTINUITY_STATES.every((v) => ContinuityStateSchema.safeParse(v).success)).toBe(true);
    expect(
      SESSION_RECOVERY_MODES.every((v) => SessionRecoveryModeSchema.safeParse(v).success),
    ).toBe(true);
    expect(RETRY_POLICIES.every((v) => RetryPolicySchema.safeParse(v).success)).toBe(true);
    expect(RPG_FRAME_TIERS.every((v) => RpgFrameTierSchema.safeParse(v).success)).toBe(true);
    expect(EXP_EVENT_TYPES.every((v) => ExpEventTypeSchema.safeParse(v).success)).toBe(true);
    expect(EXP_TARGET_TYPES.every((v) => ExpTargetTypeSchema.safeParse(v).success)).toBe(true);
    expect(EXP_SOURCE_REF_TYPES.every((v) => ExpSourceRefTypeSchema.safeParse(v).success)).toBe(
      true,
    );

    const caps = ProviderCapabilitiesSchema.parse({
      supports_model_selection: true,
      supports_effort_selection: true,
      supports_custom_prompt: true,
      supports_usage_reporting: true,
      supports_server_session: true,
      supports_file_injection: true,
      supports_streaming: false,
      observed_model_only: false,
    });
    expect(caps.supports_streaming).toBe(false);
  });
});
