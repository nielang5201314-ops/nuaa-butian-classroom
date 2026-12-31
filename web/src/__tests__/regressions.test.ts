import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLocalVodDetailFromOffline,
  buildOfflineLecturesForCourse,
  LatestRequestGuard,
  LectureTransitionTracker,
  resolveAudioRole,
} from '../utils/playback.ts';
import {
  buildMarkdownExport,
  safeFilename,
} from '../utils/format.ts';
import {
  computeIndexStats,
  getLectureIndexStatus,
  isLectureIndexComplete,
  upsertLectureInIndex,
  type CourseKnowledgeIndex,
} from '../services/knowledgeSearch.ts';
import {
  createNote,
  deleteNote,
  exportMarkdownFile,
  fetchAiSummaryResult,
  fetchTranscriptDataResult,
  LocalStorageError,
  updateNote,
} from '../services/api.ts';
import { shouldHandleWinTitlebarGesture } from '../services/theme.ts';
import type { CourseItem, LectureNote, OfflineRecord } from '../types/api.ts';

const g = globalThis as unknown as {
  window?: Record<string, unknown>;
  fetch?: typeof fetch;
  localStorage?: Storage;
};

const origWindow = g.window;
const origFetch = g.fetch;
const origLocalStorage = g.localStorage;

afterEach(() => {
  if (origWindow === undefined) delete g.window;
  else g.window = origWindow;
  if (origFetch === undefined) delete g.fetch;
  else g.fetch = origFetch;
  if (origLocalStorage === undefined) delete g.localStorage;
  else g.localStorage = origLocalStorage;
  vi.restoreAllMocks();
});

describe('P1-02 notes error propagation & no localStorage masking', () => {
  function setupNativeHost(mockFetch: typeof fetch) {
    const store = new Map<string, string>();
    g.window = { webkit: { messageHandlers: { native: { postMessage: () => {} } } } };
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    } as Storage;
    g.fetch = mockFetch;
    return store;
  }

  it('throws real native write error on createNote instead of falling back to localStorage', async () => {
    const store = setupNativeHost(
      vi.fn(async () =>
        new Response(JSON.stringify({ error: '写入笔记文件失败：磁盘已满', errorCode: 'write_failed' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      ) as unknown as typeof fetch
    );

    await expect(
      createNote('lec-1', { timeSec: 42, text: '重要公式' })
    ).rejects.toMatchObject({
      name: 'LocalStorageError',
      statusCode: 500,
      errorCode: 'write_failed',
      message: '写入笔记文件失败：磁盘已满',
    });
    expect(store.size).toBe(0);
  });

  it('propagates 409 corrupt_notes_file error without overwriting or faking success', async () => {
    const store = setupNativeHost(
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: '现有笔记文件已损坏，已保护原文件未被覆盖', errorCode: 'corrupt_notes_file' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch
    );

    await expect(
      createNote('lec-corrupt', { timeSec: 10, text: '新笔记' })
    ).rejects.toBeInstanceOf(LocalStorageError);
    await expect(
      updateNote('lec-corrupt', 'n1', '编辑后内容')
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'corrupt_notes_file' });
    await expect(
      deleteNote('lec-corrupt', 'n1')
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'corrupt_notes_file' });
    expect(store.size).toBe(0);
  });

  it('throws on network error in native host instead of silently writing localStorage', async () => {
    const store = setupNativeHost(
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch
    );
    await expect(createNote('lec-2', { timeSec: 12, text: '保留这段文字' })).rejects.toThrow();
    expect(store.size).toBe(0);
  });
});

