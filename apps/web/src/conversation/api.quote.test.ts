import { describe, expect, it } from "vitest";
import { parseConversationSyncResponse } from "./api";

// Candidate to place beside api.ts. Use the existing public pure parser; no HTTP.
const row = {
  id: "m-2",
  conversation_id: "conv-fixture",
  project_id: null,
  server_seq: 2,
  turn_seq: 1,
  sender_type: "user",
  sender_member_id: null,
  content_md: "fixture only",
  delivery_status: "accepted",
  job_id: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};
function parse(fields: Record<string, unknown>) {
  return parseConversationSyncResponse({
    conversation_id: row.conversation_id,
    boundary_seq: 2,
    applied_last_seq: 2,
    has_more: false,
    reset_required: false,
    messages: [{ ...row, ...fields }],
    job_snapshot: [],
    summary: { needs_attention: false, auto_progressing: false },
    thread_reply_counts: [],
  });
}

describe("confirmed ordinary message: quote_message_id", () => {
  const cases: readonly [string, Record<string, unknown>, string | null][] = [
    ["missing", {}, null],
    ["explicit undefined", { quote_message_id: undefined }, null],
    ["null", { quote_message_id: null }, null],
    ["string", { quote_message_id: "m-1" }, "m-1"],
    ["empty string follows nullable-string semantics", { quote_message_id: "" }, ""],
  ];
  for (const [label, fields, expected] of cases) {
    it(label, () => {
      const result = parse(fields);
      expect(result?.messages).toHaveLength(1);
      expect(result?.messages[0]).toMatchObject({
        id: row.id,
        content_md: row.content_md,
        quote_message_id: expected,
      });
    });
  }
  for (const invalid of [42, false, [], {}]) {
    it(`rejects malformed quote value ${JSON.stringify(invalid)} without partial acceptance`, () => {
      expect(parse({ quote_message_id: invalid })).toBeNull();
    });
  }
});
