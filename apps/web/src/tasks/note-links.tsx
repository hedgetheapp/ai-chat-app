import { LinkDialog } from "../documents/link-dialog";
import type { Task } from "./types";

export function NoteLinks({ initial, close }: { initial: Task; close: () => void }) {
  return <LinkDialog taskId={initial.id} initial={initial} title={initial.title} onClose={close} />;
}
