import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMockDom, type MockDomEnv, type MockElement, type MockVideoElement } from './helpers/mockDom.ts';
import * as api from '../services/api.ts';
import { FeitianApp } from '../main.ts';
import { highlightKnowledgeText } from '../services/knowledgeSearch.ts';
import {
  clearSessionCache,
  fetchAiSummaryResult,
  fetchTranscriptDataResult,
  getAllTermsCourseList,
  getCurrentUser,
  retryOfflineDownload,
  setNativeAccount,
} from '../services/api.ts';
import { PlayerController } from '../components/PlayerView.ts';
import { renderHomeView, updateHomeMain, type HomeViewProps } from '../components/HomeView.ts';
import { renderSettingsView, updateSettingsIndexingUI, updateSettingsUpdateUI } from '../components/SettingsView.ts';
import { renderRail } from '../components/Rail.ts';
import { renderLoginGate } from '../components/LoginGate.ts';
import { buildClientDiagnosticsPayload, redactDiagnosticText } from '../services/diagnostics.ts';
import { APP_VERSION } from '../version.ts';
import { DEFAULT_PREFS } from '../services/api.ts';
import type { CourseItem, LectureItem, LectureNote, TermInfo, VodDetail, WatchProgressEntry } from '../types/api.ts';

function makeCourse(): CourseItem {
  return {
    teclId: 'course-1',
    latestCourId: 'lec-A',
    subjName: '信号与系统',
    teacNames: '张老师',
    clroName: 'D1203',
    acteId: 'term-1',
    courTimes: 3,
    courPlayCount: 0,
    hasAiTranscript: true,
    hasPptSlice: true,
    coverSeed: 1,
    updateTime: '',
    watchedLectures: 0,
    lastProgressSec: 0,
    lastDurationSec: 500,
    lastLectureTitle: '第1节 A',
    lastCourId: 'lec-A',
  };
}

function makeLectures(): LectureItem[] {
  return [
    { courId: 'lec-A', teclId: 'course-1', title: '第1节 A', letiNumber: 1, courBeginTime: '2026-12-01 08:00:00', courEndTime: '2026-12-01 09:00:00', clroName: 'D1203', durationSec: 500, hasAi: true, hasPpt: true },
    { courId: 'lec-B', teclId: 'course-1', title: '第2节 B', letiNumber: 2, courBeginTime: '2026-12-03 08:00:00', courEndTime: '2026-12-03 09:00:00', clroName: 'D1203', durationSec: 500, hasAi: true, hasPpt: true },
    { courId: 'lec-C', teclId: 'course-1', title: '第3节 C', letiNumber: 3, courBeginTime: '2026-12-05 08:00:00', courEndTime: '2026-12-05 09:00:00', clroName: 'D1203', durationSec: 500, hasAi: true, hasPpt: true },
  ];
}

function makeDetail(courId: string, dual = true): VodDetail {
  const streams: VodDetail['streams'] = [
    {
      role: 'ppt',
      label: 'PPT',
      viewNum: 5,
      vodId: `${courId}-ppt`,
      rawUrl: `https://vodserver.nuaa.edu.cn/${courId}_ppt.mp4`,
      playUrl: `/media?url=${encodeURIComponent(`https://vodserver.nuaa.edu.cn/${courId}_ppt.mp4`)}`,
      durationSec: 500,
      isHls: false,
      hasAudio: true,
    },
  ];
  if (dual) {
    streams.push({
      role: 'teacher',
      label: '教师/黑板',
      viewNum: 2,
      vodId: `${courId}-teacher`,
      rawUrl: `https://vodserver.nuaa.edu.cn/${courId}_teacher.mp4`,
      playUrl: `/media?url=${encodeURIComponent(`https://vodserver.nuaa.edu.cn/${courId}_teacher.mp4`)}`,
      durationSec: 500,
      isHls: false,
      hasAudio: true,
    });
  }
  return {
    courId,
    subjName: '信号与系统',
    title: `讲次 ${courId}`,
    teacherName: '张老师',
    clroName: 'D1203',
    beginTime: '2026-12-01 08:00:00',
    endTime: '2026-12-01 09:00:00',
    durationSec: 500,
    lastPlayTime: 0,
    streams,
    hasAiTranscript: true,
  };
}

function mountPlayer(container: MockElement, overrides: Partial<ConstructorParameters<typeof PlayerController>[0]> = {}) {
  return new PlayerController({
    container: container as unknown as HTMLElement,
    course: makeCourse(),
    lectures: makeLectures(),
    detail: makeDetail('lec-A', true),
    transcript: [],
    subtitleCues: [],
    heatmap: [],
    notes: [],
    summary: [],
    courseware: [],
    isLectureBookmarked: false,
    lectureRemark: '',
    isDemo: false,
    resolvedTheme: 'light',
    initialLayout: 'split',
    initialVideoFit: 'contain',
    initialEnhanceLevel: 'off',
    initialAudioEnhance: false,
    initialSpeed: 1,
    initialSubtitles: false,
    initialSidebarOpen: true,
    progressMap: {},
    onBack: () => {},
    onSwitchLecture: () => {},
    onEnsureCourseKnowledgeIndex: async () => {},
    onToggleBookmarkLecture: () => {},
    onSaveProgress: () => {},
    onLayoutChange: () => {},
    onVideoFitChange: () => {},
    onEnhanceChange: () => {},
    onAudioEnhanceChange: () => {},
    onSpeedChange: () => {},
    onSubtitleToggle: () => {},
    onSidebarToggle: () => {},
    onCreateNote: async () => { throw new Error('unused'); },
    onUpdateNote: async () => {},
    onDeleteNote: async () => {},
    onExportPdf: async () => {},
    onExportMarkdown: async () => {},
    onExportSubtitles: async () => {},
    onDownloadPdf: async () => {},
    onBatchOfflineDownload: async () => {},
    onBatchExportSubtitles: async () => {},
    onToast: () => {},
    onToggleFullscreen: () => {},
    ...overrides,
  });
}

let env: MockDomEnv | null = null;
const origFetch = globalThis.fetch;

afterEach(() => {
  env?.cleanup();
  env = null;
  globalThis.fetch = origFetch;
  clearSessionCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Issue 1: API session cache race & account binding errors', () => {
  it('ignores late transcript response from previous session after clearSessionCache()', async () => {
    let resolveOld!: (res: Response) => void;
    let callCount = 0;
    globalThis.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return await new Promise<Response>((r) => { resolveOld = r; });
      }
      return new Response(
        JSON.stringify({ data: { afterAssemblyList: [{ bg: 0, ed: 1000, res: 'ACCOUNT_B_TRANSCRIPT' }] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const pA = fetchTranscriptDataResult('same-cour');
    await Promise.resolve();
    // Simulate logout -> switch to Account B
    clearSessionCache();
    // Now A's slow request finally arrives
    resolveOld(
      new Response(
        JSON.stringify({ data: { afterAssemblyList: [{ bg: 0, ed: 1000, res: 'ACCOUNT_A_LEAKED' }] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    await pA;

    const resB = await fetchTranscriptDataResult('same-cour');
    expect(resB.ok).toBe(true);
    expect(resB.data.paragraphs[0]?.text).toBe('ACCOUNT_B_TRANSCRIPT');
  });

  it('throws on setNativeAccount failure in native host instead of silently returning null', async () => {
    env = installMockDom({ nativeHost: true });
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'bind failed' }), { status: 500 })
    ) as unknown as typeof fetch;

    await expect(
      setNativeAccount({ userId: 'userB', userName: 'Bob', persistLastActive: true, clearLastActive: false })
    ).rejects.toThrow();
  });

  it('treats HTTP 403 and corrupt JSON from getCurrentUser distinctly from network offline', async () => {
    globalThis.fetch = vi.fn(async () => new Response('forbidden', { status: 403 })) as unknown as typeof fetch;
    await expect(getCurrentUser()).rejects.toThrow();
    await expect(getCurrentUser()).rejects.not.toMatchObject({ name: 'NetworkUnavailableError' });

    globalThis.fetch = vi.fn(async () => new Response('{broken json', { status: 200 })) as unknown as typeof fetch;
    await expect(getCurrentUser()).rejects.toThrow();
    await expect(getCurrentUser()).rejects.not.toMatchObject({ name: 'NetworkUnavailableError' });
  });
});

describe('Issue 7: Business 401 and multi-term 401 propagation', () => {
  it('treats HTTP 200 with business status=401 as authRequired instead of empty data', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 401, message: '未登录' }), { status: 200 })
    ) as unknown as typeof fetch;

    const tr = await fetchTranscriptDataResult('biz-401-tr');
    expect(tr.ok).toBe(false);
    expect(tr.authRequired).toBe(true);

    const sum = await fetchAiSummaryResult('biz-401-sum');
    expect(sum.ok).toBe(false);
    expect(sum.authRequired).toBe(true);
  });

  it('propagates AuthRequiredError when one term in getAllTermsCourseList returns 401', async () => {
    const terms: TermInfo[] = [
      { id: 't1', acyeCode: '2026', acteTerm: 1, currentTerm: true, label: '2026秋' },
      { id: 't2', acyeCode: '2026', acteTerm: 2, currentTerm: false, label: '2026春' },
    ];
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes('vodNmediaConfigInfo')) return new Response(JSON.stringify({ data: {} }), { status: 200 });
      if (s.includes('acteId=t2')) return new Response(JSON.stringify({ authRequired: true }), { status: 401 });
      return new Response(JSON.stringify({ data: { records: [] } }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(getAllTermsCourseList(terms, {})).rejects.toMatchObject({ name: 'AuthRequiredError' });
  });
});

describe('Issue 4: Media open failure never marks lecture watched or completed', () => {
  it('does not save completed=true or initial 480s seek when both videos fail to open', async () => {
    vi.useFakeTimers();
    let failPlayback = false;
    env = installMockDom({
      nativeHost: true,
      onVideoCreated(video) {
        if (!failPlayback) return;
        video.onPlayImpl = async () => {
          await Promise.resolve();
          video.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
          video.dispatchEvent({ type: 'error' });
          throw Object.assign(new Error('No supported source'), { name: 'NotSupportedError' });
        };
      },
    });
    const savedProgress: WatchProgressEntry[] = [];
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);

    const progressMap: Record<string, WatchProgressEntry> = {
      'lec-B': {
        courId: 'lec-B',
        teclId: 'course-1',
        courseName: '信号与系统',
        lectureTitle: '第2节 B',
        teacherName: '张老师',
        positionSec: 480,
        durationSec: 500,
        completed: false,
        updatedAt: 1000,
      },
    };

    const onSwitchLecture = vi.fn();
    const player = mountPlayer(container, {
      progressMap,
      onSwitchLecture,
      onSaveProgress: (entry) => savedProgress.push(entry),
    });

    // Simulate switching to lecture B where BOTH video elements fail to open (480/500s saved!)
    failPlayback = true;
    player.beginLectureTransition(makeLectures()[1]);
    player.applySwitchedLecture({
      detail: makeDetail('lec-B', true),
      notes: [],
      isBookmarked: false,
      lectureRemark: '',
    });

    await env.flushAsync(15);
    const newVideos = env.videos.slice(-2);
    expect(newVideos.every(v => v.playCalls > 0 && v.error?.code === 4)).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(player.isPlaying()).toBe(false);
    expect(container.querySelector('#pStageError')!.classList.contains('hidden')).toBe(false);
    container.querySelector('#pRetryLecture')!.click();
    expect(onSwitchLecture).toHaveBeenCalledWith(expect.objectContaining({ courId: 'lec-B' }));
    container.querySelector('[data-lec-id="lec-B"]')!.click();
    expect(onSwitchLecture).toHaveBeenCalledTimes(2);
    player.pauseForBackground();
    player.destroy();

    const badB = savedProgress.filter((p) => p.courId === 'lec-B');
    expect(badB).toEqual([]);
  });
});

