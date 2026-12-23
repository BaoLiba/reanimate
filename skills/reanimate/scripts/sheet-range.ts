// Select only rows with both a reference and a clone frame.
export function comparisonRows(refCount: number, cloneCount: number, reported: number | undefined,
  requested: unknown, from: number, to: number, every: number) {
  const offset = requested === undefined ? (reported ?? 0) : Number(String(requested));
  if (![offset, from, to, every].every(Number.isSafeInteger) || every < 1) {
    throw new Error("expected integer frame indices, offset and positive --every");
  }
  const start = Math.max(0, -offset, from);
  const end = Math.min(refCount - 1, cloneCount - offset - 1, to);
  const idx: number[] = [];
  for (let i = start; i <= end; i += every) idx.push(i);
  return { idx, offset };
}
