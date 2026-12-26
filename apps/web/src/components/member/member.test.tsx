import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MemberIcon } from "./member-icon";
import { DEFAULT_MEMBER_ICON_ARIA_LABEL, MEMBER_ICON_PRESETS } from "./member-icon-presets";
import { MemberStatusSummary } from "./member-status-summary";

describe("S7 MemberIcon and presets", () => {
  it("defines 12 unique presets with Japanese aria-labels", () => {
    expect(MEMBER_ICON_PRESETS).toHaveLength(12);
    expect(DEFAULT_MEMBER_ICON_ARIA_LABEL).toBe("既定（名前の頭文字）");

    const ids = new Set(MEMBER_ICON_PRESETS.map((p) => p.id));
    expect(ids.size).toBe(12);
    for (const preset of MEMBER_ICON_PRESETS) {
      expect(preset.id).toMatch(/^[a-z][a-z0-9-]{1,31}$/);
      expect(preset.ariaLabel.length).toBeGreaterThan(0);
    }
  });

  it("renders inline SVG for a valid preset with aria-hidden=true", () => {
    const { container } = render(<MemberIcon iconPresetId="prism" name="設計役" size="sm" />);
    const root = container.firstElementChild;
    expect(root).toHaveAttribute("aria-hidden", "true");
    expect(root).toHaveAttribute("data-icon-kind", "preset");
    expect(root).toHaveAttribute("data-icon-preset", "prism");
    expect(root?.querySelector("svg")).not.toBeNull();
  });

  it("falls back to first character of name when iconPresetId is null or unknown", () => {
    const nullResult = render(<MemberIcon iconPresetId={null} name="議長" size="md" />);
    expect(nullResult.container.firstElementChild).toHaveAttribute("data-icon-kind", "initial");
    expect(nullResult.container.firstElementChild).toHaveTextContent("議");

    const unknownResult = render(
      <MemberIcon iconPresetId="deprecated-icon" name="Codex" size="sm" />,
    );
    expect(unknownResult.container.firstElementChild).toHaveAttribute("data-icon-kind", "initial");
    expect(unknownResult.container.firstElementChild).toHaveTextContent("C");
  });

  it("falls back to generic member symbol when both preset and name are missing", () => {
    const { container } = render(<MemberIcon iconPresetId={null} name="   " size="md" />);
    const root = container.firstElementChild;
    expect(root).toHaveAttribute("aria-hidden", "true");
    expect(root).toHaveAttribute("data-icon-kind", "generic");
    expect(root?.querySelector("svg")).not.toBeNull();
  });
});

