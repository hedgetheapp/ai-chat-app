import { describe, expect, it } from "vitest";
import {
  normalizePublicSteps,
  parseStoredPublicSteps,
  readPublicSteps,
  serializePublicSteps,
} from "./public-steps";

const thought = (text: string) => ({ kind: "thought" as const, text });
const summary = (text: string) => ({ kind: "summary" as const, text });

const codePoints = (s: string) => [...s].length;
const utf8 = (s: string) => new TextEncoder().encode(s).length;

describe("normalizePublicSteps", () => {
  it("keeps a small list untouched and reports truncated=false", () => {
    const form = normalizePublicSteps([thought("考え中"), summary("Done")]);
    expect(form).toEqual({
      v: 1,
      items: [thought("考え中"), summary("Done")],
      truncated: false,
    });
  });

  it("returns null when nothing valid remains", () => {
    expect(normalizePublicSteps([])).toBeNull();
    expect(normalizePublicSteps([thought(""), summary("   ")])).toBeNull();
  });

  it("drops empty and whitespace-only items without marking truncation", () => {
    const form = normalizePublicSteps([thought(""), thought("a"), summary("  ")]);
    expect(form).toEqual({ v: 1, items: [thought("a")], truncated: false });
  });

  it("drops an item identical to the immediately preceding kept item", () => {
    const form = normalizePublicSteps([thought("a"), thought("a"), summary("a"), summary("a")]);
    expect(form?.items).toEqual([thought("a"), summary("a")]);
    expect(form?.truncated).toBe(false);
  });

  it("keeps non-consecutive duplicates", () => {
    const form = normalizePublicSteps([thought("a"), summary("b"), thought("a")]);
    expect(form?.items).toHaveLength(3);
    expect(form?.truncated).toBe(false);
  });

  it("cuts a single item at 256 code points on a grapheme boundary", () => {
    const text = "あ".repeat(300);
    const form = normalizePublicSteps([thought(text)]);
    expect(form?.items).toHaveLength(1);
    expect(codePoints(form?.items[0]?.text ?? "")).toBe(256);
    expect(form?.truncated).toBe(true);
  });

  it("does not cut at exactly 256 code points", () => {
    const text = "あ".repeat(256);
    const form = normalizePublicSteps([thought(text)]);
    expect(form?.items[0]?.text).toBe(text);
    expect(form?.truncated).toBe(false);
  });

  it("cuts at 257 code points", () => {
    const text = "あ".repeat(257);
    const form = normalizePublicSteps([thought(text)]);
    expect(codePoints(form?.items[0]?.text ?? "")).toBe(256);
    expect(form?.truncated).toBe(true);
  });

  it("never splits a surrogate pair or a grapheme cluster", () => {
    // 𐮷 is one code point but two UTF-16 units; family emoji is one grapheme, many code points.
    const family = "👨‍👩‍👧‍👦";
    const text = `${"a".repeat(255)}${family}${"b".repeat(50)}`;
    const form = normalizePublicSteps([thought(text)]);
    const kept = form?.items[0]?.text ?? "";
    // The family cluster starts at code point 256, so it cannot fit whole; it must be dropped whole.
    expect(kept).toBe("a".repeat(255));
    expect(form?.truncated).toBe(true);
  });

  it("enforces the 16 item cap: 15 and 16 pass whole, the 17th is dropped", () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => thought(`s${i}`));
    expect(normalizePublicSteps(make(15))?.items).toHaveLength(15);
    expect(normalizePublicSteps(make(15))?.truncated).toBe(false);
    expect(normalizePublicSteps(make(16))?.items).toHaveLength(16);
    expect(normalizePublicSteps(make(16))?.truncated).toBe(false);
    const form17 = normalizePublicSteps(make(17));
    expect(form17?.items).toHaveLength(16);
    expect(form17?.truncated).toBe(true);
  });

  it("enforces the 2048 total code point cap with a prefix of the crossing item", () => {
    // Distinct texts so dedupe does not collapse them. 8 * 256 = 2048 exactly.
    const distinct = Array.from({ length: 8 }, (_, i) => thought(`${i}${"x".repeat(255)}`));
    const exact = normalizePublicSteps(distinct);
    expect(exact?.items).toHaveLength(8);
    expect(exact?.truncated).toBe(false);

    const over = normalizePublicSteps([...distinct, thought("y".repeat(100))]);
    expect(over?.items).toHaveLength(8);
    expect(over?.truncated).toBe(true);

    // 2047 used, next item of 100 code points: only a 1-code-point prefix fits.
    const almost = [
      ...Array.from({ length: 7 }, (_, i) => thought(`${i}${"x".repeat(255)}`)),
      thought("z".repeat(255)),
    ]; // 7*256 + 255 = 2047
    const form = normalizePublicSteps([...almost, thought("q".repeat(100))]);
    const total = (form?.items ?? []).reduce((sum, item) => sum + codePoints(item.text), 0);
    expect(total).toBe(2048);
    expect(form?.items.at(-1)?.text).toBe("q");
    expect(form?.truncated).toBe(true);
  });

  it("enforces the 8192-byte JSON cap independently of the code point caps", () => {
    // 𐮷 is 1 code point but 4 UTF-8 bytes, so the JSON byte cap bites while
    // the code point totals are still at or under their own caps.
    const item = (i: number) => thought(`${"𐮷".repeat(255)}${i}`); // 256 code points, ~1021 bytes
    const seven = normalizePublicSteps(Array.from({ length: 7 }, (_, i) => item(i)));
    expect(seven?.items).toHaveLength(7);
    expect(seven?.truncated).toBe(false);
    expect(utf8(serializePublicSteps(seven as NonNullable<typeof seven>))).toBeLessThanOrEqual(
      8192,
    );

    const eight = normalizePublicSteps(Array.from({ length: 8 }, (_, i) => item(i)));
    expect(eight).not.toBeNull();
    expect(eight?.items).toHaveLength(8);
    expect(eight?.truncated).toBe(true);
    const json = serializePublicSteps(eight as NonNullable<typeof eight>);
    expect(utf8(json)).toBeLessThanOrEqual(8192);
    const total = (eight?.items ?? []).reduce((sum, it) => sum + codePoints(it.text), 0);
    expect(total).toBeLessThanOrEqual(2048);
  });

  it("does not evict earlier items or skip ahead to shorter later items", () => {
    const big = thought("x".repeat(256));
    const items = [
      ...Array.from({ length: 7 }, (_, i) => thought(`${i}${"x".repeat(255)}`)),
      big,
      thought("short"),
    ]; // total before big = 1792; big fills to 2048; "short" must be dropped, not swapped in.
    const form = normalizePublicSteps(items);
    expect(form?.items).toHaveLength(8);
    expect(form?.items.some((item) => item.text === "short")).toBe(false);
    expect(form?.truncated).toBe(true);
  });

  it("serializes with fixed key order and no spaces", () => {
    const form = normalizePublicSteps([thought("a"), summary("b")]);
    expect(serializePublicSteps(form as NonNullable<typeof form>)).toBe(
      '{"v":1,"items":[{"kind":"thought","text":"a"},{"kind":"summary","text":"b"}],"truncated":false}',
    );
  });
});

