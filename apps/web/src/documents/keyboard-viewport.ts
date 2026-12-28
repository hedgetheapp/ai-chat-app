/** Display-only keyboard geometry. No focus, scroll, viewport/meta or VK configuration writes. */
export const ACCESSORY_HEIGHT = 34;
export const ACCESSORY_BREAKPOINT = 960;

type VisualSample = Readonly<{
  width: number;
  height: number;
  offsetLeft: number;
  offsetTop: number;
  scale: number;
}>;
type KeyboardRect = Readonly<{ x: number; y: number; width: number; height: number }>;
export type KeyboardViewportSample = Readonly<{
  layoutWidth: number;
  layoutHeight: number;
  visual: VisualSample | null;
  keyboard: KeyboardRect | null;
  keyboardOverlays?: boolean;
}>;
export type AccessoryPlacement = Readonly<{ top: number; left: number; width: number }>;

const finite = (...values: number[]) => values.every(Number.isFinite);

/** Positive docked VirtualKeyboard geometry wins. A zero VK rect without an
 * overlay opt-in is not affirmative: use the conservative visual-only fallback.
 * Floating, zoomed, horizontally clipped or indeterminate viewports are excluded. */
export function keyboardAccessoryPlacement(
  sample: KeyboardViewportSample,
): AccessoryPlacement | null {
  const { layoutWidth: w, layoutHeight: h, visual: v, keyboard: k } = sample;
  if (!finite(w, h) || w <= 0 || w >= ACCESSORY_BREAKPOINT || h <= ACCESSORY_HEIGHT) return null;
  const horizontalTolerance = Math.max(24, w * 0.03);
  const visualKnown =
    !!v &&
    finite(v.width, v.height, v.offsetLeft, v.offsetTop, v.scale) &&
    Math.abs(v.scale - 1) <= 0.02 &&
    v.width > 0 &&
    v.height >= ACCESSORY_HEIGHT &&
    Math.abs(v.width - w) <= horizontalTolerance &&
    v.offsetLeft >= -2 &&
    v.offsetTop >= -2 &&
    v.offsetLeft + v.width <= w + 2 &&
    v.offsetTop + v.height <= h + 2;
  if (v && !visualKnown) return null;
  const left = v ? Math.max(0, v.offsetLeft) : 0;
  const width = v ? Math.min(v.width, w - left) : w;
  const visibleTop = v ? Math.max(0, v.offsetTop) : 0;
  const visibleBottom = v ? Math.min(h, v.offsetTop + v.height) : h;
  if (width <= 0) return null;
  const place = (bottom: number): AccessoryPlacement | null => {
    const top = bottom - ACCESSORY_HEIGHT;
    if (!finite(top) || top < visibleTop || bottom > visibleBottom + 2) return null;
    return { top, left, width };
  };

  if (k) {
    if (!finite(k.x, k.y, k.width, k.height) || k.height < 0 || k.width < 0) return null;
    if (k.height > 0) {
      // An actual floating/split keyboard is not the bottom-docked Android contract.
      if (
        k.width <= 0 ||
        k.x < -2 ||
        k.x > horizontalTolerance ||
        k.x + k.width < w - horizontalTolerance ||
        k.x + k.width > w + 2 ||
        k.y < ACCESSORY_HEIGHT ||
        k.y > h + 2 ||
        k.y + k.height < h - 2
      )
        return null;
      const keyboardTop = Math.min(h, k.y);
      if (keyboardTop > visibleBottom + 2) return null;
      return place(Math.min(keyboardTop, visibleBottom));
    }
  }
  if (k && k.height === 0 && sample.keyboardOverlays === true) return null;
  if (!v || !visualKnown) return null;
  // Provisional CSS-pixel heuristic; chrome height jitter is not a keyboard.
  // A mode that resizes BOTH layout and visual viewports gives no such evidence.
  const threshold = Math.max(120, h * 0.15);
  if (h - v.height < threshold) return null;
  return place(visibleBottom);
}

type KeyboardApi = EventTarget & {
  readonly boundingRect: KeyboardRect;
  readonly overlaysContent?: boolean;
};
function virtualKeyboard(): KeyboardApi | null {
  try {
    return (navigator as Navigator & { virtualKeyboard?: KeyboardApi }).virtualKeyboard ?? null;
  } catch {
    return null;
  }
}

/** Listen only while a requesting editor owns focus. Every resize, pan and
 * geometry change is measured directly; no debounce or cached opening baseline. */
export function observeKeyboardAccessory(
  onPlacement: (placement: AccessoryPlacement | null) => void,
): () => void {
  let originalVisual: VisualViewport | null;
  try {
    originalVisual = window.visualViewport;
  } catch {
    onPlacement(null);
    return () => {};
  }
  const keyboard = virtualKeyboard();
  const measure = () => {
    try {
      if (document.visibilityState === "hidden") {
        onPlacement(null);
        return;
      }
      const visual = window.visualViewport;
      const rect = keyboard?.boundingRect;
      onPlacement(
        keyboardAccessoryPlacement({
          layoutWidth: window.innerWidth,
          layoutHeight: document.documentElement.clientHeight || window.innerHeight,
          visual: visual
            ? {
                width: visual.width,
                height: visual.height,
                offsetLeft: visual.offsetLeft,
                offsetTop: visual.offsetTop,
                scale: visual.scale,
              }
            : null,
          keyboard: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
          keyboardOverlays: keyboard?.overlaysContent === true,
        }),
      );
    } catch {
      onPlacement(null);
    }
  };
  const removers: Array<() => void> = [];
  const listen = (source: EventTarget | null, name: string) => {
    if (!source) return;
    source.addEventListener(name, measure);
    removers.push(() => source.removeEventListener(name, measure));
  };
  const dispose = () => {
    for (const remove of removers.splice(0)) remove();
  };
  try {
    listen(window, "resize");
    listen(window, "orientationchange");
    listen(document, "visibilitychange");
    listen(originalVisual, "resize");
    listen(originalVisual, "scroll");
    listen(keyboard, "geometrychange");
    measure();
  } catch {
    dispose();
    onPlacement(null);
  }
  return dispose;
}