describe("S7 MemberStatusSummary", () => {
  it("renders all 3 blocks in §8.1 order and calculates remaining EXP via shared exp.ts", () => {
    const { container } = render(
      <MemberStatusSummary
        level={3}
        totalExp={350}
        frameTier="bronze"
        totalActiveSec={5100}
        completedTaskCount={12}
        createdDocumentCount={4}
      />,
    );

    const blocks = container.querySelectorAll("[data-block]");
    expect(Array.from(blocks).map((el) => el.getAttribute("data-block"))).toEqual([
      "level",
      "exp",
      "stats",
    ]);

    expect(container.textContent).toContain("Lv 3");
    expect(container.textContent).toContain("フレーム帯 bronze");
    expect(container.textContent).toContain("累計 EXP 350");
    expect(container.textContent).toContain("次の Lv まで 250 EXP");
    expect(container.textContent).toContain("累計稼働（経過）時間 1時間25分");
    expect(container.textContent).toContain("完了タスク数 12件");
    expect(container.textContent).toContain("作成文書数 4件");
  });

  it("displays real zero and initial values without omitting them (§8.2)", () => {
    const { container } = render(
      <MemberStatusSummary
        level={1}
        totalExp={0}
        frameTier="bronze"
        totalActiveSec={0}
        completedTaskCount={0}
        createdDocumentCount={0}
      />,
    );

    expect(container.textContent).toContain("Lv 1");
    expect(container.textContent).toContain("累計 EXP 0");
    expect(container.textContent).toContain("次の Lv まで 100 EXP");
    expect(container.textContent).toContain("累計稼働（経過）時間 0秒");
    expect(container.textContent).toContain("完了タスク数 0件");
    expect(container.textContent).toContain("作成文書数 0件");
  });

  it("omits missing items together with their labels and omits remaining EXP if uncomputable", () => {
    const { container } = render(
      <MemberStatusSummary
        level={3}
        totalExp={null}
        frameTier="bronze"
        totalActiveSec={null}
        completedTaskCount={5}
        createdDocumentCount={null}
      />,
    );

    expect(container.textContent).toContain("Lv 3");
    expect(container.textContent).toContain("フレーム帯 bronze");
    expect(container.textContent).toContain("完了タスク数 5件");

    expect(container.textContent).not.toContain("累計 EXP");
    expect(container.textContent).not.toContain("次の Lv まで");
    expect(container.textContent).not.toContain("累計稼働（経過）時間");
    expect(container.textContent).not.toContain("作成文書数");
  });

  it("renders fallback error message when isError is true or all values are null", () => {
    const errRender = render(
      <MemberStatusSummary
        level={3}
        totalExp={350}
        frameTier="bronze"
        totalActiveSec={5100}
        completedTaskCount={12}
        createdDocumentCount={4}
        isError
      />,
    );
    expect(errRender.getByText("育成・戦歴を取得できません")).toBeInTheDocument();
    expect(errRender.container.textContent).not.toContain("Lv 3");

    render(
      <MemberStatusSummary
        level={null}
        totalExp={null}
        frameTier={null}
        totalActiveSec={null}
        completedTaskCount={null}
        createdDocumentCount={null}
      />,
    );
    expect(screen.getAllByText("育成・戦歴を取得できません")).toHaveLength(2);
  });
});
it("uses the same public palette for presets and initials; wraps stage-one icons without forcing 24px", () => {
  const { container, rerender } = render(
    <MemberIcon memberId="B" iconPresetId="prism" name="名" size="md" />,
  );
  expect(container.firstElementChild).toHaveAttribute("data-member-theme", "green");
  // jsdom resolves an undefined CSS var to "auto" in computed style, so assert
  // the inline declaration itself (coordinator correction; value unchanged).
  expect((container.firstElementChild as HTMLElement).style.width).toBe(
    "var(--member-icon-size-md)",
  );
  rerender(
    <MemberIcon
      memberId="B"
      themeColor="rose"
      iconPresetId={null}
      name="名"
      size="sm"
      fillContainer
    />,
  );
  expect(container.firstElementChild).toHaveAttribute("data-member-theme", "rose");
  expect(container.firstElementChild).toHaveTextContent("名");
  expect(container.firstElementChild).toHaveStyle({ width: "100%", height: "100%" });
});

it("applies validated HEX theme color and color-mix background while keeping palette/auto fallback", () => {
  const { container, rerender } = render(
    <MemberIcon memberId="B" themeColor="#1a73e8" iconPresetId="prism" name="名" size="md" />,
  );
  let root = container.firstElementChild as HTMLElement;
  expect(root).toHaveAttribute("data-member-theme", "#1a73e8");
  // jsdom normalizes #1a73e8 -> rgb(26, 115, 232) and color-mix white -> white 93%.
  expect(root.style.color).toBe("rgb(26, 115, 232)");
  expect(root.style.backgroundColor).toBe("color-mix(in srgb, rgb(26, 115, 232) 7%, white 93%)");

  rerender(
    <MemberIcon memberId={null} themeColor="#1a73e8" iconPresetId={null} name="名" size="sm" />,
  );
  root = container.firstElementChild as HTMLElement;
  expect(root).toHaveAttribute("data-member-theme", "#1a73e8");
  expect(root.style.color).toBe("rgb(26, 115, 232)");
  expect(root.style.backgroundColor).toBe("color-mix(in srgb, rgb(26, 115, 232) 7%, white 93%)");

  for (const invalid of ["#fff", "red", "#123456; background: red"]) {
    rerender(
      <MemberIcon memberId="B" themeColor={invalid} iconPresetId={null} name="名" size="sm" />,
    );
    root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-member-theme", "green");
    expect(root.style.color).toBe("var(--color-member-green)");
    expect(root.style.backgroundColor).toBe("var(--color-member-green-soft)");
  }

  rerender(<MemberIcon memberId="B" themeColor="rose" iconPresetId={null} name="名" size="sm" />);
  root = container.firstElementChild as HTMLElement;
  expect(root).toHaveAttribute("data-member-theme", "rose");
  expect(root.style.color).toBe("var(--color-member-rose)");
  expect(root.style.backgroundColor).toBe("var(--color-member-rose-soft)");

  rerender(<MemberIcon memberId="B" themeColor={null} iconPresetId={null} name="名" size="sm" />);
  root = container.firstElementChild as HTMLElement;
  expect(root).toHaveAttribute("data-member-theme", "green");
  expect(root.style.color).toBe("var(--color-member-green)");
  expect(root.style.backgroundColor).toBe("var(--color-member-green-soft)");
});
