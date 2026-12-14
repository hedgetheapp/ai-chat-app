import type { HostSize, ResizeDirection, WindowGeometry, WindowPosition } from "./types";

/** DESIGN.md §13・§9 のウィンドウ寸法定数 */
export const WINDOW_FLOATING_DEFAULT_WIDTH_MIN = 420;
export const WINDOW_FLOATING_DEFAULT_WIDTH_VW_RATIO = 0.38;
export const WINDOW_FLOATING_DEFAULT_WIDTH_MAX = 680;
export const WINDOW_FLOATING_MIN_WIDTH = 360;
export const WINDOW_FLOATING_MIN_HEIGHT = 280;
export const WINDOW_TITLEBAR_HEIGHT = 44;
export const WINDOW_MINIMIZED_WIDTH = 320;
export const WINDOW_MINIMIZED_HEIGHT = 46;
export const WINDOW_VIEWPORT_MARGIN = 12;
export const WINDOW_DRAWER_WIDTH = 440;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 操作領域自体がフローティングウィンドウの最小寸法（360×280）より小さいかを判定する。
 */
export function isHostSmallerThanMin(host: HostSize): boolean {
  return host.width < WINDOW_FLOATING_MIN_WIDTH || host.height < WINDOW_FLOATING_MIN_HEIGHT;
}

/**
 * `--window-floating-width-default: clamp(420px, 38vw, 680px)` 相当の幅（px）を算出する。
 */
export function computeDefaultFloatingWidth(viewportWidth: number): number {
  const safeViewportWidth = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
  return Math.round(
    clamp(
      safeViewportWidth * WINDOW_FLOATING_DEFAULT_WIDTH_VW_RATIO,
      WINDOW_FLOATING_DEFAULT_WIDTH_MIN,
      WINDOW_FLOATING_DEFAULT_WIDTH_MAX,
    ),
  );
}

function getEffectiveMargins(host: HostSize): {
  readonly marginX: number;
  readonly marginY: number;
} {
  const marginX =
    host.width - 2 * WINDOW_VIEWPORT_MARGIN >= WINDOW_FLOATING_MIN_WIDTH
      ? WINDOW_VIEWPORT_MARGIN
      : 0;
  const marginY =
    host.height - 2 * WINDOW_VIEWPORT_MARGIN >= WINDOW_FLOATING_MIN_HEIGHT
      ? WINDOW_VIEWPORT_MARGIN
      : 0;
  return { marginX, marginY };
}

function getFullBleedGeometry(host: HostSize): WindowGeometry {
  return {
    x: 0,
    y: 0,
    width: Math.max(0, Math.round(host.width)),
    height: Math.max(0, Math.round(host.height)),
  };
}

/**
 * フローティングウィンドウの初期形状を算出する。
 * 操作領域の右端に寄せ、高さは上下 12px 余白の内側いっぱい、幅は clamp(420px, 38vw, 680px)。
 */
export function getInitialFloatingGeometry(host: HostSize, viewportWidth?: number): WindowGeometry {
  if (isHostSmallerThanMin(host)) {
    return getFullBleedGeometry(host);
  }

  const vwBase =
    viewportWidth ??
    (typeof window !== "undefined" && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : host.width);

  const { marginX, marginY } = getEffectiveMargins(host);
  const maxWidth = host.width - 2 * marginX;
  const maxHeight = host.height - 2 * marginY;

  const preferredWidth = computeDefaultFloatingWidth(vwBase);
  const width = Math.round(clamp(preferredWidth, WINDOW_FLOATING_MIN_WIDTH, maxWidth));
  const height = Math.round(Math.max(WINDOW_FLOATING_MIN_HEIGHT, maxHeight));
  const x = Math.round(Math.max(marginX, host.width - marginX - width));
  const y = Math.round(marginY);

  return clampGeometry({ x, y, width, height }, host);
}

/**
 * 最大化時の形状を算出する（操作領域から 12px 余白を除いた大きさ。最小寸法未満なら全面）。
 */
export function getMaximizedGeometry(host: HostSize): WindowGeometry {
  if (isHostSmallerThanMin(host)) {
    return getFullBleedGeometry(host);
  }

  const { marginX, marginY } = getEffectiveMargins(host);
  return {
    x: marginX,
    y: marginY,
    width: Math.round(host.width - 2 * marginX),
    height: Math.round(host.height - 2 * marginY),
  };
}

/**
 * ウィンドウ形状を操作領域内の有効範囲（12px 余白＋最小寸法 360×280）へクランプする。
 * 操作領域が最小寸法より小さい場合は操作領域いっぱい（余白なし）に広げる。
 */