describe('P1-03 offline playback from local metadata without getVodDetail', () => {
  const sampleOffline: OfflineRecord[] = [
    {
      courId: 'off-1',
      teclId: 'course-1',
      courseName: '信号与系统',
      lectureTitle: '第1节 拉普拉斯变换',
      teacherName: '孙建华',
      fileName: 'off-1_dual_ppt_original.mp4',
      localUrl: '/local/offline-video/off-1_dual_ppt_original.mp4',
      secondaryFileName: 'off-1_dual_teacher_original.mp4',
      secondaryLocalUrl: '/local/offline-video/off-1_dual_teacher_original.mp4',
      viewMode: 'dual',
      progress: 1,
      status: 'done',
      totalBytes: 100_000,
      receivedBytes: 100_000,
      createdAt: 1000,
      courBeginTime: '2026-12-20 08:00:00',
      durationSec: 2700,
      primaryRole: 'ppt',
      secondaryRole: 'teacher',
      primaryHasAudio: false,
      secondaryHasAudio: true,
    },
    {
      courId: 'off-2',
      teclId: 'course-1',
      courseName: '信号与系统',
      lectureTitle: '第2节 傅里叶变换',
      teacherName: '孙建华',
      fileName: 'off-2_ppt_original.mp4',
      localUrl: '/local/offline-video/off-2_ppt_original.mp4',
      viewMode: 'ppt',
      progress: 1,
      status: 'done',
      totalBytes: 80_000,
      receivedBytes: 80_000,
      createdAt: 2000,
      courBeginTime: '2026-12-22 08:00:00',
      durationSec: 2400,
      primaryRole: 'ppt',
      primaryHasAudio: true,
    },
    {
      courId: 'off-err',
      teclId: 'course-1',
      courseName: '信号与系统',
      lectureTitle: '损坏课次',
      teacherName: '孙建华',
      fileName: 'off-err.mp4',
      localUrl: '/local/offline-video/off-err.mp4',
      viewMode: 'ppt',
      progress: 0.2,
      status: 'error',
      totalBytes: 0,
      receivedBytes: 28,
      error: '网页而非视频',
      createdAt: 3000,
    },
  ];

  it('builds complete dual-stream VodDetail purely from local OfflineRecord', () => {
    const detail = buildLocalVodDetailFromOffline(sampleOffline[0]);
    expect(detail.courId).toBe('off-1');
    expect(detail.subjName).toBe('信号与系统');
    expect(detail.durationSec).toBe(2700);
    expect(detail.streams).toHaveLength(2);
    expect(detail.streams[0].role).toBe('ppt');
    expect(detail.streams[0].playUrl).toBe('/local/offline-video/off-1_dual_ppt_original.mp4');
    expect(detail.streams[0].hasAudio).toBe(false);
    expect(detail.streams[1].role).toBe('teacher');
    expect(detail.streams[1].playUrl).toBe('/local/offline-video/off-1_dual_teacher_original.mp4');
    expect(detail.streams[1].hasAudio).toBe(true);
  });

  it('lists only done cached lectures for offline switching', () => {
    const lectures = buildOfflineLecturesForCourse('course-1', sampleOffline);
    expect(lectures.map((l) => l.courId)).toEqual(['off-2', 'off-1']);
    expect(lectures[0].durationSec).toBe(2400);
    expect(lectures[1].durationSec).toBe(2700);
  });
});

describe('P1-04 dual-screen offline audio source selection', () => {
  it('picks teacher when only teacher has audio', () => {
    expect(
      resolveAudioRole([
        { role: 'ppt', hasAudio: false },
        { role: 'teacher', hasAudio: true },
      ])
    ).toBe('teacher');
  });

  it('picks ppt when only ppt has audio', () => {
    expect(
      resolveAudioRole([
        { role: 'ppt', hasAudio: true },
        { role: 'teacher', hasAudio: false },
      ])
    ).toBe('ppt');
  });

  it('defaults to teacher when both streams have audio or metadata is unknown', () => {
    expect(
      resolveAudioRole([
        { role: 'ppt', hasAudio: true },
        { role: 'teacher', hasAudio: true },
      ])
    ).toBe('teacher');
    expect(
      resolveAudioRole([
        { role: 'ppt' },
        { role: 'teacher' },
      ])
    ).toBe('teacher');
  });

  it('handles single-stream PPT or teacher caches', () => {
    expect(resolveAudioRole([{ role: 'ppt', hasAudio: true }])).toBe('ppt');
    expect(resolveAudioRole([{ role: 'teacher', hasAudio: true }])).toBe('teacher');
  });
});

