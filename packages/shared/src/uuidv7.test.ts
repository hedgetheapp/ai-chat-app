import { describe, expect, it } from "vitest";
import {
  createUuidV7Generator,
  extractUuidV7TimestampMs,
  generateUuidV7,
  isUuidV7,
  UuidV7Schema,
} from "./index.js";

describe("UUIDv7", () => {
  it("encodes RFC 9562 timestamp, version 7, variant bits, and injected random bytes deterministically", () => {
    // 0x017f22e279b0 (RFC 9562 Appendix A.6 example timestamp: 1645557742000 ms)
    const timestampMs = 0x017f22e279b0;
    const randomBytes = new Uint8Array([
      0xfc, // low nibble 0xc -> 7c
      0xc3, // -> c3
      0xd8, // low 6 bits 0x18 | 0x80 -> 98
      0xc4,
      0xdc,
      0x0c,
      0x0c,
      0x07,
      0x39,
      0x8f,
    ]);

    const uuid = generateUuidV7({ timestampMs, randomBytes });
    expect(uuid).toBe("017f22e2-79b0-7cc3-98c4-dc0c0c07398f");
    expect(isUuidV7(uuid)).toBe(true);
    expect(UuidV7Schema.parse(uuid)).toBe(uuid);
    expect(extractUuidV7TimestampMs(uuid)).toBe(timestampMs);
  });

  it("handles boundary timestamps 0 and 2^48 - 1", () => {
    const zeros = new Uint8Array(10);
    const allOnes = new Uint8Array(10).fill(0xff);

    const minUuid = generateUuidV7({ timestampMs: 0, randomBytes: zeros });
    expect(minUuid).toBe("00000000-0000-7000-8000-000000000000");
    expect(extractUuidV7TimestampMs(minUuid)).toBe(0);

    const maxTs = 0xffffffffffff;
    const maxUuid = generateUuidV7({ timestampMs: maxTs, randomBytes: allOnes });
    expect(maxUuid).toBe("ffffffff-ffff-7fff-bfff-ffffffffffff");
    expect(extractUuidV7TimestampMs(maxUuid)).toBe(maxTs);
  });

  it("sorts lexicographically by timestamp", () => {
    const rand = new Uint8Array(10).fill(0x55);
    const earlier = generateUuidV7({ timestampMs: 1_700_000_000_000, randomBytes: rand });
    const later = generateUuidV7({ timestampMs: 1_700_000_000_001, randomBytes: rand });
    expect(earlier < later).toBe(true);
  });

  it("supports dependency-injected generator creation", () => {
    let tick = 1_796_732_800_000;
    const nextUuid = createUuidV7Generator({
      now: () => {
        tick += 10;
        return tick;
      },
      getRandomBytes: (len) => new Uint8Array(len).fill(0xab),
    });

    const first = nextUuid();
    const second = nextUuid();
    expect(isUuidV7(first)).toBe(true);
    expect(isUuidV7(second)).toBe(true);
    expect(extractUuidV7TimestampMs(second) - extractUuidV7TimestampMs(first)).toBe(10);
    expect(first < second).toBe(true);
  });

  it("rejects invalid inputs and non-v7 UUIDs", () => {
    const rand = new Uint8Array(10);
    expect(() => generateUuidV7({ timestampMs: -1, randomBytes: rand })).toThrow(RangeError);
    expect(() => generateUuidV7({ timestampMs: 1.5, randomBytes: rand })).toThrow(RangeError);
    expect(() => generateUuidV7({ timestampMs: 0x1000000000000, randomBytes: rand })).toThrow(
      RangeError,
    );
    expect(() => generateUuidV7({ timestampMs: 0, randomBytes: new Uint8Array(9) })).toThrow(
      RangeError,
    );

    // UUIDv4 (version 4)
    expect(isUuidV7("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
    // Wrong variant nibble ('c')
    expect(isUuidV7("017f22e2-79b0-7cc3-c8c4-dc0c0c07398f")).toBe(false);
    // Uppercase rejected
    expect(isUuidV7("017F22E2-79B0-7CC3-98C4-DC0C0C07398F")).toBe(false);
    expect(() => extractUuidV7TimestampMs("not-a-uuid")).toThrow(RangeError);
  });
});
