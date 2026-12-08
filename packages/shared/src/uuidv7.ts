import { z } from "zod";

const MAX_UUIDV7_TIMESTAMP_MS = 0xffffffffffff; // 2^48 - 1
const MIN_UUIDV7_RANDOM_BYTES = 10;

const UUIDV7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * UUIDv7 文字列（RFC 9562、小文字ハイフン区切り）を検証する Zod スキーマ。
 */
export const UuidV7Schema = z.string().regex(UUIDV7_PATTERN, "Must be a valid lowercase UUIDv7");
export type UuidV7 = z.infer<typeof UuidV7Schema>;

export interface GenerateUuidV7Options {
  /** Unix エポックからの経過ミリ秒（0 以上 2^48 - 1 以下の整数） */
  readonly timestampMs: number;
  /**
   * 10 バイト以上の乱数バイト列（先頭 2 バイトの下位 12 ビットを rand_a、
   * 続く 8 バイトの下位 62 ビットを rand_b に使用する）
   */
  readonly randomBytes: Uint8Array;
}

export interface UuidV7GeneratorDeps {
  readonly now: () => number;
  readonly getRandomBytes: (length: number) => Uint8Array;
}

/**
 * RFC 9562 準拠の UUIDv7 を純関数として生成する。
 * 現在時刻や乱数を内部で取得せず、すべて引数で受け取る。
 */
export function generateUuidV7(options: GenerateUuidV7Options): UuidV7 {
  const { timestampMs, randomBytes } = options;

  if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > MAX_UUIDV7_TIMESTAMP_MS) {
    throw new RangeError(
      `timestampMs must be an integer between 0 and ${MAX_UUIDV7_TIMESTAMP_MS}, got ${timestampMs}`,
    );
  }
  if (randomBytes.length < MIN_UUIDV7_RANDOM_BYTES) {
    throw new RangeError(
      `randomBytes must contain at least ${MIN_UUIDV7_RANDOM_BYTES} bytes, got ${randomBytes.length}`,
    );
  }

  const bytes = new Uint8Array(16);

  // 48-bit big-endian Unix timestamp in milliseconds
  const high16 = Math.floor(timestampMs / 0x100000000);
  const low32 = timestampMs >>> 0;
  bytes[0] = (high16 >>> 8) & 0xff;
  bytes[1] = high16 & 0xff;
  bytes[2] = (low32 >>> 24) & 0xff;
  bytes[3] = (low32 >>> 16) & 0xff;
  bytes[4] = (low32 >>> 8) & 0xff;
  bytes[5] = low32 & 0xff;

  // Version 7 (0b0111) + 12-bit rand_a
  const r0 = randomBytes[0] ?? 0;
  const r1 = randomBytes[1] ?? 0;
  bytes[6] = 0x70 | (r0 & 0x0f);
  bytes[7] = r1;

  // Variant RFC 9562 (0b10) + 62-bit rand_b
  const r2 = randomBytes[2] ?? 0;
  bytes[8] = 0x80 | (r2 & 0x3f);
  for (let i = 0; i < 7; i += 1) {
    bytes[9 + i] = randomBytes[3 + i] ?? 0;
  }

  return formatUuidBytes(bytes);
}

/**
 * 時刻・乱数プロバイダを外部から注入して UUIDv7 生成関数を構築する高階純関数。
 */
export function createUuidV7Generator(deps: UuidV7GeneratorDeps): () => UuidV7 {
  return () =>
    generateUuidV7({
      timestampMs: deps.now(),
      randomBytes: deps.getRandomBytes(MIN_UUIDV7_RANDOM_BYTES),
    });
}

/**
 * 文字列が小文字ハイフン区切りの有効な UUIDv7 かどうかを判定する。
 */
export function isUuidV7(value: string): value is UuidV7 {
  return UUIDV7_PATTERN.test(value);
}

/**
 * UUIDv7 文字列から 48 ビットの Unix ミリ秒タイムスタンプを抽出する。
 */
export function extractUuidV7TimestampMs(uuid: string): number {
  if (!isUuidV7(uuid)) {
    throw new RangeError(`Invalid UUIDv7: ${uuid}`);
  }
  const hex = `${uuid.slice(0, 8)}${uuid.slice(9, 13)}`;
  return Number.parseInt(hex, 16);
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex: string[] = new Array(16);
  for (let i = 0; i < 16; i += 1) {
    hex[i] = (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return [
    hex.slice(0, 4).join(""),
    hex.slice(4, 6).join(""),
    hex.slice(6, 8).join(""),
    hex.slice(8, 10).join(""),
    hex.slice(10, 16).join(""),
  ].join("-");
}
