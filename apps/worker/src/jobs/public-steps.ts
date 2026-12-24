import { asInput, invalid } from "../settings/members";

// 考え中表示の保存ステップ（impl-contract-20261224 §2・§3）。
// 保存形は { v: 1, items: [{ kind, text }], truncated } の1版固定。
// 上限は差分再レビュー job-20261224-041727-8be2 で確定した値。

export type PublicStepKind = "thought" | "summary";

export type PublicStepItem = {
  kind: PublicStepKind;
  text: string;
};

export type PublicStepsForm = {
  v: 1;
  items: PublicStepItem[];
  truncated: boolean;
};

export const PUBLIC_STEPS_MAX_ITEMS = 16;
export const PUBLIC_STEPS_MAX_ITEM_CODE_POINTS = 256;
export const PUBLIC_STEPS_MAX_TOTAL_CODE_POINTS = 2048;
export const PUBLIC_STEPS_MAX_JSON_BYTES = 8192;

const STEP_KINDS: readonly string[] = ["thought", "summary"];
const textEncoder = new TextEncoder();

function codePointLength(text: string): number {
  return [...text].length;
}

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function graphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((part) => part.segment);
  }
  return [...text];
}

// 最大 maxCodePoints 符号位置に収まる、書記素境界で切った最長の接頭辞を返す。
function graphemePrefixWithin(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let used = 0;
  let out = "";
  for (const grapheme of graphemes(text)) {
    const len = codePointLength(grapheme);
    if (used + len > maxCodePoints) break;
    used += len;
    out += grapheme;
  }
  return out;
}

export function serializePublicSteps(form: PublicStepsForm): string {
  return JSON.stringify({
    v: 1,
    items: form.items.map((item) => ({ kind: item.kind, text: item.text })),
    truncated: form.truncated,
  });
}

function jsonBytes(items: readonly PublicStepItem[]): number {
  // バイト判定は truncated の大きい方の表記（false）で予約した実直列化で行う。
  return textEncoder.encode(serializePublicSteps({ v: 1, items: [...items], truncated: false }))
    .length;
}

// 候補項目列に対して、総量・JSON の残り予算に収まる最長の接頭辞（書記素境界）を探す。
// 収まる接頭辞が無ければ null。
function fittingPrefix(
  kept: readonly PublicStepItem[],
  kind: PublicStepKind,
  text: string,
  remainingCodePoints: number,
): string | null {
  const parts = graphemes(text);
  let lo = 0;
  let hi = parts.length;
  let best: string | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = parts.slice(0, mid).join("");
    const fits =
      codePointLength(candidate) <= remainingCodePoints &&
      jsonBytes([...kept, { kind, text: candidate }]) <= PUBLIC_STEPS_MAX_JSON_BYTES;
    if (fits) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best !== null && best !== "" ? best : null;
}

// 発生順の未加工項目列を保存形へ正規化する（契約 §2 の切詰め規則）。
// 有効な保持項目が0件なら null（保存形自体を作らない）。
export function normalizePublicSteps(input: readonly PublicStepItem[]): PublicStepsForm | null {
  const kept: PublicStepItem[] = [];
  let totalCodePoints = 0;
  let truncated = false;
  let lastKeptSource: PublicStepItem | null = null;

  for (const raw of input) {
    if (raw.text.trim().length === 0) continue;
    if (lastKeptSource && lastKeptSource.kind === raw.kind && lastKeptSource.text === raw.text) {
      continue;
    }
    if (kept.length >= PUBLIC_STEPS_MAX_ITEMS) {
      truncated = true;
      break;
    }

    let text = raw.text;
    if (codePointLength(text) > PUBLIC_STEPS_MAX_ITEM_CODE_POINTS) {
      text = graphemePrefixWithin(text, PUBLIC_STEPS_MAX_ITEM_CODE_POINTS);
      if (text.trim().length === 0) continue;
      truncated = true;
    }

    const fitsWhole =
      totalCodePoints + codePointLength(text) <= PUBLIC_STEPS_MAX_TOTAL_CODE_POINTS &&
      jsonBytes([...kept, { kind: raw.kind, text }]) <= PUBLIC_STEPS_MAX_JSON_BYTES;
    if (fitsWhole) {
      kept.push({ kind: raw.kind, text });
      totalCodePoints += codePointLength(text);
      lastKeptSource = raw;
      continue;
    }

    // 全体が収まらない場合は、収まる接頭部だけを現在項目として追加して打ち切る。
    const prefix = fittingPrefix(
      kept,
      raw.kind,
      text,
      PUBLIC_STEPS_MAX_TOTAL_CODE_POINTS - totalCodePoints,
    );
    truncated = true;
    if (prefix !== null && prefix.trim().length > 0) {
      kept.push({ kind: raw.kind, text: prefix });
    }
    break;
  }

  if (kept.length === 0) return null;
  return { v: 1, items: kept, truncated };
}

// 完了 payload の public_steps を検証して未加工の項目列を返す。
// フィールド自体が無い場合は null。形が不正なら invalid で弾く（黙って落とさない）。
export function readPublicSteps(raw: unknown): PublicStepItem[] | null {
  if (raw === undefined || raw === null) return null;
  const input = asInput(raw, "payload.public_steps");
  for (const key of Object.keys(input)) {
    if (key !== "v" && key !== "items") {
      return invalid(`payload.public_steps.${key}`, "unknown_field");
    }
  }
  if (input.v !== 1) {
    return invalid("payload.public_steps.v", "expected_1");
  }
  if (!Array.isArray(input.items)) {
    return invalid("payload.public_steps.items", "expected_array");
  }
  return input.items.map((entry, index) => {
    const item = asInput(entry, `payload.public_steps.items[${index}]`);
    for (const key of Object.keys(item)) {
      if (key !== "kind" && key !== "text") {
        return invalid(`payload.public_steps.items[${index}].${key}`, "unknown_field");
      }
    }
    if (typeof item.kind !== "string" || !STEP_KINDS.includes(item.kind)) {
      return invalid(`payload.public_steps.items[${index}].kind`, "invalid_kind");
    }
    if (typeof item.text !== "string") {
      return invalid(`payload.public_steps.items[${index}].text`, "expected_string");
    }
    return { kind: item.kind as PublicStepKind, text: item.text };
  });
}

// 保存済み steps_json を保存形として読み戻す。壊れている・形が違う場合は null。
export function parseStoredPublicSteps(json: string): PublicStepsForm | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || !Array.isArray(obj.items) || typeof obj.truncated !== "boolean") return null;
  const items: PublicStepItem[] = [];
  for (const entry of obj.items) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.kind !== "string" || !STEP_KINDS.includes(item.kind)) return null;
    if (typeof item.text !== "string") return null;
    items.push({ kind: item.kind as PublicStepKind, text: item.text });
  }
  return { v: 1, items, truncated: obj.truncated };
}
