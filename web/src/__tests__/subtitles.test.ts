import { describe, expect, it } from 'vitest';
import { parseSubtitleFileText } from '../utils/subtitles.ts';

describe('custom subtitle import', () => {
  it('parses SRT cues with millisecond precision', () => {
    const parsed = parseSubtitleFileText(
      '1\n00:00:01,250 --> 00:00:03,500\n第一句\n\n2\n00:00:04,000 --> 00:00:05,200\n第二句',
      '校正.srt'
    );
    expect(parsed.format).toBe('srt');
    expect(parsed.data.paragraphs[0]).toMatchObject({ timeSec: 1.25, bgMs: 1250, edMs: 3500, text: '第一句' });
  });

  it('parses VTT and strips simple markup', () => {
    const parsed = parseSubtitleFileText('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n<b>Hello</b> world', 'fixed.vtt');
    expect(parsed.format).toBe('vtt');
    expect(parsed.data.cues[0].text).toBe('Hello world');
  });

  it('parses consecutive timed blocks without requiring a blank line', () => {
    const parsed = parseSubtitleFileText(
      '1\n00:00:01,000 --> 00:00:02,000\n第一句\n2\n00:00:03,000 --> 00:00:04,000\n第二句',
      '连续.srt'
    );
    expect(parsed.data.paragraphs.map((line) => line.text)).toEqual(['第一句', '第二句']);
    expect(parsed.data.paragraphs.map((line) => line.timeSec)).toEqual([1, 3]);
  });

  it('rejects invalid minute and second values', () => {
    expect(() => parseSubtitleFileText('[00:60] 无效\n[00:00:60] 仍无效', 'invalid.txt')).toThrow('没有识别到带时间戳的字幕');
  });

  it('accepts timestamped text and rejects plain lines without timestamps', () => {
    const timestamped = parseSubtitleFileText('[00:05] 校正内容\n[00:09] 下一句', 'fixed.txt');
    expect(timestamped.data.paragraphs.map((line) => line.timeSec)).toEqual([5, 9]);
    expect(() => parseSubtitleFileText('第一行\n第二行', 'plain.txt')).toThrow('没有识别到带时间戳的字幕');
  });
});
