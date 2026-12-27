// Run from Node 24+: node --test documents-list.nodecheck.mjs. All rows and responses are synthetic.
// No external request or database. The imported candidate functions are not copied or reimplemented.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const deps = new Map(
  Object.entries({
    "@ai-chat-app/shared": "export const extractDocumentSummary=()=>null, generateUuidV7=()=>''",
    "remark-gfm": "export default {}",
    "remark-parse": "export default {}",
    unified: "export const unified=()=>({use(){return this}})",
    "../components/time": "export const detectUserTimeZone=()=> 'Asia/Tokyo'",
    "../tasks/api":
      "export const request=async(path)=>{globalThis.fixtureCalls.push(path);return globalThis.fixtureResponse};export const invalid=()=>{throw Error('invalid fixture')}",
    "../tasks/types": "export const isDay=()=>false, statuses={}",
  }),
);
const hook = registerHooks({
  resolve(name, ctx, next) {
    if (ctx.parentURL?.endsWith("/documents-api.ts") && deps.has(name))
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(deps.get(name)),
      };
    return next(name, ctx);
  },
});
const { visible, listing, formatNoteDateTime, noteAuthor } = await import("./documents-api.ts");
hook.deregister();
const author = {
  type: "user",
  member_id: null,
  display_name: null,
  model_snapshot: null,
  effort_snapshot: null,
};
const base = {
  id: "x",
  title: "river",
  content_md: "secret needle",
  project_id: "p",
  doc_status: "canonical",
  doc_kind: "project_note",
  updated_at: "2026-01-01T15:02:55Z",
  created_at: "2026-01-01T00:00:00Z",
  is_favorite: 0,
  is_pinned_context: 0,
  revision: 1,
  base_document_id: null,
  base_document_revision: null,
  author,
};
const row = (id, extra = {}) => ({ ...base, id, ...extra });
const ids = (rows, query = "", archived = false) =>
  visible(rows, { query, archived }).map((r) => r.id);
test("favorites then newest within group then deterministic ID; no mutation", () => {
  const a = [
    row("z", { is_pinned_context: 1 }),
    row("c", { is_favorite: 1 }),
    row("b", { is_favorite: 1 }),
    row("d", { updated_at: "2026-02-01T00:00:00Z" }),
    row("e", { is_favorite: 1, updated_at: "2026-02-01T00:00:00Z" }),
  ];
  assert.deepEqual(ids(a), ["e", "b", "c", "d", "z"]);
  assert.deepEqual(
    a.map((x) => x.id),
    ["z", "c", "b", "d", "e"],
  );
});
test("title-only case-insensitive substring, trimmed, archive segment independent", () => {
  const a = [
    row("a", { title: "Hill RIVER" }),
    row("b", { title: "not this" }),
    row("c", { doc_status: "archived", title: "riverbank" }),
  ];
  assert.deepEqual(ids(a, " rIvE "), ["a"]);
  assert.deepEqual(ids(a, "rIvE", true), ["c"]);
  assert.deepEqual(ids(a, "secret needle"), []);
  assert.deepEqual(ids(a), ["a", "b"]);
});
test("invalid dates sort last inside the same favorite class", () => {
  assert.deepEqual(ids([row("a", { updated_at: "invalid" }), row("z")]), ["z", "a"]);
});
test("date is in user's zone, day rollover, midnight 00, unknown explicit", () => {
  assert.equal(formatNoteDateTime(base.updated_at), "2026/01/02 00:02");
  assert.equal(formatNoteDateTime("not a date"), "日時不明");
});
test("user / AI / no display name; no model/effort", () => {
  assert.equal(noteAuthor(author), "清志");
  const a = {
    ...author,
    type: "ai_member",
    member_id: "fake",
    display_name: "Echo",
    model_snapshot: "model",
    effort_snapshot: "level",
  };
  assert.equal(noteAuthor(a), "Echo");
  assert.equal(noteAuthor({ ...a, display_name: null }), "AI メンバー（ID：fake）");
});
test("public listing entry point accepts strict bits, rejects omissions, strings and another project's rows", async () => {
  const signal = new AbortController().signal;
  globalThis.fixtureCalls = [];
  try {
    for (const value of [0, 1]) {
      globalThis.fixtureResponse = { documents: [row("a", { is_favorite: value })] };
      assert.equal((await listing("p", false, signal))[0].is_favorite, value);
    }
    for (const value of [undefined, null, "0", "1", 2, -1, true, false]) {
      const d = row("a", { is_favorite: value });
      if (value === undefined) delete d.is_favorite;
      globalThis.fixtureResponse = { documents: [d] };
      await assert.rejects(listing("p", false, signal), /invalid fixture/);
    }
    globalThis.fixtureResponse = { documents: [row("a", { is_pinned_context: "1" })] };
    await assert.rejects(listing("p", false, signal), /invalid fixture/);
    globalThis.fixtureResponse = { documents: [row("other", { project_id: "q" })] };
    await assert.rejects(listing("p", false, signal), /invalid fixture/);
    assert.ok(globalThis.fixtureCalls.every((path) => path === "projects/p/documents"));
    globalThis.fixtureResponse = {
      documents: [row("arch", { project_id: null, doc_status: "archived" })],
    };
    const rows = await listing(null, true, signal);
    assert.deepEqual(ids(rows, "", true), ["arch"]);
    assert.equal(globalThis.fixtureCalls.at(-1), "documents/unaffiliated?include_archived=true");
  } finally {
    delete globalThis.fixtureCalls;
    delete globalThis.fixtureResponse;
  }
});
