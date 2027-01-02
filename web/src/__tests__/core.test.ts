import { describe, expect, it } from 'vitest';
import {
  buildMarkdownExport,
  classifyStreamRole,
  formatLectureDateGroup,
  formatLectureTimeRange,
  formatLectureTitle,
  formatShortDate,
  formatCompactHours,
  formatSpeed,
  formatSpeedBytes,
  formatTime,
  formatTotalHours,
  formatTranscriptAsSrt,
  formatTranscriptForCopy,
  safeFilename,
} from '../utils/format.ts';
import {
  clampSplitPercent,
  countTranscriptMatches,
  filterTranscript,
  findActiveTranscriptIndex,
  findNextLecture,
  getSubtitleChunkForTime,
  nextSpeedStep,
  pruneWatchHistory,
  resolveTheme,
  shouldResyncSlave,
} from '../utils/sync.ts';
import { extractSummarySections } from '../services/api.ts';
import { isNativeHost, isWindowsPlatform, modKeyLabel, postNative, renderWinControlsHtml } from '../services/theme.ts';
import {
  buildSnippet,
  computeIndexStats,
  highlightKnowledgeText,
  searchKnowledgeIndex,
  type CourseKnowledgeIndex,
} from '../services/knowledgeSearch.ts';
import type { LectureItem, LectureNote, TranscriptLine, WatchProgressEntry } from '../types/api.ts';

describe('format helpers', () => {
  it('formats mm:ss and hh:mm:ss cleanly', () => {
    expect(formatTime(0)).toBe('00:00');
    expect(formatTime(65)).toBe('01:05');
    expect(formatTime(3301)).toBe('55:01');
    expect(formatTime(3661)).toBe('1:01:01');
  });

  it('formats speed consistently', () => {
    expect(formatSpeed(1)).toBe('1.0x');
    expect(formatSpeed(1.5)).toBe('1.5x');
    expect(formatSpeed(2)).toBe('2.0x');
  });

  it('formats total and compact course hours accurately', () => {
    expect(formatTotalHours(0)).toBe('');
    expect(formatTotalHours(1800)).toBe('30min');
    expect(formatTotalHours(1800, true)).toBe('约 30min');
    expect(formatTotalHours(7200)).toBe('2h00min');
    expect(formatTotalHours(5400)).toBe('1h30min');
    expect(formatTotalHours(5400, true)).toBe('约 1h30min');
    expect(formatTotalHours(192000)).toBe('53h20min');
    expect(formatCompactHours(0)).toBe('');
    expect(formatCompactHours(1800)).toBe('30min');
    expect(formatCompactHours(7200)).toBe('2h00min');
    expect(formatCompactHours(5400, true)).toBe('~1h30min');
    expect(formatCompactHours(192000)).toBe('53h20min');
  });

  it('sanitizes filenames', () => {
    expect(safeFilename('第4章: 反向传播/梯度?')).toBe('第4章_反向传播_梯度');
  });

  it('classifies NUAA camera streams accurately', () => {
    expect(classifyStreamRole(5, 'PPT画面').role).toBe('ppt');
    expect(classifyStreamRole(2, '教师2').role).toBe('teacher');
    expect(classifyStreamRole(3, '全景视角').role).toBe('room');
    expect(classifyStreamRole(5).role).toBe('ppt');
    expect(classifyStreamRole(2).role).toBe('teacher');
    expect(classifyStreamRole(3).role).toBe('room');
  });

  it('formats lecture titles without duplicating course name', () => {
    expect(formatLectureTitle('深度学习与计算物理', '深度学习与计算物理', '2026-12-29 10:15:00', 3, 'D1203')).toBe('12-29 10:15 · 第3节 · D1203');
    expect(formatLectureTitle('第18周 周二 第3节', '深度学习与计算物理', '2026-12-29 10:15:00', 3, 'D1203')).toBe('第18周 周二 第3节');
  });

  it('formats transcripts for copy with or without timestamps', () => {
    const sample: TranscriptLine[] = [
      { bgMs: 10000, edMs: 20000, timeSec: 10, text: '第一句字幕' },
      { bgMs: 65000, edMs: 70000, timeSec: 65, text: '第二句字幕' },
    ];
    expect(formatTranscriptForCopy(sample, false)).toBe('第一句字幕\n第二句字幕');
    expect(formatTranscriptForCopy(sample, true)).toBe('[00:10] 第一句字幕\n[01:05] 第二句字幕');
    const srt = formatTranscriptAsSrt(sample);
    expect(srt).toContain('1\n00:00:10,000 --> 00:00:20,000\n第一句字幕');
    expect(srt).toContain('2\n00:01:05,000 --> 00:01:10,000\n第二句字幕');
  });

  it('exports notes sorted by timestamp as markdown with relative image links', () => {
    const notes: LectureNote[] = [
      { id: '2', courId: 'c1', timeSec: 120, text: '第二条', createdAt: 2 },
      { id: '1', courId: 'c1', timeSec: 30, text: '', imageName: 'c1_note-1.png', slideTitle: '概览', createdAt: 1 },
    ];
    const md = buildMarkdownExport('深度学习', '第1节', '李野', notes);
    expect(md.indexOf('00:30 · 概览')).toBeLessThan(md.indexOf('02:00'));
    expect(md).toContain('# 深度学习');
    expect(md).toContain('**主讲教师**：李野');
    expect(md).toContain('![课堂截图 00:30](images/c1_note-1.png)');
    expect(md).not.toContain('（无文字内容）');
  });

  it('extracts NUAA documentSkims and mindmap points for AI course summary', () => {
    const raw = {
      courId: 1759449,
      summary: {
        documentSkims: [
          {
            overview: '介绍信道译码规则及其最优选择方法',
            content: '本段内容围绕信道译码规则展开，讨论了如何通过选择合适的译码规则来最小化平均错误概率。',
            timeRanges: [{ start: 0, end: 743 }],
          },
          {
            overview: '讲解最大似然准则与等价条件',
            content: '讨论在输入等概率分布时两者等价的情况。',
            timeRanges: [{ start: 743, end: 1421 }],
          },
        ],
      },
      mindmap: {
        nodes: [
          {
            label: '课程总纲',
            children: [
              {
                label: '信道译码规则与最优选择',
                timeRanges: [{ start: 0, end: 743 }],
                children: [
                  { label: '译码规则定义与种类', timeRanges: [{ start: 6, end: 108 }] },
                  { label: '平均错误概率分析', timeRanges: [{ start: 123, end: 477 }] },
                ],
              },
            ],
          },
        ],
      },
    };
    const sections = extractSummarySections(raw);
    expect(sections).toHaveLength(2);
    expect(sections[0].title).toBe('介绍信道译码规则及其最优选择方法');
    expect(sections[0].content).toContain('最小化平均错误概率');
    expect(sections[0].timeSec).toBe(0);
    expect(sections[0].endTimeSec).toBe(743);
    expect(sections[0].points?.map((p) => p.label)).toContain('译码规则定义与种类');
    expect(sections[0].title).not.toBe('AI 课程总结');
  });
});

