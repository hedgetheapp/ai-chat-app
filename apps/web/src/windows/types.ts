import type { ReactNode } from "react";

export type WindowTargetKind = "job" | "note" | "conversation";

export interface WindowTarget {
  readonly kind: WindowTargetKind;
  readonly id: string;
}

export type WindowKey = `${WindowTargetKind}:${string}`;

/** 保存する表示形の選択（広幅時の2値） */
export type WindowForm = "drawer" | "floating";

/** 画面幅を踏まえた実効表示形（狭幅時は全画面シート） */
export type EffectiveWindowForm = WindowForm | "sheet";

/** フローティングウィンドウの表示状態 */
export type WindowDisplayState = "normal" | "minimized" | "maximized";

/** 最小化からの復元先状態 */
export type RestorableDisplayState = "normal" | "maximized";

/** 操作領域基準（px）のウィンドウ形状 */
export interface WindowGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 2次元座標（操作領域基準 px） */
export interface WindowPosition {
  readonly x: number;
  readonly y: number;
}

/** ホスト（操作領域）の寸法（px） */
export interface HostSize {
  readonly width: number;
  readonly height: number;
}

/** 8方向リサイズハンドル */
export type ResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** 端末へ保存する対象ごとの状態（開閉状態は含めない） */
export interface PersistedWindowState {
  readonly form: WindowForm;
  readonly geometry: WindowGeometry;
  readonly displayState: WindowDisplayState;
  readonly restoreDisplayState?: RestorableDisplayState;
  readonly minimizedPosition?: WindowPosition;
}

/** 未保存確認の「保存して閉じる」から呼ばれる保存ハンドラ（false または例外で失敗扱い） */
export type WindowSaveHandler = () => boolean | undefined | Promise<boolean | undefined>;

export interface WindowContentProps {
  readonly windowKey: WindowKey;
  readonly target: WindowTarget;
  readonly dirtyId: string;
  readonly form: EffectiveWindowForm;
  readonly requestClose: () => void;
  readonly registerSaveHandler: (handler: WindowSaveHandler | null) => () => void;
}

export interface OpenWindowOptions {
  readonly presentation?: "single-job-detail";
  readonly target: WindowTarget;
  readonly title: string;
  readonly renderContent: (props: WindowContentProps) => ReactNode;
  readonly initialForm?: WindowForm;
  readonly triggerElement?: HTMLElement | null;
}

export interface WindowInstance {
  readonly presentation?: "single-job-detail";
  readonly key: WindowKey;
  readonly target: WindowTarget;
  readonly title: string;
  readonly form: WindowForm;
  readonly geometry: WindowGeometry;
  readonly displayState: WindowDisplayState;
  readonly restoreDisplayState: RestorableDisplayState;
  readonly minimizedPosition: WindowPosition | null;
  readonly zIndex: number;
  readonly renderContent: (props: WindowContentProps) => ReactNode;
  readonly openerElement: HTMLElement | null;
}

export interface PendingCloseRequest {
  readonly key: WindowKey;
  readonly title: string;
  readonly hasSaveHandler: boolean;
  readonly onAfterClose?: () => void;
}

/** 対象キーを正規化文字列へ変換する */
export function toWindowKey(target: WindowTarget): WindowKey {
  return `${target.kind}:${target.id}`;
}

/** UnsavedChangesProvider に登録する dirty id の規約 */
export function toWindowDirtyId(key: WindowKey): string {
  return `window:${key}`;
}

/**
 * ウィンドウ集合から最前面の1件を返す。
 * ドロワー形がフローティング形より上（モーダル優先）、同形同士は zIndex の大きい方が上。
 */
export function findFrontmostWindow(windows: readonly WindowInstance[]): WindowInstance | null {
  let front: WindowInstance | null = null;
  for (const win of windows) {
    if (!front) {
      front = win;
      continue;
    }
    const winIsDrawer = win.form === "drawer";
    const frontIsDrawer = front.form === "drawer";
    if (winIsDrawer !== frontIsDrawer) {
      if (winIsDrawer) {
        front = win;
      }
      continue;
    }
    if (win.zIndex > front.zIndex) {
      front = win;
    }
  }
  return front;
}