describe('P1-06 rapid lecture switching progress guard', () => {
  it('never saves lecture A progress into unloaded lecture B during A -> B -> C', () => {
    const tracker = new LectureTransitionTracker('A');
    const genA = tracker.mediaGeneration;

    // User switches A -> B
    const t1 = tracker.beginTransition('B');
    expect(t1.saveCourId).toBe('A'); // Flush A's 65s progress cleanly
    expect(tracker.loadedCourId).toBe('A');
    expect(tracker.pendingCourId).toBe('B');
    expect(tracker.canSaveProgress()).toBe(false);
    expect(tracker.isEventCurrent(genA)).toBe(false); // Old A events rejected!

    // Immediately switch B -> C before B finishes loading
    const t2 = tracker.beginTransition('C');
    expect(t2.saveCourId).toBeNull(); // MUST NOT save anything to B!
    expect(tracker.pendingCourId).toBe('C');
    expect(tracker.canSaveProgress()).toBe(false);
    expect(tracker.isEventCurrent(t1.generation)).toBe(false);

    // C finishes loading
    const genC = tracker.commitLoaded('C');
    expect(tracker.loadedCourId).toBe('C');
    expect(tracker.pendingCourId).toBeNull();
    expect(tracker.canSaveProgress()).toBe(true);
    expect(tracker.isEventCurrent(genC)).toBe(true);
  });

  it('allows re-clicking the same lecture after a transition failure', () => {
    const tracker = new LectureTransitionTracker('A');
    tracker.beginTransition('B');
    expect(tracker.shouldIgnoreLectureClick('B')).toBe(true); // While actively loading B

    tracker.failTransition();
    expect(tracker.canSaveProgress()).toBe(false);
    expect(tracker.shouldIgnoreLectureClick('B')).toBe(false); // Can immediately retry B!
    expect(tracker.shouldIgnoreLectureClick('A')).toBe(false); // Can also return to A
  });
});

