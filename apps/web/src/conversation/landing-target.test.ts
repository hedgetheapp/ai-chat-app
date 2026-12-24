import { describe, expect, it } from "vitest";
import { exactScopedThread, isPublicThreadRoot } from "./landing";
import type { ConversationDetail } from "./types";

function makeThread(overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  return {
    id: "thread-99",
    scope_type: "thread",
    project_id: null,
    parent_conversation_id: "conv-main",
    root_message_id: "msg-root",
    title: "着地先スレッド",
    reply_count: 1,
    last_server_seq: 1,
    last_turn_seq: 1,
    last_message_at: null,
    is_archived: 0,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    project_status: null,
    project_is_archived: false,
    ...overrides,
  };
}

describe("R3: exact accepted-message 409 parent-scope witness", () => {
  it("uses the unique current requested child, not another thread with the same root", () => {
    const exact = makeThread();
    const other = makeThread({ id: "other" });
    expect(exactScopedThread([other, exact], "thread-99", "conv-main", null, "msg-root")).toBe(
      exact,
    );
    expect(exactScopedThread([other], "thread-99", "conv-main", null, "msg-root")).toBeNull();
    expect(exactScopedThread([], "thread-99", "conv-main", null)).toBeNull();
  });

  it("rejects conflicting or repeated IDs before considering individual fields", () => {
    const exact = makeThread();
    expect(
      exactScopedThread(
        [exact, makeThread({ project_id: "other" })],
        "thread-99",
        "conv-main",
        null,
        "msg-root",
      ),
    ).toBeNull();
    expect(exactScopedThread([exact, exact], "thread-99", "conv-main", null)).toBeNull();
  });

  it.each([
    { parent_conversation_id: "other" },
    { project_id: "other" },
    { root_message_id: "other" },
    { root_message_id: null },
    { scope_type: "main" },
  ] satisfies Partial<ConversationDetail>[])("rejects nonmatching membership %j", (override) => {
    expect(
      exactScopedThread([makeThread(override)], "thread-99", "conv-main", null, "msg-root"),
    ).toBeNull();
  });

  it("checks the parent-scoped project's actual value as well as the target ID", () => {
    const witness = makeThread({ parent_conversation_id: "stream", project_id: "p" });
    expect(exactScopedThread([witness], "thread-99", "stream", "p", "msg-root")).toBe(witness);
    expect(exactScopedThread([witness], "thread-99", "stream", null, "msg-root")).toBeNull();
  });

  it("recognizes only the same parent/project public root", () => {
    const root = {
      conversation_id: "conv-main",
      project_id: null,
      sender_type: "user",
      delivery_status: "accepted",
    } as const;
    expect(isPublicThreadRoot(root, "conv-main", null)).toBe(true);
    expect(
      isPublicThreadRoot(
        { ...root, sender_type: "ai_member", delivery_status: "completed" },
        "conv-main",
        null,
      ),
    ).toBe(true);
    expect(isPublicThreadRoot({ ...root, conversation_id: "other" }, "conv-main", null)).toBe(
      false,
    );
    expect(isPublicThreadRoot({ ...root, project_id: "p" }, "conv-main", null)).toBe(false);
    expect(
      isPublicThreadRoot(
        { ...root, sender_type: "user", delivery_status: "failed" },
        "conv-main",
        null,
      ),
    ).toBe(false);
    expect(
      isPublicThreadRoot(
        { ...root, sender_type: "ai_member", delivery_status: "accepted" },
        "conv-main",
        null,
      ),
    ).toBe(false);
  });
});
