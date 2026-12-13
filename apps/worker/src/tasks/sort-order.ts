export type OrderedTaskEntry = {
  id: string;
  sort_order: number;
  revision: number;
};

export type RenumberUpdate = {
  id: string;
  revision: number;
  sort_order: number;
};

export type InsertionPlan = {
  sortOrder: number;
  renumberUpdates: RenumberUpdate[];
};

/**
 * 指定された (beforeTaskId, afterTaskId) が orderedTasks 内で隣接する有効な挿入位置かを検証し、
 * 挿入インデックス（0..orderedTasks.length）を返す。不成立時は null。
 */
export function resolveInsertionIndex(
  orderedTasks: readonly OrderedTaskEntry[],
  beforeTaskId: string | null,
  afterTaskId: string | null,
): number | null {
  if (beforeTaskId === null && afterTaskId === null) {
    return orderedTasks.length === 0 ? 0 : null;
  }
  if (beforeTaskId === null && afterTaskId !== null) {
    return orderedTasks[0]?.id === afterTaskId ? 0 : null;
  }
  if (beforeTaskId !== null && afterTaskId === null) {
    return orderedTasks[orderedTasks.length - 1]?.id === beforeTaskId ? orderedTasks.length : null;
  }
  const beforeIndex = orderedTasks.findIndex((task) => task.id === beforeTaskId);
  if (beforeIndex === -1) {
    return null;
  }
  return orderedTasks[beforeIndex + 1]?.id === afterTaskId ? beforeIndex + 1 : null;
}

/**
 * B2 §2.3 の規則に従い、orderedTasks の insertIndex 位置へ挿入する際の sort_order と、
 * 必要に応じた既存行の再採番計画（sort_order が実際に変わる行のみ）を計算する。
 */
export function planInsertionSortOrder(
  orderedTasks: readonly OrderedTaskEntry[],
  insertIndex: number,
): InsertionPlan {
  const beforeRow = insertIndex > 0 ? (orderedTasks[insertIndex - 1] ?? null) : null;
  const afterRow = insertIndex < orderedTasks.length ? (orderedTasks[insertIndex] ?? null) : null;

  let candidate: number;
  if (!beforeRow && !afterRow) {
    candidate = 1;
  } else if (beforeRow && !afterRow) {
    candidate = beforeRow.sort_order + 1;
  } else if (!beforeRow && afterRow) {
    candidate = afterRow.sort_order - 1;
  } else if (beforeRow && afterRow) {
    candidate = (beforeRow.sort_order + afterRow.sort_order) / 2;
  } else {
    candidate = 1;
  }

  const satisfiesBefore = !beforeRow || beforeRow.sort_order < candidate;
  const satisfiesAfter = !afterRow || candidate < afterRow.sort_order;

  if (Number.isFinite(candidate) && satisfiesBefore && satisfiesAfter) {
    return { sortOrder: candidate, renumberUpdates: [] };
  }

  // 挿入不能（同値の間、または IEEE 754 REAL で厳密に挟めない）場合は
  // 変更後の論理順に従い対象日全件を 1, 2, ... に再採番する。
  const renumberUpdates: RenumberUpdate[] = [];
  for (let i = 0; i < orderedTasks.length; i += 1) {
    const row = orderedTasks[i];
    if (!row) continue;
    const newSortOrder = i < insertIndex ? i + 1 : i + 2;
    if (row.sort_order !== newSortOrder) {
      renumberUpdates.push({
        id: row.id,
        revision: row.revision,
        sort_order: newSortOrder,
      });
    }
  }
  return {
    sortOrder: insertIndex + 1,
    renumberUpdates,
  };
}
