import { ScheduledDateSchema, type TaskStatus, TaskStatusSchema } from "@ai-chat-app/shared";

export const SERVER_GENERATED_MESSAGE_KINDS = ["delegation_instruction"] as const;
const SERVER_GENERATED_KIND_SET: ReadonlySet<string> = new Set(SERVER_GENERATED_MESSAGE_KINDS);

export type OrganizeContextTask = {
  id: string;
  title: string;
  description_md: string;
  project_id: string | null;
  status: TaskStatus;
  sort_order: number;
  revision: number;
  scheduled_date: string;
};

export type TaskOrganizeSnapshot = {
  base_list_version: number;
  tasks: OrganizeContextTask[];
};

export type TaskOrganizeRequestActions = {
  kind: "task_organize_request";
  target_date: string;
  snapshot?: TaskOrganizeSnapshot;
};

export type TaskOrganizeContext = {
  target_date: string;
  base_list_version: number;
  tasks: OrganizeContextTask[];
};

export type ExistingTaskRef = {
  task_id: string;
  expected_revision: number;
};

export type NewTaskRef = {
  item_key: string;
};

export type ProposalTaskRef = ExistingTaskRef | NewTaskRef;

export type AddUserTaskItem = {
  item_key: string;
  title: string;
  description_md?: string;
  project_id?: string | null;
  estimated_sec?: number | null;
};

export type ReorderUserTaskItem = {
  item_key: string;
  ordered_tasks: ProposalTaskRef[];
};

export type DelegateAiTaskItem = {
  item_key: string;
  title: string;
  owner_member_id: string;
  description_md?: string;
  project_id?: string | null;
  estimated_sec?: number | null;
};

export type LinkDocumentItem = {
  item_key: string;
  task: ProposalTaskRef;
  document_id: string;
};

export type NormalizedTaskOrganizeProposal = {
  target_date: string;
  base_list_version: number;
  add_user_tasks: AddUserTaskItem[];
  reorder_user_tasks: ReorderUserTaskItem[];
  delegate_ai_tasks: DelegateAiTaskItem[];
  link_documents: LinkDocumentItem[];
};

export type ValidationDetail = {
  field: string;
  reason: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isExistingTaskRef(ref: ProposalTaskRef): ref is ExistingTaskRef {
  return "task_id" in ref;
}

export function isServerGeneratedMessage(structuredActionsJson: string | null): boolean {
  if (!structuredActionsJson) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(structuredActionsJson);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  return typeof parsed.kind === "string" && SERVER_GENERATED_KIND_SET.has(parsed.kind);
}

export function parseTaskOrganizeRequest(
  rawJson: string | null,
): TaskOrganizeRequestActions | null {
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.kind !== "task_organize_request") return null;
  if (
    typeof parsed.target_date !== "string" ||
    !ScheduledDateSchema.safeParse(parsed.target_date).success
  ) {
    return null;
  }

  let snapshot: TaskOrganizeSnapshot | undefined;
  if (parsed.snapshot !== undefined) {
    if (!isPlainObject(parsed.snapshot)) return null;
    if (!isNonNegativeInt(parsed.snapshot.base_list_version)) return null;
    if (!Array.isArray(parsed.snapshot.tasks)) return null;
    const tasks: OrganizeContextTask[] = [];
    for (const entry of parsed.snapshot.tasks) {
      if (
        !isPlainObject(entry) ||
        !isNonEmptyString(entry.id) ||
        typeof entry.title !== "string" ||
        typeof entry.description_md !== "string" ||
        !(entry.project_id === null || isNonEmptyString(entry.project_id)) ||
        !TaskStatusSchema.safeParse(entry.status).success ||
        typeof entry.sort_order !== "number" ||
        !Number.isFinite(entry.sort_order) ||
        !isPositiveInt(entry.revision) ||
        typeof entry.scheduled_date !== "string" ||
        !ScheduledDateSchema.safeParse(entry.scheduled_date).success
      ) {
        return null;
      }
      tasks.push({
        id: entry.id,
        title: entry.title,
        description_md: entry.description_md,
        project_id: entry.project_id,
        status: entry.status as TaskStatus,
        sort_order: entry.sort_order,
        revision: entry.revision,
        scheduled_date: entry.scheduled_date,
      });
    }
    snapshot = {
      base_list_version: parsed.snapshot.base_list_version,
      tasks,
    };
  }

  return snapshot
    ? { kind: "task_organize_request", target_date: parsed.target_date, snapshot }
    : { kind: "task_organize_request", target_date: parsed.target_date };
}