export function clampGeometry(geometry: WindowGeometry, host: HostSize): WindowGeometry {
  if (isHostSmallerThanMin(host)) {
    return getFullBleedGeometry(host);
  }

  const { marginX, marginY } = getEffectiveMargins(host);
  const maxWidth = host.width - 2 * marginX;
  const maxHeight = host.height - 2 * marginY;

  const width = Math.round(clamp(geometry.width, WINDOW_FLOATING_MIN_WIDTH, maxWidth));
  const height = Math.round(clamp(geometry.height, WINDOW_FLOATING_MIN_HEIGHT, maxHeight));
  const maxX = Math.max(marginX, host.width - marginX - width);
  const maxY = Math.max(marginY, host.height - marginY - height);
  const x = Math.round(clamp(geometry.x, marginX, maxX));
  const y = Math.round(clamp(geometry.y, marginY, maxY));

  return { x, y, width, height };
}

/**
 * ドラッグ移動後の形状を算出する（12px 余白の内側にクランプ）。
 */
export function moveGeometry(
  start: WindowGeometry,
  deltaX: number,
  deltaY: number,
  host: HostSize,
): WindowGeometry {
  return clampGeometry(
    {
      x: start.x + deltaX,
      y: start.y + deltaY,
      width: start.width,
      height: start.height,
    },
    host,
  );
}

/**
 * 8方向リサイズ後の形状を算出する。
 * 対辺を固定しつつ、最小寸法（360×280）と 12px 余白の範囲に収める。
 */
export function resizeGeometry(
  start: WindowGeometry,
  direction: ResizeDirection,
  deltaX: number,
  deltaY: number,
  host: HostSize,
): WindowGeometry {
  if (isHostSmallerThanMin(host)) {
    return getFullBleedGeometry(host);
  }

  const { marginX, marginY } = getEffectiveMargins(host);
  const base = clampGeometry(start, host);

  let left = base.x;
  let right = base.x + base.width;
  let top = base.y;
  let bottom = base.y + base.height;

  if (direction.includes("e")) {
    right = clamp(right + deltaX, left + WINDOW_FLOATING_MIN_WIDTH, host.width - marginX);
  }
  if (direction.includes("w")) {
    left = clamp(left + deltaX, marginX, right - WINDOW_FLOATING_MIN_WIDTH);
  }
  if (direction.includes("s")) {
    bottom = clamp(bottom + deltaY, top + WINDOW_FLOATING_MIN_HEIGHT, host.height - marginY);
  }
  if (direction.includes("n")) {
    top = clamp(top + deltaY, marginY, bottom - WINDOW_FLOATING_MIN_HEIGHT);
  }

  const roundedLeft = Math.round(left);
  const roundedRight = Math.round(right);
  const roundedTop = Math.round(top);
  const roundedBottom = Math.round(bottom);

  return {
    x: roundedLeft,
    y: roundedTop,
    width: roundedRight - roundedLeft,
    height: roundedBottom - roundedTop,
  };
}

/**
 * 最小化バーの矩形（320×46、操作領域が小さい場合は収まる範囲）を算出しクランプする。
 */
export function getMinimizedRect(position: WindowPosition, host: HostSize): WindowGeometry {
  const safeWidth = Math.max(0, Math.round(host.width));
  const safeHeight = Math.max(0, Math.round(host.height));
  const width = Math.min(WINDOW_MINIMIZED_WIDTH, safeWidth);
  const height = Math.min(WINDOW_MINIMIZED_HEIGHT, safeHeight);

  const marginX = safeWidth >= width + 2 * WINDOW_VIEWPORT_MARGIN ? WINDOW_VIEWPORT_MARGIN : 0;
  const marginY = safeHeight >= height + 2 * WINDOW_VIEWPORT_MARGIN ? WINDOW_VIEWPORT_MARGIN : 0;

  const maxX = Math.max(marginX, safeWidth - marginX - width);
  const maxY = Math.max(marginY, safeHeight - marginY - height);

  return {
    x: Math.round(clamp(position.x, marginX, maxX)),
    y: Math.round(clamp(position.y, marginY, maxY)),
    width,
    height,
  };
}

/**
 * 最小化時の初期位置（対象ウィンドウの右上寄せ位置をベースにクランプ）を算出する。
 */
export function getInitialMinimizedPosition(
  geometry: WindowGeometry,
  host: HostSize,
): WindowPosition {
  const rect = getMinimizedRect({ x: geometry.x, y: geometry.y }, host);
  return { x: rect.x, y: rect.y };
}
