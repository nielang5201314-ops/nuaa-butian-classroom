import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeitianApp } from '../main.ts';
import { installMockDom, type MockDomEnv } from './helpers/mockDom.ts';
import * as api from '../services/api.ts';
import { themeController } from '../services/theme.ts';
import type { VodDetail, LectureItem } from '../types/api.ts';

// Run the application and its API client together. Only the media, UI and HTTP boundary are mocked.
vi.mock('../components/PlayerView.ts', () => ({
  PlayerController: class {
    constructor(public opts: unknown) {}
    destroy() {}
    updateCourseKnowledgeIndex() {}
    setNotes = vi.fn();
    setTranscriptData() {}
    setSummary() {}
    setCourseware() {}
    setHeatmap() {}
    setLectures() {}
  },
  renderPlayerLoadingShell: () => '',
}));

const course = { teclId: 'course', subjName: 'class', teacNames: 'teacher' };
const detail = { courId: 'L', title: 'lecture', streams: [{ role: 'ppt', rawUrl: 'https://example.invalid/L.mp4' }] } as VodDetail;
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status });
let env: MockDomEnv;
let app: any;
let requests: { url: string; init: RequestInit }[];
let user: string;
let override: (url: string, init: RequestInit) => Response | Promise<Response> | undefined;
const count = (q: string) => requests.filter(r => r.url.includes(q)).length;
const settle = () => env.flushAsync(250);

beforeEach(() => {
  vi.useFakeTimers();
  env = installMockDom({ nativeHost: true });
  api.clearSessionCache();
  vi.spyOn(themeController, 'onChange').mockReturnValue(() => {});
  const proto = FeitianApp.prototype as any;
  for (const method of ['render', 'toast', 'loadCoursesForTerm', 'maybeShowFirstRunOnboarding']) {
    vi.spyOn(proto, method).mockImplementation(() => {});
  }
  user = 'A';
  override = () => undefined;
  requests = [];
  let id = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    requests.push({ url, init });
    const response = override(url, init);
    if (response) return response;
    if (url === '/local/account') {
      const account = init.body ? JSON.parse(String(init.body)).userId : 'A';
      return json({ activeUserId: account, sessionId: 'session-' + ++id, lastActiveAccount: { id: 'A' } });
    }
    if (url.includes('/currentuser')) return json({ id: user });
    if (url === '/local/prefs') return json({ favorites: ['private'] });
    if (url === '/local/notes') return json({ notes: [{ id: 'private', courseName: 'A course' }] });
    if (url === '/local/offline') return json({ records: [{ courId: 'ready', status: 'done', localUrl: '/local/video' }] });
    if (url === '/local/offline/download') return json({ record: JSON.parse(String(init.body)) });
    if (url.includes('/translate/')) return json({ afterAssemblyList: [{ res: 'lecture content', bg: 1000 }] });
    if (url.includes('/textSummary/')) return json({ summary: { documentSkims: [{ content: 'summary' }] } });
    return json({});
  }));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  env.cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  api.clearSessionCache();
});

async function boot() {
  app = new FeitianApp(document.createElement('div'));
  await settle();
}

it.each([401, 403, 200])('does not enter the last account on HTTP %s or a malformed body', async status => {
  override = url => url.includes('/currentuser') ? new Response('{invalid', { status }) : undefined;
  await boot();
  expect(app.screen).toBe('login');
  expect(app.isOfflineMode).toBe(false);
  expect(count('/local/offline')).toBe(0);
});

it('recovers local playback only on an actual network outage', async () => {
  override = url => url.includes('/currentuser') ? Promise.reject(new TypeError('offline')) : undefined;
  await boot();
  expect(app.isOfflineMode).toBe(true);
  expect(app.user.id).toBe('A');
  await app.openCourse(course, 'ready');
  expect(app.player).toBeTruthy();
  expect(count('course_vod_urls')).toBe(0);
});

it.each([500, 503, 200])('rejects failed or mismatched binding (%s) before loading any personal data', async status => {
  user = 'B';
  override = (url, init) => url === '/local/account' && init.method === 'POST'
    ? json({ activeUserId: 'A', sessionId: 'old' }, status) : undefined;
  await boot();
  expect(app.screen).toBe('login');
  expect(app.user).toBeNull();
  expect(requests.some(r => ['/local/prefs', '/local/notes', '/local/offline', '/local/search-index'].includes(r.url))).toBe(false);
});

