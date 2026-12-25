import { describe, expect, it } from "vitest";
import { formatOutboxPendingLabel } from "./outbox-status-link";

describe("formatOutboxPendingLabel", () => {
  it("formats all 3 outbox pending count display states", () => {
    expect(formatOutboxPendingLabel({ status: "loading" }, false)).toBe("送信箱 確認中");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 0 } }, false),
    ).toBe("送信箱 未達 0件");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 3 } }, false),
    ).toBe("送信箱 未達 3件");
    expect(
      formatOutboxPendingLabel({ status: "ready", state: { available: true, count: 3 } }, true),
    ).toBe("送信箱 3件");
    expect(
      formatOutboxPendingLabel(
        { status: "ready", state: { available: false, reason: "unavailable" } },
        false,
      ),
    ).toBe("送信箱 取得不可");
  });
});
