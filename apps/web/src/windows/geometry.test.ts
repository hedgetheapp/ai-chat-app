import { describe, expect, it } from "vitest";
import {
  clampGeometry,
  computeDefaultFloatingWidth,
  getInitialFloatingGeometry,
  getInitialMinimizedPosition,
  getMaximizedGeometry,
  getMinimizedRect,
  isHostSmallerThanMin,
  moveGeometry,
  resizeGeometry,
  WINDOW_FLOATING_DEFAULT_WIDTH_MAX,
  WINDOW_FLOATING_DEFAULT_WIDTH_MIN,
  WINDOW_FLOATING_MIN_HEIGHT,
  WINDOW_FLOATING_MIN_WIDTH,
  WINDOW_MINIMIZED_HEIGHT,
  WINDOW_MINIMIZED_WIDTH,
  WINDOW_VIEWPORT_MARGIN,
} from "./geometry";
import type { HostSize, ResizeDirection, WindowGeometry } from "./types";

const STANDARD_HOST: HostSize = { width: 1040, height: 800 };

describe("windows/geometry", () => {
  describe("computeDefaultFloatingWidth (clamp(420px, 38vw, 680px))", () => {
    it("clamps to lower bound 420px when 38vw is smaller than 420px", () => {
      expect(computeDefaultFloatingWidth(800)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MIN);
      expect(computeDefaultFloatingWidth(1100)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MIN);
      expect(computeDefaultFloatingWidth(0)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MIN);
      expect(computeDefaultFloatingWidth(-500)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MIN);
      expect(computeDefaultFloatingWidth(Number.NaN)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MIN);
    });

    it("uses rounded 38vw in the middle linear range", () => {
      // 1280 * 0.38 = 486.4 -> 486
      expect(computeDefaultFloatingWidth(1280)).toBe(486);
      // 1500 * 0.38 = 570
      expect(computeDefaultFloatingWidth(1500)).toBe(570);
    });

    it("clamps to upper bound 680px when 38vw exceeds 680px", () => {
      expect(computeDefaultFloatingWidth(1800)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MAX);
      expect(computeDefaultFloatingWidth(2560)).toBe(WINDOW_FLOATING_DEFAULT_WIDTH_MAX);
    });
  });

  describe("getInitialFloatingGeometry", () => {
    it("places window right-aligned with full height minus 12px margins across all 3 width clamp regions", () => {
      const m = WINDOW_VIEWPORT_MARGIN;

      // 下限域（viewport 900 -> 420px）
      const low = getInitialFloatingGeometry(STANDARD_HOST, 900);
      expect(low).toEqual({
        x: STANDARD_HOST.width - m - 420,
        y: m,
        width: 420,
        height: STANDARD_HOST.height - 2 * m,
      });

      // 中間域（viewport 1280 -> 486px）
      const mid = getInitialFloatingGeometry(STANDARD_HOST, 1280);
      expect(mid).toEqual({
        x: STANDARD_HOST.width - m - 486,
        y: m,
        width: 486,
        height: STANDARD_HOST.height - 2 * m,
      });

      // 上限域（viewport 2200 -> 680px）
      const high = getInitialFloatingGeometry(STANDARD_HOST, 2200);
      expect(high).toEqual({
        x: STANDARD_HOST.width - m - 680,
        y: m,
        width: 680,
        height: STANDARD_HOST.height - 2 * m,
      });
    });

    it("clamps initial width to fit host when preferred width exceeds available host width", () => {
      const narrowHost: HostSize = { width: 420, height: 600 };
      const geo = getInitialFloatingGeometry(narrowHost, 1920);
      expect(geo).toEqual({
        x: WINDOW_VIEWPORT_MARGIN,
        y: WINDOW_VIEWPORT_MARGIN,
        width: narrowHost.width - 2 * WINDOW_VIEWPORT_MARGIN,
        height: narrowHost.height - 2 * WINDOW_VIEWPORT_MARGIN,
      });
    });

    it("fills entire host without margins when host is smaller than minimum size (360×280)", () => {
      expect(getInitialFloatingGeometry({ width: 320, height: 600 }, 1280)).toEqual({
        x: 0,
        y: 0,
        width: 320,
        height: 600,
      });
      expect(getInitialFloatingGeometry({ width: 600, height: 240 }, 1280)).toEqual({
        x: 0,
        y: 0,
        width: 600,
        height: 240,
      });
      expect(getInitialFloatingGeometry({ width: 300, height: 200 }, 1280)).toEqual({
        x: 0,
        y: 0,
        width: 300,
        height: 200,
      });
    });
  });

  describe("moveGeometry & clampGeometry", () => {
    const start: WindowGeometry = { x: 200, y: 150, width: 450, height: 350 };

    it("moves freely within the 12px margin bounds", () => {
      expect(moveGeometry(start, 40, -30, STANDARD_HOST)).toEqual({
        x: 240,
        y: 120,
        width: 450,
        height: 350,
      });
    });

    it("clamps all 4 edges to keep 12px margin from host boundaries", () => {
      const m = WINDOW_VIEWPORT_MARGIN;

      // 左端
      expect(moveGeometry(start, -500, 0, STANDARD_HOST)).toEqual({
        x: m,
        y: start.y,
        width: start.width,
        height: start.height,
      });

      // 上端
      expect(moveGeometry(start, 0, -500, STANDARD_HOST)).toEqual({
        x: start.x,
        y: m,
        width: start.width,
        height: start.height,
      });

      // 右端
      expect(moveGeometry(start, 1000, 0, STANDARD_HOST)).toEqual({
        x: STANDARD_HOST.width - m - start.width,
        y: start.y,
        width: start.width,
        height: start.height,
      });

      // 下端
      expect(moveGeometry(start, 0, 1000, STANDARD_HOST)).toEqual({
        x: start.x,
        y: STANDARD_HOST.height - m - start.height,
        width: start.width,
        height: start.height,
      });
    });

    it("clamps oversized or undersized dimensions into [min, host - 2*margin]", () => {
      expect(clampGeometry({ x: -50, y: -50, width: 200, height: 100 }, STANDARD_HOST)).toEqual({
        x: WINDOW_VIEWPORT_MARGIN,
        y: WINDOW_VIEWPORT_MARGIN,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      expect(clampGeometry({ x: 999, y: 999, width: 5000, height: 5000 }, STANDARD_HOST)).toEqual({
        x: WINDOW_VIEWPORT_MARGIN,
        y: WINDOW_VIEWPORT_MARGIN,
        width: STANDARD_HOST.width - 2 * WINDOW_VIEWPORT_MARGIN,
        height: STANDARD_HOST.height - 2 * WINDOW_VIEWPORT_MARGIN,
      });
    });

    it("switches to full-bleed when host is smaller than min dimensions", () => {
      const smallHost: HostSize = { width: 350, height: 500 };
      expect(isHostSmallerThanMin(smallHost)).toBe(true);
      expect(isHostSmallerThanMin({ width: 360, height: 279 })).toBe(true);
      expect(isHostSmallerThanMin({ width: 360, height: 280 })).toBe(false);

      expect(clampGeometry(start, smallHost)).toEqual({
        x: 0,
        y: 0,
        width: 350,
        height: 500,
      });
      expect(moveGeometry(start, 50, 50, smallHost)).toEqual({
        x: 0,
        y: 0,
        width: 350,
        height: 500,
      });
    });
  });

  describe("resizeGeometry (8 directions)", () => {
    const start: WindowGeometry = { x: 200, y: 150, width: 460, height: 360 };
    const startRight = start.x + start.width; // 660
    const startBottom = start.y + start.height; // 510
    const m = WINDOW_VIEWPORT_MARGIN;

    it("expands and shrinks in each of the 8 directions while keeping opposite edges fixed", () => {
      // e: 右辺のみ変化
      expect(resizeGeometry(start, "e", 40, 25, STANDARD_HOST)).toEqual({
        x: 200,
        y: 150,
        width: 500,
        height: 360,
      });
      expect(resizeGeometry(start, "e", -50, 0, STANDARD_HOST)).toEqual({
        x: 200,
        y: 150,
        width: 410,
        height: 360,
      });

      // w: 左辺のみ変化（右辺 660 を固定）
      expect(resizeGeometry(start, "w", -40, 25, STANDARD_HOST)).toEqual({
        x: 160,
        y: 150,
        width: 500,
        height: 360,
      });
      expect(resizeGeometry(start, "w", 50, 0, STANDARD_HOST)).toEqual({
        x: 250,
        y: 150,
        width: 410,
        height: 360,
      });

      // s: 下辺のみ変化
      expect(resizeGeometry(start, "s", 30, 50, STANDARD_HOST)).toEqual({
        x: 200,
        y: 150,
        width: 460,
        height: 410,
      });
      expect(resizeGeometry(start, "s", 0, -40, STANDARD_HOST)).toEqual({
        x: 200,
        y: 150,
        width: 460,
        height: 320,
      });

      // n: 上辺のみ変化（下辺 510 を固定）
      expect(resizeGeometry(start, "n", 30, -40, STANDARD_HOST)).toEqual({
        x: 200,
        y: 110,
        width: 460,
        height: 400,
      });
      expect(resizeGeometry(start, "n", 0, 50, STANDARD_HOST)).toEqual({
        x: 200,
        y: 200,
        width: 460,
        height: 310,
      });

      // ne: 右上角（左辺・下辺を固定）
      expect(resizeGeometry(start, "ne", 60, -30, STANDARD_HOST)).toEqual({
        x: 200,
        y: 120,
        width: 520,
        height: 390,
      });

      // nw: 左上角（右辺・下辺を固定）
      expect(resizeGeometry(start, "nw", -50, -30, STANDARD_HOST)).toEqual({
        x: 150,
        y: 120,
        width: 510,
        height: 390,
      });

      // se: 右下角（左辺・上辺を固定）
      expect(resizeGeometry(start, "se", 60, 40, STANDARD_HOST)).toEqual({
        x: 200,
        y: 150,
        width: 520,
        height: 400,
      });

      // sw: 左下角（右辺・上辺を固定）
      expect(resizeGeometry(start, "sw", -50, 40, STANDARD_HOST)).toEqual({
        x: 150,
        y: 150,
        width: 510,
        height: 400,
      });
    });

    it("stops at minimum dimensions (360×280) without shifting the opposite edge", () => {
      // e を大幅縮小 -> 左辺固定で幅 360
      expect(resizeGeometry(start, "e", -500, 0, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: start.height,
      });

      // w を大幅縮小 -> 右辺 660 固定で幅 360
      expect(resizeGeometry(start, "w", 500, 0, STANDARD_HOST)).toEqual({
        x: startRight - WINDOW_FLOATING_MIN_WIDTH,
        y: start.y,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: start.height,
      });

      // s を大幅縮小 -> 上辺固定で高さ 280
      expect(resizeGeometry(start, "s", 0, -500, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: start.width,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      // n を大幅縮小 -> 下辺 510 固定で高さ 280
      expect(resizeGeometry(start, "n", 0, 500, STANDARD_HOST)).toEqual({
        x: start.x,
        y: startBottom - WINDOW_FLOATING_MIN_HEIGHT,
        width: start.width,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      // nw 角の同時大幅縮小 -> 右下角固定で 360×280
      expect(resizeGeometry(start, "nw", 500, 500, STANDARD_HOST)).toEqual({
        x: startRight - WINDOW_FLOATING_MIN_WIDTH,
        y: startBottom - WINDOW_FLOATING_MIN_HEIGHT,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      // se 角の同時大幅縮小 -> 左上角固定で 360×280
      expect(resizeGeometry(start, "se", -500, -500, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      // ne 角の同時大幅縮小 -> 左下角固定で 360×280
      expect(resizeGeometry(start, "ne", -500, 500, STANDARD_HOST)).toEqual({
        x: start.x,
        y: startBottom - WINDOW_FLOATING_MIN_HEIGHT,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });

      // sw 角の同時大幅縮小 -> 右上角固定で 360×280
      expect(resizeGeometry(start, "sw", 500, -500, STANDARD_HOST)).toEqual({
        x: startRight - WINDOW_FLOATING_MIN_WIDTH,
        y: start.y,
        width: WINDOW_FLOATING_MIN_WIDTH,
        height: WINDOW_FLOATING_MIN_HEIGHT,
      });
    });

    it("clamps expansion to the 12px host margins across all 8 directions", () => {
      // w: 左端 12px で停止
      expect(resizeGeometry(start, "w", -1000, 0, STANDARD_HOST)).toEqual({
        x: m,
        y: start.y,
        width: startRight - m,
        height: start.height,
      });

      // e: 右端 host.width - 12 で停止
      expect(resizeGeometry(start, "e", 1000, 0, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: STANDARD_HOST.width - m - start.x,
        height: start.height,
      });

      // n: 上端 12px で停止
      expect(resizeGeometry(start, "n", 0, -1000, STANDARD_HOST)).toEqual({
        x: start.x,
        y: m,
        width: start.width,
        height: startBottom - m,
      });

      // s: 下端 host.height - 12 で停止
      expect(resizeGeometry(start, "s", 0, 1000, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: start.width,
        height: STANDARD_HOST.height - m - start.y,
      });

      // nw: 左上端 12,12 で停止
      expect(resizeGeometry(start, "nw", -1000, -1000, STANDARD_HOST)).toEqual({
        x: m,
        y: m,
        width: startRight - m,
        height: startBottom - m,
      });

      // se: 右下端 host - 12 で停止
      expect(resizeGeometry(start, "se", 1000, 1000, STANDARD_HOST)).toEqual({
        x: start.x,
        y: start.y,
        width: STANDARD_HOST.width - m - start.x,
        height: STANDARD_HOST.height - m - start.y,
      });

      // ne: 右上端で停止
      expect(resizeGeometry(start, "ne", 1000, -1000, STANDARD_HOST)).toEqual({
        x: start.x,
        y: m,
        width: STANDARD_HOST.width - m - start.x,
        height: startBottom - m,
      });

      // sw: 左下端で停止
      expect(resizeGeometry(start, "sw", -1000, 1000, STANDARD_HOST)).toEqual({
        x: m,
        y: start.y,
        width: startRight - m,
        height: STANDARD_HOST.height - m - start.y,
      });
    });

    it("returns full-bleed geometry on any resize direction when host is smaller than min", () => {
      const smallHost: HostSize = { width: 300, height: 250 };
      const directions: readonly ResizeDirection[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
      for (const dir of directions) {
        expect(resizeGeometry(start, dir, 50, 50, smallHost)).toEqual({
          x: 0,
          y: 0,
          width: 300,
          height: 250,
        });
      }
    });

    it("G-L1a: keeps opposite right edge fixed at 660 when resizing west edge by +0.5px", () => {
      const result = resizeGeometry(
        { x: 200, y: 100, width: 460, height: 300 },
        "w",
        0.5,
        0,
        STANDARD_HOST,
      );
      expect(result.x).toBe(201);
      expect(result.x + result.width).toBe(660);
      expect(result).toEqual({ x: 201, y: 100, width: 459, height: 300 });
    });

    it("G-L1b: keeps opposite bottom edge fixed at 400 when resizing north edge by +0.5px", () => {
      const result = resizeGeometry(
        { x: 200, y: 100, width: 460, height: 300 },
        "n",
        0,
        0.5,
        STANDARD_HOST,
      );
      expect(result.y).toBe(101);
      expect(result.y + result.height).toBe(400);
      expect(result).toEqual({ x: 200, y: 101, width: 460, height: 299 });
    });
  });

  describe("getMaximizedGeometry", () => {
    it("fills host excluding 12px margins on all sides", () => {
      expect(getMaximizedGeometry(STANDARD_HOST)).toEqual({
        x: WINDOW_VIEWPORT_MARGIN,
        y: WINDOW_VIEWPORT_MARGIN,
        width: STANDARD_HOST.width - 2 * WINDOW_VIEWPORT_MARGIN,
        height: STANDARD_HOST.height - 2 * WINDOW_VIEWPORT_MARGIN,
      });
    });

    it("fills entire host without margins when host is smaller than min dimensions", () => {
      expect(getMaximizedGeometry({ width: 359, height: 500 })).toEqual({
        x: 0,
        y: 0,
        width: 359,
        height: 500,
      });
      expect(getMaximizedGeometry({ width: 500, height: 279 })).toEqual({
        x: 0,
        y: 0,
        width: 500,
        height: 279,
      });
    });
  });

  describe("getMinimizedRect & getInitialMinimizedPosition", () => {
    it("produces 320×46 bar clamped within 12px margins", () => {
      expect(getMinimizedRect({ x: -100, y: -50 }, STANDARD_HOST)).toEqual({
        x: WINDOW_VIEWPORT_MARGIN,
        y: WINDOW_VIEWPORT_MARGIN,
        width: WINDOW_MINIMIZED_WIDTH,
        height: WINDOW_MINIMIZED_HEIGHT,
      });

      expect(getMinimizedRect({ x: 9999, y: 9999 }, STANDARD_HOST)).toEqual({
        x: STANDARD_HOST.width - WINDOW_VIEWPORT_MARGIN - WINDOW_MINIMIZED_WIDTH,
        y: STANDARD_HOST.height - WINDOW_VIEWPORT_MARGIN - WINDOW_MINIMIZED_HEIGHT,
        width: WINDOW_MINIMIZED_WIDTH,
        height: WINDOW_MINIMIZED_HEIGHT,
      });

      const pos = getInitialMinimizedPosition(
        { x: 500, y: 120, width: 420, height: 500 },
        STANDARD_HOST,
      );
      expect(pos).toEqual({ x: 500, y: 120 });
    });

    it("shrinks minimized bar to fit when host is narrower than 320px", () => {
      expect(getMinimizedRect({ x: 20, y: 20 }, { width: 280, height: 200 })).toEqual({
        x: 0,
        y: 20,
        width: 280,
        height: WINDOW_MINIMIZED_HEIGHT,
      });
    });
  });
});