it('discards in-flight downloads and note retries even if the user returns to A', async () => {
  await boot();
  app.mountPlayer(course, [], detail, [], [], [], [], [], []);
  const callbacks = app.player.opts;
  let finish!: (value: VodDetail) => void;
  vi.spyOn(api, 'getVodDetail').mockImplementation(() => new Promise(r => { finish = r; }));
  const pending = callbacks.onBatchOfflineDownload([{ courId: 'L' }], { viewMode: 'ppt', quality: 'original' });
  user = 'B';
  await app.bootstrapSession();
  user = 'A';
  await app.bootstrapSession();
  finish(detail);
  await pending;
  await Promise.resolve(callbacks.onCreateNote({ courId: 'L', timeSec: 1, text: 'old' })).catch(() => {});
  expect(count('/local/offline/download')).toBe(0);
  expect(count('/local/notes/L')).toBe(0);
  expect(app.offlineRecords.map((r: {courId:string}) => r.courId)).toEqual(['ready']);
});

it('sends current account and native session on all personal writes', async () => {
  await boot();
  await api.savePrefs(api.DEFAULT_PREFS);
  await api.saveCourseSearchIndex('course', { ...course, courseName: '', teacherName: '', lectures: {}, updatedAt: 0 });
  await api.removeOfflineRecord('ready');
  await api.clearSearchIndex();
  await api.updateNote('L', 'n', 'hello');
  const writes = requests.filter(r => r.init.method && ['DELETE', 'PATCH', 'PUT'].includes(r.init.method));
  expect(writes).toHaveLength(5);
  for (const { init } of writes) {
    const headers = new Headers(init.headers);
    expect(headers.get('X-Feitian-Account')).toBe('A');
    expect(headers.get('X-Feitian-Session')).toBe('session-2');
  }
});

it('plays a valid lecture despite unreadable notes and supports retry', async () => {
  await boot();
  vi.spyOn(api, 'getVodDetail').mockResolvedValue(detail);
  override = url => url === '/local/notes/L' ? json({ error: 'corrupt', errorCode: 'corrupt_notes_file' }, 409) : undefined;
  await app.openCourse(course, 'L');
  await settle();
  expect(app.screen).toBe('player');
  const retry = app.toast.mock.calls.find(([msg]: string[]) => msg.includes('笔记'))?.[2]?.onClick;
  expect(retry).toBeTypeOf('function');
  override = url => url === '/local/notes/L' ? json({ notes: [{ id: 'restored' }] }) : undefined;
  retry();
  await settle();
  expect(app.player.setNotes).toHaveBeenCalledWith([{ id: 'restored' }]);
});

it.each(['summary', 'disk'])('retries a %s failure after opening a lecture and persists both sources', async failure => {
  await boot();
  vi.spyOn(api, 'getVodDetail').mockResolvedValue(detail);
  vi.spyOn(api, 'getLectures').mockResolvedValue([{ courId: 'L', title: 'lecture', hasAi: true } as LectureItem]);
  const path = '/local/search-index/course';
  override = url => (failure === 'summary' ? url.includes('/textSummary/') : url === path)
    ? json({}, 503) : undefined;
  await app.openCourse(course, 'L');
  await settle();
  const lec = () => app.knowledgeIndex.course.lectures.L;
  expect(lec().status).toBe(failure === 'summary' ? 'partial' : 'save_failed');
  expect(lec().transcript[0].text).toBe('lecture content');
  override = () => undefined;
  await app.buildKnowledgeIndexForCourses([course]);
  expect(lec().status).toBe('indexed');
  expect(count('/textSummary/')).toBe(failure === 'summary' ? 2 : 1);
  const writes = requests.filter(r => r.url === path);
  const saved = JSON.parse(String(writes.at(-1)!.init.body)).lectures.L;
  expect(saved.summary[0].content).toBe('summary');
  expect(saved.transcript[0].text).toBe('lecture content');
});

