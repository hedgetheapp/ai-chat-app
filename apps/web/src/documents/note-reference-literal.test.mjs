import assert from "node:assert/strict";
import test from "node:test";
import { noteProjection, wholeNoteSelection } from "./note-reference.ts";

// R4-fix3 仕様（第3ラウンド再レビュー必須1件の閉鎖条件）：
// コード例の中の参照表記は文字どおりに扱い、チップ化しない。
// 対象は ①字下げコードブロック ②リストマーカー直後がタブ区切りのフェンス。
// コード外の本物の参照は引き続き原子単位（チップ）として扱う。

const id = "01234567-89ab-7123-8def-000000000001";
const token = `[📄 Note1](note:${id})`;

test("indented code block (4 spaces after a blank line) stays literal", () => {
  const raw = `段落テキスト\n\n    ${token}\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});

test("indented code block at the start of the text stays literal", () => {
  const raw = `    ${token}\n\n次の段落`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});

test("list fence with a tab after the marker stays literal", () => {
  const raw = `-\t~~~md\n    ${token}\n    ~~~\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});

test("a real reference outside the indented block is still an atomic chip", () => {
  const raw = `段落テキスト\n\n    ${token}\n\n${token}`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 1);
  // コード外の参照だけがチップになり、選択はそのチップ全体へだけ広がる
  const chipStart = p.text.lastIndexOf("📄 Note1");
  const sel = wholeNoteSelection(p, chipStart + 2, chipStart + 3);
  assert.equal(sel.a, chipStart);
  assert.equal(p.text.slice(sel.a, sel.b), "📄 Note1");
});

test("a real reference on its own is still an atomic chip (control)", () => {
  const p = noteProjection(token);
  assert.equal(p.runs.length, 1);
  assert.equal(p.text, "📄 Note1");
});

test("a reference inside a normal fenced block stays literal (control)", () => {
  const raw = "~~~md\n" + token + "\n~~~\n";
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});
