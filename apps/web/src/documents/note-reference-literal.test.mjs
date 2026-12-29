import assert from "node:assert/strict";
import test from "node:test";
import { editNotes, noteProjection, wholeNoteSelection } from "./note-reference.ts";

// R4-fix3 仕様（第3ラウンド再レビュー必須1件の閉鎖条件）：
// コード例の中の参照表記は文字どおりに扱い、チップ化しない。
// 対象は ①字下げコードブロック ②リストマーカー直後がタブ区切りのフェンス。
// コード外の本物の参照は引き続き原子単位（チップ）として扱う。
//
// R4-fix4 仕様（第4ラウンド限定再レビュー必須1件の継続・閉鎖条件）：
// ①段落を中断できない番号（2. など）はリスト開始として扱わない。見出し行・
//   閉じたフェンスの直後（空行なし）でも字下げコードを開始できる。
// ②リストが開始できる文脈でない所では、タブ区切りフェンスも開かない。
// 閉鎖条件：①は表示・選択・原文削除が1文字だけ、②は参照全体だけ。
// 既存対照（段落の継続行はコードにしない／割り込み可能なリストのフェンス）は維持する。
//
// R4-fix5 仕様（第5ラウンド限定再確認の必須1件・閉鎖条件）：
// 番号付きリストの項の下に字下げした子の箇条書きを挟んでも、次の兄弟項の
// タブ区切りフェンスは開く（リスト文脈は深さごとに保持し、子が終われば
// 親の文脈へ戻して兄弟判定する）。この入力でコード中の参照は文字どおりで、
// 1文字の削除は原文の1文字だけを消し、前後の本物の参照は全体単位のまま。
// 逆方向の対照（段落途中の擬似フェンスは開かない）は fix4 の既存テストが担う。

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

// ---- R4-fix4 ①：段落を中断できない番号はリスト開始ではない ----

test("a '2.' paragraph line does not turn the following blank-separated 4-space line into list content", () => {
  const raw = `注意事項：\n2. 先に出す例\n\n    ${token}\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
  // コード例の中では「N」1文字の削除が原文の1文字だけを消す
  const i = raw.indexOf("Note1");
  assert.equal(editNotes(p, i, i + 1, "").text, raw.slice(0, i) + raw.slice(i + 1));
});

test("an indented line right after a heading (no blank line) starts indented code", () => {
  const raw = `# 操作例\n    ${token}\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
  const i = raw.indexOf("Note1");
  assert.equal(editNotes(p, i, i + 1, "").text, raw.slice(0, i) + raw.slice(i + 1));
});

test("an indented line right after a closed fence (no blank line) starts indented code", () => {
  const raw = `~~~md\ncode\n~~~\n    ${token}\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
  const i = raw.indexOf("Note1");
  assert.equal(editNotes(p, i, i + 1, "").text, raw.slice(0, i) + raw.slice(i + 1));
});

// ---- R4-fix4 ②：リストが開始できない文脈ではタブ区切りフェンスも開かない ----

test("a '2.' line that cannot interrupt a paragraph does not open a tab-separated fence", () => {
  const raw = `注意事項：\n2.\t~~~md\n    ${token}\n`;
  const p = noteProjection(raw);
  // 参照はコード外の本物なのでチップになり、選択・削除は参照全体だけになる
  assert.equal(p.runs.length, 1);
  const run = p.runs[0];
  const sel = wholeNoteSelection(p, run.start + 2, run.start + 3);
  assert.equal(sel.a, run.start);
  assert.equal(sel.b, run.end);
  assert.equal(editNotes(p, run.start + 1, run.start + 2, "").text, raw.replace(token, ""));
});

// ---- R4-fix4 の対照（直してはいけない側） ----

test("a 4-space continuation line of an open paragraph stays a paragraph (control)", () => {
  const raw = `段落の行\n    ${token}\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 1);
});

test("a bullet list with a tab-separated fence after a paragraph still opens the fence (control)", () => {
  const raw = `段落テキスト\n-\t~~~md\n    ${token}\n    ~~~\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});

test("a '1.' list with a tab-separated fence after a paragraph still opens the fence (control)", () => {
  const raw = `注意事項：\n1.\t~~~md\n    ${token}\n    ~~~\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
});

// ---- R4-fix5：子の箇条書きを挟んでも兄弟項のフェンスは開く ----

test("a numbered item after a nested bullet child still opens its tab-separated fence", () => {
  const raw = `1. 手順\n   - 補足\n2.\t~~~md\n    ${token}\n    ~~~\n`;
  const p = noteProjection(raw);
  assert.equal(p.runs.length, 0);
  assert.equal(p.text, raw);
  // コード例の中では「N」1文字の削除が原文の1文字だけを消す
  const i = raw.indexOf("Note1");
  assert.equal(editNotes(p, i, i + 1, "").text, raw.slice(0, i) + raw.slice(i + 1));
});

test("real references around the nested-list fence stay atomic chips", () => {
  const raw = `${token}\n\n1. 手順\n   - 補足\n2.\t~~~md\n    ${token}\n    ~~~\n\n${token}`;
  const p = noteProjection(raw);
  // チップになるのは前後の本物の参照だけ（コード例の中は文字どおり）
  assert.equal(p.runs.length, 2);
  // editNotes へ渡す選択は表示座標。期待値（消える原文）は原文座標で固定する
  const mid = raw.indexOf("Note1", raw.indexOf("~~~md"));
  const midDisplay = p.text.indexOf("Note1", p.text.indexOf("~~~md"));
  assert.equal(
    editNotes(p, midDisplay, midDisplay + 1, "").text,
    raw.slice(0, mid) + raw.slice(mid + 1),
  );
  const chipStart = p.text.lastIndexOf("📄 Note1");
  const sel = wholeNoteSelection(p, chipStart + 2, chipStart + 3);
  assert.equal(sel.a, chipStart);
  assert.equal(p.text.slice(sel.a, sel.b), "📄 Note1");
  // 両端の保証（第6ラウンド任意指摘）：前側チップも全体単位でだけ消え、
  // 後側チップの削除でも消えるのはその参照1個だけ
  const headSel = wholeNoteSelection(p, 2, 3);
  assert.equal(headSel.a, 0);
  assert.equal(p.text.slice(headSel.a, headSel.b), "📄 Note1");
  assert.equal(editNotes(p, headSel.a + 1, headSel.a + 2, "").text, raw.slice(token.length));
  const tailStart = raw.lastIndexOf(token);
  assert.equal(editNotes(p, chipStart + 1, chipStart + 2, "").text, raw.slice(0, tailStart));
});
