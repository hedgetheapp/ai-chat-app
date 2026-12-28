import assert from "node:assert/strict";
import test from "node:test";
import { keyboardAccessoryPlacement, observeKeyboardAccessory } from "./keyboard-viewport.ts";

const visual = (changes = {}) => ({
  width: 390,
  height: 844,
  offsetLeft: 0,
  offsetTop: 0,
  scale: 1,
  ...changes,
});
const base = (changes = {}) => ({
  layoutWidth: 390,
  layoutHeight: 844,
  visual: visual(),
  keyboard: null,
  ...changes,
});

test("visual-only keyboard open, close, reopen and offset tracking", () => {
  assert.equal(keyboardAccessoryPlacement(base()), null);
  assert.deepEqual(keyboardAccessoryPlacement(base({ visual: visual({ height: 480 }) })), {
    top: 446,
    left: 0,
    width: 390,
  });
  assert.equal(keyboardAccessoryPlacement(base()), null);
  assert.deepEqual(keyboardAccessoryPlacement(base({ visual: visual({ height: 460 }) })), {
    top: 426,
    left: 0,
    width: 390,
  });
  assert.deepEqual(
    keyboardAccessoryPlacement(base({ visual: visual({ height: 460, offsetTop: 40 }) })),
    { top: 466, left: 0, width: 390 },
  );
});
test("physical keyboard, ordinary chrome jitter, and simultaneous layout resize are not affirmative", () => {
  assert.equal(keyboardAccessoryPlacement(base({ visual: visual({ height: 780 }) })), null);
  assert.equal(
    keyboardAccessoryPlacement(base({ layoutHeight: 480, visual: visual({ height: 480 }) })),
    null,
  );
  assert.equal(keyboardAccessoryPlacement(base({ visual: null })), null);
});
test("rejects wide, zoomed, invalid or horizontally clipped viewports", () => {
  assert.equal(
    keyboardAccessoryPlacement(
      base({ layoutWidth: 960, visual: visual({ width: 960, height: 480 }) }),
    ),
    null,
  );
  assert.equal(
    keyboardAccessoryPlacement(base({ visual: visual({ scale: 2, height: 480 }) })),
    null,
  );
  assert.equal(
    keyboardAccessoryPlacement(base({ visual: visual({ width: 220, height: 480 }) })),
    null,
  );
  assert.equal(keyboardAccessoryPlacement(base({ visual: visual({ height: NaN }) })), null);
  assert.equal(
    keyboardAccessoryPlacement(base({ visual: visual({ height: 480, offsetTop: 400 }) })),
    null,
  );
});
test("positive docked VirtualKeyboard geometry takes priority and tracks opening", () => {
  assert.deepEqual(
    keyboardAccessoryPlacement(base({ keyboard: { x: 0, y: 540, width: 390, height: 304 } })),
    { top: 506, left: 0, width: 390 },
  );
  assert.deepEqual(
    keyboardAccessoryPlacement(base({ keyboard: { x: 0, y: 500, width: 390, height: 344 } })),
    { top: 466, left: 0, width: 390 },
  );
  assert.deepEqual(
    keyboardAccessoryPlacement(
      base({ visual: null, keyboard: { x: 0, y: 500, width: 390, height: 344 } }),
    ),
    { top: 466, left: 0, width: 390 },
  );
  assert.equal(
    keyboardAccessoryPlacement(base({ keyboard: { x: 0, y: 0, width: 0, height: 0 } })),
    null,
  );
});
test("zero overlay geometry means closed; default zero falls back only to usable visual evidence", () => {
  const zero = { x: 0, y: 0, width: 0, height: 0 };
  assert.equal(
    keyboardAccessoryPlacement(
      base({ visual: visual({ height: 480 }), keyboard: zero, keyboardOverlays: true }),
    ),
    null,
  );
  assert.deepEqual(
    keyboardAccessoryPlacement(base({ visual: visual({ height: 480 }), keyboard: zero })),
    { top: 446, left: 0, width: 390 },
  );
  assert.equal(
    keyboardAccessoryPlacement(
      base({
        visual: visual({ height: 480 }),
        keyboard: { x: 90, y: 580, width: 220, height: 200 },
      }),
    ),
    null,
  );
  assert.equal(
    keyboardAccessoryPlacement(
      base({
        visual: visual({ height: 480 }),
        keyboard: { x: 0, y: 600, width: 390, height: 244 },
      }),
    ),
    null,
  );
});

test("observer responds to synthetic resize/scroll/geometry and removes listeners", () => {
  const vv = Object.assign(new EventTarget(), visual());
  const vk = Object.assign(new EventTarget(), {
    boundingRect: { x: 0, y: 0, width: 0, height: 0 },
    overlaysContent: false,
  });
  const win = Object.assign(new EventTarget(), {
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: vv,
  });
  const doc = Object.assign(new EventTarget(), {
    documentElement: { clientHeight: 844 },
    visibilityState: "visible",
  });
  const restored = [];
  const use = (key, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restored.push(() =>
      old ? Object.defineProperty(globalThis, key, old) : Reflect.deleteProperty(globalThis, key),
    );
  };
  use("window", win);
  use("document", doc);
  use("navigator", { virtualKeyboard: vk });
  const observed = [];
  let release = () => {};
  try {
    release = observeKeyboardAccessory((p) => observed.push(p));
    assert.equal(observed.at(-1), null);
    vv.height = 480;
    vv.dispatchEvent(new Event("resize"));
    assert.equal(observed.at(-1).top, 446);
    vv.offsetTop = 40;
    vv.dispatchEvent(new Event("scroll"));
    assert.equal(observed.at(-1).top, 486);
    vk.boundingRect = { x: 0, y: 500, width: 390, height: 344 };
    vk.dispatchEvent(new Event("geometrychange"));
    assert.equal(observed.at(-1).top, 466);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(observed.at(-1), null);
    assert.equal(vk.overlaysContent, false); // observer performs no configuration write
    const before = observed.length;
    release();
    vv.dispatchEvent(new Event("resize"));
    vk.dispatchEvent(new Event("geometrychange"));
    win.dispatchEvent(new Event("resize"));
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(observed.length, before);
  } finally {
    release();
    for (const restore of restored.reverse()) restore();
  }
});
