import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const view = readFileSync(new URL("./conversation-view.tsx", import.meta.url), "utf8");
const row = readFileSync(new URL("./message-row.tsx", import.meta.url), "utf8");
const store = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("./stage-one.css", import.meta.url), "utf8");
// Use the delivered implementation, not a separately reimplemented lookup. Synthetic color helper only.
const start = view.indexOf("function ordinaryQuoteRow(");
const end = view.indexOf("/**", view.indexOf("return found;", start));
assert.ok(start >= 0 && end > start);
const pure = stripTypeScriptTypes(view.slice(start, end));
const moduleSource = 'const memberThemePaintFor=(c)=>({color:c??"fixture-default"});\n' + pure;
const { indexDisplayedQuotes } = await import(
  "data:text/javascript;base64," + Buffer.from(moduleSource).toString("base64")
);
const mk = (id, cid = "c", sender = "user", patch = {}) => ({
  kind: "confirmed",
  display_category: "normal",
  message_id: id,
  message: {
    id,
    conversation_id: cid,
    sender_type: sender,
    sender_member_id: "synthetic",
    delivery_status: "accepted",
    content_md: "一行\r\n二行",
    ...patch,
  },
});
const indexed = (rows) =>
  indexDisplayedQuotes(
    rows,
    "c",
    new Map([["synthetic", { name: "架空担当", theme_color: "#113355" }]]),
  );
test("self and AI first line/ID/name/color; no payload mutation", () => {
  const self = mk("s"),
    ai = mk("a", "c", "ai_member"),
    q = indexed([self, ai]);
  assert.deepEqual(q.get("s"), {
    messageId: "s",
    authorName: "清志",
    excerpt: "一行",
    memberColor: null,
  });
  assert.deepEqual(q.get("a"), {
    messageId: "a",
    authorName: "架空担当",
    excerpt: "一行",
    memberColor: "#113355",
  });
  assert.equal(self.message.content_md, "一行\r\n二行");
});
test("not available: other conversation, local, partial, notice, unknown, mismatching ID", () => {
  const items = [
    mk("x", "other"),
    { kind: "local", message_id: "l" },
    { ...mk("p"), display_category: "partial_cancelled" },
    { ...mk("n"), display_category: "system_status_notice" },
    mk("z", "c", "system"),
    mk("u", "c", "user", { delivery_status: "unknown" }),
    mk("m", "c", "user", { id: "else" }),
  ];
  assert.equal(indexed(items).size, 0);
});
test("ambiguous same-conversation ID is not a quote target", () => {
  assert.equal(indexed([mk("1"), mk("1"), mk("1")]).size, 0);
  assert.equal(indexed([mk("1"), { ...mk("1"), display_category: "partial_cancelled" }]).size, 0);
  assert.equal(indexed([mk("1"), mk("1", "other")]).size, 1);
});
test("native menu uses existing eligible thread callback only; opening/copying does not invoke it", () => {
  const bubble = row.slice(
    row.indexOf("function ConfirmedBubble("),
    row.indexOf("function MessageTimestamp("),
  );
  assert.ok(!/createOrOpenThread|sendMessage|fetch\s*\(/.test(bubble));
  assert.match(bubble, /onClick=\{\(\) => choose\(thread\)\}/);
  assert.ok(
    bubble.indexOf("choose(reply)") < bubble.indexOf("choose(thread)") &&
      bubble.indexOf("choose(thread)") < bubble.indexOf("choose(copy)"),
  );
  assert.match(bubble, /android && <SelectionTextAction text=\{text\}/);
});
test("draft write patches quote only; failed/uncertain boundaries guarded; no additional retrieval", () => {
  const fun = view.slice(
    view.indexOf("const writeShownQuote ="),
    view.indexOf("const quoteFlash ="),
  );
  assert.match(fun, /saveOutcomeUnknown/);
  assert.match(fun, /storageBlocked/);
  assert.match(fun, /paused_auth/);
  assert.match(fun, /!fresh.hasCaughtUpToBoundary/);
  assert.match(fun, /setComposerDraft\(conversationId, \{ quote: q \}\)/);
  assert.doesNotMatch(fun, /fetch\s*\(|request\s*\(|beginSend\(|syncNow\(/);
  assert.match(
    store,
    /saveOutcomeUnknown: prev.saveOutcomeUnknown === true \|\| next.saveOutcomeUnknown === true/,
  );
});
test("missing/out-of-scope source is not fetched; scroll/flash is local and finite", () => {
  const nav = view.slice(
    view.indexOf("const jumpToShownQuote"),
    view.indexOf("const composerBusy"),
  );
  assert.match(nav, /scrollContainerRef.current.querySelectorAll/);
  assert.match(nav, /nodes.length !== 1/);
  assert.match(nav, /600/);
  assert.doesNotMatch(nav, /document.querySelector|fetch\s*\(|syncNow\(/);
  assert.match(css, /cv-b2-bubble \{ touch-action: pan-y pinch-zoom/);
});