it('waits for logout, then rejects a stale account switch and binds the newest login', async () => {
  await boot();
  let release!: (response: Response) => void;
  override = (url, init) => url === '/local/account' && init.method === 'POST'
    ? new Promise(r => { release = r; }) : undefined;
  const logout = app.performLogout();
  await settle();
  expect(app.user).toBeNull();
  expect(app.screen).toBe('loading');
  const last = requests.at(-1)!;
  expect(JSON.parse(String(last.init.body))).toMatchObject({ userId: null, clearLastActive: true });
  user = 'B';
  const relogin = app.bootstrapSession();
  await settle();
  override = () => undefined;
  release(json({ activeUserId: null, sessionId: 'logged-out' }));
  await Promise.all([logout, relogin]);
  await settle();
  expect(app.user.id).toBe('B');
  expect(app.screen).toBe('home');
  await api.savePrefs(api.DEFAULT_PREFS);
  expect(new Headers(requests.at(-1)!.init.headers).get('X-Feitian-Account')).toBe('B');
});

it('prevents demo access if unbinding fails, then permits retry without a personal write', async () => {
  await boot();
  const props = app.buildHomeProps();
  override = (url, init) => url === '/local/account' && init.method === 'POST' ? json({}, 500) : undefined;
  await app.enterDemoMode();
  expect(app.screen).toBe('login');
  expect(app.isDemo).toBe(false);
  override = () => undefined;
  await app.enterDemoMode();
  expect(app.isDemo).toBe(true);
  props.onUpdateGlobalNote('L', 'stale', 'old');
  expect(count('/local/notes/L')).toBe(0);
  app.persistPrefs();
  const last = requests.at(-1)!;
  expect(last.url).toBe('/local/prefs');
  expect(JSON.parse(String(last.init.body))).not.toHaveProperty('watchProgress');
  expect(new Headers(last.init.headers).has('X-Feitian-Account')).toBe(false);
});

it('drops delayed download replies after entering demo, including the success notification', async () => {
  await boot();
  app.mountPlayer(course, [], detail, [], [], [], [], [], []);
  vi.spyOn(api, 'getVodDetail').mockResolvedValue(detail);
  let release!: (response: Response) => void;
  override = url => url === '/local/offline/download' ? new Promise(r => { release = r; }) : undefined;
  const job = app.player.opts.onBatchOfflineDownload([{ courId: 'L' }], { viewMode: 'ppt', quality: 'original' });
  await settle();
  const sent = requests.find(r => r.url === '/local/offline/download')!;
  expect(new Headers(sent.init.headers).get('X-Feitian-Account')).toBe('A');
  expect(new Headers(sent.init.headers).get('X-Feitian-Session')).toBe('session-2');
  await app.enterDemoMode();
  app.toast.mockClear();
  release(json({ record: { courId: 'L' } }));
  await job;
  expect(app.offlineRecords).not.toContainEqual({ courId: 'L' });
  expect(app.toast).not.toHaveBeenCalled();
});

it('distinguishes failed terms from an empty semester when reporting index coverage', async () => {
  await boot();
  app.terms = [
    { id: 'fall', acyeCode: '2026', acteTerm: 1, label: '秋季学期' },
    { id: 'spring', acyeCode: '2026', acteTerm: 2, label: '春季学期' },
  ];
  override = url => url.includes('acteId=fall') ? json({}, 503) : undefined;
  await app.buildAllTermsKnowledgeIndex();
  expect(app.toast).toHaveBeenCalledWith(expect.stringContaining('秋季学期'), 'warn');
  expect(app.toast).not.toHaveBeenCalledWith('全部课次均已索引完成');
  override = url => url.includes('acteId=fall') ? json({ status: 401 }) : undefined;
  await app.buildAllTermsKnowledgeIndex();
  expect(app.user).toBeNull();
  expect(app.screen).toBe('login');
});

it('does not treat a business failure as empty and rechecks one-sided old indices once', async () => {
  await boot();
  vi.spyOn(api, 'getLectures').mockResolvedValue([{ courId: 'L', title: 'lecture', hasAi: true } as LectureItem]);
  app.knowledgeIndex.course = {
    lectures: { L: { status: 'indexed', transcript: [{ text: 'old', timeSec: 0 }], summary: [] } },
  };
  override = url => url.includes('/textSummary/') ? json({ status: 500, message: '暂时不可用' }) : undefined;
  await app.buildKnowledgeIndexForCourses([course]);
  expect(app.knowledgeIndex.course.lectures.L.status).toBe('partial');
  override = url => url.includes('/textSummary/') ? json({ status: 500, message: '暂无数据' }) : undefined;
  await app.buildKnowledgeIndexForCourses([course]);
  expect(app.knowledgeIndex.course.lectures.L.status).toBe('indexed');
  await app.buildKnowledgeIndexForCourses([course]);
  expect(count('/textSummary/')).toBe(2);
});

