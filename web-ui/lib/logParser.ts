export type LogLine = { ts: number; level: string; msg: string };

export function parseLog(raw: string): LogLine[] {
  return raw.split(/\r?\n/).filter(Boolean).map((line, i) => ({ ts: i, level: "info", msg: line }));
}

export function countByLevel(lines: LogLine[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of lines) out[l.level] = (out[l.level] ?? 0) + 1;
  return out;
}