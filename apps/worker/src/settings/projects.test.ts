import { describe, expect, it } from "vitest";
import { PROJECT_ICON_IMAGE_MAX_LENGTH, readProjectIconFields } from "./projects";

// Project icon fields の表示データだけを扱う隔離テスト。DB/ルート・既存の操作は呼ばない。
const sampleImage = "data:image/png;base64,AA==";

function expectInvalid(input: Record<string, unknown>) {
  try {
    readProjectIconFields(input);
  } catch (error) {
    expect(error).toMatchObject({ status: 400 });
    return;
  }
  throw new Error("Expected invalid icon input");
}

describe("project icon fields", () => {
  it("保存候補→模擬行の読戻しで両アイコンを保持する", () => {
    const fields = readProjectIconFields({
      icon_preset_id: "sample",
      icon_image_data: sampleImage,
    });
    const mockRow = { name: "sample project", sort_order: 7, ...fields };
    expect(mockRow).toEqual({
      name: "sample project",
      sort_order: 7,
      icon_preset_id: "sample",
      icon_image_data: sampleImage,
    });
  });

  it("省略は既存値を保持し、明示 null は解除する", () => {
    const before = { icon_preset_id: "sample", icon_image_data: sampleImage };
    expect({ ...before, ...readProjectIconFields({}) }).toEqual(before);
    expect({ ...before, ...readProjectIconFields({ icon_preset_id: null }) }).toEqual({
      icon_preset_id: null,
      icon_image_data: sampleImage,
    });
    expect({ ...before, ...readProjectIconFields({ icon_image_data: null }) }).toEqual({
      icon_preset_id: "sample",
      icon_image_data: null,
    });
    expect(readProjectIconFields({ icon_preset_id: null, icon_image_data: null })).toEqual({
      icon_preset_id: null,
      icon_image_data: null,
    });
  });

  it("許可された形式だけを受け付ける", () => {
    for (const format of ["png", "jpeg", "webp"]) {
      const value = `data:image/${format};base64,AA==`;
      expect(readProjectIconFields({ icon_image_data: value }).icon_image_data).toBe(value);
    }
    for (const value of [
      "data:image/svg+xml;base64,AA==",
      "data:image/gif;base64,AA==",
      "data:image/png,AA==",
      "data:image/png;base64,",
      "data:image/png;base64,AAA",
      "data:image/png;base64,!",
      "https://example.invalid/icon.png",
      123,
    ]) {
      expectInvalid({ icon_image_data: value });
    }
    expectInvalid({ icon_preset_id: 123 });
  });

  it("上限内の有効な長さは受け付け、4の倍数でない本文や超過は invalid とする", () => {
    const header = "data:image/webp;base64,";
    const atLimit = header + "A".repeat(262_120);
    expect(atLimit.length).toBe(262_143);
    expect(readProjectIconFields({ icon_image_data: atLimit }).icon_image_data).toBe(atLimit);
    const nonMultipleAtMax = header + "A".repeat(PROJECT_ICON_IMAGE_MAX_LENGTH - header.length);
    expect(nonMultipleAtMax.length).toBe(262_144);
    expectInvalid({ icon_image_data: nonMultipleAtMax });
    expectInvalid({ icon_image_data: atLimit + "AAAA" });
  });
});