it('reloads merged prefs after partial_migration_failed so subsequent writes do not overwrite imported data', async () => {
  await boot();
  let migrated = false;
  override = (url, init) => {
    if (url === '/local/legacy-data/claim' && init.method === 'POST') {
      migrated = true;
      return json({
        errorCode: 'partial_migration_failed',
        error: '部分旧版数据导入失败',
        legacyData: { hasUnclaimed: true, canSupplement: true, notesCount: 1, offlineCount: 0, searchIndexCount: 0, hasLearningPrefs: true },
      }, 500);
    }
    if (url === '/local/prefs' && (!init.method || init.method === 'GET')) {
      return json({ favorites: migrated ? ['legacy-fav'] : ['old-fav'] });
    }
    return undefined;
  };
  await app.buildHomeProps().onClaimLegacyData();
  expect(app.prefs.favorites).toEqual(['legacy-fav']);
  app.persistPrefs();
  const putReq = requests.filter(r => r.url === '/local/prefs' && r.init.method === 'PUT').at(-1)!;
  expect(JSON.parse(String(putReq.init.body)).favorites).toEqual(['legacy-fav']);
});

it('unbinds native activeUserId while keeping lastActiveAccount when offline fallback finds no playable cache', async () => {
  override = url => {
    if (url.includes('/currentuser')) return Promise.reject(new TypeError('offline'));
    if (url === '/local/offline') return json({ records: [] });
    return undefined;
  };
  await boot();
  expect(app.screen).toBe('login');
  expect(app.isOfflineMode).toBe(false);
  const accountPosts = requests
    .filter(r => r.url === '/local/account' && r.init.method === 'POST')
    .map(r => JSON.parse(String(r.init.body)));
  expect(accountPosts.at(-1)).toMatchObject({ userId: null, persistLastActive: false, clearLastActive: false });
});

it('unbinds native activeUserId when an authenticated session expires with 401', async () => {
  await boot();
  app.terms = [{ id: 'fall', acyeCode: '2026', acteTerm: 1, label: '秋季学期' }];
  override = url => url.includes('acteId=fall') ? json({ status: 401 }) : undefined;
  await app.buildAllTermsKnowledgeIndex();
  await settle();
  expect(app.screen).toBe('login');
  expect(app.user).toBeNull();
  const accountPosts = requests
    .filter(r => r.url === '/local/account' && r.init.method === 'POST')
    .map(r => JSON.parse(String(r.init.body)));
  expect(accountPosts.at(-1)).toMatchObject({ userId: null, persistLastActive: false, clearLastActive: false });
});

it('stays quiet on cold start when user is not logged in and native activeUserId is null', async () => {
  override = url => {
    if (url === '/local/account' && !requests.some(r => r.init.method === 'POST')) {
      return json({ activeUserId: null, sessionId: 'anon', lastActiveAccount: null });
    }
    if (url.includes('/currentuser')) return json({ status: 401 }, 401);
    return undefined;
  };
  await boot();
  expect(app.screen).toBe('login');
  expect(app.toast).not.toHaveBeenCalled();
  expect(requests.filter(r => r.url === '/local/account' && r.init.method === 'POST')).toHaveLength(0);
});

it('reports totalCourses >= indexedCourses in settings when viewing a single term with cross-term indices', async () => {
  await boot();
  app.courses = [{ ...course, teclId: 'term1-c1', courTimes: 10 }];
  app.knowledgeIndex = {
    'term1-c1': { teclId: 'term1-c1', lectures: { a: { status: 'indexed', transcript: [], summary: [] } } },
    'term0-c1': { teclId: 'term0-c1', lectures: { b: { status: 'indexed', transcript: [], summary: [] } } },
    'term0-c2': { teclId: 'term0-c2', lectures: { c: { status: 'indexed', transcript: [], summary: [] } } },
  };
  const stats = app.buildSettingsProps().indexStats;
  expect(stats.indexedCourses).toBe(3);
  expect(stats.totalCourses).toBe(3);
  expect(stats.indexedCourses).toBeLessThanOrEqual(stats.totalCourses);
});

