import { ChevronDown, Folder, ListChecks, Settings } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChecklistIcon, ChevronDownIcon, FolderIcon, SettingsIcon } from "./nav-icons";

const cases = [
  ["FolderIcon", FolderIcon, Folder],
  ["ChecklistIcon", ChecklistIcon, ListChecks],
  ["SettingsIcon", SettingsIcon, Settings],
  ["ChevronDownIcon", ChevronDownIcon, ChevronDown],
] as const;

describe("frame navigation icons", () => {
  for (const [name, Icon, LucideIcon] of cases) {
    it(`${name} renders the designated lucide SVG and forwards caller props`, () => {
      const presentation = { className: "nav-symbol", width: 18, height: 19 };
      expect(renderToStaticMarkup(<Icon {...presentation} />)).toBe(
        renderToStaticMarkup(
          <LucideIcon aria-hidden="true" strokeWidth={1.75} {...presentation} />,
        ),
      );
    });
  }
});
