import { describe, expect, it } from "vitest";
import {
  type OpenAiHttpStateName,
  openAiHttpStateLabel,
  parseEnabledProvidersCount,
} from "./providers-status";

describe("parseEnabledProvidersCount (I-3a)", () => {
  it("returns null when any provider row has missing or non-0/1 is_enabled", () => {
    expect(parseEnabledProvidersCount({ providers: [{}] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: true }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 2 }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: "1" }] })).toBeNull();
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 1 }, {}] })).toBeNull();
  });

  it("counts enabled providers when all rows have numeric 0 or 1", () => {
    expect(parseEnabledProvidersCount({ providers: [] })).toBe(0);
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 0 }, { is_enabled: 0 }] })).toBe(
      0,
    );
    expect(parseEnabledProvidersCount({ providers: [{ is_enabled: 1 }, { is_enabled: 0 }] })).toBe(
      1,
    );
  });
});

const states = [
  ["unobserved", "未観測（状態・残枠未確認）"],
  ["connected_unverified", "未観測（接続確認済み・推論未確認）"],
  ["active", "稼働中（無料枠上限：未確認）"],
  ["suspended_quota", "一時停止（枠切れ・回復待ち）"],
  ["stopped_intervention", "停止（要確認）"],
] as const satisfies ReadonlyArray<readonly [OpenAiHttpStateName, string]>;

describe("openAiHttpStateLabel", () => {
  it.each(states)("%s: 枠の観測値がなければ固定文言のまま", (state, label) => {
    expect(openAiHttpStateLabel({ state })).toBe(label);
  });

  it.each(states)("%s: 状態文言を変えず観測できた枠情報を併記する", (state, label) => {
    const input = Object.freeze({
      state,
      window: "rolling_5h",
      retry_after_sec: 120,
    });
    expect(openAiHttpStateLabel(input)).toBe(`${label} [window=rolling_5h, retry_after_sec=120]`);
  });

  it("週枠だけが既知なら待ち秒数を推測しない", () => {
    expect(openAiHttpStateLabel({ state: "suspended_quota", window: "weekly" })).toBe(
      "一時停止（枠切れ・回復待ち） [window=weekly]",
    );
  });

  it("枠が unknown でも既知の待ち秒数（0を含む）は落とさない", () => {
    expect(
      openAiHttpStateLabel({
        state: "suspended_quota",
        window: "unknown",
        retry_after_sec: 0,
      }),
    ).toBe("一時停止（枠切れ・回復待ち） [retry_after_sec=0]");
  });

  it.each([undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "60"])(
    "不明な枠と不正・欠落した待ち秒数は表示しない: %s",
    (retry) => {
      expect(
        openAiHttpStateLabel({
          state: "suspended_quota",
          window: "unknown",
          retry_after_sec: retry,
        }),
      ).toBe("一時停止（枠切れ・回復待ち）");
    },
  );

  it("定義外の文字列や診断の自由文をそのまま表示しない", () => {
    expect(
      openAiHttpStateLabel({
        state: "stopped_intervention",
        window: "other",
        reason: "other",
      }),
    ).toBe("停止（要確認）");
  });

  it.each([undefined, null, {}, { state: "new_state", window: "weekly" }, { state: "toString" }])(
    "health 欠落・未知状態を未観測や稼働中に置き換えない: %j",
    (health) => {
      expect(openAiHttpStateLabel(health)).toBeNull();
    },
  );
});
