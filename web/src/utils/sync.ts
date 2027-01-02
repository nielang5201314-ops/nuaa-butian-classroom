import type { LectureItem, ResolvedTheme, ThemeMode, TranscriptLine, WatchProgressEntry } from '../types/api.ts';
import { parseDateLike, SPEED_STEPS } from './format.ts';

export function findNextLecture(lectures: LectureItem[], currentCourId: string): LectureItem | null {
  if (!lectures.length) return null;
  const hasAnyDate = lectures.some((l) => parseDateLike(l.courBeginTime) !== null);
  const ordered = hasAnyDate
    ? [...lectures].sort((a, b) => {
        const ta = parseDateLike(a.courBeginTime)?.getTime() ?? 0;
        const tb = parseDateLike(b.courBeginTime)?.getTime() ?? 0;
        if (ta !== tb) return ta - tb;
        return (a.letiNumber || 0) - (b.letiNumber || 0);
      })
    : [...lectures].reverse();
  const idx = ordered.findIndex((l) => l.courId === currentCourId);
  if (idx < 0 || idx + 1 >= ordered.length) return null;
  return ordered[idx + 1];
}

export const MAX_WATCH_HISTORY = 20;

export function pruneWatchHistory(
  map: Record<string, WatchProgressEntry>,
  limit = MAX_WATCH_HISTORY
): Record<string, WatchProgressEntry> {
  const entries = Object.entries(map || {});
  if (entries.length <= limit) return { ...map };
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  return Object.fromEntries(entries.slice(0, limit));
}

export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return systemPrefersDark ? 'dark' : 'light';
}

export function findActiveTranscriptIndex(lines: TranscriptLine[], currentTimeSec: number): number {
  if (!lines.length) return -1;
  // Never show subtitles before the teacher actually starts speaking!
  const firstStart = lines[0].bgMs / 1000;
  if (currentTimeSec < firstStart - 0.15) return -1;

  for (let i = 0; i < lines.length; i++) {
    const start = lines[i].bgMs / 1000;
    const end = Math.max(start + 1.0, lines[i].edMs / 1000);
    if (currentTimeSec >= start - 0.15 && currentTimeSec <= end + 0.5) {
      return i;
    }
    if (currentTimeSec < start - 0.15) {
      // Currently inside a silent gap between subtitles
      return -1;
    }
  }
  return -1;
}

export function filterTranscript(lines: TranscriptLine[], query: string): TranscriptLine[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return lines;
  return lines.filter((line) => {
    const text = line.text.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function countTranscriptMatches(lines: TranscriptLine[], query: string): number {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return 0;
  return lines.reduce((acc, line) => {
    const text = line.text.toLowerCase();
    return acc + (terms.every((term) => text.includes(term)) ? 1 : 0);
  }, 0);
}

export function shouldResyncSlave(masterTime: number, slaveTime: number, threshold = 0.35): boolean {
  if (!Number.isFinite(masterTime) || !Number.isFinite(slaveTime)) return false;
  return Math.abs(masterTime - slaveTime) > threshold;
}

export function clampSplitPercent(pct: number): number {
  return Math.max(30, Math.min(75, pct));
}

export function nextSpeedStep(currentSpeed: number, delta: -1 | 1): number {
  let idx = SPEED_STEPS.findIndex((s) => Math.abs(s - currentSpeed) < 0.01);
  if (idx === -1) {
    idx = SPEED_STEPS.reduce(
      (bestIdx, s, i) => (Math.abs(s - currentSpeed) < Math.abs(SPEED_STEPS[bestIdx] - currentSpeed) ? i : bestIdx),
      0
    );
  }
  const next = Math.max(0, Math.min(SPEED_STEPS.length - 1, idx + delta));
  return SPEED_STEPS[next];
}

/**
 * Splits a long ASR paragraph into short, readable 1–2 line subtitle chunks
 * and returns the chunk corresponding proportionally to `currentTimeSec`.
 */
export function getSubtitleChunkForTime(
  line: TranscriptLine,
  currentTimeSec: number,
  maxChars = 24
): string {
  const full = (line.text || '').trim();
  if (!full || full.length <= maxChars) return full;

  // Split by natural Chinese/English punctuation while keeping punctuation attached
  const rawClauses = full
    .split(/(?<=[。！？；，,?!;])/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Break any still-overlong clause into readable pieces
  const pieces: string[] = [];
  for (const clause of rawClauses.length ? rawClauses : [full]) {
    if (clause.length <= maxChars) {
      pieces.push(clause);
    } else {
      for (let i = 0; i < clause.length; i += maxChars) {
        pieces.push(clause.slice(i, i + maxChars).trim());
      }
    }
  }

  // Merge tiny neighboring clauses up to maxChars for natural reading rhythm
  const chunks: string[] = [];
  for (const p of pieces) {
    if (!chunks.length) {
      chunks.push(p);
    } else {
      const prev = chunks[chunks.length - 1];
      if (prev.length + p.length <= maxChars && prev.length < maxChars * 0.65) {
        chunks[chunks.length - 1] = `${prev}${p}`;
      } else {
        chunks.push(p);
      }
    }
  }

  const startSec = line.bgMs / 1000;
  const endSec = Math.max(startSec + 1.5, line.edMs / 1000);
  const progress = Math.max(0, Math.min(0.9999, (currentTimeSec - startSec) / (endSec - startSec)));

  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0) || 1;
  let targetPos = progress * totalLen;
  for (const chunk of chunks) {
    targetPos -= chunk.length;
    if (targetPos <= 0) return chunk;
  }
  return chunks[chunks.length - 1] || full;
}
