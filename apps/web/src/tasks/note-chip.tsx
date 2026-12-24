import { Link } from "@tanstack/react-router";
import type { DocumentInfo } from "./types";

export function NoteChip({ doc }: { doc: Pick<DocumentInfo, "id" | "title"> }) {
  return (
    <Link className="t25-note-chip" to="/documents/$documentId" params={{ documentId: doc.id }}>
      <span aria-hidden="true">▤ </span>
      {doc.title}
    </Link>
  );
}