describe('sync & theme helpers', () => {
  const lines: TranscriptLine[] = [
    { bgMs: 10000, edMs: 20000, timeSec: 10, text: '介绍反向传播算法' },
    { bgMs: 30000, edMs: 45000, timeSec: 30, text: '梯度消失现象推导' },
    { bgMs: 60000, edMs: 80000, timeSec: 60, text: '如何缓解梯度消失' },
  ];

  it('resolves system/dark/light themes correctly', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it('formats 10-digit and 13-digit Unix timestamps cleanly', () => {
    const out = formatShortDate('1793775300000');
    expect(out).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(out).not.toContain('1793775300000');
    expect(formatShortDate('2026-12-29 10:15:00')).toBe('12-29 10:15');
    expect(formatLectureDateGroup('2026-12-18 08:55:00')).toBe('12月18日 · 周五');
    expect(formatLectureDateGroup('')).toBe('其他课次');
    expect(formatLectureTimeRange('2026-12-18 08:55:00', '2026-12-18 09:40:00')).toBe('08:55–09:40');
    expect(formatLectureTimeRange('2026-12-18 08:55:00', '')).toBe('08:55');
    expect(formatSpeedBytes(2.5 * 1024 * 1024)).toBe('2.5 MB/s');
  });

  it('finds active transcript index and searches keywords', () => {
    // Before first subtitle starts -> -1 (hidden!)
    expect(findActiveTranscriptIndex(lines, 5)).toBe(-1);
    // Inside first subtitle [10s, 20s]
    expect(findActiveTranscriptIndex(lines, 12)).toBe(0);
    // Inside silent gap [20.5s, 29.8s]
    expect(findActiveTranscriptIndex(lines, 25)).toBe(-1);
    // Inside second subtitle [30s, 45s]
    expect(findActiveTranscriptIndex(lines, 31)).toBe(1);
    // After last subtitle ended
    expect(findActiveTranscriptIndex(lines, 90)).toBe(-1);
    expect(countTranscriptMatches(lines, '梯度消失')).toBe(2);
    expect(filterTranscript(lines, '反向传播')).toHaveLength(1);
  });

  it('clamps split divider and detects drift', () => {
    expect(clampSplitPercent(10)).toBe(30);
    expect(clampSplitPercent(90)).toBe(75);
    expect(clampSplitPercent(60)).toBe(60);
    expect(shouldResyncSlave(10, 10.1)).toBe(false);
    expect(shouldResyncSlave(10, 10.6)).toBe(true);
  });

  it('steps through playback speeds safely', () => {
    expect(nextSpeedStep(1.5, 1)).toBe(2);
    expect(nextSpeedStep(1.5, -1)).toBe(1.25);
    expect(nextSpeedStep(3, 1)).toBe(3);
    expect(nextSpeedStep(0.5, -1)).toBe(0.5);
  });

  it('splits long ASR paragraphs into short readable subtitle chunks', () => {
    const longLine: TranscriptLine = {
      bgMs: 0,
      edMs: 20000,
      timeSec: 0,
      text: '今天有的人吐槽，咱们今天接着介绍神经算子，昨天讲了时间算子，它的构造依据一篇经典文章。',
    };
    const startChunk = getSubtitleChunkForTime(longLine, 1, 20);
    const endChunk = getSubtitleChunkForTime(longLine, 19, 20);
    expect(startChunk.length).toBeLessThanOrEqual(24);
    expect(endChunk.length).toBeLessThanOrEqual(24);
    expect(startChunk).not.toBe(endChunk);
    expect(startChunk).toContain('吐槽');
    expect(endChunk).toContain('文章');
  });

  it('caps watch history to the 20 newest entries', () => {
    const map: Record<string, WatchProgressEntry> = {};
    for (let i = 1; i <= 25; i++) {
      map[`c-${i}`] = {
        courId: `c-${i}`,
        teclId: 't-1',
        courseName: '测试课程',
        lectureTitle: `第${i}节`,
        teacherName: '老师',
        positionSec: i * 10,
        durationSec: 3300,
        completed: false,
        updatedAt: i * 1000,
      };
    }
    const pruned = pruneWatchHistory(map, 20);
    const keys = Object.keys(pruned);
    expect(keys).toHaveLength(20);
    expect(pruned['c-25']).toBeDefined();
    expect(pruned['c-6']).toBeDefined();
    expect(pruned['c-5']).toBeUndefined();
    expect(pruned['c-1']).toBeUndefined();

    // Small maps are preserved completely
    const small = pruneWatchHistory({ 'c-1': map['c-1'], 'c-2': map['c-2'] }, 20);
    expect(Object.keys(small)).toHaveLength(2);
  });

  it('finds the chronological next lecture from newest-first lists', () => {
    const lectures: LectureItem[] = [
      { courId: 'l4', teclId: 't1', title: '第4节', letiNumber: 4, courBeginTime: '2026-12-29 11:10:00', courEndTime: '2026-12-29 12:00:00', clroName: 'D1203', durationSec: 3000, hasAi: true, hasPpt: true },
      { courId: 'l3', teclId: 't1', title: '第3节', letiNumber: 3, courBeginTime: '2026-12-29 10:15:00', courEndTime: '2026-12-29 11:05:00', clroName: 'D1203', durationSec: 3000, hasAi: true, hasPpt: true },
      { courId: 'l2', teclId: 't1', title: '第2节', letiNumber: 2, courBeginTime: '2026-12-28 10:15:00', courEndTime: '2026-12-28 11:05:00', clroName: 'D1203', durationSec: 3000, hasAi: true, hasPpt: true },
    ];
    expect(findNextLecture(lectures, 'l2')?.courId).toBe('l3');
    expect(findNextLecture(lectures, 'l3')?.courId).toBe('l4');
    expect(findNextLecture(lectures, 'l4')).toBeNull();
    expect(findNextLecture(lectures, 'missing')).toBeNull();
  });
});

describe('knowledge search engine', () => {
  const sampleIndices: Record<string, CourseKnowledgeIndex> = {
    'course-sig': {
      teclId: 'course-sig',
      courseName: '信号与系统',
      teacherName: '孙建华',
      updatedAt: 1000,
      lectures: {
        'sig-1': {
          courId: 'sig-1',
          title: '第16周 周二 第7节 · 拉普拉斯变换',
          courBeginTime: '2026-12-24 16:00:00',
          hasAi: true,
          summary: [
            { title: '拉普拉斯变换收敛域判定', content: '结合极点位置分析因果信号与双边信号的收敛域性质。', timeSec: 420 },
          ],
          transcript: [
            { timeSec: 418, text: '这里我们看拉普拉斯变换收敛域的几何意义。' },
            { timeSec: 426, text: '极点右侧区域就是因果信号的拉普拉斯变换收敛域。' },
            { timeSec: 900, text: '另一种常见题型是一致收敛判别法与积分号下求导。' },
            { timeSec: 1200, text: '再复习一下拉普拉斯变换的初值定理。' },
            { timeSec: 1500, text: '以及拉普拉斯变换的终值定理应用条件。' },
          ],
          updatedAt: 1000,
        },
      },
    },
    'course-dl': {
      teclId: 'course-dl',
      courseName: '深度学习与计算物理',
      teacherName: '李野',
      updatedAt: 2000,
      lectures: {
        'dl-1': {
          courId: 'dl-1',
          title: '第18周 周二 第3节 · 反向传播',
          courBeginTime: '2026-12-29 10:15:00',
          hasAi: true,
          summary: [],
          transcript: [
            { timeSec: 1104, text: '多层连乘导致浅层权重衰减，这就是典型的梯度消失现象。' },
            { timeSec: 1500, text: '如果用 BatchNorm 配合残差连接，收敛域和训练稳定性都会更好。' },
          ],
          updatedAt: 2000,
        },
      },
    },
  };

  it('finds exact matches and ranks summary hits above transcript hits', () => {
    const hits = searchKnowledgeIndex(sampleIndices, '拉普拉斯变换');
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0].source).toBe('summary');
    expect(hits[0].score).toBe(100);
    expect(hits[0].courId).toBe('sig-1');
    // 20s dedup collapses 418s and 426s against summary at 420s
    expect(hits.filter((h) => Math.abs(h.timeSec - 420) < 20)).toHaveLength(1);
    // Capped at maxPerLecture = 3
    expect(hits.filter((h) => h.courId === 'sig-1')).toHaveLength(3);
  });

  it('supports multi-word matching and teclId scoping', () => {
    const globalHits = searchKnowledgeIndex(sampleIndices, '收敛 稳定性');
    expect(globalHits).toHaveLength(1);
    expect(globalHits[0].teclId).toBe('course-dl');

    const singleCharHits = searchKnowledgeIndex(sampleIndices, '收');
    expect(singleCharHits.length).toBeGreaterThan(0);

    const scopedHits = searchKnowledgeIndex(sampleIndices, '收敛', { teclId: 'course-sig' });
    expect(scopedHits.length).toBeGreaterThan(0);
    expect(scopedHits.every((h) => h.teclId === 'course-sig')).toBe(true);
  });

  it('falls back to 2-char CJK bigram overlap for minor ASR typos', () => {
    // 1-char typo at end: 拉普拉斯变幻 vs 拉普拉斯变换 (4/5 = 0.8 >= 0.66)
    const typoHits = searchKnowledgeIndex(sampleIndices, '拉普拉斯变幻');
    expect(typoHits.length).toBeGreaterThan(0);
    expect(typoHits[0].score).toBe(30);
    expect(typoHits[0].courId).toBe('sig-1');

    // Unrelated term should return nothing
    expect(searchKnowledgeIndex(sampleIndices, '量子纠缠隧穿')).toHaveLength(0);
  });

  it('trims snippets with ellipsis and escapes HTML while highlighting', () => {
    const longText = '这是一段很长很长的课堂讲解前缀用来测试截断效果，核心考点叫做拉普拉斯变换收敛域判定规则，后面还有很多补充说明以及课后练习题目的详细步骤。';
    const snippet = buildSnippet(longText, '拉普拉斯变换', 36);
    expect(snippet.length).toBeLessThanOrEqual(38);
    expect(snippet).toContain('拉普拉斯变换');
    expect(snippet).toContain('…');

    const hl = highlightKnowledgeText('<script>拉普拉斯变换</script>', '拉普拉斯变换');
    expect(hl).toContain('&lt;script&gt;');
    expect(hl).not.toContain('<script>');
    expect(hl).toContain('<mark class="ft-mark">拉普拉斯变换</mark>');

    const stats = computeIndexStats([], sampleIndices);
    expect(stats.indexedCourses).toBe(2);
    expect(stats.indexedLectures).toBe(2);
  });
});

describe('cross-platform native bridge', () => {
  it('detects Windows WebView2 bridge and forwards postNative messages', () => {
    const sent: unknown[] = [];
    const g = globalThis as unknown as { window?: Record<string, unknown> };
    const prev = g.window;
    g.window = {
      chrome: {
        webview: {
          postMessage: (msg: unknown) => sent.push(msg),
        },
      },
    };
    try {
      expect(isWindowsPlatform()).toBe(true);
      expect(isNativeHost()).toBe(true);
      expect(modKeyLabel('K')).toBe('Ctrl+K');
      expect(modKeyLabel(',')).toBe('Ctrl+,');
      postNative({ type: 'openLogin' });
      expect(sent).toEqual([{ type: 'openLogin' }]);
      const ctrls = renderWinControlsHtml(true);
      expect(ctrls).toContain('data-win-act="minimize"');
      expect(ctrls).toContain('data-win-act="maximize"');
      expect(ctrls).toContain('data-win-act="close"');
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
    expect(renderWinControlsHtml(true)).toBe('');
  });
});