describe("readPublicSteps", () => {
  it("returns null for absent values", () => {
    expect(readPublicSteps(undefined)).toBeNull();
    expect(readPublicSteps(null)).toBeNull();
  });

  it("accepts a well-formed value and returns the raw items", () => {
    expect(readPublicSteps({ v: 1, items: [{ kind: "thought", text: "x" }] })).toEqual([
      { kind: "thought", text: "x" },
    ]);
    expect(readPublicSteps({ v: 1, items: [] })).toEqual([]);
  });

  it("rejects malformed shapes", () => {
    expect(() => readPublicSteps("nope")).toThrow();
    expect(() => readPublicSteps({ v: 2, items: [] })).toThrow();
    expect(() => readPublicSteps({ v: 1, items: "x" })).toThrow();
    expect(() => readPublicSteps({ v: 1, items: [{ kind: "phase", text: "x" }] })).toThrow();
    expect(() => readPublicSteps({ v: 1, items: [{ kind: "thought", text: 3 }] })).toThrow();
    expect(() => readPublicSteps({ v: 1, items: [], extra: 1 })).toThrow();
    expect(() =>
      readPublicSteps({ v: 1, items: [{ kind: "thought", text: "x", extra: 1 }] }),
    ).toThrow();
  });
});

describe("parseStoredPublicSteps", () => {
  it("round-trips a stored form", () => {
    const form = normalizePublicSteps([thought("a")]);
    const parsed = parseStoredPublicSteps(serializePublicSteps(form as NonNullable<typeof form>));
    expect(parsed).toEqual(form);
  });

  it("returns null for broken or foreign JSON", () => {
    expect(parseStoredPublicSteps("not json")).toBeNull();
    expect(parseStoredPublicSteps('{"v":2,"items":[],"truncated":false}')).toBeNull();
    expect(
      parseStoredPublicSteps('{"v":1,"items":[{"kind":"phase","text":"x"}],"truncated":false}'),
    ).toBeNull();
  });
});
