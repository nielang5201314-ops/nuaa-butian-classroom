import type { TranscriptData, TranscriptLine } from '../types/api.ts';

export interface ParsedSubtitle {
  data: TranscriptData;
  format: 'srt' | 'vtt' | 'text';
}

function parseTimestamp(raw: string): number | null {
  const value = raw.trim().replace(',', '.');
  const parts = value.split(':').map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  let seconds = 0;
  if (parts.length === 3) {
    if (parts[0] < 0 || parts[1] < 0 || parts[1] >= 60 || parts[2] < 0 || parts[2] >= 60) return null;
    seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
  } else if (parts.length === 2) {
    if (parts[0] < 0 || parts[1] < 0 || parts[1] >= 60) return null;
    seconds = parts[0] * 60 + parts[1];
  } else return null;
  return seconds >= 0 ? seconds : null;
}

function extractTimestamp(raw: string): string {
  return raw.match(/(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[,.]\d{1,3})?/)?.[0] ?? raw;
}

function toLine(startSec: number, endSec: number, text: string): TranscriptLine | null {
  const clean = text
    .replace(/<\/?[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || !Number.isFinite(startSec)) return null;
  const start = Math.max(0, startSec);
  const end = Number.isFinite(endSec) && endSec > start ? endSec : start + 3;
  return { bgMs: Math.round(start * 1000), edMs: Math.round(end * 1000), timeSec: start, text: clean };
}

function parseTimedBlocks(raw: string): TranscriptLine[] {
  const result: TranscriptLine[] = [];
  let start: number | null = null;
  let end: number | null = null;
  let textLines: string[] = [];

  const flush = () => {
    if (start !== null) {
      const line = toLine(start, end ?? start + 3, textLines.join(' '));
      if (line) result.push(line);
    }
    start = null;
    end = null;
    textLines = [];
  };

  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.includes('-->')) {
      flush();
      const [startRaw, endRaw] = line.split('-->', 2);
      start = parseTimestamp(extractTimestamp(startRaw));
      end = parseTimestamp(extractTimestamp(endRaw ?? ''));
      if (start === null) flush();
    } else if (!line) {
      flush();
    } else if (/^\d+$/.test(line) && textLines.length > 0) {
      // SRT cue numbers may appear without a blank separator before the next timing line.
      continue;
    } else if (start !== null) {
      textLines.push(line);
    }
  }
  flush();
  return result;
}

function parseTimestampedText(raw: string): TranscriptLine[] {
  const result: TranscriptLine[] = [];
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const timestampPattern = /^\s*\[?((?:\d+:)?\d{1,2}:\d{2}(?:[,.]\d{1,3})?)\]?\s+(.+)$/;
  for (const line of lines) {
    const match = line.match(timestampPattern);
    if (!match) continue;
    const start = parseTimestamp(match[1]);
    if (start === null) continue;
    const parsed = toLine(start, start + 3, match[2]);
    if (parsed) result.push(parsed);
  }
  return result;
}

function finalize(lines: TranscriptLine[]): TranscriptLine[] {
  const sorted = [...lines]
    .filter((line) => line.text.trim().length > 0 && Number.isFinite(line.timeSec))
    .sort((a, b) => a.timeSec - b.timeSec);
  return sorted.map((line, index) => {
    const next = sorted[index + 1];
    const endSec = next && next.timeSec > line.timeSec ? Math.max(line.timeSec + 0.25, Math.min(line.edMs / 1000, next.timeSec)) : Math.max(line.timeSec + 0.25, line.edMs / 1000);
    return { ...line, bgMs: Math.round(line.timeSec * 1000), edMs: Math.round(endSec * 1000) };
  });
}

export function parseSubtitleFileText(raw: string, filename = ''): ParsedSubtitle {
  const source = raw.replace(/^\uFEFF/, '');
  const looksVtt = /^\s*WEBVTT\b/i.test(source) || /\.vtt$/i.test(filename);
  const timedBlocks = parseTimedBlocks(source);
  const timestampedLines = timedBlocks.length === 0 ? parseTimestampedText(source) : [];
  const lines = finalize(timedBlocks.length > 0 ? timedBlocks : timestampedLines);
  const format: ParsedSubtitle['format'] = timedBlocks.length > 0 ? (looksVtt ? 'vtt' : 'srt') : 'text';
  if (lines.length === 0) throw new Error('没有识别到带时间戳的字幕。请导入 SRT、VTT，或使用“[00:00:05] 文本”格式。');
  return { data: { paragraphs: lines, cues: lines }, format };
}
