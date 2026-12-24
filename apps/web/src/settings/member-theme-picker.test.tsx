import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import type { MemberThemeColor } from "../components/member/member-theme-color";
import { MemberThemePicker } from "./member-theme-picker";

function Form() {
  const [color, set] = useState<MemberThemeColor | null>(null);
  return <MemberThemePicker memberId="B" value={color} onChange={set} />;
}

it("renders five named choices plus auto, toggles without patching unrelated settings", () => {
  render(<Form />);
  expect(screen.getAllByRole("radio")).toHaveLength(6);
  const auto = screen.getByRole("radio", { name: /自動.*グリーン/ });
  expect(auto).toBeChecked();
  const rose = screen.getByRole("radio", { name: "ローズ" });
  fireEvent.click(rose);
  expect(rose).toBeChecked();
  expect(auto).not.toBeChecked();
  fireEvent.click(auto);
  expect(auto).toBeChecked();
});
