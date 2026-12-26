// プロジェクトの表示専用メタデータ。アーカイブ・権限・実行等の状態は変更しない。
export const PROJECT_ICON_MAX_CHARS = 262144;
export type ProjectIconSettings = {
  icon_preset_id: string | null;
  icon_image_data: string | null;
};
export type ProjectOrderRow = {
  readonly id: string;
  readonly status: "active" | "archived";
  readonly sort_order: number;
};
export type ProjectOrderChange = { id: string; sort_order: number };

export function validProjectImage(value: unknown): value is string {
  if (typeof value !== "string" || value.length > PROJECT_ICON_MAX_CHARS) return false;
  const match = value.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  return Boolean(match && match[0] === value && match[1] && match[1].length % 4 === 0);
}

export function readProjectIconSettings(row: Record<string, unknown>): ProjectIconSettings | null {
  const preset = row.icon_preset_id;
  const image = row.icon_image_data;
  if (preset !== undefined && preset !== null && typeof preset !== "string") return null;
  if (image !== undefined && image !== null && !validProjectImage(image)) return null;
  return {
    icon_preset_id: typeof preset === "string" ? preset : null,
    icon_image_data: typeof image === "string" ? image : null,
  };
}

export function orderActiveProjects<T extends ProjectOrderRow>(projects: readonly T[]): T[] {
  return projects
    .filter((p) => p.status === "active")
    .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

export function planProjectOrder(
  projects: readonly ProjectOrderRow[],
  id: string,
  targetIndex: number,
): { expectedIds: string[]; updates: ProjectOrderChange[] } | null {
  const ordered = orderActiveProjects(projects);
  const source = ordered.findIndex((p) => p.id === id);
  if (
    source < 0 ||
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex >= ordered.length
  ) {
    return null;
  }
  if (source === targetIndex) return { expectedIds: ordered.map((p) => p.id), updates: [] };
  const next = [...ordered];
  const [moved] = next.splice(source, 1);
  if (!moved) return null;
  next.splice(targetIndex, 0, moved);
  const before = next[targetIndex - 1]?.sort_order;
  const after = next[targetIndex + 1]?.sort_order;
  const rank =
    before === undefined
      ? after === undefined
        ? 0
        : after - Math.max(1, Math.abs(after) * Number.EPSILON * 2)
      : after === undefined
        ? before + Math.max(1, Math.abs(before) * Number.EPSILON * 2)
        : before / 2 + after / 2;
  const rankFits =
    Number.isFinite(rank) &&
    (before === undefined || before < rank) &&
    (after === undefined || rank < after);
  const expectedIds = next.map((p) => p.id);
  if (rankFits) return { expectedIds, updates: [{ id, sort_order: rank }] };
  // 同順位や精度境界では、現在一覧の現行行だけを希望の順に採番する。
  // サーバー側の一括更新契約は提供されていないため、呼出側で完了を確認する。
  return {
    expectedIds,
    updates: next.flatMap((p, index) =>
      p.sort_order === index ? [] : [{ id: p.id, sort_order: index }],
    ),
  };
}

export function centerSquare(width: number, height: number) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("invalid_image_size");
  }
  const size = Math.min(width, height);
  return { x: (width - size) / 2, y: (height - size) / 2, size };
}

// File の内容をローカルで画像化し、送信前に正方形へ切り出すだけ。外部通信なし。
export async function prepareProjectImage(file: File): Promise<string> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new Error("unsupported_image");
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("image_decode_failed"));
      image.src = url;
    });
    const crop = centerSquare(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("image_resize_failed");
    context.drawImage(image, crop.x, crop.y, crop.size, crop.size, 0, 0, 128, 128);
    const result = canvas.toDataURL("image/webp", 0.86);
    if (!validProjectImage(result)) throw new Error("image_data_invalid");
    return result;
  } finally {
    URL.revokeObjectURL(url);
  }
}
