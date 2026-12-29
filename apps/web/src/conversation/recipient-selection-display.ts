/** Display-only marker for the IDs explicitly selected by the all-members row.
 * It conveys no recipient authority: the composer still sends the draft IDs.
 */
export interface EveryoneSelection {
  readonly scope: string;
  readonly ids: readonly string[];
}

export function sameRecipientSet(a: readonly string[], b: readonly string[]): boolean {
  return (
    a.length === b.length && a.every((id) => b.includes(id)) && b.every((id) => a.includes(id))
  );
}

export function isExplicitEveryone(
  selection: EveryoneSelection | null,
  scope: string,
  ids: readonly string[],
): boolean {
  return selection !== null && selection.scope === scope && sameRecipientSet(selection.ids, ids);
}

export function displaysAllRecipients(input: {
  readonly stageOne: boolean;
  readonly preferExplicitSingleRecipient: boolean;
  readonly membersReady: boolean;
  readonly activeIds: readonly string[];
  readonly selectedIds: readonly string[];
  readonly everyone: EveryoneSelection | null;
  readonly scope: string;
}): boolean {
  return (
    input.stageOne &&
    input.membersReady &&
    input.activeIds.length > 0 &&
    sameRecipientSet(input.activeIds, input.selectedIds) &&
    (!input.preferExplicitSingleRecipient ||
      input.selectedIds.length !== 1 ||
      isExplicitEveryone(input.everyone, input.scope, input.selectedIds))
  );
}
