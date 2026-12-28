import assert from "node:assert/strict";
import test from "node:test";
import { createMove, ordinary, receive, transferType } from "./note-move-core.ts";

function setup() {
  let scope = "project/chat",
    v = true,
    accepted = true,
    proceed = true,
    queued,
    waiter,
    checked = 0,
    n = 0;
  const ev = [];
  const api = createMove({
    scope: () => scope,
    token: () => String(++n),
    changed: (p) => ev.push(["hint", p]),
    reject: () => ev.push(["reject"]),
    cancel: (t) => ev.push(["cancel", t]),
    check: async () => {
      checked++;
      if (waiter) await waiter;
      return accepted;
    },
    stage: (p, s, t) => ev.push(["stage", p, s.id, t]),
    commit: (p, s, t) => ev.push(["commit", p, s.id, t]),
  });
  const src = (p) => ({
    id: "ordinary-fixture",
    project: "P",
    pane: p,
    valid: () => v,
    permit: (fn) => {
      if (proceed) fn();
      else queued = fn;
    },
    release: () => ev.push(["release"]),
  });
  return {
    api,
    src,
    ev,
    scope: (x) => (scope = x),
    valid: (x) => (v = x),
    allow: (x) => (accepted = x),
    hold: () => (proceed = false),
    run: () => queued?.(),
    wait: (p) => (waiter = p),
    count: () => checked,
  };
}
for (const [s, p] of [
  ["panel", "center"],
  ["center", "panel"],
])
  test(s + " → " + p + ": release only after destination confirms", async () => {
    const w = setup(),
      t = w.api.start(w.src(s));
    assert.deepEqual(w.ev.at(-1), ["hint", p]);
    assert.equal(w.api.over(s), false);
    assert.equal(w.api.over(p), true);
    await w.api.drop(p, t);
    w.api.end();
    assert.equal(
      w.ev.some((x) => x[0] === "release"),
      false,
    );
    w.api.ready("alien");
    w.api.ready(t);
    w.api.ready(t);
    assert.deepEqual(
      w.ev.filter((x) => ["commit", "release"].includes(x[0])),
      [["commit", p, "ordinary-fixture", t], ["release"]],
    );
  });
test("external/fabricated handle and same pane cannot claim", async () => {
  const w = setup();
  await w.api.drop("panel", "fake");
  const t = w.api.start(w.src("center"));
  await w.api.drop("center", t);
  await w.api.drop("panel", "fake");
  assert.equal(w.count(), 0);
});
test("drag end before drop cancels", async () => {
  const w = setup();
  const t = w.api.start(w.src("center"));
  w.api.end();
  await w.api.drop("panel", t);
  assert.equal(w.count(), 0);
});
test("failed read never commits", async () => {
  const w = setup();
  w.allow(false);
  const t = w.api.start(w.src("center"));
  await w.api.drop("panel", t);
  w.api.ready(t);
  assert(!w.ev.some((x) => x[0] === "release" || x[0] === "stage"));
});
test("late after scope/owner changes or supersession rejected", async () => {
  for (const op of ["scope", "source", "new"]) {
    const w = setup();
    let resume;
    w.wait(new Promise((r) => (resume = r)));
    const t = w.api.start(w.src("center")),
      done = w.api.drop("panel", t);
    if (op === "scope") w.scope("other");
    if (op === "source") w.valid(false);
    if (op === "new") w.api.start(w.src("panel"));
    resume();
    await done;
    w.api.ready(t);
    assert(!w.ev.some((x) => x[0] === "stage" || x[0] === "release"));
  }
});
test("blocked destination read after staging preserves source", async () => {
  const w = setup();
  const t = w.api.start(w.src("center"));
  await w.api.drop("panel", t);
  w.api.refused(t);
  w.api.ready(t);
  assert(!w.ev.some((x) => x[0] === "release"));
});
test("cancel or later invalidation during leave confirmation cannot transfer", async () => {
  for (const change of ["cancel", "invalid"]) {
    const w = setup();
    const t = w.api.start(w.src("center"));
    await w.api.drop("panel", t);
    w.hold();
    w.api.ready(t);
    assert(!w.ev.some((x) => x[0] === "commit"));
    if (change === "cancel") w.api.clear();
    else w.valid(false);
    w.run();
    assert(!w.ev.some((x) => x[0] === "release"));
  }
});
test("reject empty scope and unconfirmed source", () => {
  const w = setup();
  w.scope(null);
  assert.equal(w.api.start(w.src("center")), null);
  w.scope("confirmed");
  w.valid(false);
  assert.equal(w.api.start(w.src("center")), null);
});
test("ordinary and scope/ID checks on fresh record", () => {
  const k = { id: "N", project: "P" },
    x = { id: "N", project_id: "P", doc_kind: "project_note", doc_status: "draft" };
  assert(ordinary(x, k));
  assert(ordinary({ ...x, doc_status: "canonical" }, k));
  for (const z of [
    { id: "fake" },
    { project_id: "Q" },
    { doc_kind: "standalone" },
    { doc_status: "proposal" },
    { doc_status: "archived" },
  ])
    assert(!ordinary({ ...x, ...z }, k));
  assert(ordinary({ ...x, project_id: null, doc_kind: "standalone" }, { id: "N", project: null }));
});
for (const [trusted, types, eligible, editable, blocked, called] of [
  [true, [transferType], true, false, true, true],
  [false, [transferType], true, false, false, false],
  [true, ["Files"], false, false, true, false],
  [true, ["text/plain"], false, true, false, false],
  [true, [transferType], false, false, true, false],
  [true, ["text/uri-list"], false, false, true, false],
])
  test("pane DOM entry " + JSON.stringify([trusted, types, eligible, editable]), () => {
    let prevent = false,
      did = false;
    const e = {
      isTrusted: trusted,
      dataTransfer: { types, getData: () => "opaque", dropEffect: "" },
      preventDefault: () => {
        prevent = true;
      },
    };
    receive("drop", "center", e, editable, {
      over: () => eligible,
      drop: async (p, t) => {
        did = p === "center" && t === "opaque";
      },
    });
    assert.equal(prevent, blocked);
    assert.equal(did, called);
  });
