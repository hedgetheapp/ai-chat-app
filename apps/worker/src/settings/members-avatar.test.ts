import { HTTPException } from "hono/http-exception";
import { describe, expect, test } from "vitest";
import { readAvatarImageData, readThemeColor } from "./members";

// These are synthetic data-URL strings for the specified prefix/length
// contract, not decoded image fixtures. No external URL is requested.
const prefix = "data:image/png;base64,";
const png = prefix + "AA==";
const jpeg = "data:image/jpeg;base64,AA==";
const webp = "data:image/webp;base64,AA==";
const atLimit = prefix + "A".repeat(262120);
const nonMultipleAtMax = prefix + "A".repeat(262144 - prefix.length);

// Deliberately isolated avatar-only persistence mock. This does not claim
// to execute the member routes, D1, migrations or real storage.
type MockProfile = { name: string; avatar_image_data: string | null };

function createMock(input: Record<string, unknown>): MockProfile {
  return { name: "unchanged", avatar_image_data: readAvatarImageData(input) ?? null };
}

function patchMock(saved: MockProfile, input: Record<string, unknown>): MockProfile {
  const value = readAvatarImageData(input);
  return value === undefined ? { ...saved } : { ...saved, avatar_image_data: value };
}

async function expectInvalid(value: unknown) {
  let caught: unknown;
  try {
    readAvatarImageData({ avatar_image_data: value });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HTTPException);
  const res = (caught as HTTPException).getResponse();
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: "validation_error",
    details: [{ field: "avatar_image_data", reason: "invalid_avatar_image_data" }],
  });
}

describe("member avatar data only", () => {
  test("omission, clear, and three allowed prefixes are distinct", () => {
    expect(readAvatarImageData({})).toBeUndefined();
    expect(readAvatarImageData({ avatar_image_data: null })).toBeNull();
    for (const value of [png, jpeg, webp]) {
      expect(readAvatarImageData({ avatar_image_data: value })).toBe(value);
    }
  });

  test("inclusive total character limit", async () => {
    expect(atLimit.length).toBe(262142);
    expect(readAvatarImageData({ avatar_image_data: atLimit })).toBe(atLimit);
    expect(nonMultipleAtMax.length).toBe(262144);
    await expectInvalid(nonMultipleAtMax);
    await expectInvalid(atLimit + "AAAA");
  });

  test("invalid types and data-URL prefixes produce existing 400 form", async () => {
    const invalid: unknown[] = [
      42,
      true,
      [],
      {},
      "https://example.invalid/avatar.png",
      "data:image/svg+xml;base64,AA==",
      "data:image/gif;base64,AA==",
      "data:;base64,AA==",
      "data:image/png,AA==",
      "data:image/png;base64,",
      "data:image/png;base64,AAA",
      "data:image/png;base64,!",
      " " + png,
      "DATA:image/png;base64,AA==",
      "",
    ];
    for (const value of invalid) {
      await expectInvalid(value);
    }
  });

  test("avatar-only mock save/read, keep, clear, replace", () => {
    const saved = createMock({ avatar_image_data: png });
    expect(saved.avatar_image_data).toBe(png);
    const kept = patchMock(saved, {});
    expect(kept).toEqual(saved);
    const cleared = patchMock(kept, { avatar_image_data: null });
    expect(cleared).toEqual({ name: "unchanged", avatar_image_data: null });
    const changed = patchMock(cleared, { avatar_image_data: webp });
    expect(changed).toEqual({ name: "unchanged", avatar_image_data: webp });
    expect(saved.avatar_image_data).toBe(png);
    expect(createMock({}).avatar_image_data).toBeNull();
  });
});

describe("member theme color (U-18 free color)", () => {
  test("palette names, omission and clear behave as before", () => {
    for (const name of ["blue", "green", "purple", "amber", "rose"]) {
      expect(readThemeColor({ theme_color: name })).toBe(name);
    }
    expect(readThemeColor({})).toBeUndefined();
    expect(readThemeColor({ theme_color: null })).toBeNull();
  });

  test("#rrggbb free colors are accepted verbatim", () => {
    expect(readThemeColor({ theme_color: "#0b57d0" })).toBe("#0b57d0");
    expect(readThemeColor({ theme_color: "#A1B2C3" })).toBe("#A1B2C3");
  });

  test("non-palette strings and malformed hex are rejected", async () => {
    for (const value of ["red", "#12345", "#1234567", "0b57d0", " #0b57d0", 42, true]) {
      let caught: unknown;
      try {
        readThemeColor({ theme_color: value });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HTTPException);
      const res = (caught as HTTPException).getResponse();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: "validation_error",
        details: [{ field: "theme_color", reason: "invalid_theme_color" }],
      });
    }
  });
});
