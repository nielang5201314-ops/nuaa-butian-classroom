import type { ResolvedTheme, ThemeMode, TranscriptLine } from '../types/api.ts';
import { SPEED_STEPS } from './format.ts';

export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return systemPrefersDark ? 'dark' : 'light';
}

export function findActiveTranscriptIndex(lines: TranscriptLine[], currentTimeSec: number): number {
  if (!lines.length) return -1;
  let best = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeSec <= currentTimeSec + 1.5) {
      best = i;
    } else {
      break;
    }
  }
  return best === -1 ? 0 : best;
}

export function filterTranscript(lines: TranscriptLine[], query: string): TranscriptLine[] {
  const q = query.trim().toLowerCase();
  if (!q) return lines;
  return lines.filter((line) => line.text.toLowerCase().includes(q));
}

export function countTranscriptMatches(lines: TranscriptLine[], query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  return lines.reduce((acc, l) => acc + (l.text.toLowerCase().includes(q) ? 1 : 0), 0);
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
