// Isolated candidate static test. Run from the repository root after applying candidate patch.
// node job-20261227-075016-09cf.candidate-a1.test.mjs [stage-one.css path] [message-row.tsx path]
// This checks CSS source and scoped hypothetical DOM fixtures, not browser/computed styles.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

function verifySelectionBoundary(css, ts) {
  const checks = [];
  function add(name, condition) {
    checks.push({ name, pass: Boolean(condition) });
  }
  function rules(selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...css.matchAll(new RegExp("^\\s*" + escaped + "\\s*\\{([^{}]*)\\}", "gm"))].map(
      (m) => ({ body: m[1], start: m.index }),
    );
  }
  function value(body, property) {
    const esc = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return body
      ?.match(new RegExp("(?:^|;)\\s*" + esc + "\\s*:\\s*([^;]+)\\s*;?", "m"))?.[1]
      ?.trim();
  }
  function mediaContains(query, selector) {
    return css.includes(query + "\n  " + selector + " {");
  }
  const base = ".cv-b2-bubble > .cv-body";
  const android = ".cv-b2-bubble.cv-b2-android-select > .cv-body";
  const oldPrefix =
    '[data-confirmed-actions="true"][data-menu="true"] > [data-scroll-content] > .cv-msg > .cv-msg-main > .cv-bubble-line > ';
  const legacy = oldPrefix + ".cv-bubble:where(:not(.cv-b2-bubble)) > .cv-body";
  const direct = rules(base),
    suppression = rules(android),
    sheet = rules(".cv-selectable-source"),
    old = rules(legacy);
  add(
    "01_B2_base_text_select",
    direct.length === 1 &&
      value(direct[0]?.body, "user-select") === "text" &&
      value(direct[0]?.body, "-webkit-user-select") === "text",
  );
  add(
    "02_android_media_boundary",
    suppression.length === 1 && mediaContains("@media (max-width: 959px) {", android),
  );
  add(
    "03_android_pre_menu_suppression",
    suppression.length === 1 &&
      value(suppression[0]?.body, "user-select") === "none" &&
      value(suppression[0]?.body, "-webkit-user-select") === "none" &&
      value(suppression[0]?.body, "-webkit-touch-callout") === "none" &&
      !android.includes("data-menu"),
  );
  add(
    "04_existing_android_marker",
    ts.includes('className={cn("cv-bubble cv-b2-bubble", android && "cv-b2-android-select")}') &&
      ts.includes(
        'const android = mobile && typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);',
      ) &&
      ts.includes('const mobileQuery = "(max-width: 959px)";'),
  );
  add(
    "05_legacy_selector_excludes_B2",
    old.length === 1 &&
      rules(oldPrefix + ".cv-bubble > .cv-body").length === 0 &&
      value(old[0]?.body, "user-select") === "none" &&
      value(old[0]?.body, "-webkit-touch-callout") === "none",
  );
  add(
    "06_selection_sheet_text_select",
    sheet.length === 1 &&
      value(sheet[0]?.body, "user-select") === "text" &&
      value(sheet[0]?.body, "-webkit-user-select") === "text" &&
      value(sheet[0]?.body, "-webkit-touch-callout") === "default",
  );
  add(
    "07_direct_child_and_portal",
    ts.includes('<div className="cv-body">{body}</div>') &&
      ts.includes("copy={copyContent}>{ordinaryBody}</ConfirmedBubble>") &&
      ts.includes("{children}") &&
      ts.includes("{menu && createPortal(menu, document.body)}") &&
      ts.includes('<p className="cv-selectable-source" dir="auto">{shown}</p>'),
  );
  // Structural fixture matcher for only these two direct-child selectors.
  // No browser layout, event handling, or external styles are simulated.
  function matches(selector, fixture) {
    const [parent, child] = selector.split(" > ");
    return (
      parent
        .split(".")
        .filter(Boolean)
        .every((c) => fixture.parent.includes(c)) &&
      child
        .split(".")
        .filter(Boolean)
        .every((c) => fixture.child.includes(c))
    );
  }
  function classify(f) {
    let user;
    if (direct.length === 1 && matches(base, f)) user = value(direct[0].body, "user-select");
    if (suppression.length === 1 && f.width <= 959 && matches(android, f))
      user = value(suppression[0].body, "user-select");
    if (sheet.length === 1 && f.child.includes("cv-selectable-source"))
      user = value(sheet[0].body, "user-select");
    return user;
  }
  const fixtures = [
    [
      "08_android_before_menu",
      390,
      ["cv-bubble", "cv-b2-bubble", "cv-b2-android-select"],
      ["cv-body"],
      false,
      "none",
    ],
    [
      "09_android_after_menu",
      390,
      ["cv-bubble", "cv-b2-bubble", "cv-b2-android-select"],
      ["cv-body"],
      true,
      "none",
    ],
    ["10_pc_at_960", 960, ["cv-bubble", "cv-b2-bubble"], ["cv-body"], false, "text"],
    [
      "11_pc_width_changed_stale_marker",
      960,
      ["cv-bubble", "cv-b2-bubble", "cv-b2-android-select"],
      ["cv-body"],
      false,
      "text",
    ],
    ["12_narrow_non_android", 390, ["cv-bubble", "cv-b2-bubble"], ["cv-body"], false, "text"],
    [
      "13_android_width_959",
      959,
      ["cv-bubble", "cv-b2-bubble", "cv-b2-android-select"],
      ["cv-body"],
      false,
      "none",
    ],
    ["14_selection_sheet", 390, ["cv-selection-dialog"], ["cv-selectable-source"], true, "text"],
    ["15_other_old_body_untouched_by_B2", 390, ["cv-bubble"], ["cv-body"], false, undefined],
    [
      "16_non_body_not_targeted",
      390,
      ["cv-bubble", "cv-b2-bubble", "cv-b2-android-select"],
      ["cv-b2-quote"],
      false,
      undefined,
    ],
  ];
  for (const [n, width, parent, child, menu, expected] of fixtures)
    add(n, classify({ width, parent, child, menu }) === expected);
  return checks;
}

const [
  cssPath = "apps/web/src/conversation/stage-one.css",
  tsxPath = "apps/web/src/conversation/message-row.tsx",
] = process.argv.slice(2);
const checks = verifySelectionBoundary(
  readFileSync(cssPath, "utf8"),
  readFileSync(tsxPath, "utf8"),
);
for (const check of checks) console.log(`${check.pass ? "PASS" : "FAIL"} ${check.name}`);
const passed = checks.filter((check) => check.pass).length;
console.log(`${passed}/${checks.length} static checks`);
assert.ok(
  checks.every((check) => check.pass),
  "selection CSS boundary checks failed",
);