function parseTaskRef(
  raw: unknown,
  field: string,
  snapshotMap: Map<string, number>,
  allowedNewKeys: Set<string>,
  disallowedNewKeys: Set<string> | null,
  errors: ValidationDetail[],
): ProposalTaskRef | null {
  if (!isPlainObject(raw)) {
    errors.push({ field, reason: "expected_object" });
    return null;
  }
  const hasTaskId = Object.hasOwn(raw, "task_id") && raw.task_id !== undefined;
  const hasItemKey = Object.hasOwn(raw, "item_key") && raw.item_key !== undefined;

  if (hasTaskId && hasItemKey) {
    errors.push({ field, reason: "ambiguous_task_reference" });
    return null;
  }
  if (!hasTaskId && !hasItemKey) {
    errors.push({ field, reason: "missing_task_reference" });
    return null;
  }

  if (hasTaskId) {
    if (!isNonEmptyString(raw.task_id)) {
      errors.push({ field: `${field}.task_id`, reason: "expected_nonempty_string" });
      return null;
    }
    if (!isPositiveInt(raw.expected_revision)) {
      errors.push({ field: `${field}.expected_revision`, reason: "expected_positive_integer" });
      return null;
    }
    const snapshotRevision = snapshotMap.get(raw.task_id);
    if (snapshotRevision === undefined) {
      errors.push({ field: `${field}.task_id`, reason: "task_not_in_snapshot" });
      return null;
    }
    // サーバーのスナップショット revision で上書きする（AI の自己申告値は使わない）。
    return { task_id: raw.task_id, expected_revision: snapshotRevision };
  }

  if (!isNonEmptyString(raw.item_key)) {
    errors.push({ field: `${field}.item_key`, reason: "expected_nonempty_string" });
    return null;
  }
  const trimmedKey = raw.item_key.trim();
  if (disallowedNewKeys?.has(trimmedKey)) {
    errors.push({ field: `${field}.item_key`, reason: "delegated_task_not_allowed_in_reorder" });
    return null;
  }
  if (!allowedNewKeys.has(trimmedKey)) {
    errors.push({ field: `${field}.item_key`, reason: "unknown_new_task_item_key" });
    return null;
  }
  return { item_key: trimmedKey };
}

function validateOptionalTaskFields(
  raw: Record<string, unknown>,
  fieldPrefix: string,
  errors: ValidationDetail[],
): {
  description_md?: string;
  project_id?: string | null;
  estimated_sec?: number | null;
} {
  const result: {
    description_md?: string;
    project_id?: string | null;
    estimated_sec?: number | null;
  } = {};

  if (raw.description_md !== undefined) {
    if (typeof raw.description_md !== "string") {
      errors.push({ field: `${fieldPrefix}.description_md`, reason: "expected_string" });
    } else {
      result.description_md = raw.description_md;
    }
  }

  if (raw.project_id !== undefined) {
    if (raw.project_id === null) {
      result.project_id = null;
    } else if (isNonEmptyString(raw.project_id)) {
      result.project_id = raw.project_id.trim();
    } else {
      errors.push({
        field: `${fieldPrefix}.project_id`,
        reason: "expected_nonempty_string_or_null",
      });
    }
  }

  if (raw.estimated_sec !== undefined) {
    if (raw.estimated_sec === null) {
      result.estimated_sec = null;
    } else if (isNonNegativeInt(raw.estimated_sec)) {
      result.estimated_sec = raw.estimated_sec;
    } else {
      errors.push({
        field: `${fieldPrefix}.estimated_sec`,
        reason: "expected_nonnegative_integer_or_null",
      });
    }
  }

  return result;
}