describe('P2-04 knowledge index status & retry tracking', () => {
  it('distinguishes indexed, empty, partial, failed, and save_failed statuses', () => {
    const indices: Record<string, CourseKnowledgeIndex> = {};
    const courses: CourseItem[] = [
      {
        teclId: 'c1',
        latestCourId: 'l1',
        subjName: '高等数学',
        teacNames: '王老师',
        clroName: '',
        acteId: 't1',
        courTimes: 4,
        courPlayCount: 0,
        hasAiTranscript: true,
        hasPptSlice: false,
        coverSeed: 1,
        updateTime: '',
        watchedLectures: 0,
        lastProgressSec: 0,
        lastDurationSec: 0,
        lastLectureTitle: '',
        lastCourId: '',
      },
    ];

    upsertLectureInIndex(
      indices,
      { teclId: 'c1', courseName: '高等数学', teacherName: '王老师', courId: 'l1', lectureTitle: '第1节', courBeginTime: '', hasAi: true, status: 'indexed' },
      [{ bgMs: 0, edMs: 2000, timeSec: 0, text: '微积分基本定理' }],
      []
    );
    upsertLectureInIndex(
      indices,
      { teclId: 'c1', courseName: '高等数学', teacherName: '王老师', courId: 'l2', lectureTitle: '第2节', courBeginTime: '', hasAi: false, status: 'empty' },
      [],
      []
    );
    upsertLectureInIndex(
      indices,
      { teclId: 'c1', courseName: '高等数学', teacherName: '王老师', courId: 'l3', lectureTitle: '第3节', courBeginTime: '', hasAi: true, status: 'partial', error: '总结超时' },
      [{ bgMs: 0, edMs: 2000, timeSec: 0, text: '泰勒展开' }],
      []
    );
    upsertLectureInIndex(
      indices,
      { teclId: 'c1', courseName: '高等数学', teacherName: '王老师', courId: 'l4', lectureTitle: '第4节', courBeginTime: '', hasAi: true, status: 'failed', error: '网络错误' },
      [],
      []
    );

    expect(isLectureIndexComplete(indices.c1.lectures.l1)).toBe(true);
    expect(isLectureIndexComplete(indices.c1.lectures.l2)).toBe(true);
    expect(isLectureIndexComplete(indices.c1.lectures.l3)).toBe(false); // retryable!
    expect(isLectureIndexComplete(indices.c1.lectures.l4)).toBe(false); // retryable!
    expect(getLectureIndexStatus(indices.c1.lectures.l4)).toBe('failed');

    const stats = computeIndexStats(courses, indices);
    expect(stats.indexedLectures).toBe(2); // ONLY indexed + empty count as complete
    expect(stats.emptyLectures).toBe(1);
    expect(stats.partialLectures).toBe(1);
    expect(stats.failedLectures).toBe(1);
  });

  it('keeps totalCourses >= indexedCourses across terms and supports strict scopeToCourses', () => {
    const currentTermCourses: CourseItem[] = [
      { teclId: 't1-c1', latestCourId: 'l1', subjName: '复变函数', teacNames: '张老师', clroName: 'A1', acteId: 't1', courTimes: 10, courPlayCount: 0, hasAiTranscript: true, hasPptSlice: true, coverSeed: 1, updateTime: '', watchedLectures: 0, lastProgressSec: 0, lastDurationSec: 0, lastLectureTitle: '', lastCourId: '' },
      { teclId: 't1-c2', latestCourId: 'l2', subjName: '线性代数', teacNames: '李老师', clroName: 'A2', acteId: 't1', courTimes: 8, courPlayCount: 0, hasAiTranscript: true, hasPptSlice: true, coverSeed: 2, updateTime: '', watchedLectures: 0, lastProgressSec: 0, lastDurationSec: 0, lastLectureTitle: '', lastCourId: '' },
    ];
    const indices: Record<string, CourseKnowledgeIndex> = {};
    for (const cid of ['t1-c1', 't1-c2', 't0-c1', 't0-c2', 't0-c3']) {
      upsertLectureInIndex(
        indices,
        { teclId: cid, courseName: cid, teacherName: '老师', courId: `${cid}-l1`, lectureTitle: '第1节', courBeginTime: '', hasAi: true, status: 'indexed' },
        [{ timeSec: 1, bgMs: 1000, edMs: 2000, text: '内容' }],
        []
      );
    }

    const globalStats = computeIndexStats(currentTermCourses, indices);
    expect(globalStats.indexedCourses).toBe(5);
    expect(globalStats.totalCourses).toBe(5);
    expect(globalStats.indexedCourses).toBeLessThanOrEqual(globalStats.totalCourses);
    expect(globalStats.indexedLectures).toBeLessThanOrEqual(globalStats.totalLectures);

    const scopedStats = computeIndexStats(currentTermCourses, indices, undefined, { scopeToCourses: true });
    expect(scopedStats.indexedCourses).toBe(2);
    expect(scopedStats.totalCourses).toBe(2);
    expect(scopedStats.indexedLectures).toBe(2);
    expect(scopedStats.totalLectures).toBe(18);
  });

  it('does not count courses without AI transcripts in the index denominator', () => {
    const course: CourseItem = {
      teclId: 'no-ai', latestCourId: 'l1', subjName: '无 AI 课程', teacNames: '老师', clroName: '', acteId: 't1',
      courTimes: 12, courPlayCount: 0, hasAiTranscript: false, hasPptSlice: false, coverSeed: 1, updateTime: '',
      watchedLectures: 0, lastProgressSec: 0, lastDurationSec: 0, lastLectureTitle: '', lastCourId: '',
    };
    const stats = computeIndexStats([course], {});
    expect(stats.indexedLectures).toBe(0);
    expect(stats.totalLectures).toBe(0);
  });

  it('reports network failure and 401 distinctly from empty AI results', async () => {
    g.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes('fail-tr')) return new Response('bad gw', { status: 502 });
      if (s.includes('auth-sum')) return new Response('unauth', { status: 401 });
      return new Response(JSON.stringify({ status: 500, message: '暂无数据' }), { status: 200 });
    }) as unknown as typeof fetch;

    const failTr = await fetchTranscriptDataResult('fail-tr');
    expect(failTr.ok).toBe(false);
    expect(failTr.authRequired).toBeUndefined();

    const authSum = await fetchAiSummaryResult('auth-sum');
    expect(authSum.ok).toBe(false);
    expect(authSum.authRequired).toBe(true);

    const emptyTr = await fetchTranscriptDataResult('empty-ok');
    expect(emptyTr.ok).toBe(true);
    expect(emptyTr.data.paragraphs).toEqual([]);
  });
});

