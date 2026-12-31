import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMockDom, type MockDomEnv, type MockElement, type MockVideoElement } from './helpers/mockDom.ts';
import {
  clearSessionCache,
  fetchAiSummaryResult,
  fetchTranscriptDataResult,
  getAllTermsCourseList,
  getCurrentUser,
  setNativeAccount,
} from '../services/api.ts';
import { PlayerController } from '../components/PlayerView.ts';
import { updateHomeMain, type HomeViewProps } from '../components/HomeView.ts';
import { renderSettingsView, updateSettingsIndexingUI } from '../components/SettingsView.ts';
import { renderRail } from '../components/Rail.ts';
import { renderLoginGate } from '../components/LoginGate.ts';
import { redactDiagnosticText } from '../services/diagnostics.ts';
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
    expect(container.innerHTML).toContain('1.2');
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
    expect(loginEl.innerHTML).toContain('作者 GitHub');
    loginEl.querySelector<MockElement>('#loginCopyQqBtn')!.click();
    loginEl.querySelector<MockElement>('#loginOpenGithubBtn')!.click();

    expect(posted).toEqual([
      { type: 'copyText', text: '1129661057' },
      { type: 'openExternal', url: 'https://github.com/nielang5201314-ops/nuaa-butian-classroom' },
      { type: 'copyText', text: '1129661057' },
      { type: 'openExternal', url: 'https://github.com/nielang5201314-ops/nuaa-butian-classroom' },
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
});