it('attaches X-Feitian-Token header and idempotently decorates local media URLs', async () => {
  (window as unknown as { __feitianLocalToken?: string }).__feitianLocalToken = 'tok-abc123';
  try {
    await boot();
    const apiReq = requests.find(r => r.url.includes('/currentuser'))!;
    expect(new Headers(apiReq.init.headers).get('X-Feitian-Token')).toBe('tok-abc123');
    const localReq = requests.find(r => r.url === '/local/prefs')!;
    expect(new Headers(localReq.init.headers).get('X-Feitian-Token')).toBe('tok-abc123');

    await api.getCourseware('L');
    await api.sendKeepAlive('L');
    const pptHeadReq = requests.find(r => r.url.includes('/api/v1/course/ai/ppt/download/pdf'))!;
    expect(new Headers(pptHeadReq.init.headers).get('X-Feitian-Token')).toBe('tok-abc123');
    const keepAliveReq = requests.find(r => r.url === '/api/v1/vod/keepAlive')!;
    expect(new Headers(keepAliveReq.init.headers).get('X-Feitian-Token')).toBe('tok-abc123');

    const imgOnce = api.decorateLocalMediaUrl('/local/note-image/shot.png');
    const imgTwice = api.decorateLocalMediaUrl(imgOnce);
    expect(imgOnce).toContain('token=tok-abc123');
    expect(imgOnce).toContain('account=A');
    expect(imgOnce).toContain('session=session-2');
    expect(imgTwice).toBe(imgOnce);

    const mediaOnce = api.decorateLocalMediaUrl('/media?url=https%3A%2F%2Fvodserver.nuaa.edu.cn%2Fa.mp4');
    expect(mediaOnce).toContain('token=tok-abc123');
    expect(mediaOnce).not.toContain('account=');
    expect(api.decorateLocalMediaUrl(mediaOnce)).toBe(mediaOnce);
    expect(api.decorateLocalMediaUrl('https://example.com/pic.png')).toBe('https://example.com/pic.png');
  } finally {
    delete (window as unknown as { __feitianLocalToken?: string }).__feitianLocalToken;
  }
});

it('propagates offline storage errors and shows real reason on resume failure', async () => {
  await boot();
  override = url => url === '/local/offline' ? json({ error: '磁盘读取失败', errorCode: 'io_error' }, 500) : undefined;
  await expect(api.getOfflineRecords()).rejects.toMatchObject({ name: 'LocalStorageError', errorCode: 'io_error' });

  override = url => url === '/local/offline/resume' ? json({ error: '分片已损坏，需重新下载', errorCode: 'cannot_resume' }, 409) : undefined;
  await expect(api.resumeOfflineDownload('L')).rejects.toMatchObject({ name: 'LocalStorageError', errorCode: 'cannot_resume' });

  app.toast.mockClear();
  app.buildHomeProps().onResumeOffline('L');
  await settle();
  expect(app.toast).toHaveBeenCalledWith('分片已损坏，需重新下载', 'error');
});

it('keeps mini-player alive when opening Settings from home on desktop, but dismisses it on Android', async () => {
  await boot();
  const dismissSpy = vi.spyOn(app, 'dismissMiniPlayer').mockImplementation(() => {});
  const handleNavSpy = vi.spyOn(app, 'handleNavSelect').mockImplementation(() => {});

  // Desktop: mini-player must stay visible when navigating to Settings from home
  app.screen = 'home';
  app.nav = 'courses';
  app.openSettingsView();
  expect(dismissSpy).not.toHaveBeenCalled();
  expect(handleNavSpy).toHaveBeenCalledWith('settings');

  // Android: mini-player is dismissed so portrait Settings stays unobstructed
  dismissSpy.mockClear();
  handleNavSpy.mockClear();
  (window as unknown as { AndroidNative?: { postMessage: (msg: string) => void } }).AndroidNative = {
    postMessage: () => {},
  };
  try {
    app.openSettingsView();
    expect(dismissSpy).toHaveBeenCalledWith(false);
    expect(handleNavSpy).toHaveBeenCalledWith('settings');
  } finally {
    delete (window as unknown as { AndroidNative?: unknown }).AndroidNative;
  }
});
