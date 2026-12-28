// Node 24+: node --test documents-list-events.nodecheck.mjs (next to the candidate documents-api.ts).
// Synthetic loader/host only. Test production subscription, scheduling, listing and visible() functions.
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
      "export const request=(path,signal)=>globalThis.listEventFixture(path,signal);export const invalid=()=>{throw Error('invalid fixture')}",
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
const { createDocumentListUpdates, listing, visible } = await import("./documents-api.ts");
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

const nextTurn = () => new Promise((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function harness(t, project = "p") {
  const host = new EventTarget(),
    updates = createDocumentListUpdates();
  const state = { project, filters: { archived: false, query: "" } };
  const calls = [],
    operations = [],
    displayed = [];
  let requests = 0,
    active = 0,
    peak = 0;
  // Hold the actual listing request open until the test resolves its synthetic reply.
  globalThis.listEventFixture = (path, signal) => {
    const d = deferred();
    calls.push({ path, signal, ...d });
    active++;
    peak = Math.max(peak, active);
    return d.promise.finally(() => {
      active--;
    });
  };
  const fetchRows = () => {
    ++requests;
    const signal = new AbortController().signal;
    const op = updates
      .read(() => listing(state.project, state.filters.archived, signal))
      .then((rows) => {
        displayed.push(visible(rows, state.filters).map((d) => d.id));
      });
    operations.push(op);
    return op;
  };
  const detach = updates.listen(host, fetchRows);
  t.after(() => {
    detach();
    delete globalThis.listEventFixture;
  });
  return {
    host,
    state,
    calls,
    operations,
    displayed,
    fetchRows,
    detach,
    updates,
    send: (detail) => host.dispatchEvent(new CustomEvent("notes:document-updated", { detail })),
    get requests() {
      return requests;
    },
    get peak() {
      return peak;
    },
  };
}

test("a window-style event uses the current owner's manual listing route and local search", async (t) => {
  const h = harness(t, null);
  h.state.filters = { archived: true, query: "  rIvEr  " };
  h.send({ id: "another-owner-is-not-a-path" });
  await nextTurn();
  assert.equal(h.requests, 1);
  assert.deepEqual(
    h.calls.map((c) => c.path),
    ["documents/unaffiliated?include_archived=true"],
  );
  h.calls[0].resolve({
    documents: [
      row("hidden", { project_id: null, title: "山", doc_status: "archived" }),
      row("shown", { project_id: null, title: "River note", doc_status: "archived" }),
      row("active", { project_id: null, title: "River", doc_status: "canonical" }),
    ],
  });
  await h.operations[0];
  assert.deepEqual(h.displayed, [["shown"]]);
  assert.deepEqual(h.state.filters, { archived: true, query: "  rIvEr  " });
});

test("detach drops queued work, in-flight follow-up and later events", async (t) => {
  const h = harness(t);
  const manual = h.fetchRows();
  h.send({ id: "during" });
  h.detach();
  h.send({ id: "after" });
  h.calls[0].resolve({ documents: [] });
  await manual;
  await nextTurn();
  assert.equal(h.requests, 1);
  const off = h.updates.listen(h.host, h.fetchRows);
  h.send({ id: "queued-before-detach" });
  off();
  await nextTurn();
  assert.equal(h.requests, 1);
});

test("malformed and unrelated events do not request or throw", async (t) => {
  const h = harness(t);
  for (const detail of [undefined, null, {}, 0, "id", { id: 9 }, { id: null }]) h.send(detail);
  h.host.dispatchEvent(new Event("notes:document-updated"));
  h.host.dispatchEvent(new CustomEvent("other", { detail: { id: "x" } }));
  await nextTurn();
  assert.equal(h.requests, 0);
});

test("burst during a manual read preserves it; one follow-up uses the current selection", async (t) => {
  const h = harness(t);
  const first = h.fetchRows();
  for (let i = 0; i < 8; i++) h.send({ id: String(i) });
  await nextTurn();
  assert.equal(h.requests, 1);
  assert.equal(h.calls[0].signal.aborted, false);
  h.state.filters = { archived: true, query: "river" };
  h.calls[0].resolve({ documents: [] });
  await first;
  await nextTurn();
  assert.deepEqual(
    h.calls.map((c) => c.path),
    ["projects/p/documents", "projects/p/documents?include_archived=true"],
  );
  h.calls[1].resolve({ documents: [] });
  await h.operations[1];
  await nextTurn();
  assert.equal(h.requests, 2);
  assert.equal(h.peak, 1);
});

test("same-project row validation still rejects a wrong owner; pending signal survives failure", async (t) => {
  const h = harness(t);
  const first = h.fetchRows();
  h.send({ id: "foreign-id" });
  h.calls[0].resolve({ documents: [row("foreign", { project_id: "other" })] });
  await assert.rejects(first, /invalid fixture/);
  await nextTurn();
  assert.deepEqual(
    h.calls.map((c) => c.path),
    ["projects/p/documents", "projects/p/documents"],
  );
  h.calls[1].resolve({ documents: [] });
  await h.operations[1];
  await nextTurn();
  assert.deepEqual(h.displayed, [[]]);
  assert.equal(h.requests, 2);
});

test("signals before a void-returning deferred loader begins share one refresh request", async () => {
  const host = new EventTarget(),
    receiver = createDocumentListUpdates();
  let starts = 0;
  const off = receiver.listen(host, () => {
    starts++;
  });
  const signal = () =>
    host.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id: "x" } }));
  try {
    signal();
    await nextTurn();
    signal();
    signal();
    await nextTurn();
    assert.equal(starts, 1);
    const d = deferred(),
      reading = receiver.read(() => d.promise);
    signal();
    signal();
    await nextTurn();
    assert.equal(starts, 1);
    d.resolve([]);
    await reading;
    await nextTurn();
    assert.equal(starts, 2);
  } finally {
    off();
  }
});
