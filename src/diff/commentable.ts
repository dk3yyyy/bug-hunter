// Commentable-line map + finding position resolution.

import type { ChangedFile, ResolvedPosition } from "../types";

/** Lines within this distance of a finding's start_line are snap candidates. */
const SNAP_WINDOW = 3;

/**
 * filename -> (newLine -> hunkIndex) for every `add` and `ctx` line. These are
 * the only lines that can carry an inline comment on the RIGHT side; anything
 * else would 422 the whole review.
 */
export function commentableMap(files: ChangedFile[]): Map<string, Map<number, number>> {
  const map = new Map<string, Map<number, number>>();
  for (const file of files) {
    const byLine = new Map<number, number>();
    for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
      for (const line of file.hunks[hunkIndex].lines) {
        if ((line.type === "add" || line.type === "ctx") && line.newLine !== undefined) {
          byLine.set(line.newLine, hunkIndex);
        }
      }
    }
    map.set(file.filename, byLine);
  }
  return map;
}

/**
 * Resolve a finding to a valid position, or null when it cannot be anchored.
 * Null means "demote to the Séance Report's 'Lurking outside the diff' section".
 */
export function resolvePosition(
  files: ChangedFile[],
  finding: { file: string; start_line: number; end_line: number; evidence_quote?: string }
): ResolvedPosition | null {
  const file = files.find((f) => f.filename === finding.file);
  if (!file) return null;

  const byLine = commentableMap([file]).get(file.filename);
  if (!byLine) return null;

  // `end_line` defaults to `start_line` for a single-line finding (0/unset).
  const start = finding.start_line;
  const end = finding.end_line >= start ? finding.end_line : start;

  // The first non-empty line of the evidence quote is what must appear on the
  // anchored line(s). Models are often a few lines off while still landing on
  // SOME commentable line, so a commentable start alone is not proof.
  const quote = firstQuoteLine(finding.evidence_quote);
  const textAt = new Map<number, string>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== "del" && line.newLine !== undefined) textAt.set(line.newLine, line.text);
    }
  }
  const quoteWithin = (from: number, to: number): boolean => {
    if (!quote) return true; // nothing to check against: trust the lines
    for (let n = from; n <= to; n++) {
      if ((textAt.get(n) ?? "").trim().includes(quote)) return true;
    }
    return false;
  };

  // Unique add/ctx line within ±SNAP_WINDOW of start whose text holds the quote.
  const snap = (): number | null => {
    if (!quote) return null;
    const candidates = new Set<number>();
    for (const [n, text] of textAt) {
      if (Math.abs(n - start) <= SNAP_WINDOW && text.trim().includes(quote)) candidates.add(n);
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  };

  const startHunk = byLine.get(start);
  const endHunk = byLine.get(end);

  // ANCHORED: both endpoints commentable in the same hunk, and the quote is there.
  if (startHunk !== undefined && endHunk !== undefined && startHunk === endHunk && quoteWithin(start, end)) {
    return { file: finding.file, start_line: start, end_line: end };
  }

  // START-ANCHORED: start is commentable and holds the quote, end is not usable.
  if (startHunk !== undefined && quoteWithin(start, start)) {
    return { file: finding.file, start_line: start, end_line: start };
  }

  // SNAP: the quote sits on a nearby line instead — move the comment there.
  const snapped = snap();
  if (snapped !== null) return { file: finding.file, start_line: snapped, end_line: snapped };

  // The quote is nowhere near; keep the old behaviour of trusting a commentable
  // start rather than demoting a real finding (quotes are sometimes paraphrased).
  if (startHunk !== undefined && endHunk !== undefined && startHunk === endHunk) {
    return { file: finding.file, start_line: start, end_line: end };
  }
  if (startHunk !== undefined) {
    return { file: finding.file, start_line: start, end_line: start };
  }
  return null;
}

/** First non-empty, trimmed line of an evidence quote ("" when none). */
function firstQuoteLine(quote?: string): string {
  if (!quote) return "";
  for (const line of quote.split("\n")) {
    const t = line.trim();
    if (t) return t;
  }
  return "";
}
