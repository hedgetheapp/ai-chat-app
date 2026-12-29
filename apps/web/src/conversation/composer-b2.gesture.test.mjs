import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Invoke the actual JSX entry handlers against a synthetic event target.
// This is not ReactDOM, native Android gesture recognition, or a browser E2E.
const code = readFileSync(new URL("./message-row.tsx", import.meta.url), "utf8");
const src = code.slice(
  code.indexOf('return <div className="cv-bubble cv-b2-bubble"'),
  code.indexOf("function MessageTimestamp"),
);
function fn(name, ctx) {
  const marker = name + "={",
    p = src.indexOf(marker);
  assert.ok(p >= 0);
  const a = p + marker.length;
  let depth = 1,
    b = a;
  for (; b < src.length; b++) {
    if (src[b] === "{") depth++;
    if (src[b] === "}" && !--depth) break;
  }
  return runInNewContext("(" + src.slice(a, b) + ")", ctx);
}
function fixture() {
  const calls = [],
    timers = new Map();
  let next = 0;
  const ctx = {
    android: true,
    gesture: { current: null },
    point: null,
    plain: (t) => t === "body",
    open: (x, y) => {
      calls.push(["open", x, y]);
      ctx.point = { x, y };
    },
    reply: () => calls.push(["reply"]),
    navigator: { vibrate: (n) => calls.push(["haptic", n]) },
    window: {
      getSelection: () => ({ toString: () => "" }),
      clearTimeout: (id) => timers.delete(id),
      setTimeout: (cb, ms) => {
        const i = ++next;
        timers.set(i, { cb, ms });
        return i;
      },
    },
  };
  ctx.cancelGesture = () => {
    timers.delete(ctx.gesture.current?.timer);
    ctx.gesture.current = null;
  };
  const names = ["onPointerDown", "onPointerMove", "onPointerUp", "onContextMenu", "onKeyDown"];
  const h = Object.fromEntries(names.map((n) => [n, fn(n, ctx)]));
  const el = { setPointerCapture() {}, getBoundingClientRect: () => ({ left: 20, top: 30 }) };
  const at = (name, x = 0, y = 0, patch = {}) =>
    h[name]({
      currentTarget: el,
      target: "body",
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      preventDefault() {},
      ...patch,
    });
  const tick = (ms) => {
    for (const [id, t] of timers)
      if (t.ms <= ms) {
        timers.delete(id);
        t.cb();
      }
  };
  return { ctx, calls, at, tick, el };
}
test("contextmenu: exact cursor, not interactive content", () => {
  const { ctx, calls, at } = fixture();
  ctx.android = false;
  at("onContextMenu", 32, 45, { target: "button" });
  at("onContextMenu", 32, 45);
  assert.deepEqual(calls, [["open", 32, 45]]);
});
test("Shift+F10 invokes bubble, does not steal child key", () => {
  const { calls, at, el } = fixture();
  at("onKeyDown", 0, 0, { key: "F10", shiftKey: true, target: "button" });
  at("onKeyDown", 0, 0, { key: "F10", shiftKey: true, target: el });
  assert.deepEqual(calls, [["open", 26, 36]]);
});
test("native early context does not circumvent 300ms; press ends without duplicate swipe", () => {
  const { calls, at, tick } = fixture();
  at("onPointerDown", 1, 2);
  at("onContextMenu", 1, 2);
  tick(299);
  assert.deepEqual(calls, []);
  tick(300);
  at("onPointerUp", 65, 2);
  assert.deepEqual(calls, [
    ["haptic", 10],
    ["open", 1, 2],
  ]);
});
test("48 px threshold, vertical cancel, no second callback", () => {
  for (const [x, y, n] of [
    [47, 0, 0],
    [48, 0, 1],
    [50, 30, 0],
    [-52, 0, 0],
  ]) {
    const { at, calls } = fixture();
    at("onPointerDown");
    at("onPointerMove", x, y);
    at("onPointerUp", x, y);
    at("onPointerUp", x, y);
    assert.equal(calls.filter((c) => c[0] === "reply").length, n);
  }
});
test("selected text, second finger and cancelled pointer leave draft untouched", () => {
  const { ctx, at, calls, tick } = fixture();
  at("onPointerDown", 0, 0, { isPrimary: false });
  at("onPointerUp", 80, 0);
  tick(300);
  at("onPointerDown");
  ctx.cancelGesture();
  at("onPointerUp", 80, 0);
  at("onPointerDown");
  at("onPointerMove", 80, 0);
  ctx.window.getSelection = () => ({ toString: () => "selection" });
  at("onPointerUp", 80, 0);
  assert.deepEqual(calls, []);
});
