import { afterEach, describe, expect, it, vi } from "vitest";
import { historyPair, historyParts } from "./document-history-modal";
import { approve, comparison, type Doc, historyPage, revisionText } from "./documents-api";

afterEach(() => vi.unstubAllGlobals());

describe("履歴の表示契約", () => {
  it("最新版は直前版、旧版は最新版、1版のみは全文", () => {
    expect(historyPair(5, 5, 3)).toEqual({ left: 3, right: 5 });
    expect(historyPair(5, 2, 3)).toEqual({ left: 2, right: 5 });
    expect(historyPair(1, 1)).toEqual({ left: undefined, right: 1 });
  });
  it("差分は行を失わず、未変更行が5行を超える場合のみ折りたたむ", () => {
    for (const n of [5, 6]) {
      const common = Array.from({ length: n }, (_, i) => `同${i}`).join("\n");
      const before = `${common}\n以前`;
      const after = `${common}\n現在`;
      const parts = historyParts(before, after);
      expect(parts.filter((p) => p.kind === "collapsed")).toHaveLength(n > 5 ? 1 : 0);
      const rows = parts.flatMap((p) => p.lines);
      expect(
        rows
          .filter((r) => r.kind !== "add")
          .map((r) => r.text)
          .join("\n"),
      ).toBe(before);
      expect(
        rows
          .filter((r) => r.kind !== "remove")
          .map((r) => r.text)
          .join("\n"),
      ).toBe(after);
    }
  });
  it("改訂案の比較・承認は履歴の復元APIに送らない", async () => {
    const base: Doc = {
      id: "base",
      project_id: null,
      doc_kind: "standalone",
      doc_status: "canonical",
      title: "正本",
      content_md: "元",
      revision: 4,
      is_pinned_context: 0,
      is_favorite: 0,
      base_document_id: null,
      base_document_revision: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      author: {
        type: "user",
        member_id: null,
        display_name: null,
        model_snapshot: null,
        effort_snapshot: null,
      },
    };
    const proposal: Doc = {
      ...base,
      id: "proposal",
      doc_status: "proposal",
      base_document_id: base.id,
      base_document_revision: base.revision,
      revision: 1,
    };
    const boundary = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ proposal, base }))
      .mockResolvedValueOnce(
        Response.json({
          document: { ...proposal, doc_status: "canonical" },
          base_document: { ...base, doc_status: "archived" },
        }),
      );
    vi.stubGlobal("fetch", boundary);
    const pair = await comparison(proposal.id);
    const saved = await approve(pair, false, "operation");
    expect(saved.doc_status).toBe("canonical");
    expect(boundary.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/v1/documents/proposal/revision-comparison",
      "/api/v1/documents/proposal/approve-revision",
    ]);
  });
  it("版の共通項目だけでは一覧の増減・版本文を受理しない", async () => {
    const meta = {
      revision: 3,
      title: "題",
      author: { type: "user", member_id: null, display_name: null },
      restored_from_revision: null,
      created_at: "2026-01-01T00:00:00Z",
    };
    const page = {
      document_id: "note",
      current_revision: 3,
      next_before_revision: null,
    };
    const item = { ...meta, added_lines: 2, removed_lines: 1 };
    const body = { ...meta, content_md: "本文" };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ ...page, revisions: [{ ...meta, removed_lines: 1 }] }),
        )
        .mockResolvedValueOnce(Response.json({ ...page, revisions: [{ ...meta, added_lines: 2 }] }))
        .mockResolvedValueOnce(
          Response.json({ ...page, revisions: [{ ...item, added_lines: "2" }] }),
        )
        .mockResolvedValueOnce(
          Response.json({ ...page, revisions: [{ ...item, removed_lines: -1 }] }),
        )
        .mockResolvedValueOnce(Response.json(meta))
        .mockResolvedValueOnce(Response.json({ ...meta, content_md: 42 }))
        .mockResolvedValueOnce(Response.json({ ...page, revisions: [item] }))
        .mockResolvedValueOnce(Response.json(body)),
    );
    for (let i = 0; i < 4; i++) await expect(historyPage("note")).rejects.toThrow();
    for (let i = 0; i < 2; i++) await expect(revisionText("note", 3)).rejects.toThrow();
    await expect(historyPage("note")).resolves.toEqual({ ...page, revisions: [item] });
    await expect(revisionText("note", 3)).resolves.toEqual(body);
  });
  it("別の文書・版の応答は採用しない", async () => {
    const author = { type: "user", member_id: null, display_name: null };
    const rev = {
      revision: 3,
      title: "t",
      author,
      restored_from_revision: null,
      created_at: "2026-01-01T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            document_id: "other",
            current_revision: 3,
            next_before_revision: null,
            revisions: [{ ...rev, added_lines: 0, removed_lines: 1 }],
          }),
        )
        .mockResolvedValueOnce(Response.json({ ...rev, content_md: "text" })),
    );
    await expect(historyPage("note")).rejects.toThrow();
    await expect(revisionText("note", 2)).rejects.toThrow();
  });
});