describe('Issue 8: Paused audio source switch keeps both streams aligned', () => {
  it('aligns BOTH PPT and teacher video to 340s when switching audio source while paused', async () => {
    vi.useFakeTimers();
    env = installMockDom({ nativeHost: true });
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);

    const player = mountPlayer(container, { initialLayout: 'single', initialSidebarOpen: false });

    await env.flushAsync(10);
    const pptVideo = env.videos.find((v) => v.src.includes('_ppt'))!;
    const teacherVideo = env.videos.find((v) => v.src.includes('_teacher'))!;
    expect(pptVideo).toBeTruthy();
    expect(teacherVideo).toBeTruthy();

    // Pause, switch audio to PPT, seek to 340s while teacher stays behind at 65s
    player.pauseForBackground();
    const pptAudioBtn = container.querySelector<MockElement>('[data-audio-role="ppt"]')!;
    pptAudioBtn.click();
    teacherVideo.currentTime = 65;
    pptVideo.currentTime = 65;
    player.seekExternal(340);
    // Simulate teacher lagging at 65s in single-screen PPT mode
    teacherVideo.currentTime = 65;

    // Now switch audio source back to teacher while PAUSED
    const teacherAudioBtn = container.querySelector<MockElement>('[data-audio-role="teacher"]')!;
    teacherAudioBtn.click();

    expect(pptVideo.currentTime).toBe(340);
    expect(teacherVideo.currentTime).toBe(340);
    expect(pptVideo.paused).toBe(true);
    expect(teacherVideo.paused).toBe(true);
    player.destroy();
  });
});

describe('Issue 3: Screenshot retry stays bound to original lecture', () => {
  it('retries failed screenshot of lecture C against C even after switching to lecture A', async () => {
    vi.useFakeTimers();
    env = installMockDom({ nativeHost: true });
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);
    const createdCalls: Array<{ courId: string; timeSec: number }> = [];
    let retryAction: (() => void) | null = null;
    let shouldFail = true;

    const player = mountPlayer(container, {
      detail: makeDetail('lec-C', false),
      initialLayout: 'single',
      initialSeekSec: 125,
      onCreateNote: async (payload) => {
        const { courId } = payload;
        createdCalls.push({ courId, timeSec: payload.timeSec });
        if (shouldFail) {
          throw new Error('disk full');
        }
        return {
          id: 'note-c-1',
          courId,
          timeSec: payload.timeSec,
          text: payload.text,
          createdAt: Date.now(),
        } as LectureNote;
      },
      onToastAction: (_msg, _tone, action) => {
        retryAction = action?.onClick ?? null;
      },
    });

    await env.flushAsync(5);
    const vC = env.videos[env.videos.length - 1] as MockVideoElement;
    vC.currentTime = 125;
    vC.dispatchEvent({ type: 'timeupdate' });

    // Trigger screenshot on C (fails!)
    const snapBtn = container.querySelector<MockElement>('#pCaptureBtn')!;
    snapBtn.click();
    await env.flushAsync(10);
    expect(retryAction).toBeTruthy();

    // Switch to lecture A
    player.beginLectureTransition(makeLectures()[0]);
    player.applySwitchedLecture({
      detail: makeDetail('lec-A', false),
      notes: [],
      isBookmarked: false,
      lectureRemark: '',
    });
    await env.flushAsync(5);

    // Retry should go to lec-C (NOT lec-A!) and NOT pollute lec-A's notes!
    shouldFail = false;
    retryAction!();
    await env.flushAsync(10);

    expect(createdCalls).toHaveLength(2);
    expect(container.querySelector('#pNotesBadge')!.textContent).toBe('0');
    expect(createdCalls[createdCalls.length - 1]).toEqual({ courId: 'lec-C', timeSec: 125 });
    player.destroy();
  });
});

describe('Media readiness and lecture identity', () => {
  it('does not write a requested seek when playback rejects without a media error event', async () => {
    vi.useFakeTimers();
    env = installMockDom({
      onVideoCreated(video) {
        video.onPlayImpl = async () => { throw new DOMException('Unsupported', 'NotSupportedError'); };
      },
    });
    const onSaveProgress = vi.fn();
    const container = env.document.body;
    const player = mountPlayer(container, { initialSeekSec: 480, onSaveProgress });
    await env.flushAsync();
    vi.advanceTimersByTime(8_000);
    expect(player.isPlaying()).toBe(false);
    expect(container.querySelector('#pRetryLecture')).toBeTruthy();
    player.destroy();
    expect(onSaveProgress).not.toHaveBeenCalled();
  });

  it('allows manual playback after an autoplay denial and saves only after playing', async () => {
    vi.useFakeTimers();
    env = installMockDom({
      onVideoCreated(video) {
        video.onPlayImpl = async () => { throw new DOMException('User gesture required', 'NotAllowedError'); };
      },
    });
    const onSaveProgress = vi.fn();
    const player = mountPlayer(env.document.body, {
      detail: makeDetail('lec-A', false), initialSeekSec: 90, onSaveProgress,
    });
    await env.flushAsync();
    vi.advanceTimersByTime(8_000);
    expect(player.isPlaying()).toBe(false);
    expect(onSaveProgress).not.toHaveBeenCalled();
    const video = env.videos[0];
    video.onPlayImpl = null;
    env.document.body.querySelector('#pPlayBtn')!.click();
    video.currentTime = 93;
    video.dispatchEvent({ type: 'timeupdate' });
    vi.advanceTimersByTime(8_000);
    expect(player.isPlaying()).toBe(true);
    expect(onSaveProgress).toHaveBeenCalledWith(expect.objectContaining({ courId: 'lec-A', positionSec: 93 }));
    player.destroy();
  });

  it('requires the current master to start before saving and ignores stale events after switching', async () => {
    vi.useFakeTimers();
    env = installMockDom({
      onVideoCreated(video) {
        video.onPlayImpl = () => new Promise(() => {});
      },
    });
    const onSaveProgress = vi.fn();
    const player = mountPlayer(env.document.body, { initialSeekSec: 480, onSaveProgress });
    const [ppt, teacher] = env.videos;
    ppt.dispatchEvent({ type: 'playing' });
    teacher.dispatchEvent({ type: 'loadedmetadata' });
    teacher.dispatchEvent({ type: 'timeupdate' });
    vi.advanceTimersByTime(8_000);
    expect(onSaveProgress).not.toHaveBeenCalled();
    teacher.dispatchEvent({ type: 'playing' });
    teacher.currentTime = 481;
    teacher.dispatchEvent({ type: 'timeupdate' });
    player.beginLectureTransition(makeLectures()[1]);
    player.beginLectureTransition(makeLectures()[2]);
    player.applySwitchedLecture({ detail: makeDetail('lec-C'), notes: [], isBookmarked: false, lectureRemark: '' });
    teacher.dispatchEvent({ type: 'ended' });
    teacher.dispatchEvent({ type: 'error' });
    await env.flushAsync();
    expect(player.getLoadedCourId()).toBe('lec-C');
    player.destroy();
    expect(onSaveProgress).toHaveBeenCalledTimes(1);
    expect(onSaveProgress).toHaveBeenCalledWith(expect.objectContaining({ courId: 'lec-A', positionSec: 481 }));
  });
});

describe('Note writes across lecture changes', () => {
  it('ignores delayed screenshot success after leaving and reopening the same lecture', async () => {
    vi.useFakeTimers();
    env = installMockDom();
    const container = env.document.body;
    let finish!: (note: LectureNote) => void;
    const player = mountPlayer(container, {
      onCreateNote: () => new Promise(resolve => { finish = resolve; }),
    });
    container.querySelector('#pCaptureBtn')!.click();
    for (const index of [1, 0]) {
      const lecture = makeLectures()[index];
      player.beginLectureTransition(lecture);
      player.applySwitchedLecture({
        detail: makeDetail(lecture.courId), notes: [], isBookmarked: false, lectureRemark: '',
      });
    }
    const note: LectureNote = { id: 'saved', courId: 'lec-A', text: 'restored', timeSec: 10, createdAt: 1 };
    player.setNotes([note]);
    finish(note);
    await env.flushAsync();
    expect(container.querySelector('#pNotesBadge')!.textContent).toBe('1');
    expect(container.querySelector('[data-lec-id="lec-A"]')).toBeTruthy();
    player.destroy();
  });

  it.each(['create', 'edit', 'delete'])('keeps %s retries on the original lecture, with no changes to the new list', async (operation) => {
    vi.useFakeTimers();
    env = installMockDom();
    const container = env.document.body;
    const note: LectureNote = { id: 'same-id', courId: 'lec-A', text: 'original', timeSec: 15, createdAt: 1 };
    const writes: unknown[][] = [];
    const retries: Array<() => void> = [];
    function record(...args: unknown[]) {
      writes.push(args);
      if (writes.length === 1) throw new Error('disk full');
    }
    const player = mountPlayer(container, {
      notes: [note],
      initialSeekSec: 125,
      onCreateNote: async (payload) => {
        record(payload.courId, payload.text, payload.timeSec);
        return { ...note, ...payload, id: 'new' };
      },
      onUpdateNote: async (id, text, courId) => record(courId, id, text),
      onDeleteNote: async (id, courId) => record(courId, id),
      onToastAction: (_msg, _tone, action) => { if (action) retries.push(action.onClick); },
    });
    container.querySelector('[data-side="notes"]')!.click();
    if (operation === 'create') {
      container.querySelector('#pQuickNoteInput')!.value = 'A text';
      container.querySelector('#pQuickNoteSend')!.click();
    } else if (operation === 'edit') {
      const editor = container.querySelector('[data-note-edit]')!;
      editor.value = 'edited A';
      editor.dispatchEvent({ type: 'input' });
    } else {
      container.querySelector('[data-note-del]')!.click();
    }
    await env.flushAsync();
    player.beginLectureTransition(makeLectures()[1]);
    player.applySwitchedLecture({
      detail: makeDetail('lec-B'), notes: [{ ...note, courId: 'lec-B', text: 'unchanged B' }],
      isBookmarked: false, lectureRemark: '',
    });
    await env.flushAsync();
    expect(retries).toHaveLength(1);
    retries[0]();
    await env.flushAsync();
    vi.advanceTimersByTime(1000);
    const expected = operation === 'create' ? ['lec-A', 'A text', 125]
      : operation === 'edit' ? ['lec-A', note.id, 'edited A'] : ['lec-A', note.id];
    expect(writes).toEqual([expected, expected]);
    container.querySelector('[data-side="notes"]')!.click();
    expect(container.querySelector('#pNotesBadge')!.textContent).toBe('1');
    expect(container.querySelector('[data-note-edit]')!.value).toBe('unchanged B');
    player.destroy();
  });
});

