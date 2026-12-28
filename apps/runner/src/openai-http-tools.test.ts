import { describe, expect, it, vi } from "vitest";
import {
  buildOpenAiHttpTools,
  type ContextFetcher,
  createOpenAiHttpToolExecutor,
  executeOpenAiHttpTool,
} from "./openai-http-tools";
import { type ClaimResponse, WorkerApiError } from "./worker-api";

// U2 uses only the auxiliary_context projection of ClaimResponse.
function fixture(ids: string[]): ClaimResponse {
  const partial: Pick<ClaimResponse, "auxiliary_context"> = {
    auxiliary_context: {
      project_documents: ids.map((id) => ({
        id,
        title: "Pinned",
        content_md: "preview",
        updated_at: "",
      })),
      cross_reference_pack: [
        {
          project: { id: "project", name: "", description: "" },
          tasks: { items: [], counts_by_status: {} },
          documents: [{ id: "crossref-only", title: "Other", updated_at: "" }],
        },
      ],
    },
  };
  return partial as ClaimResponse;
}
const docArgs = (id: string) => JSON.stringify({ document_id: id });
const docReply = (id: string, md: string) => ({
  kind: "ok" as const,
  body: { kind: "document", document: { id, content_md: md }, job_id: "internal-job" },
});
describe("read-only HTTP tools", () => {
  it("offers history always and lists only pinned documents in the scoped definition", () => {
    expect(buildOpenAiHttpTools(fixture([])).map((t) => t.function.name)).toEqual(["read_history"]);
    const tools = buildOpenAiHttpTools(fixture(["d1"]));
    expect(tools.map((t) => t.function.name)).toEqual(["read_document", "read_history"]);
    expect(tools[0]?.function.description).toContain("d1");
    expect(tools[0]?.function.description).toContain("Pinned");
    expect(JSON.stringify(tools)).not.toMatch(/preview|crossref-only/);
  });
  it("returns exactly the matched document text", async () => {
    const fetcher = vi.fn<ContextFetcher>().mockResolvedValue(docReply("d1", "本文"));
    const run = createOpenAiHttpToolExecutor(fixture(["d1"]), fetcher);
    expect(await run("read_document", docArgs("d1"))).toEqual({ content: "本文", isError: false });
    expect(fetcher).toHaveBeenCalledWith({ kind: "document", documentId: "d1" });
  });
  it("rejects other projects, crossrefs, absent pins, or absent claim without fetching", async () => {
    const f = vi.fn<ContextFetcher>();
    for (const [pins, id] of [
      [["local"], "other"],
      [["local"], "crossref-only"],
      [[], "local"],
    ] as const) {
      expect(
        (await createOpenAiHttpToolExecutor(fixture([...pins]), f)("read_document", docArgs(id)))
          .isError,
      ).toBe(true);
    }
    expect((await executeOpenAiHttpTool("read_document", docArgs("local"), f)).isError).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });
  it("returns only history text and the opaque cursor, requests the next page exactly once", async () => {
    const f = vi
      .fn<ContextFetcher>()
      .mockResolvedValueOnce({
        kind: "ok",
        body: {
          kind: "history_full",
          next_cursor: "pg+2=",
          entries: [
            { id: "hidden-id", turn_seq: 4, sender_type: "user", content_md: "one" },
            { turn_seq: 4, sender_type: "ai_member", content_md: "two" },
          ],
        },
      })
      .mockResolvedValueOnce({
        kind: "ok",
        body: { kind: "history_full", entries: [], next_cursor: null },
      });
    const run = createOpenAiHttpToolExecutor(fixture([]), f);
    expect(await run("read_history", "{}")).toEqual({
      content: "[4 / user] one\n[4 / ai_member] two\n続きがあります。cursor: pg+2=",
      isError: false,
    });
    expect(await run("read_history", '{"cursor":"pg+2="}')).toEqual({
      content: "",
      isError: false,
    });
    expect(f.mock.calls).toEqual([
      [{ kind: "history_full" }],
      [{ kind: "history_full", cursor: "pg+2=" }],
    ]);
  });
  it("rejects malformed input, excess properties and unknown tool names before I/O", async () => {
    const f = vi.fn<ContextFetcher>();
    const run = createOpenAiHttpToolExecutor(fixture(["d"]), f);
    for (const [name, args] of [
      ["read_history", "{"],
      ["read_history", "null"],
      ["read_history", "[]"],
      ["read_history", '{"cursor":5}'],
      ["read_history", '{"job_id":"x"}'],
      ["read_document", "{}"],
      ["read_document", '{"document_id":5}'],
      ["read_document", '{"document_id":"d","cursor":"x"}'],
      ["save", "{}"],
    ] as const)
      expect((await run(name, args)).isError).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });
  it("does not echo server messages, invalid responses, or ownership errors", async () => {
    const f = vi
      .fn<ContextFetcher>()
      .mockResolvedValueOnce({
        kind: "ok",
        body: { error: "qualification_lost", reason: "private" },
      })
      .mockResolvedValueOnce({
        kind: "ok",
        body: { error: "document_too_large", document: { title: "private" } },
      })
      .mockResolvedValueOnce({ kind: "conflict", reason: "private" })
      .mockRejectedValueOnce(new WorkerApiError(409, "private"))
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValueOnce(docReply("different-id", "private"));
    const run = createOpenAiHttpToolExecutor(fixture(["d"]), f);
    for (const content of [
      "この文脈を取得する資格がありません。",
      "文書が大きすぎるため取得できません。",
      "処理の所有権が変更されました。",
      "処理の所有権が変更されました。",
      "文脈を取得できませんでした。",
      "文脈を取得できませんでした。",
    ]) {
      expect(await run("read_document", docArgs("d"))).toEqual({ content, isError: true });
    }
  });
});
