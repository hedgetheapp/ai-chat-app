import type { ReactNode, SVGProps } from "react";

export interface MemberIconPreset {
  readonly id: string;
  /** S5 アイコン選択 UI 用の日本語 aria-label */
  readonly ariaLabel: string;
  readonly renderSvg: (props: SVGProps<SVGSVGElement>) => ReactNode;
}

/**
 * 未設定（`icon_preset_id = NULL`）時の S5 選択 UI 用 aria-label（docs/icon-presets.md §1.3）。
 */
export const DEFAULT_MEMBER_ICON_ARIA_LABEL = "既定（名前の頭文字）" as const;

const BASE_SVG_PROPS: SVGProps<SVGSVGElement> = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

/**
 * 名前が空・未解決時の二段目フォールバック用汎用メンバーシンボル（カタログ外）。
 */
export function GenericMemberSymbolSvg(props: SVGProps<SVGSVGElement>) {
  return (
    <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
      <circle cx="12" cy="8.5" r="3.25" />
      <path d="M5.5 19c1.2-3 3.6-4.5 6.5-4.5s5.3 1.5 6.5 4.5" />
    </svg>
  );
}

/**
 * `docs/icon-presets.md` §1.3 のプリセットカタログ（案・12種）。
 * 本書は本人承認待ちのドラフト案であるため、差し替え可能な配列データとして公開する。
 */
export const MEMBER_ICON_PRESETS: ReadonlyArray<MemberIconPreset> = [
  {
    id: "prism",
    ariaLabel: "三角プリズム",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <polygon points="12,3.5 20.5,19 3.5,19" />
        <line x1="12" y1="3.5" x2="12" y2="19" />
      </svg>
    ),
  },
  {
    id: "cube",
    ariaLabel: "立方体",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" />
        <polyline points="4,7.5 12,12 20,7.5" />
        <line x1="12" y1="12" x2="12" y2="21" />
      </svg>
    ),
  },
  {
    id: "layers",
    ariaLabel: "重なり",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <polygon points="12,4 20.5,8.5 12,13 3.5,8.5" />
        <polyline points="3.5,12.5 12,17 20.5,12.5" />
        <polyline points="3.5,16.5 12,21 20.5,16.5" />
      </svg>
    ),
  },
  {
    id: "grid-four",
    ariaLabel: "四分割グリッド",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
        <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
        <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
      </svg>
    ),
  },
  {
    id: "wave",
    ariaLabel: "波形",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <path d="M3 12c2-5 4-5 6 0s4 5 6 0 4-5 6 0" />
      </svg>
    ),
  },
  {
    id: "hourglass",
    ariaLabel: "砂時計",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <line x1="6" y1="4" x2="18" y2="4" />
        <line x1="6" y1="20" x2="18" y2="20" />
        <path d="M7 4v2.5c0 2.5 5 4.5 5 5.5s-5 3-5 5.5V20" />
        <path d="M17 4v2.5c0 2.5-5 4.5-5 5.5s5 3 5 5.5V20" />
      </svg>
    ),
  },
  {
    id: "terminal",
    ariaLabel: "ターミナル",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
        <polyline points="7.5,9.5 11,12 7.5,14.5" />
        <line x1="12.5" y1="14.5" x2="16.5" y2="14.5" />
      </svg>
    ),
  },
  {
    id: "lens",
    ariaLabel: "虫眼鏡",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <circle cx="10.5" cy="10.5" r="5.75" />
        <line x1="14.8" y1="14.8" x2="20" y2="20" />
      </svg>
    ),
  },
  {
    id: "book-open",
    ariaLabel: "見開きノート",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <path d="M12 6.5c-2-1.5-5-1.5-8-1v12c3-.5 6-.5 8 1" />
        <path d="M12 6.5c2-1.5 5-1.5 8-1v12c-3-.5-6-.5-8 1" />
        <line x1="12" y1="6.5" x2="12" y2="18.5" />
      </svg>
    ),
  },
  {
    id: "pen-nib",
    ariaLabel: "ペン先",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <path d="M19.5 4.5L13 6.5 6 13.5 4.5 19.5 10.5 18 17.5 11 19.5 4.5Z" />
        <line x1="4.5" y1="19.5" x2="11.5" y2="12.5" />
        <circle cx="12.5" cy="11.5" r="1" />
      </svg>
    ),
  },
  {
    id: "scale",
    ariaLabel: "天秤",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <line x1="12" y1="4.5" x2="12" y2="19.5" />
        <line x1="8" y1="19.5" x2="16" y2="19.5" />
        <line x1="5" y1="8" x2="19" y2="8" />
        <path d="M5 8l-2 5h4l-2-5Z" />
        <path d="M19 8l-2 5h4l-2-5Z" />
      </svg>
    ),
  },
  {
    id: "shield",
    ariaLabel: "盾",
    renderSvg: (props) => (
      <svg aria-hidden="true" {...BASE_SVG_PROPS} {...props}>
        <path d="M12 3.5l7 2.5v5.5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-2.5Z" />
      </svg>
    ),
  },
];

export function findMemberIconPreset(
  id: string | null | undefined,
  presets: ReadonlyArray<MemberIconPreset> = MEMBER_ICON_PRESETS,
): MemberIconPreset | undefined {
  if (!id) {
    return undefined;
  }
  return presets.find((preset) => preset.id === id);
}
