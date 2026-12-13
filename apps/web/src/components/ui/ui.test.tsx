import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { PresenceDot } from "./presence-dot";
import { StateBadge } from "./state-badge";

describe("Base UI components", () => {
  it("renders Button with variants, sizes, active states, and Radix Slot support", () => {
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

    const defaultBtn = screen.getByRole("button", { name: "保存" });
    const outlineBtn = screen.getByRole("button", { name: "キャンセル" });
    expect(defaultBtn).toHaveAttribute("type", "button");
    expect(defaultBtn.className).toContain("active:bg-accent-hover");
    expect(outlineBtn).toBeInTheDocument();
    expect(outlineBtn.className).toContain("active:bg-border");
    expect(screen.getByRole("link", { name: "設定へ" })).toHaveAttribute("href", "/settings");
  });

  it("neutralizes navigation and interaction when Button has both asChild and disabled", () => {
    const { container } = render(
      <Button asChild disabled>
        <a href="/settings">設定へ</a>
      </Button>,
    );

    const el = container.firstElementChild;
    expect(el).not.toBeNull();
    expect(el).toHaveTextContent("設定へ");
    expect(el).not.toHaveAttribute("href");
    expect(el).toHaveAttribute("aria-disabled", "true");
    expect(el).toHaveAttribute("tabindex", "-1");
    expect(el ? fireEvent.click(el) : true).toBe(false);
  });

  it("renders StateBadge with state attribute and required Japanese label", () => {
    const { container } = render(<StateBadge state="awaiting" label="入力・承認待ち" />);
    const badge = container.firstElementChild;
    expect(badge).toHaveAttribute("data-state", "awaiting");
    expect(badge).toHaveTextContent("入力・承認待ち");
  });

  it("renders a decorative icon inside StateBadge when state is failed", () => {
    const { container } = render(<StateBadge state="failed" label="失敗" />);
    const badge = container.firstElementChild;
    expect(badge).toHaveAttribute("data-state", "failed");
    expect(badge?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(badge).toHaveTextContent("失敗");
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