describe('P2-05 rapid term switching race guard', () => {
  it('ensures only the latest term request commits results even if older requests resolve later', async () => {
    const guard = new LatestRequestGuard();
    const committed: string[] = [];

    const runTerm = async (termId: string, delayMs: number) => {
      const token = guard.next();
      await new Promise((r) => setTimeout(r, delayMs));
      if (!guard.isLatest(token)) return;
      committed.push(termId);
    };

    const p1 = runTerm('term-slow-A', 30);
    const p2 = runTerm('term-mid-B', 15);
    const p3 = runTerm('term-fast-C', 1);
    await Promise.all([p1, p2, p3]);
    expect(committed).toEqual(['term-fast-C']);
  });
});

describe('P2-07 Windows frameless titlebar fullscreen guard', () => {
  it('blocks double-click maximize and drag gestures while fullscreen', () => {
    expect(shouldHandleWinTitlebarGesture(true)).toBe(false);
    expect(shouldHandleWinTitlebarGesture(false)).toBe(true);
  });
});

describe('P3-01 Markdown export formatting & cancellation handling', () => {
  it('builds chronologically sorted Markdown with relative images/ paths and handles Chinese filenames', () => {
    const notes: LectureNote[] = [
      { id: 'n2', courId: 'c1', timeSec: 185, text: '重点推导', imageName: 'c1_n2.png', slideTitle: '第2节', createdAt: 2 },
      { id: 'n1', courId: 'c1', timeSec: 45, text: '定义回顾', createdAt: 1 },
    ];
    const md = buildMarkdownExport('深度学习：理论与实践', '笔记汇总', '李教授', notes);
    expect(md.indexOf('00:45')).toBeLessThan(md.indexOf('03:05'));
    expect(md).toContain('![课堂截图 03:05](images/c1_n2.png)');
    expect(safeFilename('深度学习:理论/实践?')).toBe('深度学习_理论_实践');
  });

  it('distinguishes cancelled vs failed export in native host without triggering browser download', async () => {
    g.window = { webkit: { messageHandlers: { native: { postMessage: () => {} } } } };

    g.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ saved: false, cancelled: true }), { status: 200 })
    ) as unknown as typeof fetch;
    const cancelRes = await exportMarkdownFile('笔记.md', '# hi', ['a.png']);
    expect(cancelRes).toEqual({ saved: false, cancelled: true, error: undefined, imagesCopied: undefined });

    g.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ saved: false, cancelled: false, error: '写入失败' }), { status: 500 })
    ) as unknown as typeof fetch;
    const errRes = await exportMarkdownFile('笔记.md', '# hi', ['a.png']);
    expect(errRes).toEqual({ saved: false, cancelled: false, error: '写入失败', imagesCopied: undefined });
  });
});