describe('Global notes debounce isolation across lectures', () => {
  it('flushes both edits when two lectures share the same note id within 450ms', async () => {
    vi.useFakeTimers();
    env = installMockDom({ nativeHost: true });
    const container = env.document.createElement('div');
    container.innerHTML = '<div id="homeMain"></div>';
    env.document.body.appendChild(container);
    const updated: Array<[string, string, string]> = [];
    const noteA: LectureNote = {
      id: 'same-id',
      courId: 'lec-1',
      courseName: '高等数学',
      slideTitle: '第1节',
      timeSec: 10,
      text: 'old A',
      createdAt: 1000,
    };
    const noteB: LectureNote = {
      id: 'same-id',
      courId: 'lec-2',
      courseName: '高等数学',
      slideTitle: '第2节',
      timeSec: 20,
      text: 'old B',
      createdAt: 2000,
    };
    const props: HomeViewProps = {
      nav: 'notes',
      terms: [],
      selectedTermId: 'ALL',
      courses: [],
      history: [],
      favorites: new Set(),
      favoriteLectures: [],
      favGroupMode: 'course',
      favCourseFilter: 'ALL',
      allNotes: [noteA, noteB],
      notesGroupMode: 'course',
      notesCourseFilter: 'ALL',
      courseRemarks: {},
      offlineRecords: [],
      searchQuery: '',
      knowledgeIndex: {},
      indexingState: { running: false, done: 0, total: 0 },
      resolvedTheme: 'light',
      isDemo: false,
      loading: false,
      onSelectTerm: () => {},
      onSearchChange: () => {},
      onToggleFavorite: () => {},
      onEditCourseRemark: () => {},
      onOpenCourse: () => {},
      onOpenFavoriteLecture: () => {},
      onEditFavoriteLectureRemark: () => {},
      onRemoveFavoriteLecture: () => {},
      onFavGroupModeChange: () => {},
      onFavCourseFilterChange: () => {},
      onOpenHistoryEntry: () => {},
      onDeleteHistoryEntry: () => {},
      onOpenOffline: () => {},
      onOpenOfflineFolder: () => {},
      onPauseOffline: () => {},
      onResumeOffline: () => {},
      onRetryOffline: () => {},
      onDeleteOffline: () => {},
      onNotesGroupModeChange: () => {},
      onNotesCourseFilterChange: () => {},
      onUpdateGlobalNote: (courId, noteId, text) => { updated.push([courId, noteId, text]); },
      onDeleteGlobalNote: () => {},
      onJumpToNote: () => {},
      onExportCourseNotesPdf: () => {},
      onExportCourseNotesMarkdown: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onJumpToKnowledgeHit: () => {},
      onOpenLogin: () => {},
    };
    updateHomeMain(container as unknown as HTMLElement, props, false);
    const editors = container.querySelectorAll<MockElement>('[data-global-note-edit]');
    expect(editors).toHaveLength(2);
    editors[0].value = 'new A';
    editors[0].dispatchEvent({ type: 'input' });
    editors[1].value = 'new B';
    editors[1].dispatchEvent({ type: 'input' });
    vi.advanceTimersByTime(500);
    expect(updated).toEqual([
      [editors[0].dataset.courId || '', 'same-id', 'new A'],
      [editors[1].dataset.courId || '', 'same-id', 'new B'],
    ]);
  });
});

