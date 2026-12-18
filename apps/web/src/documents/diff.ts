export type DiffLine = { kind: "same" | "remove" | "add"; text: string };
export type DiffPart =
  | { kind: "lines"; lines: DiffLine[]; start: number }
  | { kind: "collapsed"; lines: DiffLine[]; start: number };
function rows(s: string) {
  return s === "" ? [] : s.split("\n");
}
export function diffLines(before: string, after: string): DiffLine[] {
  const a = rows(before),
    b = rows(after),
    out: DiffLine[] = [];
  let start = 0,
    endA = a.length,
    endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) {
    out.push({ kind: "same", text: a[start] ?? "" });
    start++;
  }
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start,
    m = endB - start,
    stride = m + 1;
  // Bound work for whole-document rewrites; never omit old or new lines.
  if ((n + 1) * stride <= 2_000_000 && n && m) {
    const lengths = new Uint32Array((n + 1) * stride);
    for (let x = n - 1; x >= 0; x--)
      for (let y = m - 1; y >= 0; y--) {
        const at = x * stride + y;
        lengths[at] =
          a[start + x] === b[start + y]
            ? (lengths[at + stride + 1] ?? 0) + 1
            : Math.max(lengths[at + stride] ?? 0, lengths[at + 1] ?? 0);
      }
    let x = 0,
      y = 0;
    while (x < n || y < m) {
      if (x < n && y < m && a[start + x] === b[start + y]) {
        out.push({ kind: "same", text: a[start + x] ?? "" });
        x++;
        y++;
      } else if (
        x < n &&
        (y === m || (lengths[(x + 1) * stride + y] ?? 0) >= (lengths[x * stride + y + 1] ?? 0))
      ) {
        out.push({ kind: "remove", text: a[start + x] ?? "" });
        x++;
      } else {
        out.push({ kind: "add", text: b[start + y] ?? "" });
        y++;
      }
    }
  } else {
    for (const text of a.slice(start, endA)) out.push({ kind: "remove", text });
    for (const text of b.slice(start, endB)) out.push({ kind: "add", text });
  }
  for (const text of a.slice(endA)) out.push({ kind: "same", text });
  return out;
}
export function diffParts(lines: DiffLine[], context = 3): DiffPart[] {
  const parts: DiffPart[] = [];
  const append = (kind: DiffPart["kind"], start: number, end: number) => {
    if (start >= end) return;
    parts.push({ kind, start, lines: lines.slice(start, end) });
  };
  for (let from = 0; from < lines.length; ) {
    let end = from + 1;
    if (lines[from]?.kind !== "same") {
      while (end < lines.length && lines[end]?.kind !== "same") end++;
      append("lines", from, end);
    } else {
      while (end < lines.length && lines[end]?.kind === "same") end++;
      const first = from > 0 ? Math.min(from + context, end) : from;
      const last = end < lines.length ? Math.max(first, end - context) : end;
      append("lines", from, first);
      append("collapsed", first, last);
      append("lines", last, end);
    }
    from = end;
  }
  return parts;
}
export function changePositions(lines: DiffLine[]): number[] {
  return lines.flatMap((line, i) =>
    line.kind !== "same" && lines[i - 1]?.kind !== "add" && lines[i - 1]?.kind !== "remove"
      ? [i]
      : [],
  );
}
