// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { SectionBand } from "./section-band";

afterEach(cleanup);
it("lets each time band and the completed band toggle independently without inventing time groups", () => {
  function Sample({ title, id }: { title: string; id: string }) {
    const [expanded, set] = useState(false);
    return (
      <SectionBand
        id={id}
        title={title}
        count={2}
        summary="終了予定 —"
        expanded={expanded}
        toggle={() => set(!expanded)}
      >
        <button type="button">{title}のタスク</button>
      </SectionBand>
    );
  }
  render(
    <>
      <Sample title="午前" id="am" />
      <Sample title="完了" id="done" />
    </>,
  );
  const am = screen.getByRole("button", { name: /午前.*2件/ });
  const done = screen.getByRole("button", { name: /完了.*2件/ });
  fireEvent.click(am);
  expect(am.getAttribute("aria-expanded")).toBe("true");
  expect(done.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "午前のタスク" })).not.toBeNull();
  expect(screen.queryByRole("button", { name: "完了のタスク" })).toBeNull();
  fireEvent.click(am);
  expect(document.querySelector("#am")?.hasAttribute("inert")).toBe(true);
});
