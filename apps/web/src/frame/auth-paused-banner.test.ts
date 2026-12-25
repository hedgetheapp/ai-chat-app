import { describe, expect, it } from "vitest";
import { getAuthPausedBannerMessage } from "./auth-paused-banner";

describe("getAuthPausedBannerMessage", () => {
  it("produces the 3 exact P4-2 auth paused banner wordings", () => {
    const withPending = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: true, count: 2 },
    });
    expect(withPending.text).toBe("認証が期限切れのため送信を停止しています（未達 2件）");
    expect(withPending.detail).toBe(
      "送信箱の未達は保持されています。再ログインすると投入順で自動再開します。",
    );
    expect(withPending.showOutboxLink).toBe(true);

    const zeroPending = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: true, count: 0 },
    });
    expect(zeroPending.text).toBe("認証が期限切れのため送信を停止しています（未達 0件）");
    expect(zeroPending.detail).toBe("再ログインすると最新の状態へ復帰します。");
    expect(zeroPending.showOutboxLink).toBe(false);

    const unavailable = getAuthPausedBannerMessage({
      status: "ready",
      state: { available: false, reason: "read_error" },
    });
    expect(unavailable.text).toBe("認証が期限切れのため送信を停止しています（未達 取得不可）");
    expect(unavailable.showOutboxLink).toBe(false);
  });
});
