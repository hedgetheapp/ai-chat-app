import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { PresenceDot } from "./presence-dot";
import { StateBadge } from "./state-badge";

describe("Base UI components", () => {
  it("renders Button with variants, sizes, and Radix Slot support", () => {
    render(
      <div>
        <Button variant="default">保存</Button>
        <Button variant="outline" size="sm">
          キャンセル
        </Button>
        <Button asChild variant="ghost">
          <a href="/settings">設定へ</a>
        </Button>
      </div>,
    );

    expect(screen.getByRole("button", { name: "保存" })).toHaveAttribute("type", "button");
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "設定へ" })).toHaveAttribute("href", "/settings");
  });

  it("renders StateBadge with state attribute and required Japanese label", () => {
    const { container } = render(<StateBadge state="awaiting" label="入力・承認待ち" />);
    const badge = container.firstElementChild;
    expect(badge).toHaveAttribute("data-state", "awaiting");
    expect(badge).toHaveTextContent("入力・承認待ち");
  });

  it("renders PresenceDot with decorative dot and required status label", () => {
    const { container } = render(
      <PresenceDot status="unavailable" label="状態を取得できません" isError />,
    );
    const root = container.firstElementChild;
    expect(root).toHaveAttribute("data-presence", "unavailable");
    expect(root?.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(root).toHaveTextContent("状態を取得できません");
  });
});
