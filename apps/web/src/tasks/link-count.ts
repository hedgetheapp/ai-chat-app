const changes = new Map<string, number>();
const listeners = new Set<() => void>();

export function subscribeLinkCounts(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
export function linkCountVersion(taskId: string) {
  return changes.get(taskId) ?? 0;
}
export function invalidateLinkCount(taskId: string) {
  changes.set(taskId, linkCountVersion(taskId) + 1);
  for (const listener of listeners) listener();
}
