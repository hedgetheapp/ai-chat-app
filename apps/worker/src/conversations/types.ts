import type {
  ConversationScopeType,
  JobStatus,
  MessageDeliveryStatus,
  MessageSenderType,
} from "@ai-chat-app/shared";

export type ConversationRow = {
  id: string;
  scope_type: ConversationScopeType;
  project_id: string | null;
  parent_conversation_id: string | null;
  root_message_id: string | null;
  title: string;
  reply_count: number;
  last_server_seq: number;
  last_turn_seq: number;
  last_message_at: string | null;
  is_archived: 0 | 1;
  b9_revision: number;
  created_at: string;
  updated_at: string;
};

export type ConversationWithProjectRow = ConversationRow & {
  project_status: "active" | "archived" | null;
};

export type ConversationDetail = ConversationRow & {
  project_status: "active" | "archived" | null;
  project_is_archived: boolean;
};

export type MessageRow = {
  id: string;
  conversation_id: string;
  project_id: string | null;
  server_seq: number;
  turn_seq: number;
  sender_type: MessageSenderType;
  sender_member_id: string | null;
  content_md: string;
  delivery_status: MessageDeliveryStatus;
  job_id: string | null;
  structured_actions_json: string | null;
  quote_message_id: string | null;
  created_at: string;
  updated_at: string;
};

// 同期・履歴の応答で、保存済みステップがある発言にだけ付ける形。
export type MessageWithPublicSteps = MessageRow & {
  public_steps?: import("../jobs/public-steps").PublicStepsForm;
};

export type SyncJobSnapshotRow = {
  id: string;
  message_id: string;
  target_member_id: string;
  turn_seq: number;
  status: JobStatus;
  cancel_requested: 0 | 1;
  baton_source_type: "user_instruction" | "user_approval" | "ai_handoff" | "routine";
  baton_source_member_id: string | null;
  baton_source_job_id: string | null;
  result_message_id: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  ended_at: string | null;
  updated_at: string;
};

export type SyncJobSnapshot = {
  job_id: string;
  message_id: string;
  target_member_id: string;
  turn_seq: number;
  status: JobStatus;
  cancel_requested: boolean;
  baton_source_type: "user_instruction" | "user_approval" | "ai_handoff" | "routine";
  baton_source_member_id: string | null;
  baton_source_job_id: string | null;
  result_message_id: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string | null;
  ended_at: string | null;
  updated_at: string;
  live_phase: string | null;
  live_summary: string | null;
};

export type JobLiveProgressRow = {
  job_id: string;
  kind: "phase" | "public_summary";
  phase: string | null;
  live_text: string | null;
};

export type ThreadReplyCountEntry = {
  conversation_id: string;
  root_message_id: string | null;
  reply_count: number;
};

export type ThreadReplyListRow = {
  id: string;
  conversation_id: string;
  project_id: string | null;
  server_seq: number;
  turn_seq: number;
  sender_type: MessageSenderType;
  sender_member_id: string | null;
  content_md: string;
  delivery_status: MessageDeliveryStatus;
  job_id: string | null;
  created_at: string;
  updated_at: string;
  thread_title: string;
  thread_is_archived: 0 | 1;
  root_message_id: string | null;
};

export type AuxiliaryRootMessage = {
  id: string;
  sender_type: MessageSenderType;
  sender_member_id: string | null;
  content_md: string;
};

export type LegacyAuxiliaryPinnedDocument = {
  id: string;
  title: string;
  content_md: string;
  updated_at: string;
};

type PinnedMetadata = {
  id: string;
  title: string;
  revision: number;
  content_bytes: number;
};

export type AuxiliaryPinnedDocument = PinnedMetadata & { updated_at: string } & (
    | { content_mode: "full"; content_md: string }
    | { content_mode: "summary"; summary: string | null }
  );

// The snapshot stays private to claim assembly, independent of the selected wire mode.
export type PinnedDocumentSnapshot = Pick<AuxiliaryPinnedDocument, "id"> & { revision: number };

export type AuxiliaryCrossReferenceProject = {
  documents_total?: number;
  documents_truncated?: true;
  documents_excluded_count?: number;
  tasks_total?: number;
  tasks_truncated?: true;
  project: {
    id: string;
    name: string;
    description: string;
  };
  tasks: {
    counts_by_status: Record<string, number>;
    items: Array<{
      id: string;
      title: string;
      status: string;
      owner_type: string;
    }>;
  };
  documents: Array<{
    id: string;
    title: string;
    updated_at: string;
    summary?: string;
  }>;
};

export type AuxiliaryContext = {
  root_message?: AuxiliaryRootMessage;
  project_documents?: LegacyAuxiliaryPinnedDocument[] | AuxiliaryPinnedDocument[];
  project_documents_omitted?: PinnedMetadata[];
  cross_reference_pack?:
    | AuxiliaryCrossReferenceProject[]
    | {
        projects: AuxiliaryCrossReferenceProject[];
        documents_incomplete: true;
        documents_excluded_count: number;
      };
  lessons?: {
    index: Array<{
      id: string;
      revision: number;
      title: string;
      category: string;
      topic: string | null;
      summary: string | null;
    }>;
    auto: Array<{
      id: string;
      revision: number;
      title: string;
      content_md: string;
    }>;
  };
};
