import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "./App";

describe("App", () => {
  it("renders the placeholder heading", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("ai-chat-app");
    expect(html).toContain("AI チャットアプリの初期骨格");
  });
});
