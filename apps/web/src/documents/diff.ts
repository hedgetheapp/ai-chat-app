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
    // Pair equal occurrences, then choose an increasing subsequence of right
    // positions. A displaced first line cannot consume a long unchanged middle.
    // At most min(n,m) candidate pairs, O(n + m + min(n,m) log m) work.
    const occurrences = new Map<string, { at: number[]; next: number }>();
    for (let j = start; j < endB; j++) {
      const text = b[j] ?? "";
      let bucket = occurrences.get(text);
      if (!bucket) {
        bucket = { at: [], next: 0 };
        occurrences.set(text, bucket);
      }
      bucket.at.push(j);
    }
    type Anchor = { left: number; right: number; prior?: Anchor };
    const tails: Anchor[] = [];
    for (let i = start; i < endA; i++) {
      const bucket = occurrences.get(a[i] ?? "");
      if (!bucket) continue;
      const j = bucket.at[bucket.next++];
      if (j === undefined) continue;
      let lo = 0,
        hi = tails.length;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        if ((tails[mid]?.right ?? Infinity) < j) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = { left: i, right: j, prior: tails[lo - 1] };
    }
    const anchors: Anchor[] = [];
    for (let p = tails.at(-1); p; p = p.prior) anchors.push(p);
    let left = start,
      right = start;
    function gap(stopA: number, stopB: number) {
      // Retain shared boundary rows inside each gap, including repeated empty
      // separators whose occurrence indices did not pair as anchors.
      while (left < stopA && right < stopB && a[left] === b[right]) {
        out.push({ kind: "same", text: a[left++] ?? "" });
        right++;
      }
      let diffEndA = stopA,
        diffEndB = stopB;
      while (diffEndA > left && diffEndB > right && a[diffEndA - 1] === b[diffEndB - 1]) {
        diffEndA--;
        diffEndB--;
      }
      while (left < diffEndA) out.push({ kind: "remove", text: a[left++] ?? "" });
      while (right < diffEndB) out.push({ kind: "add", text: b[right++] ?? "" });
      while (left < stopA) {
        out.push({ kind: "same", text: a[left++] ?? "" });
        right++;
      }
    }
    for (const p of anchors.reverse()) {
      gap(p.left, p.right);
      out.push({ kind: "same", text: a[left++] ?? "" });
      right++;
    }
    gap(endA, endB);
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
