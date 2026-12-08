import { describe, expect, it } from "vitest";
import { APP_NAME } from "./index";

describe("@ai-chat-app/shared", () => {
  it("exports the application name constant", () => {
    expect(APP_NAME).toBe("ai-chat-app");
  });
});