describe('Settings indexing update arrow animation', () => {
  it('toggles ft-spin on #setBuildIdxIcon in place without replacing the node', () => {
    env = installMockDom({ nativeHost: true });
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);
    const stats = {
      indexedCourses: 1,
      totalCourses: 2,
      indexedLectures: 10,
      totalLectures: 20,
      emptyLectures: 0,
      partialLectures: 0,
      failedLectures: 0,
    };
    renderSettingsView(container as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS },
      resolvedTheme: 'light',
      user: { id: 'u1', userName: '测试', orgaName: '南航' },
      isDemo: false,
      indexStats: stats,
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    });

    const iconNode = container.querySelector<MockElement>('#setBuildIdxIcon')!;
    const labelNode = container.querySelector<MockElement>('#setBuildIdxLabel')!;
    expect(iconNode.classList.contains('ft-spin')).toBe(false);
    expect(labelNode.textContent).toBe('更新全部课程索引');

    updateSettingsIndexingUI(container as unknown as HTMLElement, stats, {
      running: true,
      done: 5,
      total: 20,
      currentCourseName: '复变函数 I',
    });
    expect(container.querySelector('#setBuildIdxIcon')).toBe(iconNode);
    expect(iconNode.classList.contains('ft-spin')).toBe(true);
    expect(labelNode.textContent).toBe('正在更新索引…');

    updateSettingsIndexingUI(container as unknown as HTMLElement, stats, {
      running: false,
      done: 0,
      total: 0,
    });
    expect(container.querySelector('#setBuildIdxIcon')).toBe(iconNode);
    expect(iconNode.classList.contains('ft-spin')).toBe(false);
    expect(labelNode.textContent).toBe('更新全部课程索引');
    expect(container.innerHTML).toContain('1.3dev');
    expect(container.innerHTML).not.toContain('v1.0');
  });

  it('uses valid Tailwind z-index layers so loading covers PiP and control popovers sit above subtitles', () => {
    env = installMockDom({ nativeHost: false });
    const container = env.document.createElement('div');
    env.document.body.appendChild(container);
    const player = mountPlayer(container, { isDemo: true });
    try {
      const loading = container.querySelector<MockElement>('#pStageLoading')!;
      const subOverlay = container.querySelector<MockElement>('#pSubOverlay')!;
      const controls = container.querySelector<MockElement>('#pControlsOverlay')!;
      expect(loading.classList.contains('z-[28]')).toBe(true);
      expect(loading.classList.contains('z-15')).toBe(false);
      expect(subOverlay.classList.contains('z-[22]')).toBe(true);
      expect(controls.classList.contains('z-[35]')).toBe(true);
      expect(controls.classList.contains('z-25')).toBe(false);
    } finally {
      player.destroy();
    }
  });

  it('escapes userName and offlineAccountName in Rail and LoginGate to prevent HTML injection', () => {
    env = installMockDom({ nativeHost: false });
    const railEl = env.document.createElement('div');
    env.document.body.appendChild(railEl);
    const evilName = '"><img src=x onerror=alert(1)>';
    renderRail(railEl as unknown as HTMLElement, {
      activeNav: 'courses',
      themeMode: 'light',
      resolvedTheme: 'light',
      user: { id: 'u1', userName: evilName, orgaName: '南航' },
      isDemo: false,
      onSelectNav: () => {},
      onSetTheme: () => {},
      onOpenSettings: () => {},
      onOpenAccount: () => {},
    });
    const acctBtn = railEl.querySelector<MockElement>('#railAccountBtn')!;
    expect(acctBtn.textContent).toBe('"');
    expect(railEl.innerHTML).not.toContain('<img src=x');
    expect(acctBtn.getAttribute('title')).toContain(evilName);

    const loginEl = env.document.createElement('div');
    env.document.body.appendChild(loginEl);
    renderLoginGate(
      loginEl as unknown as HTMLElement,
      'light',
      'light',
      { onOpenLogin: () => {}, onEnterDemo: () => {}, onEnterOffline: () => {}, onSetTheme: () => {} },
      { offlineCount: 2, offlineAccountName: '<img src=x onerror=alert(2)>' }
    );
    expect(loginEl.innerHTML).not.toContain('<img src=x');
    expect(loginEl.innerHTML).toContain('&lt;img src=x');
  });

  it('shows QQ group 1129661057 and author GitHub actions in SettingsView and LoginGate', () => {
    env = installMockDom({ nativeHost: true });
    const posted: Array<Record<string, unknown>> = [];
    (window as unknown as { webkit: { messageHandlers: { native: { postMessage: (p: Record<string, unknown>) => void } } } }).webkit = {
      messageHandlers: {
        native: {
          postMessage: (p) => posted.push(p),
        },
      },
    };

    const settingsEl = env.document.createElement('div');
    env.document.body.appendChild(settingsEl);
    const notices: string[] = [];
    renderSettingsView(settingsEl as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS },
      resolvedTheme: 'light',
      user: { id: 'u1', userName: '测试', orgaName: '南航' },
      isDemo: false,
      indexStats: {
        indexedCourses: 0, totalCourses: 0, indexedLectures: 0, totalLectures: 0,
        emptyLectures: 0, partialLectures: 0, failedLectures: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
      onNotify: (m) => notices.push(m),
    });
    expect(settingsEl.innerHTML).toContain('1129661057');
    expect(settingsEl.innerHTML).toContain('nielang5201314-ops/nuaa-butian-classroom');
    settingsEl.querySelector<MockElement>('#setCopyQqBtn')!.click();
    settingsEl.querySelector<MockElement>('#setOpenGithubBtn')!.click();
    expect(notices[0]).toContain('1129661057');

    const loginEl = env.document.createElement('div');
    env.document.body.appendChild(loginEl);
    renderLoginGate(
      loginEl as unknown as HTMLElement,
      'light',
      'light',
      { onOpenLogin: () => {}, onEnterDemo: () => {}, onSetTheme: () => {} }
    );
    expect(loginEl.innerHTML).toContain('1129661057');
    expect(loginEl.innerHTML).not.toContain('作者 GitHub');
    loginEl.querySelector<MockElement>('#loginCopyQqBtn')!.click();

    expect(posted).toEqual([
      { type: 'copyText', text: '1129661057' },
      { type: 'openExternal', url: 'https://github.com/nielang5201314-ops/nuaa-butian-classroom' },
      { type: 'copyText', text: '1129661057' },
    ]);
  });

  it('keeps offline and notes empty-state cards at identical height without py-20 mismatch', () => {
    env = installMockDom({ nativeHost: false });
    const container = env.document.createElement('div');
    container.innerHTML = '<div id="homeMain"></div>';
    env.document.body.appendChild(container);
    const baseProps: HomeViewProps = {
      nav: 'offline',
      terms: [{ id: 't1', acyeCode: '2026', acteTerm: 1, label: '2026秋', currentTerm: true }],
      selectedTermId: 't1',
      courses: [],
      history: [],
      favorites: new Set(),
      favoriteLectures: [],
      favGroupMode: 'course',
      favCourseFilter: 'ALL',
      allNotes: [],
      notesGroupMode: 'course',
      notesCourseFilter: 'ALL',
      courseRemarks: {},
      offlineRecords: [],
      searchQuery: '',
      knowledgeIndex: {},
      indexingState: { running: false, done: 0, total: 0 },
      resolvedTheme: 'light',
      isDemo: false,
      loading: false,
      onSelectTerm: () => {},
      onSearchChange: () => {},
      onToggleFavorite: () => {},
      onEditCourseRemark: () => {},
      onOpenCourse: () => {},
      onOpenFavoriteLecture: () => {},
      onEditFavoriteLectureRemark: () => {},
      onRemoveFavoriteLecture: () => {},
      onFavGroupModeChange: () => {},
      onFavCourseFilterChange: () => {},
      onOpenHistoryEntry: () => {},
      onDeleteHistoryEntry: () => {},
      onOpenOffline: () => {},
      onOpenOfflineFolder: () => {},
      onPauseOffline: () => {},
      onResumeOffline: () => {},
      onRetryOffline: () => {},
      onDeleteOffline: () => {},
      onNotesGroupModeChange: () => {},
      onNotesCourseFilterChange: () => {},
      onUpdateGlobalNote: () => {},
      onDeleteGlobalNote: () => {},
      onJumpToNote: () => {},
      onExportCourseNotesPdf: () => {},
      onExportCourseNotesMarkdown: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onJumpToKnowledgeHit: () => {},
      onOpenLogin: () => {},
    };

    updateHomeMain(container as unknown as HTMLElement, { ...baseProps, nav: 'offline' }, false);
    const homeMain = container.querySelector<MockElement>('#homeMain')!;
    const offlineCard = homeMain.children[0]!;
    expect(offlineCard.className).toContain('min-h-[264px]');
    expect(offlineCard.className).not.toContain('py-20');
    expect(offlineCard.className).not.toContain('space-y-3');

    updateHomeMain(container as unknown as HTMLElement, { ...baseProps, nav: 'notes' }, false);
    const notesCard = homeMain.children[0]!;
    expect(notesCard.className).toBe(offlineCard.className);
  });

  it('redacts sensitive tokens, headers, identity fields, and OS usernames in diagnostic logs', () => {
    const raw = [
      'Authorization: Bearer secret-bearer-123',
      'Cookie: JSESSIONID=abc987; CASTGC=xyz',
      'X-Feitian-Token: tok-999',
      'GET /local/offline-video/a.mp4?token=abc&account=202312345&session=sess-1',
      '{"userId":"202312345","userName":"张三","orgaName":"计算机学院","error":"disk full"}',
      'Error at /Users/alice/Library/Application Support/FeitianClassroom/logs/diagnostics.log',
      'Error at C:\\Users\\Bob\\AppData\\Roaming\\FeitianClassroom\\prefs.json',
      'ticket=ST-999-cas password=hunter2',
    ].join('\n');
    const redacted = redactDiagnosticText(raw, ['202312345']);
    expect(redacted).not.toContain('secret-bearer-123');
    expect(redacted).not.toContain('JSESSIONID=abc987');
    expect(redacted).not.toContain('tok-999');
    expect(redacted).not.toContain('token=abc');
    expect(redacted).not.toContain('sess-1');
    expect(redacted).not.toContain('202312345');
    expect(redacted).not.toContain('张三');
    expect(redacted).not.toContain('计算机学院');
    expect(redacted).not.toContain('/Users/alice/');
    expect(redacted).not.toContain('C:\\Users\\Bob\\');
    expect(redacted).not.toContain('ST-999-cas');
    expect(redacted).not.toContain('hunter2');
    expect(redacted).toContain('/Users/<user>/');
    expect(redacted).toContain('C:\\Users\\<user>\\');
    expect(redacted).toContain('"error":"disk full"');
  });

  it('renders custom cache dir controls and diagnostic log buttons in SettingsView', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const events: string[] = [];
    renderSettingsView(el as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS },
      resolvedTheme: 'light',
      user: { id: 'u1', userName: '测试', orgaName: '南航' },
      isDemo: false,
      indexStats: {
        indexedCourses: 0, totalCourses: 0, indexedLectures: 0, totalLectures: 0,
        emptyLectures: 0, partialLectures: 0, failedLectures: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 1,
      offlineBytes: 1024,
      notesCount: 2,
      offlineCacheDir: {
        customDir: '/Volumes/Data/Cache',
        effectiveDir: '/Volumes/Data/Cache/u1/videos',
        defaultDir: '/Users/x/Library/Application Support/FeitianClassroom/users/u1/offline/videos',
        isCustom: true,
      },
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onPickOfflineCacheDir: () => events.push('pick'),
      onResetOfflineCacheDir: () => events.push('reset'),
      onExportDiagnostics: () => events.push('export'),
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    });
    expect(el.innerHTML).toContain('/Volumes/Data/Cache/u1/videos');
    expect(el.innerHTML).toContain('自定义');
    el.querySelector<MockElement>('#setPickCacheDirBtn')!.click();
    el.querySelector<MockElement>('#setResetCacheDirBtn')!.click();
    el.querySelector<MockElement>('#setExportDiagBtn')!.click();
    expect(el.querySelector('#setClearDiagBtn')).toBeNull();
    expect(events).toEqual(['pick', 'reset', 'export']);
  });

  it('reports APP_VERSION instead of hardcoded 1.1 in client diagnostics summary', () => {
    const payload = buildClientDiagnosticsPayload({ theme: 'dark', screen: 'home' });
    expect(payload.clientSummary).toContain(`前端版本: ${APP_VERSION}`);
    expect(payload.clientSummary).not.toContain('前端版本: 1.1');
  });

  it('updates scrubber fill, thumb, delta tooltip, and seeks cleanly on timeline drag', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, {
      isDemo: true,
      initialSeekSec: 0,
      detail: { ...makeDetail('lec-drag', false), durationSec: 500 },
      transcript: [
        { bgMs: 240_000, edMs: 255_000, timeSec: 240, text: '傅里叶变换性质推导' },
      ],
    });
    try {
      const tl = el.querySelector<MockElement>('#pTimeline')!;
      const fill = el.querySelector<MockElement>('#pProgressFill')!;
      const thumb = el.querySelector<MockElement>('#pProgressThumb')!;
      const timeText = el.querySelector<MockElement>('#pTimeText')!;
      const tipDelta = el.querySelector<MockElement>('#pHoverTipDelta')!;
      const tipSub = el.querySelector<MockElement>('#pHoverTipSub')!;
      const heatRect = el.querySelector<MockElement>('#pHeatScrubRect')!;

      tl.dispatchEvent({ type: 'pointerdown', pointerType: 'mouse', button: 0, pointerId: 1, clientX: 200 } as unknown as { type: string });
      expect(tl.classList.contains('is-scrubbing')).toBe(true);
      expect(fill.style.width).toBe('25%');
      expect(tl.getAttribute('data-scrub-dir')).toBe('right');

      tl.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', pointerId: 1, clientX: 400 } as unknown as { type: string });
      expect(fill.style.width).toBe('50%');
      expect(thumb.style.left).toBe('50%');
      expect(tl.getAttribute('data-scrub-dir')).toBe('right');
      expect(timeText.textContent).toContain('04:10');
      expect(tipDelta.classList.contains('hidden')).toBe(false);
      expect(tipDelta.classList.contains('is-forward')).toBe(true);
      expect(tipDelta.textContent).toBe('+04:10');
      expect(tipSub.classList.contains('hidden')).toBe(false);
      expect(tipSub.textContent).toContain('傅里叶变换');
      expect(Number(heatRect.getAttribute('width'))).toBeGreaterThan(0);

      // Drag left back past origin: direction flips to rewind
      tl.dispatchEvent({ type: 'pointermove', pointerType: 'mouse', pointerId: 1, clientX: 160 } as unknown as { type: string });
      expect(tl.getAttribute('data-scrub-dir')).toBe('left');
      expect(thumb.getAttribute('data-scrub-dir')).toBe('left');

      tl.dispatchEvent({ type: 'pointerup', pointerType: 'mouse', pointerId: 1, clientX: 400 } as unknown as { type: string });
      expect(tl.classList.contains('is-scrubbing')).toBe(false);
      expect(tl.getAttribute('data-scrub-dir')).toBe('idle');
      expect(heatRect.getAttribute('width')).toBe('0');
      expect((player as unknown as { currentTime: number }).currentTime).toBeCloseTo(250, 1);
    } finally {
      player.destroy();
    }
  });

  it('focuses #homeSearchInput when clicking anywhere inside the search capsule', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    renderHomeView(el as unknown as HTMLElement, {
      nav: 'courses',
      terms: [{ id: 'ALL', acyeCode: '', acteTerm: 0, currentTerm: false, label: '全部学期' }],
      selectedTermId: 'ALL',
      courses: [],
      history: [],
      favorites: new Set(),
      favoriteLectures: [],
      favGroupMode: 'course',
      favCourseFilter: 'ALL',
      allNotes: [],
      notesGroupMode: 'course',
      notesCourseFilter: 'ALL',
      courseRemarks: {},
      offlineRecords: [],
      searchQuery: '',
      knowledgeIndex: {},
      indexingState: { running: false, done: 0, total: 0 },
      resolvedTheme: 'light',
      isDemo: false,
      loading: false,
      onSelectTerm: () => {},
      onSearchChange: () => {},
      onToggleFavorite: () => {},
      onEditCourseRemark: () => {},
      onOpenCourse: () => {},
      onOpenFavoriteLecture: () => {},
      onEditFavoriteLectureRemark: () => {},
      onRemoveFavoriteLecture: () => {},
      onFavGroupModeChange: () => {},
      onFavCourseFilterChange: () => {},
      onOpenHistoryEntry: () => {},
      onDeleteHistoryEntry: () => {},
      onOpenOffline: () => {},
      onOpenOfflineFolder: () => {},
      onPauseOffline: () => {},
      onResumeOffline: () => {},
      onRetryOffline: () => {},
      onDeleteOffline: () => {},
      onNotesGroupModeChange: () => {},
      onNotesCourseFilterChange: () => {},
      onUpdateGlobalNote: () => {},
      onDeleteGlobalNote: () => {},
      onJumpToNote: () => {},
      onExportCourseNotesPdf: () => {},
      onExportCourseNotesMarkdown: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onJumpToKnowledgeHit: () => {},
      onOpenLogin: () => {},
    });
    const wrap = el.querySelector<MockElement>('.ft-home-search')!;
    const input = el.querySelector<MockElement>('#homeSearchInput')!;
    const focusSpy = vi.spyOn(input, 'focus');
    wrap.click();
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });

  it('prevents default context menu on player stage but allows it on text inputs', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const shell = el.querySelector<MockElement>('.ft-player-shell')!;
      const stage = el.querySelector<MockElement>('#pStage')!;
      let preventedStage = false;
      shell.dispatchEvent({
        type: 'contextmenu',
        target: stage,
        preventDefault: () => { preventedStage = true; },
      });
      expect(preventedStage).toBe(true);

      const input = env.document.createElement('textarea');
      let preventedInput = false;
      shell.dispatchEvent({
        type: 'contextmenu',
        target: input,
        preventDefault: () => { preventedInput = true; },
      });
      expect(preventedInput).toBe(false);
    } finally {
      player.destroy();
    }
  });

  it('preserves .ft-settings-main scrollTop when renderSettingsView re-renders', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const props = {
      prefs: { ...DEFAULT_PREFS },
      resolvedTheme: 'light' as const,
      user: null,
      isDemo: false,
      indexStats: {
        indexedLectures: 0,
        totalLectures: 0,
        indexedCourses: 0,
        totalCourses: 0,
        failedLectures: 0,
        partialLectures: 0,
        emptyLectures: 0,
        totalChunks: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    };
    renderSettingsView(el as unknown as HTMLElement, props);
    const firstMain = el.querySelector<MockElement>('.ft-settings-main')!;
    firstMain.scrollTop = 280;

    renderSettingsView(el as unknown as HTMLElement, {
      ...props,
      prefs: { ...DEFAULT_PREFS, subtitleEnabled: false },
    });
    const nextMain = el.querySelector<MockElement>('.ft-settings-main')!;
    expect(nextMain.scrollTop).toBe(280);
  });

  it('preserves lecture list scroll position across lecture transitions, updates, and tab switches', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const lectures: LectureItem[] = Array.from({ length: 12 }, (_, idx) => ({
      courId: `lec-${idx}`,
      teclId: 'course-1',
      title: `第${idx + 1}节`,
      courBeginTime: `2026-03-${String(idx + 1).padStart(2, '0')} 08:00:00`,
      courEndTime: `2026-03-${String(idx + 1).padStart(2, '0')} 09:40:00`,
      clroName: 'D1203',
      durationSec: 6000,
      letiNumber: idx + 1,
      hasAi: true,
      hasPpt: true,
    }));
    const player = mountPlayer(el, {
      isDemo: true,
      detail: makeDetail('lec-0', false),
      lectures,
    });
    try {
      const listBefore = el.querySelector<MockElement>('[data-lectures-scroll]')!;
      expect(listBefore).toBeTruthy();
      listBefore.scrollTop = 340;
      listBefore.dispatchEvent({ type: 'scroll' });

      player.beginLectureTransition(lectures[5]);
      const listDuring = el.querySelector<MockElement>('[data-lectures-scroll]')!;
      expect(listDuring.scrollTop).toBe(340);

      player.setLectures(lectures);
      const listAfterUpdate = el.querySelector<MockElement>('[data-lectures-scroll]')!;
      expect(listAfterUpdate.scrollTop).toBe(340);

      // Switch away to notes and back to lectures
      const notesTab = el.querySelector<MockElement>('[data-side="notes"]')!;
      const lecTab = el.querySelector<MockElement>('[data-side="lectures"]')!;
      notesTab.dispatchEvent({ type: 'click' });
      lecTab.dispatchEvent({ type: 'click' });
      const listBack = el.querySelector<MockElement>('[data-lectures-scroll]')!;
      expect(listBack.scrollTop).toBe(340);
    } finally {
      player.destroy();
    }
  });

  it('removes the golden star from the cloud scrubber thumb', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const thumb = el.querySelector<MockElement>('#pProgressThumb')!;
      expect(thumb.innerHTML).not.toContain('#F59E0B');
    } finally {
      player.destroy();
    }
  });

  it('shows 断点续传 and partial progress bar for failed offline downloads with cached bytes', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    renderHomeView(el as unknown as HTMLElement, {
      nav: 'offline',
      terms: [],
      selectedTermId: 'ALL',
      courses: [],
      history: [],
      favorites: new Set(),
      favoriteLectures: [],
      favGroupMode: 'course',
      favCourseFilter: 'ALL',
      allNotes: [],
      notesGroupMode: 'course',
      notesCourseFilter: 'ALL',
      courseRemarks: {},
      offlineRecords: [
        {
          courId: 'partial-err',
          teclId: 't1',
          courseName: '深度学习与计算物理',
          lectureTitle: '第3节',
          teacherName: '李野',
          fileName: 'partial.mp4',
          localUrl: '/local/offline-video/partial.mp4',
          progress: 0.42,
          status: 'error',
          totalBytes: 100 * 1024 * 1024,
          receivedBytes: 42 * 1024 * 1024,
          error: '登录已失效或无权限访问，请重新登录后重试',
          createdAt: Date.now(),
        },
        {
          courId: 'empty-err',
          teclId: 't2',
          courseName: '信号与系统',
          lectureTitle: '第1节',
          teacherName: '张老师',
          fileName: 'empty.mp4',
          localUrl: '/local/offline-video/empty.mp4',
          progress: 0,
          status: 'error',
          totalBytes: 0,
          receivedBytes: 0,
          error: '网络断开',
          createdAt: Date.now() - 1000,
        },
      ],
      searchQuery: '',
      knowledgeIndex: {},
      indexingState: { running: false, done: 0, total: 0 },
      resolvedTheme: 'light',
      isDemo: false,
      loading: false,
      onSelectTerm: () => {},
      onSearchChange: () => {},
      onToggleFavorite: () => {},
      onEditCourseRemark: () => {},
      onOpenCourse: () => {},
      onOpenFavoriteLecture: () => {},
      onEditFavoriteLectureRemark: () => {},
      onRemoveFavoriteLecture: () => {},
      onFavGroupModeChange: () => {},
      onFavCourseFilterChange: () => {},
      onOpenHistoryEntry: () => {},
      onDeleteHistoryEntry: () => {},
      onOpenOffline: () => {},
      onOpenOfflineFolder: () => {},
      onPauseOffline: () => {},
      onResumeOffline: () => {},
      onRetryOffline: () => {},
      onDeleteOffline: () => {},
      onNotesGroupModeChange: () => {},
      onNotesCourseFilterChange: () => {},
      onOpenNoteInPlayer: () => {},
      onUpdateNoteText: () => {},
      onDeleteNote: () => {},
      onExportNotes: () => {},
      onRefresh: () => {},
      onOpenKnowledgeSearch: () => {},
      onOpenLogin: () => {},
    } as unknown as HomeViewProps);

    const mainEl = el.querySelector<MockElement>('#homeMain')!;
    expect(mainEl.innerHTML).toMatch(/data-offline-retry="partial-err"[\s\S]*?<span>断点续传<\/span>/);
    expect(mainEl.innerHTML).toMatch(/data-offline-retry="empty-err"[\s\S]*?<span>重试<\/span>/);
    expect(mainEl.innerHTML).toContain('支持断点续传');
    expect(mainEl.innerHTML).toContain('bg-amber-400/80');
  });

  it('forwards refreshed stream URLs on retryOfflineDownload', async () => {
    env = installMockDom({ nativeHost: true });
    let capturedBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/local/offline/retry')) {
        capturedBody = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({ record: { courId: 'c1', status: 'downloading' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    try {
      await retryOfflineDownload('c1', {
        primaryUrl: 'https://vodserver.nuaa.edu.cn/fresh-primary.mp4',
        secondaryUrl: 'https://vodserver.nuaa.edu.cn/fresh-secondary.mp4',
        teacherAudioUrl: 'https://vodserver.nuaa.edu.cn/fresh-audio.mp4',
      });
      expect(capturedBody).toEqual({
        courId: 'c1',
        primaryUrl: 'https://vodserver.nuaa.edu.cn/fresh-primary.mp4',
        secondaryUrl: 'https://vodserver.nuaa.edu.cn/fresh-secondary.mp4',
        teacherAudioUrl: 'https://vodserver.nuaa.edu.cn/fresh-audio.mp4',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders CC Switch-style 关于 card without 年度报告 and updates updateState in place', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    let downloadCalls = 0;
    renderSettingsView(el as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS, autoCheckUpdate: true, videoPreload: true },
      resolvedTheme: 'light',
      user: { id: '20230001', userName: '测试', orgaName: '南航' },
      isDemo: false,
      indexStats: {
        indexedLectures: 0,
        totalLectures: 0,
        indexedCourses: 0,
        totalCourses: 0,
        failedLectures: 0,
        partialLectures: 0,
        emptyLectures: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      updateState: { status: 'idle', currentVersion: APP_VERSION },
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    });

    expect(el.innerHTML).toContain('setCheckUpdateBtn');
    expect(el.innerHTML).toContain('setToggleAutoUpdate');
    expect(el.innerHTML).toContain('setTogglePreload');
    expect(el.innerHTML).toContain('更新日志');
    expect(el.innerHTML).toContain('使用教程');
    expect(el.innerHTML).toContain('1129661057');
    expect(el.innerHTML).not.toContain('年度报告');

    const mainEl = el.querySelector<MockElement>('.ft-settings-main')!;
    mainEl.scrollTop = 190;
    const ok = updateSettingsUpdateUI(
      el as unknown as HTMLElement,
      { status: 'available', currentVersion: APP_VERSION, latestVersion: '1.4.0', releaseNotes: '新增预加载' },
      () => { downloadCalls++; }
    );
    expect(ok).toBe(true);
    const slot = el.querySelector<MockElement>('#setUpdateStatusSlot')!;
    expect(slot.innerHTML).toContain('发现新版本 v1.4.0');
    expect(slot.innerHTML).toContain('新增预加载');
    expect(mainEl.scrollTop).toBe(190);
    slot.querySelector<MockElement>('#setDownloadUpdateBtn')?.dispatchEvent({ type: 'click' });
    expect(downloadCalls).toBe(1);
  });

  it('configures native media preload for online MP4 playback and stops on destroy', async () => {
    env = installMockDom({ nativeHost: true });
    const calls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/local/media/preload-status')) {
        return new Response(JSON.stringify({ totalBytes: 1000, contiguousEndBytes: 500, cachedBytes: 500, active: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/local/media/preload')) {
        calls.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, {
      isDemo: false,
      initialVideoPreload: true,
      detail: {
        ...makeDetail('lec-preload', false),
        streams: [{
          role: 'ppt',
          label: 'PPT',
          viewNum: 1,
          vodId: 'vod-1',
          rawUrl: 'https://vodserver.nuaa.edu.cn/video/lec-preload.mp4',
          playUrl: '/media?url=https%3A%2F%2Fvodserver.nuaa.edu.cn%2Fvideo%2Flec-preload.mp4',
          durationSec: 500,
          isHls: false,
          hasAudio: true,
        }],
      },
    });
    try {
      await Promise.resolve();
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0].body).toEqual({
        urls: ['https://vodserver.nuaa.edu.cn/video/lec-preload.mp4'],
        enabled: true,
      });
    } finally {
      player.destroy();
      await Promise.resolve();
      vi.unstubAllGlobals();
    }
    const last = calls[calls.length - 1];
    expect(last.body).toEqual({ urls: [], enabled: false });
  });

  it('opens GitHub Releases for 更新日志 and uses GitHub update copy', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    renderSettingsView(el as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS, autoCheckUpdate: true, videoPreload: true },
      resolvedTheme: 'light',
      user: { id: '20230001', userName: '测试', orgaName: '南航' },
      isDemo: false,
      indexStats: {
        indexedLectures: 0,
        totalLectures: 0,
        indexedCourses: 0,
        totalCourses: 0,
        failedLectures: 0,
        partialLectures: 0,
        emptyLectures: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      updateState: { status: 'checking', currentVersion: APP_VERSION },
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    });

    expect(el.innerHTML).toContain('正在检查 Gitee 最新版本');
    expect(el.innerHTML).not.toContain('正在检查 GitHub');
    const openMock = vi.fn();
    (env.window as unknown as { open?: typeof openMock }).open = openMock;
    el.querySelector<MockElement>('#setOpenReleasesBtn')!.dispatchEvent({ type: 'click' });
    expect(openMock).toHaveBeenCalledWith(
      'https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases',
      '_blank',
      'noopener,noreferrer'
    );
  });

  it('toggles .is-scrolled on settings header when .ft-settings-main scrolls', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    renderSettingsView(el as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS },
      resolvedTheme: 'light',
      user: null,
      isDemo: false,
      indexStats: {
        indexedLectures: 0,
        totalLectures: 0,
        indexedCourses: 0,
        totalCourses: 0,
        failedLectures: 0,
        partialLectures: 0,
        emptyLectures: 0,
      },
      indexingState: { running: false, done: 0, total: 0 },
      offlineCount: 0,
      offlineBytes: 0,
      notesCount: 0,
      onSetTheme: () => {},
      onUpdatePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onOpenOfflineFolder: () => {},
      onNavigateOffline: () => {},
      onOpenOnboarding: () => {},
      onRelogin: () => {},
      onLogout: () => {},
    });
    const header = el.querySelector<MockElement>('.ft-settings-header')!;
    const mainEl = el.querySelector<MockElement>('.ft-settings-main')!;
    expect(header.classList.contains('is-scrolled')).toBe(false);
    mainEl.scrollTop = 32;
    mainEl.dispatchEvent({ type: 'scroll' });
    expect(header.classList.contains('is-scrolled')).toBe(true);
    expect(mainEl.classList.contains('ft-scroll-edge-top')).toBe(true);
  });

  it('enforces enlarged minimum width on multi-cam PiP and renders cross-window PiP button', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const pip = el.querySelector<MockElement>('#pPipShell')!;
      expect(pip.style.minWidth).toBe('240px');
      expect(el.querySelector('#pSysPipBtn')).toBeTruthy();
    } finally {
      player.destroy();
    }
  });

  it('filters favoriteLectures by selectedTermId on 我的收藏', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const term1Course = { ...makeCourse(), teclId: 't1-course', subjName: '本学期课程' };
    renderHomeView(el as unknown as HTMLElement, {
      nav: 'favorites',
      terms: [
        { id: 'ALL', acyeCode: '', acteTerm: 0, currentTerm: false, label: '全部学期' },
        { id: 'T1', acyeCode: '2026', acteTerm: 1, currentTerm: true, label: '2026秋' },
      ],
      selectedTermId: 'T1',
      courses: [term1Course],
      history: [],
      favorites: new Set(),
      favoriteLectures: [
        {
          courId: 'lec-t1',
          teclId: 't1-course',
          courseName: '本学期课程',
          lectureTitle: '第1节',
          teacherName: '张老师',
          remark: '',
          positionSec: 10,
          durationSec: 100,
          savedAt: 200,
        },
        {
          courId: 'lec-t2',
          teclId: 'other-term-course',
          courseName: '其他学期课程',
          lectureTitle: '第2节',
          teacherName: '李老师',
          remark: '',
          positionSec: 20,
          durationSec: 100,
          savedAt: 100,
        },
      ],
      favGroupMode: 'course',
      favCourseFilter: 'ALL',
      allNotes: [],
      notesGroupMode: 'course',
      notesCourseFilter: 'ALL',
      courseRemarks: {},
      offlineRecords: [],
      searchQuery: '',
      knowledgeIndex: {},
      indexingState: { running: false, done: 0, total: 0 },
      resolvedTheme: 'light',
      isDemo: false,
      loading: false,
      onSelectTerm: () => {},
      onSearchChange: () => {},
      onToggleFavorite: () => {},
      onEditCourseRemark: () => {},
      onOpenCourse: () => {},
      onOpenFavoriteLecture: () => {},
      onEditFavoriteLectureRemark: () => {},
      onRemoveFavoriteLecture: () => {},
      onFavGroupModeChange: () => {},
      onFavCourseFilterChange: () => {},
      onOpenHistoryEntry: () => {},
      onDeleteHistoryEntry: () => {},
      onOpenOffline: () => {},
      onOpenOfflineFolder: () => {},
      onPauseOffline: () => {},
      onResumeOffline: () => {},
      onRetryOffline: () => {},
      onDeleteOffline: () => {},
      onNotesGroupModeChange: () => {},
      onNotesCourseFilterChange: () => {},
      onOpenNoteInPlayer: () => {},
      onUpdateNoteText: () => {},
      onDeleteNote: () => {},
      onExportNotes: () => {},
      onRefresh: () => {},
      onOpenKnowledgeSearch: () => {},
      onOpenLogin: () => {},
    } as unknown as HomeViewProps);

    const mainEl = el.querySelector<MockElement>('#homeMain')!;
    expect(mainEl.innerHTML).toContain('本学期课程');
    expect(mainEl.innerHTML).not.toContain('其他学期课程');
  });

  it('shows pause icon when playing and play icon when paused in center flash overlay', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const flashInner = el.querySelector<MockElement>('#pCenterFlash')!.querySelector<MockElement>('div')!;
      (player as unknown as { playing: boolean }).playing = true;
      (player as unknown as { flashCenterPlayIcon: () => void }).flashCenterPlayIcon();
      expect(flashInner.innerHTML).toContain('<rect');

      (player as unknown as { playing: boolean }).playing = false;
      (player as unknown as { flashCenterPlayIcon: () => void }).flashCenterPlayIcon();
      expect(flashInner.innerHTML).not.toContain('<rect');
      expect(flashInner.innerHTML).toContain('<path');
    } finally {
      player.destroy();
    }
  });

  it('shows term selector and filters items by selectedTermId on history, notes, and offline views', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);

    const terms: TermInfo[] = [
      { id: 'ALL', acyeCode: 'ALL', acteTerm: 0, currentTerm: false, label: '全部学期' },
      { id: 'term-1', acyeCode: '2026-2027', acteTerm: 1, currentTerm: true, label: '2026 秋' },
      { id: 'term-2', acyeCode: '2025-2026', acteTerm: 2, currentTerm: false, label: '2026 春' },
    ];
    const term1Course: CourseItem = {
      ...makeCourse(),
      teclId: 'course-t1',
      subjName: '本学期信号',
      acteId: 'term-1',
    };
    const makeBaseProps = (nav: 'history' | 'notes' | 'offline', selectedTermId: string) =>
      ({
        nav,
        terms,
        selectedTermId,
        courses: [term1Course],
        loading: false,
        searchQuery: '',
        favorites: new Set<string>(),
        favoriteLectures: [],
        courseRemarks: {},
        favGroupMode: 'course',
        favCourseFilter: 'ALL',
        notesGroupMode: 'course',
        notesCourseFilter: 'ALL',
        history: [
          {
            courId: 'h1',
            teclId: 'course-t1',
            courseName: '本学期信号',
            lectureTitle: '第1节',
            teacherName: '张老师',
            positionSec: 120,
            durationSec: 600,
            completed: false,
            updatedAt: 1000,
          },
          {
            courId: 'h2',
            teclId: 'course-t2',
            courseName: '上学期高数',
            lectureTitle: '第2节',
            teacherName: '李老师',
            positionSec: 60,
            durationSec: 600,
            completed: false,
            updatedAt: 2000,
          },
        ],
        allNotes: [
          {
            id: 'n1',
            courId: 'h1',
            teclId: 'course-t1',
            courseName: '本学期信号',
            timeSec: 10,
            text: '本学期笔记内容',
            createdAt: 1000,
          },
          {
            id: 'n2',
            courId: 'h2',
            teclId: 'course-t2',
            courseName: '上学期高数',
            timeSec: 20,
            text: '上学期笔记内容',
            createdAt: 2000,
          },
          {
            id: 'n3',
            courId: 'h3',
            courseName: '本学期信号',
            timeSec: 30,
            text: '无teclId但课程名匹配',
            createdAt: 3000,
          },
        ],
        offlineRecords: [
          {
            courId: 'o1',
            teclId: 'course-t1',
            courseName: '本学期信号',
            lectureTitle: '第1节',
            teacherName: '张老师',
            fileName: 'a.mp4',
            localUrl: 'http://127.0.0.1/a.mp4',
            progress: 1,
            status: 'done',
            receivedBytes: 100,
            totalBytes: 100,
          },
          {
            courId: 'o2',
            teclId: 'course-t2',
            courseName: '上学期高数',
            lectureTitle: '第2节',
            teacherName: '李老师',
            fileName: 'b.mp4',
            localUrl: 'http://127.0.0.1/b.mp4',
            progress: 1,
            status: 'done',
            receivedBytes: 100,
            totalBytes: 100,
          },
        ],
        knowledgeIndex: {},
        indexingState: { running: false, total: 0, done: 0, currentCourseName: '' },
        resolvedTheme: 'dark',
        isDemo: false,
        isOfflineMode: false,
        onSelectTerm: () => {},
        onSearchChange: () => {},
        onToggleFavorite: () => {},
        onEditCourseRemark: () => {},
        onOpenCourse: () => {},
        onOpenFavoriteLecture: () => {},
        onEditFavoriteLectureRemark: () => {},
        onRemoveFavoriteLecture: () => {},
        onFavGroupModeChange: () => {},
        onFavCourseFilterChange: () => {},
        onOpenHistoryEntry: () => {},
        onDeleteHistoryEntry: () => {},
        onOpenOffline: () => {},
        onOpenOfflineFolder: () => {},
        onPauseOffline: () => {},
        onResumeOffline: () => {},
        onRetryOffline: () => {},
        onDeleteOffline: () => {},
        onNotesGroupModeChange: () => {},
        onNotesCourseFilterChange: () => {},
        onOpenNoteInPlayer: () => {},
        onUpdateNoteText: () => {},
        onDeleteNote: () => {},
        onExportNotes: () => {},
        onRefresh: () => {},
        onOpenKnowledgeSearch: () => {},
        onOpenLogin: () => {},
        onBuildAllKnowledgeIndex: () => {},
        onJumpToKnowledgeHit: () => {},
      }) as unknown as HomeViewProps;

    const host = el as unknown as HTMLElement;
    for (const nav of ['history', 'notes', 'offline'] as const) {
      renderHomeView(host, makeBaseProps(nav, 'term-1'), false);
      expect(el.querySelector('#homeTermBtn')).not.toBeNull();
      const filteredHtml = el.querySelector<MockElement>('#homeMain')!.innerHTML;
      expect(filteredHtml).toContain('本学期信号');
      expect(filteredHtml).not.toContain('上学期高数');
      if (nav === 'notes') {
        expect(filteredHtml).toContain('无teclId但课程名匹配');
      }

      // When the selected term has no matching courses, show the term empty-state hint
      renderHomeView(host, { ...makeBaseProps(nav, 'term-2'), courses: [] }, false);
      const emptyHtml = el.querySelector<MockElement>('#homeMain')!.innerHTML;
      expect(emptyHtml).toContain('当前学期暂无');
      expect(emptyHtml).toContain('全部学期');

      // ALL shows every record
      renderHomeView(host, makeBaseProps(nav, 'ALL'), false);
      const allHtml = el.querySelector<MockElement>('#homeMain')!.innerHTML;
      expect(allHtml).toContain('本学期信号');
      expect(allHtml).toContain('上学期高数');
    }
  });

  it('uses high-contrast active pill styling in SettingsView', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);

    renderSettingsView(el as unknown as HTMLElement, {
      prefs: { ...DEFAULT_PREFS, theme: 'dark', defaultSpeed: 1.0, layoutMode: 'pip', videoFit: 'contain' },
      resolvedTheme: 'dark',
      indexStats: { indexedLectures: 0, totalLectures: 0, indexedCourses: 0, totalCourses: 0, failedLectures: 0, partialLectures: 0 },
      indexingState: { running: false, total: 0, done: 0, currentCourseName: '' },
      updateState: { status: 'idle', currentVersion: APP_VERSION },
      isDemo: false,
      onChangePrefs: () => {},
      onBuildAllKnowledgeIndex: () => {},
      onClearKnowledgeIndex: () => {},
      onCheckUpdate: () => {},
      onDownloadUpdate: () => {},
      onOpenUrl: () => {},
      onExportDiagnostics: () => {},
      onOpenOfflineFolder: () => {},
      onLogout: () => {},
    } as unknown as Parameters<typeof renderSettingsView>[1]);

    const pressed = el.querySelectorAll<MockElement>('.ft-settings-pill[aria-pressed="true"]');
    expect(pressed.length).toBeGreaterThanOrEqual(4);
    for (const btn of pressed) {
      expect(btn.className).toContain('bg-primary');
      expect(btn.className).toContain('text-primary-fg');
      expect(btn.className).not.toContain('bg-primary-container');
    }
  });

  it('uses concise PiP tooltip, avoids blob URLs, pauses main video, and toggles #pPipActiveOverlay', () => {
    env = installMockDom({ nativeHost: true });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const posted: Array<Record<string, unknown>> = [];
    const postMessage = vi.fn((msg: Record<string, unknown>) => {
      posted.push(msg);
    });
    (env.window as unknown as { webkit?: unknown }).webkit = {
      messageHandlers: { native: { postMessage } },
    };

    const player = mountPlayer(el, { isDemo: false, detail: makeDetail('lec-A', true) });
    try {
      const pipBtn = el.querySelector<MockElement>('#pSysPipBtn')!;
      expect(pipBtn.getAttribute('title')).toBe('画中画');

      // Simulate hls.js assigning a blob: URL to the primary video element
      const primary = (player as unknown as { getMediaEl: (r: string) => MockVideoElement | null }).getMediaEl('ppt');
      if (primary) {
        (primary as unknown as { currentSrc: string }).currentSrc = 'blob:http://127.0.0.1/fake-hls';
        primary.pause = vi.fn();
      }
      (player as unknown as { playing: boolean }).playing = true;

      const overlay = el.querySelector<MockElement>('#pPipActiveOverlay')!;
      expect(overlay.classList.contains('hidden')).toBe(true);

      const ok = player.openNativeFloatingPip();
      expect(ok).toBe(true);
      expect(overlay.classList.contains('hidden')).toBe(false);
      expect((player as unknown as { playing: boolean }).playing).toBe(false);

      const openMsg = posted.find((m) => m.type === 'openFloatingPip');
      expect(openMsg).toBeTruthy();
      expect(String(openMsg!.url)).not.toContain('blob:');
      expect(String(openMsg!.url)).toContain('/media?url=');
      expect(openMsg!.playing).toBe(true);

      player.syncFromFloatingPip(42, false);
      expect(overlay.classList.contains('hidden')).toBe(true);
      expect((player as unknown as { playing: boolean }).playing).toBe(false);
    } finally {
      player.destroy();
    }
  });

  it('switches terms instantaneously using termCoursesCache without refetching or flashing loading state', async () => {
    env = installMockDom({ nativeHost: false });
    const app = Object.create(FeitianApp.prototype) as Record<string, unknown>;
    app.isDemo = false;
    app.isOfflineMode = false;
    app.sessionSeq = 1;
    app.durationHydrateSeq = 0;
    let termSeq = 0;
    app.termLoadGuard = {
      next() { return ++termSeq; },
      isLatest(t: number) { return t === termSeq; },
    };
    app.prefs = { ...DEFAULT_PREFS, watchProgress: {} };
    app.terms = [
      { id: 'ALL', acyeCode: 'ALL', acteTerm: 0, currentTerm: false, label: '全部学期' },
      { id: 'term-1', acyeCode: '2026-2027', acteTerm: 1, currentTerm: true, label: '2026 秋' },
      { id: 'term-2', acyeCode: '2025-2026', acteTerm: 2, currentTerm: false, label: '2026 春' },
    ];
    app.courses = [];
    app.knownCourses = new Map();
    app.termCoursesCache = new Map();
    app.allTermsCatalogLoaded = false;
    app.homeLoading = false;
    app.screen = 'home';
    app.nav = 'courses';
    app.refreshHomeContentOnly = vi.fn();
    app.hydrateCourseDurations = vi.fn();
    app.toast = vi.fn();
    app.showLoginError = vi.fn();
    app.rememberCourses = vi.fn();

    const c1 = { ...makeCourse(), teclId: 'c1', acteId: 'term-1', subjName: '秋课程' };
    const c2 = { ...makeCourse(), teclId: 'c2', acteId: 'term-2', subjName: '春课程' };
    const spy = vi.spyOn(api, 'getCourseList').mockImplementation(async (termId: string) => {
      if (termId === 'term-1') return [c1];
      if (termId === 'term-2') return [c2];
      return [];
    });

    try {
      const loadTerm = app.loadCoursesForTerm as (termId: string) => Promise<void>;
      await loadTerm.call(app, 'term-1');
      await loadTerm.call(app, 'term-2');
      expect(spy).toHaveBeenCalledTimes(2);

      // Re-switching to term-1 hits cache immediately with zero extra fetch and homeLoading=false
      const refreshSpy = app.refreshHomeContentOnly as ReturnType<typeof vi.fn>;
      refreshSpy.mockClear();
      await loadTerm.call(app, 'term-1');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(app.homeLoading).toBe(false);
      expect((app.courses as CourseItem[]).map((c) => c.teclId)).toEqual(['c1']);

      // ALL merges cached individual terms with zero network call
      await loadTerm.call(app, 'ALL');
      expect(spy).toHaveBeenCalledTimes(2);
      expect((app.courses as CourseItem[]).map((c) => c.teclId)).toEqual(['c1', 'c2']);
    } finally {
      spy.mockRestore();
    }
  });

  it('renders Bilibili-style hover preview card and clamps left position when hovering the timeline', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: false, detail: makeDetail('lec-A', true) });
    try {
      const tip = el.querySelector<MockElement>('#pHoverTip')!;
      const wrap = el.querySelector<MockElement>('#pHoverPreviewWrap')!;
      const img = el.querySelector<MockElement>('#pHoverPreviewImg')!;
      const tl = el.querySelector<MockElement>('#pTimeline')!;
      const tipTime = el.querySelector<MockElement>('#pHoverTipTime')!;

      expect(wrap).toBeTruthy();
      expect(img).toBeTruthy();
      expect(tip.classList.contains('hidden')).toBe(true);

      Object.defineProperty(tl, 'clientWidth', { value: 800, configurable: true });
      tl.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 800, bottom: 24, width: 800, height: 24, x: 0, y: 0, toJSON() {} }) as DOMRect;
      (player as unknown as { duration: number }).duration = 600;

      // Hover near far left edge -> clamped to 96px
      tl.dispatchEvent({ type: 'mousemove', clientX: 8 } as unknown as Event);
      expect(tip.classList.contains('hidden')).toBe(false);
      expect(wrap.classList.contains('hidden')).toBe(false);
      expect(tip.style.left).toBe('96px');
      expect(tipTime.textContent).toBe('00:06');

      // Hover near far right edge -> clamped to 800 - 96 = 704px
      tl.dispatchEvent({ type: 'mousemove', clientX: 798 } as unknown as Event);
      expect(tip.style.left).toBe('704px');
    } finally {
      player.destroy();
    }
  });

  it('attaches captured frame poster in getFloatingPipPayload when video is ready and degrades gracefully otherwise', () => {
    env = installMockDom({ nativeHost: true });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: false, detail: makeDetail('lec-A', true) });
    try {
      const primary = (player as unknown as { getMediaEl: (r: string) => MockVideoElement | null }).getMediaEl('ppt');
      expect(primary).toBeTruthy();

      // Mock readyState & dimensions with no canvas support -> gracefully omits poster without throwing
      Object.defineProperty(primary, 'readyState', { value: 2, configurable: true });
      Object.defineProperty(primary, 'videoWidth', { value: 1280, configurable: true });
      Object.defineProperty(primary, 'videoHeight', { value: 720, configurable: true });
      const payloadNoCanvas = player.getFloatingPipPayload();
      expect(payloadNoCanvas).toBeTruthy();
      expect(payloadNoCanvas!.poster).toBeUndefined();

      // Mock canvas 2d context -> captures data URL poster
      const origCreate = env.document.createElement.bind(env.document);
      vi.spyOn(env.document, 'createElement').mockImplementation((tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
            toDataURL: () => 'data:image/jpeg;base64,abc123',
          } as unknown as MockElement;
        }
        return origCreate(tag);
      });
      const payloadWithPoster = player.getFloatingPipPayload();
      expect(payloadWithPoster?.poster).toBe('data:image/jpeg;base64,abc123');

      // When opened before initial load finishes (!playbackStarted), force playing: true so PiP auto-plays
      (player as unknown as { playing: boolean; playbackStarted: boolean }).playing = false;
      (player as unknown as { playing: boolean; playbackStarted: boolean }).playbackStarted = false;
      expect(player.getFloatingPipPayload()?.playing).toBe(true);
    } finally {
      player.destroy();
    }
  });

  it('does not corrupt HTML entities when highlighting search matches', () => {
    const html = highlightKnowledgeText('a < b & c > d', 'lt');
    expect(html).not.toContain('&<mark');
    expect(html).toContain('&lt;');
    const html2 = highlightKnowledgeText('hello world', 'world');
    expect(html2).toContain('<mark class="ft-mark">world</mark>');
  });

  it('invalidates cached ALL term when refreshing a single term', async () => {
    env = installMockDom({ nativeHost: false });
    const app = Object.create(FeitianApp.prototype) as Record<string, unknown>;
    app.isDemo = false;
    app.isOfflineMode = false;
    app.sessionSeq = 1;
    app.durationHydrateSeq = 0;
    let termSeq = 0;
    app.termLoadGuard = {
      next() { return ++termSeq; },
      isLatest(t: number) { return t === termSeq; },
    };
    app.prefs = { ...DEFAULT_PREFS, watchProgress: {} };
    app.terms = [
      { id: 'ALL', acyeCode: 'ALL', acteTerm: 0, currentTerm: false, label: '全部学期' },
      { id: 'term-1', acyeCode: '2026-2027', acteTerm: 1, currentTerm: true, label: '2026 秋' },
    ];
    app.courses = [];
    app.knownCourses = new Map();
    const staleCourse = { ...makeCourse(), teclId: 'stale-1', acteId: 'term-1', subjName: '旧课程' };
    const freshCourse = { ...makeCourse(), teclId: 'fresh-1', acteId: 'term-1', subjName: '新课程' };
    app.termCoursesCache = new Map([
      ['ALL', { courses: [staleCourse], fetchedAt: 1 }],
      ['term-1', { courses: [staleCourse], fetchedAt: 1 }],
    ]);
    app.allTermsCatalogLoaded = true;
    app.homeLoading = false;
    app.screen = 'home';
    app.nav = 'courses';
    app.refreshHomeContentOnly = vi.fn();
    app.hydrateCourseDurations = vi.fn();
    app.toast = vi.fn();
    app.showLoginError = vi.fn();
    app.rememberCourses = vi.fn();

    const spy = vi.spyOn(api, 'getCourseList').mockResolvedValue([freshCourse]);
    try {
      const loadTerm = app.loadCoursesForTerm as (termId: string) => Promise<void>;
      await loadTerm.call(app, 'term-1');
      const cache = app.termCoursesCache as Map<string, { courses: CourseItem[] }>;
      expect(cache.has('ALL')).toBe(false);
      expect(cache.get('term-1')?.courses.map((c) => c.teclId)).toEqual(['fresh-1']);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps #pControlsOverlay transparent to clicks above controls and raises #pPipShell default offset', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const controls = el.querySelector<MockElement>('#pControlsOverlay')!;
      const controlsInner = el.querySelector<MockElement>('#pControlsInner')!;
      const pip = el.querySelector<MockElement>('#pPipShell')!;
      expect(controls.classList.contains('z-[35]')).toBe(true);
      expect(controls.classList.contains('pointer-events-none')).toBe(true);
      expect(controlsInner.classList.contains('pointer-events-auto')).toBe(true);
      expect(pip.getAttribute('style')).toContain('bottom: 104px');
    } finally {
      player.destroy();
    }
  });

  it('resizes multi-cam PiP smoothly along the 16:9 diagonal without off-diagonal jumps', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const stage = el.querySelector<MockElement>('#pStage')!;
      const pip = el.querySelector<MockElement>('#pPipShell')!;
      const seHandle = el.querySelector<MockElement>('[data-pip-resize="se"]')!;
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => ({}) });
      pip.getBoundingClientRect = () => ({ left: 600, top: 300, right: 920, bottom: 480, width: 320, height: 180, x: 600, y: 300, toJSON: () => ({}) });
      const firePointer = (type: string, clientX: number, clientY: number, pointerId: number) =>
        seHandle.dispatchEvent({ type, clientX, clientY, pointerId } as unknown as Parameters<MockElement['dispatchEvent']>[0]);
      firePointer('pointerdown', 920, 480, 1);
      // Slightly off-diagonal where the old abs(h) >= abs(v) formula flipped between +20 and -21.3
      firePointer('pointermove', 940, 468, 1);
      firePointer('pointerup', 940, 468, 1);
      const w1 = parseFloat(pip.style.width);
      expect(w1).toBeGreaterThanOrEqual(320);
      expect(w1).toBeLessThanOrEqual(340);

      firePointer('pointerdown', 920, 480, 2);
      firePointer('pointermove', 942, 468, 2);
      firePointer('pointerup', 942, 468, 2);
      const w2 = parseFloat(pip.style.width);
      expect(w2 - w1).toBeGreaterThanOrEqual(0);
      expect(w2 - w1).toBeLessThanOrEqual(5);
    } finally {
      player.destroy();
    }
  });

  it('caps multi-cam PiP width between 240px and 480px and clears GPU transform after resize', () => {
    env = installMockDom({ nativeHost: false });
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const stage = el.querySelector<MockElement>('#pStage')!;
      const pip = el.querySelector<MockElement>('#pPipShell')!;
      const seHandle = el.querySelector<MockElement>('[data-pip-resize="se"]')!;
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1600, bottom: 900, width: 1600, height: 900, x: 0, y: 0, toJSON: () => ({}) });
      pip.getBoundingClientRect = () => ({ left: 100, top: 100, right: 420, bottom: 280, width: 320, height: 180, x: 100, y: 100, toJSON: () => ({}) });
      const firePointer = (type: string, clientX: number, clientY: number, pointerId: number) =>
        seHandle.dispatchEvent({ type, clientX, clientY, pointerId } as unknown as Parameters<MockElement['dispatchEvent']>[0]);

      // Drag far outward -> clamped to 480px
      firePointer('pointerdown', 420, 280, 1);
      firePointer('pointermove', 1300, 780, 1);
      firePointer('pointerup', 1300, 780, 1);
      expect(parseFloat(pip.style.width)).toBe(480);
      expect(pip.style.transform || '').toBe('');
      expect(pip.style.transformOrigin || '').toBe('');

      // Drag far inward -> clamped to 240px
      firePointer('pointerdown', 420, 280, 2);
      firePointer('pointermove', 100, 100, 2);
      firePointer('pointerup', 100, 100, 2);
      expect(parseFloat(pip.style.width)).toBe(240);
      expect(pip.style.transform || '').toBe('');
      expect(pip.style.height || '').toBe('');
    } finally {
      player.destroy();
    }
  });

  it('keeps Android course search free of ESC keycap and clears ft-mini-enter on animationend/drag', () => {
    env = installMockDom({ nativeHost: false });
    (env.window as unknown as { AndroidNative?: unknown }).AndroidNative = { postMessage: () => {} };
    const el = env.document.createElement('div');
    env.document.body.appendChild(el);
    const player = mountPlayer(el, { isDemo: true });
    try {
      const searchModal = el.querySelector<MockElement>('#pCourseSearchModal')!;
      expect(searchModal.querySelector('kbd')).toBeNull();
    } finally {
      player.destroy();
    }

    const bootSpy = vi
      .spyOn(FeitianApp.prototype as unknown as { bootstrapSession: () => Promise<void> }, 'bootstrapSession')
      .mockResolvedValue(undefined);
    const root = env.document.createElement('div');
    env.document.body.appendChild(root);
    const app = new FeitianApp(root as unknown as HTMLElement) as unknown as {
      miniEl: MockElement;
      miniVisible: boolean;
      setMiniControlsVisible: (visible: boolean, autoHide?: boolean) => void;
    };
    bootSpy.mockRestore();
    const mini = app.miniEl;
    mini.getBoundingClientRect = () => ({ left: 200, top: 200, right: 440, bottom: 335, width: 240, height: 135, x: 200, y: 200, toJSON: () => ({}) });
    app.miniVisible = true;
    mini.classList.remove('hidden');
    mini.classList.add('ft-mini-enter');

    mini.dispatchEvent({ type: 'animationend' } as unknown as Parameters<MockElement['dispatchEvent']>[0]);
    expect(mini.classList.contains('ft-mini-enter')).toBe(false);

    mini.classList.add('ft-mini-enter');
    mini.dispatchEvent({
      type: 'pointerdown',
      clientX: 250,
      clientY: 250,
      pointerId: 7,
      target: mini,
      preventDefault: () => {},
      stopPropagation: () => {},
    } as unknown as Parameters<MockElement['dispatchEvent']>[0]);
    expect(mini.classList.contains('ft-mini-enter')).toBe(false);
    expect(mini.classList.contains('is-pip-interacting')).toBe(true);

    mini.dispatchEvent({
      type: 'pointermove',
      clientX: 300,
      clientY: 280,
      pointerId: 7,
    } as unknown as Parameters<MockElement['dispatchEvent']>[0]);
    mini.dispatchEvent({
      type: 'pointerup',
      clientX: 300,
      clientY: 280,
      pointerId: 7,
    } as unknown as Parameters<MockElement['dispatchEvent']>[0]);
    expect(mini.classList.contains('is-pip-interacting')).toBe(false);
    expect(parseFloat(mini.style.left)).toBe(250);
    expect(parseFloat(mini.style.top)).toBe(230);

    app.setMiniControlsVisible(true, false);
    expect(mini.classList.contains('ft-mini-controls-visible')).toBe(true);
    app.setMiniControlsVisible(false, false);
    expect(mini.classList.contains('ft-mini-controls-visible')).toBe(false);
  });
});