export function validateAndNormalizeProposal(
  raw: unknown,
  targetDate: string,
  snapshot: TaskOrganizeSnapshot,
):
  | { ok: true; proposal: NormalizedTaskOrganizeProposal }
  | { ok: false; details: ValidationDetail[] } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      details: [{ field: "payload.structured_actions", reason: "expected_object" }],
    };
  }

  const errors: ValidationDetail[] = [];
  const arrayKeys = [
    "add_user_tasks",
    "reorder_user_tasks",
    "delegate_ai_tasks",
    "link_documents",
  ] as const;

  const rawArrays: Record<(typeof arrayKeys)[number], unknown[]> = {
    add_user_tasks: [],
    reorder_user_tasks: [],
    delegate_ai_tasks: [],
    link_documents: [],
  };

  for (const key of arrayKeys) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
      errors.push({ field: `payload.structured_actions.${key}`, reason: "required_array" });
    } else if (Array.isArray(raw[key])) {
      rawArrays[key] = raw[key];
    } else {
      errors.push({ field: `payload.structured_actions.${key}`, reason: "expected_array" });
    }
  }

  if (errors.length > 0) {
    return { ok: false, details: errors };
  }

  if (rawArrays.reorder_user_tasks.length > 1) {
    errors.push({
      field: "payload.structured_actions.reorder_user_tasks",
      reason: "max_one_reorder_item",
    });
  }

  const snapshotMap = new Map<string, number>();
  for (const task of snapshot.tasks) {
    snapshotMap.set(task.id, task.revision);
  }

  const seenItemKeys = new Set<string>();
  const addUserKeys = new Set<string>();
  const delegateKeys = new Set<string>();

  const registerItemKey = (item: Record<string, unknown>, field: string): string | null => {
    const key = item.item_key;
    if (!isNonEmptyString(key)) {
      errors.push({ field: `${field}.item_key`, reason: "expected_nonempty_string" });
      return null;
    }
    const trimmed = key.trim();
    if (seenItemKeys.has(trimmed)) {
      errors.push({ field: `${field}.item_key`, reason: "duplicate_item_key" });
      return null;
    }
    seenItemKeys.add(trimmed);
    return trimmed;
  };

  const addUserTasks: AddUserTaskItem[] = [];
  for (let i = 0; i < rawArrays.add_user_tasks.length; i++) {
    const entry = rawArrays.add_user_tasks[i];
    const prefix = `payload.structured_actions.add_user_tasks[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ field: prefix, reason: "expected_object" });
      continue;
    }
    const itemKey = registerItemKey(entry, prefix);
    if (!isNonEmptyString(entry.title)) {
      errors.push({ field: `${prefix}.title`, reason: "expected_nonempty_string" });
    }
    const optional = validateOptionalTaskFields(entry, prefix, errors);
    if (itemKey !== null && isNonEmptyString(entry.title)) {
      addUserKeys.add(itemKey);
      addUserTasks.push({
        item_key: itemKey,
        title: entry.title.trim(),
        ...optional,
      });
    }
  }

  const delegateAiTasks: DelegateAiTaskItem[] = [];
  for (let i = 0; i < rawArrays.delegate_ai_tasks.length; i++) {
    const entry = rawArrays.delegate_ai_tasks[i];
    const prefix = `payload.structured_actions.delegate_ai_tasks[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ field: prefix, reason: "expected_object" });
      continue;
    }
    const itemKey = registerItemKey(entry, prefix);
    if (!isNonEmptyString(entry.title)) {
      errors.push({ field: `${prefix}.title`, reason: "expected_nonempty_string" });
    }
    if (!isNonEmptyString(entry.owner_member_id)) {
      errors.push({ field: `${prefix}.owner_member_id`, reason: "expected_nonempty_string" });
    }
    const optional = validateOptionalTaskFields(entry, prefix, errors);
    if (
      itemKey !== null &&
      isNonEmptyString(entry.title) &&
      isNonEmptyString(entry.owner_member_id)
    ) {
      delegateKeys.add(itemKey);
      delegateAiTasks.push({
        item_key: itemKey,
        title: entry.title.trim(),
        owner_member_id: entry.owner_member_id.trim(),
        ...optional,
      });
    }
  }

  const allNewTaskKeys = new Set<string>([...addUserKeys, ...delegateKeys]);

  const reorderUserTasks: ReorderUserTaskItem[] = [];
  for (let i = 0; i < rawArrays.reorder_user_tasks.length; i++) {
    const entry = rawArrays.reorder_user_tasks[i];
    const prefix = `payload.structured_actions.reorder_user_tasks[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ field: prefix, reason: "expected_object" });
      continue;
    }
    const itemKey = registerItemKey(entry, prefix);
    if (!Array.isArray(entry.ordered_tasks)) {
      errors.push({ field: `${prefix}.ordered_tasks`, reason: "expected_array" });
      continue;
    }
    const orderedTasks: ProposalTaskRef[] = [];
    const seenReorderRefs = new Set<string>();
    const seenExistingTaskIds = new Set<string>();
    for (let j = 0; j < entry.ordered_tasks.length; j++) {
      const ref = parseTaskRef(
        entry.ordered_tasks[j],
        `${prefix}.ordered_tasks[${j}]`,
        snapshotMap,
        addUserKeys,
        delegateKeys,
        errors,
      );
      if (ref) {
        const refId = isExistingTaskRef(ref) ? `id:${ref.task_id}` : `key:${ref.item_key}`;
        if (seenReorderRefs.has(refId)) {
          errors.push({
            field: `${prefix}.ordered_tasks[${j}]`,
            reason: "duplicate_task_reference",
          });
        } else {
          seenReorderRefs.add(refId);
          if (isExistingTaskRef(ref)) {
            seenExistingTaskIds.add(ref.task_id);
          }
          orderedTasks.push(ref);
        }
      }
    }
    if (seenExistingTaskIds.size !== snapshotMap.size) {
      errors.push({
        field: `${prefix}.ordered_tasks`,
        reason: "missing_snapshot_tasks",
      });
    }
    if (itemKey !== null) {
      reorderUserTasks.push({
        item_key: itemKey,
        ordered_tasks: orderedTasks,
      });
    }
  }

  const linkDocuments: LinkDocumentItem[] = [];
  for (let i = 0; i < rawArrays.link_documents.length; i++) {
    const entry = rawArrays.link_documents[i];
    const prefix = `payload.structured_actions.link_documents[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ field: prefix, reason: "expected_object" });
      continue;
    }
    const itemKey = registerItemKey(entry, prefix);
    const taskRef = parseTaskRef(
      entry.task,
      `${prefix}.task`,
      snapshotMap,
      allNewTaskKeys,
      null,
      errors,
    );
    if (!isNonEmptyString(entry.document_id)) {
      errors.push({ field: `${prefix}.document_id`, reason: "expected_nonempty_string" });
    }
    if (itemKey !== null && taskRef !== null && isNonEmptyString(entry.document_id)) {
      linkDocuments.push({
        item_key: itemKey,
        task: taskRef,
        document_id: entry.document_id.trim(),
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, details: errors };
  }

  return {
    ok: true,
    proposal: {
      target_date: targetDate,
      base_list_version: snapshot.base_list_version,
      add_user_tasks: addUserTasks,
      reorder_user_tasks: reorderUserTasks,
      delegate_ai_tasks: delegateAiTasks,
      link_documents: linkDocuments,
    },
  };
}

export function parseNormalizedProposal(
  rawJson: string | null,
): NormalizedTaskOrganizeProposal | null {
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    typeof parsed.target_date !== "string" ||
    !ScheduledDateSchema.safeParse(parsed.target_date).success
  ) {
    return null;
  }
  if (!isNonNegativeInt(parsed.base_list_version)) return null;
  if (
    !Array.isArray(parsed.add_user_tasks) ||
    !Array.isArray(parsed.reorder_user_tasks) ||
    !Array.isArray(parsed.delegate_ai_tasks) ||
    !Array.isArray(parsed.link_documents)
  ) {
    return null;
  }
  return parsed as NormalizedTaskOrganizeProposal;
}
