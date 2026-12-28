import { describe, expect, it, vi } from "vitest";
import type { OutboxDb } from "./db";
import { OutboxRecorder } from "./recorder";
import type { OutboxDraftInput, OutboxEntry } from "./types";

// Candidate to place beside recorder.ts. Purely in-memory: no IndexedDB, fetch or dispatcher.
// Mock only the request-to-Promise adapter; stores below supply plain values.
vi.mock("./db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./db")>()),
  idbRequestToPromise: async (value: unknown) => value,
}));

function fixture() {
  const stores = {
    meta: { get: () => undefined, put: vi.fn() },
    outbox: { put: vi.fn((_entry: OutboxEntry) => undefined) },
  };
  const transaction = vi.fn(
    (_names: unknown, _mode: unknown, body: (s: typeof stores) => Promise<unknown>) => body(stores),
  );
  const recorder = new OutboxRecorder({
    db: { getStatus: () => "ready", runTransaction: transaction } as unknown as OutboxDb,
    getLockStatus: () => "available",
    now: () => 1700000000000,
    getRandomBytes: (length) => new Uint8Array(length),
    requestPersistentStorage: async () => false,
  });
  return { recorder, stores, transaction };
}

const base: OutboxDraftInput = {
  conversation_id: "conv-fixture",
  recipients: [{ member_id: "member-fixture" }],
  content_md: "fixture only",
};

describe("recorder: fixed quote field on ordinary drafts", () => {
  const cases = [
    { label: "absent", fields: {}, expected: {} },
    { label: "explicit undefined", fields: { quote_message_id: undefined }, expected: {} },
    { label: "null", fields: { quote_message_id: null }, expected: { quote_message_id: null } },
    { label: "string", fields: { quote_message_id: "m-1" }, expected: { quote_message_id: "m-1" } },
  ] as const;
  for (const { label, fields, expected } of cases) {
    it(label, async () => {
      const { recorder, stores } = fixture();
      // Object.assign with a typed base allows testing runtime undefined even with
      // exactOptionalPropertyTypes, without adding undefined to the production type.
      const res = await recorder.enqueue(Object.assign({ ...base }, fields));
      if (!res.ok) throw new Error(res.message);
      const expectedPayload = {
        message_id: res.entry.message_id,
        recipients: base.recipients,
        content_md: base.content_md,
        ...expected,
      };
      expect(res.entry.request).toStrictEqual(expectedPayload);
      expect(stores.outbox.put).toHaveBeenCalledTimes(1);
      expect(stores.outbox.put.mock.calls[0]?.[0].request).toStrictEqual(expectedPayload);
    });
  }
  it("does not allow a quote to replace required message content", async () => {
    const { recorder, transaction } = fixture();
    expect(
      await recorder.enqueue({ ...base, content_md: " ", quote_message_id: "m-1" }),
    ).toMatchObject({ ok: false, error: "invalid_input" });
    expect(transaction).not.toHaveBeenCalled();
  });
});
