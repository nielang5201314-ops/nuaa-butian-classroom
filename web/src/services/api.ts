import type {
  AppPrefs,
  CourseItem,
  CoursewareFile,
  HeatmapPoint,
  LectureItem,
  LectureNote,
  MarkdownExportResult,
  NativeAccountState,
  OfflineQuality,
  OfflineRecord,
  OfflineViewMode,
  SummarySection,
  TermInfo,
  TranscriptData,
  TranscriptLine,
  UserInfo,
  VodDetail,
  VodStream,
  WatchProgressEntry,
} from '../types/api.ts';
import type { CourseKnowledgeIndex } from './knowledgeSearch.ts';
import { buildClientDiagnosticsPayload, clearClientDiagnosticLogs, logDiag, redactDiagnosticText } from './diagnostics.ts';
import { isNativeHost, postNative } from './theme.ts';
import { classifyStreamRole, formatLectureTitle, getTermLabel, hashString } from '../utils/format.ts';

let cachedMediaHost = 'https://vodserver.nuaa.edu.cn';
let mediaHostFetched = false;
let mediaHostPromise: Promise<string> | null = null;

async function ensureMediaHost(): Promise<string> {
  if (mediaHostFetched) return cachedMediaHost;
  if (mediaHostPromise) return mediaHostPromise;
  mediaHostPromise = (async () => {
    let fetchedOk = false;
    try {
      const raw = await fetchJson<unknown>('/api/v1/config/vodNmediaConfigInfo?keyList[]=TyVodNmedia');
      const d = unwrapPayload<Record<string, unknown>>(raw);
      const val = d?.TyVodNmedia ?? (Array.isArray(d) ? (d[0] as Record<string, unknown>)?.value : undefined);
      if (typeof val === 'string' && val.trim().startsWith('http')) {
        cachedMediaHost = val.trim().replace(/\/+$/, '');
      }
      fetchedOk = true;
    } catch {
      // Keep default https://vodserver.nuaa.edu.cn and retry next time
    } finally {
      if (fetchedOk) mediaHostFetched = true;
      mediaHostPromise = null;
    }
    return cachedMediaHost;
  })();
  return mediaHostPromise;
}

export function warmMediaHost(): Promise<string> {
  return ensureMediaHost();
}

function resolveCoverUrl(rawCover: unknown, mediaHost: string): string | undefined {
  if (typeof rawCover !== 'string') return undefined;
  const trimmed = rawCover.trim();
  if (!trimmed) return undefined;
  const abs = trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? trimmed
    : `${mediaHost.replace(/\/+$/, '')}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
  return rewriteMediaUrl(abs);
}

export class AuthRequiredError extends Error {
  constructor(message = '需要登录统一身份认证') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

export class ForbiddenError extends Error {
  constructor(message = '当前账号无权访问此资源 (403)') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class InvalidResponseError extends Error {
  constructor(message = '服务器响应格式异常') {
    super(message);
    this.name = 'InvalidResponseError';
  }
}

export class NetworkUnavailableError extends Error {
  constructor(message = '当前无法连接校园网或服务器') {
    super(message);
    this.name = 'NetworkUnavailableError';
  }
}

export class LocalStorageError extends Error {
  public readonly statusCode: number;
  public readonly errorCode?: string;

  constructor(message: string, statusCode = 500, errorCode?: string) {
    super(message);
    this.name = 'LocalStorageError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export interface ApiResult<T> {
  ok: boolean;
  data: T;
  authRequired?: boolean;
  error?: string;
}

export const DEFAULT_PREFS: AppPrefs = {
  theme: 'system',
  favorites: [],
  favoriteLectures: [],
  courseRemarks: {},
  defaultSpeed: 1.0,
  subtitleEnabled: true,
  sidebarOpen: true,
  layoutMode: 'pip',
  videoFit: 'contain',
  enhanceLevel: 'off',
  audioEnhance: false,
  autoCheckUpdate: true,
  videoPreload: true,
  onboardingCompleted: false,
  watchProgress: {},
};

// Lightweight 10-minute in-memory API cache for instant lecture switching
const sessionCache = new Map<string, { expires: number; value: unknown }>();
let sessionCacheEpoch = 0;
let activeAccount: { userId: string; sessionId: string } | null = null;
let bindingQueue = Promise.resolve();
const CACHE_TTL_MS = 10 * 60 * 1000;

export function getLocalAuthToken(): string {
  if (typeof window === 'undefined') return '';
  const tok = (window as unknown as { __feitianLocalToken?: unknown }).__feitianLocalToken;
  if (typeof tok === 'string' && tok.trim()) return tok.trim();
  try {
    const nativeToken = window.AndroidNative?.getLocalAuthToken?.();
    return typeof nativeToken === 'string' ? nativeToken.trim() : '';
  } catch {
    return '';
  }
}

export function decorateLocalMediaUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  const hashIdx = rawUrl.indexOf('#');
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : '';
  const noHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = noHash.indexOf('?');
  const path = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  const query = qIdx >= 0 ? noHash.slice(qIdx + 1) : '';

  const isProxyMedia = path === '/media' || path.startsWith('/media/');
  const isProtectedLocalAsset =
    path.startsWith('/local/note-image/') || path.startsWith('/local/offline-video/');
  if (!isProxyMedia && !isProtectedLocalAsset) return rawUrl;

  const params = new URLSearchParams(query);
  let changed = false;
  const tok = getLocalAuthToken();
  if (tok && params.get('token') !== tok) {
    params.set('token', tok);
    changed = true;
  }
  if (isProtectedLocalAsset && activeAccount) {
    if (!params.get('account')) {
      params.set('account', activeAccount.userId);
      changed = true;
    }
    if (!params.get('session')) {
      params.set('session', activeAccount.sessionId);
      changed = true;
    }
  }
  if (!changed) return rawUrl;
  const qs = params.toString();
  return `${path}${qs ? `?${qs}` : ''}${hash}`;
}

export function clearSessionCache(): void {
  activeAccount = null;
  sessionCacheEpoch += 1;
  sessionCache.clear();
}

function getCached<T>(key: string): T | undefined {
  const entry = sessionCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expires) {
    sessionCache.delete(key);
    return undefined;
  }
  return entry.value as T;
}

function setCached(key: string, value: unknown, epoch: number): void {
  if (epoch !== sessionCacheEpoch) return;
  sessionCache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
}

function unwrapPayload<T>(raw: unknown): T | null {
  if (raw == null || typeof raw !== 'object') return raw as T;
  const obj = raw as Record<string, unknown>;
  // The campus API sometimes wraps errors and "no data" in HTTP 200.
  const code = Number(obj.status ?? obj.code);
  const message = String(obj.message ?? obj.msg ?? '').trim();
  if (code === 401) throw new AuthRequiredError(message || undefined);
  if (code === 403) throw new ForbiddenError(message || undefined);
  if (code >= 400 && code < 600) {
    if (code === 500 && message === '暂无数据') return null;
    throw new InvalidResponseError(message || `服务返回错误 (${code})`);
  }
  if ('data' in obj && obj.data !== undefined) {
    return obj.data as T;
  }
  return raw as T;
}

function localFetch(url: string, init: RequestInit, expectedAccountId?: string | null): Promise<Response> {
  const headers = new Headers(init.headers);
  const tok = getLocalAuthToken();
  if (tok) {
    headers.set('X-Feitian-Token', tok);
  }
  if (url !== '/local/account' && expectedAccountId !== null) {
    if (expectedAccountId && expectedAccountId !== activeAccount?.userId) {
      return Promise.reject(new LocalStorageError('账号已切换', 409, 'account_mismatch'));
    }
    if (activeAccount) {
      headers.set('X-Feitian-Account', activeAccount.userId);
      headers.set('X-Feitian-Session', activeAccount.sessionId);
    }
  }
  return fetch(url, { ...init, headers });
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  expectedAccountId?: string | null,
  opts?: { diagnosticLevel?: 'warn' | 'error' | 'none' }
): Promise<T> {
  const isLocal = url.startsWith('/local/');
  const needsLocalToken = isLocal || url.startsWith('/api/') || url === '/api' || url.startsWith('/media');
  let res: Response;
  try {
    const tok = needsLocalToken ? getLocalAuthToken() : '';
    const options: RequestInit = {
      ...init,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(tok ? { 'X-Feitian-Token': tok } : {}),
        ...(init?.headers ?? {}),
      },
    };
    res = await (isLocal ? localFetch(url, options, expectedAccountId) : fetch(url, options));
  } catch (err) {
    if (err instanceof LocalStorageError) throw err;
    if (isLocal) throw new LocalStorageError('本地服务连接失败');
    throw new NetworkUnavailableError(err instanceof Error ? err.message : '网络请求失败');
  }

  if (res.status === 401) {
    throw new AuthRequiredError();
  }

  if (res.status === 403 && !isLocal) {
    const txt = await res.text().catch(() => '');
    let msg = '当前账号无权访问该资源 (403)';
    try {
      const parsed = JSON.parse(txt) as { error?: string; message?: string };
      if (parsed.error || parsed.message) msg = parsed.error || parsed.message || msg;
    } catch {
      // ignore
    }
    throw new ForbiddenError(msg);
  }

  if (!isLocal && (res.status === 502 || res.status === 503 || res.status === 504)) {
    const txt = await res.text().catch(() => '');
    let msg = `服务器暂时不可达 (${res.status})`;
    try {
      const parsed = JSON.parse(txt) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // ignore
    }
    throw new NetworkUnavailableError(msg);
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    let msg = `请求失败 (${res.status})`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(txt) as { error?: string; errorCode?: string };
      if (parsed.error) msg = parsed.error;
      if (parsed.errorCode) code = parsed.errorCode;
    } catch {
      // ignore
    }
    if (isLocal) {
      const detail = redactDiagnosticText(txt).replace(/\s+/g, ' ').trim().slice(0, 240);
      const level = opts?.diagnosticLevel ?? (res.status >= 500 ? 'error' : 'warn');
      if (level !== 'none') logDiag(level, 'local-api', `${url.split('?')[0]} -> HTTP ${res.status} (${code || 'unknown'})${detail ? ` body=${detail}` : ''}`);
      throw new LocalStorageError(msg, res.status, code);
    }
    const detail = redactDiagnosticText(txt).replace(/\s+/g, ' ').trim().slice(0, 240);
    const level = opts?.diagnosticLevel ?? (res.status >= 500 ? 'error' : 'warn');
    if (level !== 'none') logDiag(level, 'api', `${url.split('?')[0]} -> HTTP ${res.status}${detail ? ` body=${detail}` : ''}`);
    throw new Error(msg);
  }

  const text = await res.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new InvalidResponseError('服务器返回的 JSON 数据已损坏');
  }
}

function rewriteMediaUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('/media?') || rawUrl.startsWith('/local/')) {
    return decorateLocalMediaUrl(rawUrl);
  }
  return decorateLocalMediaUrl(`/media?url=${encodeURIComponent(rawUrl)}`);
}

// =========================================================================
// NUAA Feitian Cloud Classroom API (via local /api proxy)
// =========================================================================

export async function getCurrentUser(): Promise<UserInfo> {
  const raw = await fetchJson<unknown>('/api/v1/currentuser');
  const d = unwrapPayload<Record<string, unknown>>(raw);
  if (!d || !d.id) {
    throw new AuthRequiredError();
  }
  return {
    id: String(d.id),
    userName: String(d.userName ?? d.name ?? '同学'),
    orgaName: String(d.orgaName ?? '南京航空航天大学'),
    roleName: String(d.userRoleCode ?? ''),
  };
}

export async function getTerms(): Promise<TermInfo[]> {
  const raw = await fetchJson<unknown>('/api/v1/list/termYear?preferredEducationalLevel=1');
  const list = unwrapPayload<Array<Record<string, unknown>>>(raw);
  if (!Array.isArray(list)) return [];
  return list.map((t) => {
    const acyeCode = String(t.acyeCode ?? '');
    const acteTerm = Number(t.acteTerm ?? 1);
    return {
      id: String(t.id ?? ''),
      acyeCode,
      acteTerm,
      currentTerm: Boolean(t.currentTerm),
      label: getTermLabel(acyeCode, acteTerm),
    };
  });
}

export async function getCourseList(
  acteId: string,
  progressMap: Record<string, WatchProgressEntry>
): Promise<CourseItem[]> {
  const params = new URLSearchParams({
    acteId,
    'page.pageIndex': '1',
    'page.pageSize': '60',
    'page.orders[0].asc': 'false',
    'page.orders[0].field': 'courBeginTime',
    preferredEducationalLevel: '1',
  });
  const [mediaHost, raw] = await Promise.all([
    ensureMediaHost(),
    fetchJson<unknown>(`/api/v1/group_subject_vod_list/t-1?${params.toString()}`),
  ]);
  const page = unwrapPayload<{ records?: Array<Record<string, unknown>> }>(raw);
  const records = Array.isArray(page?.records) ? page.records : [];

  return records.map((r) => {
    const teclId = String(r.teclId ?? r.id ?? '');
    const subjName = String(r.subjName ?? r.teclName ?? '未命名课程');
    const courTimes = Number(r.courTimes ?? 0);
    const apiDurationSec = Number(r.totalVodTime ?? r.sumVodTime ?? r.totalTime ?? r.vodTime ?? r.courseDuration ?? 0);
    const totalDurationSec = apiDurationSec > 0 ? apiDurationSec : courTimes > 0 ? courTimes * 45 * 60 : 0;
    const durationEstimated = apiDurationSec <= 0 && courTimes > 0;
    const entries = Object.values(progressMap).filter((p) => p.teclId === teclId);
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const latest = entries[0];
    const watchedLectures = entries.filter((p) => p.completed || p.positionSec > 30).length;

    return {
      teclId,
      latestCourId: String(r.id ?? ''),
      subjName,
      teacNames: String(r.teacNames ?? ''),
      clroName: String(r.clroName ?? ''),
      acteId: String(r.acteId ?? acteId),
      courTimes,
      courPlayCount: Number(r.courPlayCount ?? r.playCount ?? 0),
      hasAiTranscript: Boolean(r.courTransferFlag),
      hasPptSlice: Number(r.coursePptSliceCount ?? 0) > 0,
      coverUrl: resolveCoverUrl(r.teclImgUrl, mediaHost),
      coverSeed: hashString(teclId || subjName),
      updateTime: String(r.updateTime ?? ''),
      totalDurationSec,
      durationEstimated,
      watchedLectures: Math.min(courTimes || watchedLectures, watchedLectures),
      lastProgressSec: latest?.positionSec ?? Number(r.playSecond ?? 0),
      lastDurationSec: latest?.durationSec ?? 0,
      lastLectureTitle: latest?.lectureTitle ?? '',
      lastCourId: latest?.courId ?? String(r.id ?? ''),
    };
  });
}

export interface AllTermsCourseResult {
  courses: CourseItem[];
  succeededTerms: TermInfo[];
  failedTerms: Array<{ term: TermInfo; error: string }>;
}

export async function getAllTermsCourseListDetailed(
  terms: TermInfo[],
  progressMap: Record<string, WatchProgressEntry>
): Promise<AllTermsCourseResult> {
  const realTerms = terms
    .filter((t) => t.id && t.id !== 'ALL')
    .sort((a, b) => {
      const yearCmp = b.acyeCode.localeCompare(a.acyeCode);
      if (yearCmp !== 0) return yearCmp;
      return (b.acteTerm || 0) - (a.acteTerm || 0);
    });
  if (!realTerms.length) return { courses: [], succeededTerms: [], failedTerms: [] };

  const settled = await Promise.all(realTerms.map(async term => {
    try {
      return { term, courses: await getCourseList(term.id, progressMap) };
    } catch (err) {
      if (err instanceof AuthRequiredError) throw err;
      return { term, error: err instanceof Error ? err.message : '请求失败' };
    }
  }));

  const seen = new Set<string>();
  const merged: CourseItem[] = [];
  const succeededTerms: TermInfo[] = [];
  const failedTerms: Array<{ term: TermInfo; error: string }> = [];
  settled.forEach(({ term, courses, error }) => {
    if (!courses) {
      failedTerms.push({ term, error: error || '请求失败' });
      return;
    }
    succeededTerms.push(term);
    for (const course of courses) {
      if (!course.teclId || seen.has(course.teclId)) continue;
      seen.add(course.teclId);
      merged.push(course);
    }
  });
  return { courses: merged, succeededTerms, failedTerms };
}

export async function getAllTermsCourseList(
  terms: TermInfo[],
  progressMap: Record<string, WatchProgressEntry>
): Promise<CourseItem[]> {
  const res = await getAllTermsCourseListDetailed(terms, progressMap);
  return res.courses;
}

export async function getRecentWatchRecords(): Promise<WatchProgressEntry[]> {
  try {
    const raw = await fetchJson<unknown>('/api/v1/list/recentWatchRecord', {
      method: 'POST',
      body: JSON.stringify({ page: { pageIndex: 1, pageSize: 30 } }),
    }, undefined, { diagnosticLevel: 'warn' });
    const d = unwrapPayload<{ list?: Array<Record<string, unknown>> }>(raw);
    const list = Array.isArray(d?.list) ? d.list : [];
    const results: WatchProgressEntry[] = [];
    for (const dayGroup of list) {
      const infoList = Array.isArray(dayGroup.courseInfoList)
        ? (dayGroup.courseInfoList as Array<Record<string, unknown>>)
        : [];
      for (const info of infoList) {
        const dto = (info.courseOfEsDto as Record<string, unknown> | undefined) ?? info;
        const courId = String(info.courId ?? dto.id ?? '');
        if (!courId) continue;
        const subjName = String(dto.subjName ?? dto.courName ?? '课程回放');
        const teclId = String(dto.teclId ?? '');
        const begin = String(dto.courBeginTime ?? '');
        const letiNum = Number(dto.letiNumber ?? 0);
        const clro = String(dto.clroName ?? '');
        const title = formatLectureTitle(String(dto.courName ?? ''), subjName, begin, letiNum, clro);
        results.push({
          courId,
          teclId,
          courseName: subjName,
          lectureTitle: title,
          teacherName: String(dto.teacNames ?? dto.teacherName ?? ''),
          positionSec: Number(info.playTime ?? info.lastPlayTime ?? dto.lastPlayTime ?? 0),
          durationSec: Number(info.vodTime ?? dto.vodTime ?? 3300),
          completed: false,
          updatedAt: Number(info.updateTime ?? info.watchTime ?? Date.now()),
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

export async function getLastPlayCourId(teclId: string): Promise<string | null> {
  try {
    const raw = await fetchJson<unknown>(
      `/api/v1/source/vod/lastPlayInfoByTeclId?teclId=${encodeURIComponent(teclId)}`
    );
    const d = unwrapPayload<Record<string, unknown>>(raw);
    return d?.courId ? String(d.courId) : null;
  } catch {
    return null;
  }
}

export async function getLectures(teclId: string): Promise<LectureItem[]> {
  const cacheKey = `lectures:${teclId}`;
  const cached = getCached<LectureItem[]>(cacheKey);
  if (cached) return cached;
  const epoch = sessionCacheEpoch;

  const params = new URLSearchParams({
    'page.pageIndex': '1',
    'page.pageSize': '1000',
    teclIds: teclId,
    'page.orders[0].asc': 'false',
    'page.orders[0].field': 'courBeginTime',
    schoolOpenStatusFlag: 'false',
  });
  const raw = await fetchJson<unknown>(`/api/v1/subject_vod_list_new?${params.toString()}`);
  const page = unwrapPayload<{ records?: Array<Record<string, unknown>> }>(raw);
  const records = Array.isArray(page?.records) ? page.records : [];

  const result = records.map((r, idx) => {
    const begin = String(r.courBeginTime ?? '');
    const end = String(r.courEndTime ?? '');
    let durationSec = 0;
    if (begin && end) {
      const t1 = Date.parse(begin.replace(/-/g, '/'));
      const t2 = Date.parse(end.replace(/-/g, '/'));
      if (Number.isFinite(t1) && Number.isFinite(t2) && t2 > t1) {
        durationSec = Math.round((t2 - t1) / 1000);
      }
    }
    if (durationSec <= 0) {
      durationSec = Number(r.vodTime ?? r.duration ?? 0);
    }
    const letiNumber = Number(r.letiNumber ?? records.length - idx);
    const clroName = String(r.clroName ?? '');
    return {
      courId: String(r.id ?? ''),
      teclId,
      title: formatLectureTitle(
        String(r.courName ?? r.letiName ?? ''),
        String(r.subjName ?? ''),
        begin,
        letiNumber,
        clroName
      ),
      letiNumber,
      courBeginTime: begin,
      courEndTime: end,
      clroName,
      durationSec,
      hasAi: Boolean(r.courTransferFlag),
      hasPpt: Number(r.coursePptSliceStatus ?? 0) > 0,
    };
  });
  setCached(cacheKey, result, epoch);
  return result;
}

export async function getVodDetail(courId: string, fallbackTeacher = ''): Promise<VodDetail> {
  const cacheKey = `vod:${courId}`;
  const cached = getCached<VodDetail>(cacheKey);
  if (cached) return cached;
  const epoch = sessionCacheEpoch;

  const raw = await fetchJson<unknown>(`/api/v1/course_vod_urls_new?courseId=${encodeURIComponent(courId)}`);
  const d = unwrapPayload<Record<string, unknown>>(raw);
  if (!d) throw new Error('未获取到视频流信息');

  const rawList = Array.isArray(d.courseVodViewList)
    ? (d.courseVodViewList as Array<Record<string, unknown>>)
    : [];

  const usedRoles = new Set<string>();
  const streams: VodStream[] = rawList
    .filter((item) => typeof item.url === 'string' && item.url.trim().length > 0)
    .map((item, idx) => {
      const viewNum = Number(item.viewNum ?? idx);
      const rawUrl = String(item.url);
      let { role, label } = classifyStreamRole(viewNum, String(item.message ?? ''), idx);
      if (usedRoles.has(role)) {
        if (!usedRoles.has('ppt')) { role = 'ppt'; label = 'PPT'; }
        else if (!usedRoles.has('teacher')) { role = 'teacher'; label = '教师/黑板'; }
        else { role = 'room'; label = '教室'; }
      }
      usedRoles.add(role);
      return {
        role,
        label,
        viewNum,
        vodId: String(item.vodId ?? idx),
        rawUrl,
        playUrl: rewriteMediaUrl(rawUrl),
        durationSec: Number(item.vodTime ?? 0),
        isHls: rawUrl.toLowerCase().includes('.m3u8'),
      };
    });

  // Sort predictably: ppt -> teacher -> room
  const order: Record<string, number> = { ppt: 0, teacher: 1, room: 2 };
  streams.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9));

  const durationSec = Math.max(0, ...streams.map((s) => s.durationSec));
  const subjName = String(d.subjName ?? '');
  const beginTime = String(d.courBeginTime ?? '');
  const clroName = String(d.classRoomName ?? '');
  const letiNumber = Number(d.letiNumber ?? 0);
  const result: VodDetail = {
    courId: String(d.id ?? courId),
    subjName,
    title: formatLectureTitle(
      String(d.courName ?? d.letiName ?? ''),
      subjName,
      beginTime,
      letiNumber,
      clroName
    ),
    teacherName: String(d.teacherName ?? fallbackTeacher ?? ''),
    clroName,
    beginTime,
    endTime: String(d.courEndTime ?? ''),
    durationSec,
    lastPlayTime: Number(d.lastPlayTime ?? 0),
    hasAiTranscript: Boolean(d.coureseTransferFlag ?? d.courTransferFlag),
    streams,
  };
  setCached(cacheKey, result, epoch);
  return result;
}

function mapRawTranscriptItems(list: Array<Record<string, unknown>>): TranscriptLine[] {
  return list
    .map((item) => {
      const bgMs = Number(item.bg ?? 0);
      const edMs = Number(item.ed ?? bgMs + 3000);
      const text = String(item.res ?? item.zh ?? '').trim();
      return { bgMs, edMs, timeSec: bgMs / 1000, text };
    })
    .filter((line) => line.text.length > 0);
}

export async function fetchTranscriptDataResult(courId: string): Promise<ApiResult<TranscriptData>> {
  const cacheKey = `trdata:${courId}`;
  const cached = getCached<TranscriptData>(cacheKey);
  if (cached) return { ok: true, data: cached };
  const epoch = sessionCacheEpoch;
  try {
    const raw = await fetchJson<unknown>(
      `/api/v1/course/ai/translate/${encodeURIComponent(courId)}?useOriginal=true`
    );
    const d = unwrapPayload<{
      afterAssemblyList?: Array<Record<string, unknown>>;
      beforeAssemblyList?: Array<Record<string, unknown>>;
    }>(raw);
    if (d === null) {
      return { ok: true, data: { paragraphs: [], cues: [] } };
    }
    const paragraphs = Array.isArray(d?.afterAssemblyList)
      ? mapRawTranscriptItems(d.afterAssemblyList)
      : [];
    const rawCues = Array.isArray(d?.beforeAssemblyList)
      ? mapRawTranscriptItems(d.beforeAssemblyList)
      : [];
    const result: TranscriptData = {
      paragraphs: paragraphs.length > 0 ? paragraphs : rawCues,
      cues: rawCues.length > 0 ? rawCues : paragraphs,
    };
    setCached(cacheKey, result, epoch);
    return { ok: true, data: result };
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      return { ok: false, authRequired: true, error: err.message, data: { paragraphs: [], cues: [] } };
    }
    return { ok: false, error: err instanceof Error ? err.message : '字幕请求失败', data: { paragraphs: [], cues: [] } };
  }
}

export async function getTranscriptData(courId: string): Promise<TranscriptData> {
  const res = await fetchTranscriptDataResult(courId);
  return res.data;
}

export interface ImportedTranscript {
  data: TranscriptData;
  name: string;
  updatedAt: number;
}

// v2 starts after timestamp-only imports were introduced. Legacy entries may
// contain synthetic three-second timings from the old plain-text fallback.
const IMPORTED_SUBTITLE_STORAGE_KEY = 'feitian_custom_subtitles_v2';

function normalizeImportedTranscriptLines(raw: unknown): TranscriptLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((line): TranscriptLine | null => {
      if (!line || typeof line !== 'object') return null;
      const candidate = line as Partial<TranscriptLine>;
      const timeSec = typeof candidate.timeSec === 'number' ? candidate.timeSec : NaN;
      const rawBgMs = typeof candidate.bgMs === 'number' ? candidate.bgMs : timeSec * 1000;
      const edMs = typeof candidate.edMs === 'number' ? candidate.edMs : rawBgMs + 3000;
      const text = typeof candidate.text === 'string' ? candidate.text.trim() : '';
      if (!text || !Number.isFinite(timeSec) || timeSec < 0 || !Number.isFinite(rawBgMs) || rawBgMs < 0 || !Number.isFinite(edMs)) return null;
      const startMs = Math.max(0, Math.round(timeSec * 1000));
      const endMs = Math.max(startMs + 250, Math.round(edMs));
      return { bgMs: startMs, edMs: endMs, timeSec: startMs / 1000, text };
    })
    .filter((line): line is TranscriptLine => Boolean(line))
    .sort((a, b) => a.timeSec - b.timeSec);
}

function readImportedSubtitleStore(): Record<string, ImportedTranscript> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(IMPORTED_SUBTITLE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed as Record<string, ImportedTranscript> : {};
  } catch {
    return {};
  }
}

export function loadImportedTranscript(courId: string): ImportedTranscript | null {
  const entry = readImportedSubtitleStore()[courId];
  if (!entry || !entry.data || !Array.isArray(entry.data.paragraphs)) return null;
  const paragraphs = normalizeImportedTranscriptLines(entry.data.paragraphs);
  if (paragraphs.length === 0) return null;
  const cues = normalizeImportedTranscriptLines(entry.data.cues);
  return {
    data: { paragraphs, cues: cues.length > 0 ? cues : paragraphs },
    name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : '自定义字幕',
    updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
  };
}

export function saveImportedTranscript(courId: string, data: TranscriptData, name: string): boolean {
  const paragraphs = normalizeImportedTranscriptLines(data.paragraphs);
  const cues = normalizeImportedTranscriptLines(data.cues);
  if (!courId || paragraphs.length === 0 || typeof localStorage === 'undefined') return false;
  try {
    const store = readImportedSubtitleStore();
    store[courId] = {
      data: { paragraphs, cues: cues.length > 0 ? cues : paragraphs },
      name: name || '自定义字幕',
      updatedAt: Date.now(),
    };
    localStorage.setItem(IMPORTED_SUBTITLE_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

export function clearImportedTranscript(courId: string): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    const store = readImportedSubtitleStore();
    delete store[courId];
    localStorage.setItem(IMPORTED_SUBTITLE_STORAGE_KEY, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

export async function getTranscript(courId: string): Promise<TranscriptLine[]> {
  const data = await getTranscriptData(courId);
  return data.paragraphs;
}

export async function getHeatmap(courId: string): Promise<HeatmapPoint[]> {
  const cacheKey = `hm:${courId}`;
  const cached = getCached<HeatmapPoint[]>(cacheKey);
  if (cached) return cached;
  const epoch = sessionCacheEpoch;
  try {
    const raw = await fetchJson<unknown>('/api/v1/data/getHeatmap', {
      method: 'POST',
      body: JSON.stringify({ courseId: courId }),
    });
    const list = unwrapPayload<Array<Record<string, unknown>>>(raw);
    if (!Array.isArray(list) || list.length === 0) return [];
    const maxCount = Math.max(1, ...list.map((p) => Number(p.count ?? 0)));
    const result = list.map((p) => {
      const count = Number(p.count ?? 0);
      return {
        timeSec: Number(p.time ?? 0),
        count,
        norm: Math.min(1, count / maxCount),
      };
    });
    setCached(cacheKey, result, epoch);
    return result;
  } catch {
    return [];
  }
}

export function extractSummarySections(raw: unknown): SummarySection[] {
  const collectMindmapPoints = (
    nodes: unknown
  ): Array<{ label: string; timeSec?: number; endTimeSec?: number; depth: number }> => {
    const flat: Array<{ label: string; timeSec?: number; endTimeSec?: number; depth: number }> = [];
    const walk = (arr: unknown, depth: number) => {
      if (!Array.isArray(arr)) return;
      for (const node of arr) {
        if (!node || typeof node !== 'object') continue;
        const obj = node as Record<string, unknown>;
        const label = typeof obj.label === 'string' ? obj.label.trim() : '';
        const ranges = Array.isArray(obj.timeRanges) ? (obj.timeRanges as Array<Record<string, unknown>>) : [];
        const firstRange = ranges[0];
        const start = typeof firstRange?.start === 'number' ? firstRange.start : undefined;
        const end = typeof firstRange?.end === 'number' ? firstRange.end : undefined;
        if (label) {
          flat.push({ label, timeSec: start, endTimeSec: end, depth });
        }
        if (Array.isArray(obj.children) && obj.children.length > 0) {
          walk(obj.children, depth + 1);
        }
      }
    };
    walk(nodes, 0);
    return flat;
  };

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const root = raw as Record<string, unknown>;
    const summaryObj =
      root.summary && typeof root.summary === 'object' ? (root.summary as Record<string, unknown>) : null;
    const mindmapObj =
      root.mindmap && typeof root.mindmap === 'object' ? (root.mindmap as Record<string, unknown>) : null;
    const mindmapNodes = Array.isArray(mindmapObj?.nodes) ? mindmapObj!.nodes : [];
    const allPoints = collectMindmapPoints(mindmapNodes);

    // 1. Prefer NUAA's real `summary.documentSkims` schema
    const skims = Array.isArray(summaryObj?.documentSkims)
      ? (summaryObj!.documentSkims as Array<Record<string, unknown>>)
      : [];
    if (skims.length > 0) {
      const result: SummarySection[] = [];
      for (const skim of skims) {
        const content = typeof skim.content === 'string' ? skim.content.trim() : '';
        const overview = typeof skim.overview === 'string' ? skim.overview.trim() : '';
        if (!content && !overview) continue;
        const ranges = Array.isArray(skim.timeRanges)
          ? (skim.timeRanges as Array<Record<string, unknown>>)
          : [];
        const firstRange = ranges[0];
        const timeSec = typeof firstRange?.start === 'number' ? firstRange.start : undefined;
        const endTimeSec = typeof firstRange?.end === 'number' ? firstRange.end : undefined;

        const matchedPoints: Array<{ label: string; timeSec?: number }> = [];
        if (timeSec !== undefined && endTimeSec !== undefined && allPoints.length > 0) {
          const seen = new Set<string>();
          for (const pt of allPoints) {
            if (pt.depth < 2 || pt.timeSec === undefined) continue;
            if (pt.timeSec >= timeSec - 5 && pt.timeSec <= endTimeSec + 5 && !seen.has(pt.label)) {
              seen.add(pt.label);
              matchedPoints.push({ label: pt.label, timeSec: pt.timeSec });
              if (matchedPoints.length >= 6) break;
            }
          }
        }

        result.push({
          title: overview || '章节总结',
          content: content || overview,
          timeSec,
          endTimeSec,
          ...(matchedPoints.length > 0 ? { points: matchedPoints } : {}),
        });
      }
      if (result.length > 0) return result;
    }

    // 2. Fall back to structured `mindmap.nodes` chapters
    if (mindmapNodes.length > 0) {
      const chapters: SummarySection[] = [];
      const topGroups: Array<Record<string, unknown>> = [];
      for (const n of mindmapNodes) {
        if (!n || typeof n !== 'object') continue;
        const obj = n as Record<string, unknown>;
        // If there is a single root node wrapping chapters, unwrap one level
        if (
          mindmapNodes.length === 1 &&
          Array.isArray(obj.children) &&
          obj.children.length > 0
        ) {
          for (const ch of obj.children) {
            if (ch && typeof ch === 'object') topGroups.push(ch as Record<string, unknown>);
          }
        } else {
          topGroups.push(obj);
        }
      }
      for (const grp of topGroups) {
        const title = typeof grp.label === 'string' && grp.label.trim() ? grp.label.trim() : '核心章节';
        const ranges = Array.isArray(grp.timeRanges)
          ? (grp.timeRanges as Array<Record<string, unknown>>)
          : [];
        const firstRange = ranges[0];
        const timeSec = typeof firstRange?.start === 'number' ? firstRange.start : undefined;
        const endTimeSec = typeof firstRange?.end === 'number' ? firstRange.end : undefined;
        const childPts = collectMindmapPoints(grp.children).filter((p) => p.depth <= 1);
        const contentLines = childPts.map((p) => `• ${p.label}`);
        chapters.push({
          title,
          content: contentLines.join('\n') || title,
          timeSec,
          endTimeSec,
          ...(childPts.length > 0
            ? { points: childPts.slice(0, 6).map((p) => ({ label: p.label, timeSec: p.timeSec })) }
            : {}),
        });
      }
      if (chapters.length > 0) return chapters;
    }
  }

  // 3. Generic fallback for any older/unexpected response shape
  const sections: SummarySection[] = [];
  const textify = (v: unknown): string => {
    if (v == null) return '';
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) {
      return v.map(textify).filter(Boolean).join('\n');
    }
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      for (const k of ['text', 'content', 'summary', 'description', 'desc', 'overview', 'value', 'res', 'zh', 'title']) {
        if (k in obj && typeof obj[k] === 'string' && (obj[k] as string).trim()) {
          return (obj[k] as string).trim();
        }
      }
      const nestedParts: string[] = [];
      for (const [k, val] of Object.entries(obj)) {
        if (['id', 'courseId', 'courId', 'status', 'code', 'timestamp', 'createTime', 'updateTime', 'tenantOrgCode'].includes(k)) continue;
        const txt = textify(val);
        if (txt && txt !== '[object Object]') nestedParts.push(txt);
      }
      return nestedParts.join('\n').trim();
    }
    return '';
  };

  const visit = (node: unknown, fallbackTitle: string) => {
    if (node == null) return;
    if (typeof node === 'string') {
      const t = node.trim();
      if (t) sections.push({ title: fallbackTitle, content: t });
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const title =
            (typeof obj.overview === 'string' && obj.overview.trim()) ||
            (typeof obj.title === 'string' && obj.title.trim()) ||
            (typeof obj.topic === 'string' && obj.topic.trim()) ||
            (typeof obj.name === 'string' && obj.name.trim()) ||
            (typeof obj.chapterName === 'string' && obj.chapterName.trim()) ||
            fallbackTitle;
          const timeVal =
            typeof obj.time === 'number'
              ? obj.time
              : typeof obj.bg === 'number'
                ? obj.bg / 1000
                : typeof obj.startTime === 'number'
                  ? (obj.startTime > 10000 ? obj.startTime / 1000 : obj.startTime)
                  : undefined;
          const body = textify(
            obj.summary ?? obj.content ?? obj.desc ?? obj.description ?? obj.text ?? obj.keyPoints ?? obj.points ?? obj.children
          );
          if (body) sections.push({ title, content: body, timeSec: timeVal });
        } else {
          const t = textify(item);
          if (t) sections.push({ title: fallbackTitle, content: t });
        }
      }
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      const listKeys = ['documentSkims', 'chapters', 'outline', 'keyPoints', 'points', 'sections', 'items', 'list', 'paragraphList', 'summaryList'];
      let matchedNested = false;
      for (const k of listKeys) {
        if (Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0) {
          visit(obj[k], fallbackTitle);
          matchedNested = true;
        }
      }
      if (matchedNested) return;

      for (const k of ['summary', 'textSummary', 'abstract', 'fullSummary', 'overview', 'content', 'text']) {
        if (k in obj && obj[k] != null) {
          const val = obj[k];
          if (typeof val === 'string' && val.trim()) {
            sections.push({ title: fallbackTitle, content: val.trim() });
            return;
          }
          if (typeof val === 'object') {
            visit(val, fallbackTitle);
            if (sections.length > 0) return;
          }
        }
      }
      const fallback = textify(obj);
      if (fallback) sections.push({ title: fallbackTitle, content: fallback });
    }
  };

  visit(raw, '课程总结');
  return sections.filter((s) => s.content.trim().length > 0 && !s.content.includes('[object Object]'));
}

export async function fetchAiSummaryResult(courId: string): Promise<ApiResult<SummarySection[]>> {
  const cacheKey = `sum:${courId}`;
  const cached = getCached<SummarySection[]>(cacheKey);
  if (cached) return { ok: true, data: cached };
  const epoch = sessionCacheEpoch;
  try {
    const raw = await fetchJson<unknown>(`/api/v1/course/ai/textSummary/${encodeURIComponent(courId)}`);
    const d = unwrapPayload<unknown>(raw);
    if (!d) return { ok: true, data: [] };
    const result = extractSummarySections(d);
    setCached(cacheKey, result, epoch);
    return { ok: true, data: result };
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      return { ok: false, authRequired: true, error: err.message, data: [] };
    }
    return { ok: false, error: err instanceof Error ? err.message : '总结请求失败', data: [] };
  }
}

export async function getAiSummary(courId: string): Promise<SummarySection[]> {
  const res = await fetchAiSummaryResult(courId);
  return res.data;
}

export async function getCourseware(courId: string): Promise<CoursewareFile[]> {
  const files: CoursewareFile[] = [];
  // Check AI PPT PDF availability (safe probe via JSON metadata)
  try {
    const tok = getLocalAuthToken();
    const res = await fetch(`/api/v1/course/ai/ppt/download/pdf?courseId=${encodeURIComponent(courId)}`, {
      method: 'HEAD',
      ...(tok ? { headers: { 'X-Feitian-Token': tok } } : {}),
    });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('pdf')) {
      files.push({
        name: `课程PPT_${courId}.pdf`,
        url: `/api/v1/course/ai/ppt/download/pdf?courseId=${encodeURIComponent(courId)}`,
        kind: 'ppt-pdf',
      });
    }
  } catch {
    // ignore
  }

  try {
    const raw = await fetchJson<unknown>('/api/v1/resource/upload/list', {
      method: 'POST',
      body: JSON.stringify({ courseId: courId }),
    });
    const list = unwrapPayload<Array<Record<string, unknown>>>(raw);
    if (Array.isArray(list)) {
      for (const item of list) {
        const name = String(item.fileName ?? item.name ?? '课程资料');
        const url = String(item.fileUrl ?? item.url ?? '');
        if (url) files.push({ name, url, kind: 'file' });
      }
    }
  } catch {
    // ignore
  }

  return files;
}

export async function sendKeepAlive(courId: string): Promise<void> {
  try {
    const tok = getLocalAuthToken();
    await fetch('/api/v1/vod/keepAlive', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(tok ? { 'X-Feitian-Token': tok } : {}),
      },
      body: JSON.stringify({ courseId: courId }),
    });
  } catch {
    // Best-effort heartbeat
  }
}

// =========================================================================
// Local Disk Persistence APIs (/local/* served by native Swift host)
// =========================================================================

export async function getNativeAccountState(): Promise<NativeAccountState | null> {
  try {
    await bindingQueue;
    return await fetchJson<NativeAccountState>('/local/account');
  } catch {
    return null;
  }
}

interface AccountBinding {
  userId: string | null;
  userName?: string;
  orgaName?: string;
  persistLastActive?: boolean;
  clearLastActive?: boolean;
}

// Serialize changes to the process-wide native binding. A late response must
// never install a previous account or revive a cancelled frontend session.
export function setNativeAccount(payload: AccountBinding): Promise<NativeAccountState> {
  const epoch = sessionCacheEpoch;
  const checkCurrent = () => {
    if (epoch !== sessionCacheEpoch) throw new LocalStorageError('账号已切换', 409, 'account_mismatch');
  };
  const operation = bindingQueue.then(async () => {
    checkCurrent();
    activeAccount = null;
    const state = await bindAccount(payload);
    checkCurrent();
    if (state.activeUserId && state.sessionId) activeAccount = { userId: state.activeUserId, sessionId: state.sessionId };
    return state;
  });
  bindingQueue = operation.then(() => {}, () => {});
  return operation;
}

async function bindAccount(payload: AccountBinding): Promise<NativeAccountState> {
  try {
    const state = await fetchJson<NativeAccountState>('/local/account', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const expected = payload.userId && payload.userId.trim() ? payload.userId.trim() : null;
    if (state?.activeUserId !== expected || typeof state.sessionId !== 'string' || !state.sessionId.trim()) {
      throw new LocalStorageError('原生账号绑定结果不一致', 409, 'account_mismatch');
    }
    return state;
  } catch (err) {
    if (isNativeHost() || (err instanceof LocalStorageError && err.errorCode === 'account_mismatch')) {
      throw new LocalStorageError('本地账号切换失败，请重试');
    }
    // Pure browser Vite dev fallback (no local native server)
    const fallback: NativeAccountState = {
      activeUserId: payload.userId,
      sessionId: 'preview',
      lastActiveAccount: payload.clearLastActive
        ? null
        : payload.userId && payload.persistLastActive
          ? { id: payload.userId, userName: payload.userName || '', orgaName: payload.orgaName || '' }
          : null,
      knownAccounts: [],
      legacyData: {
        hasUnclaimed: false,
        notesCount: 0,
        offlineCount: 0,
        searchIndexCount: 0,
        hasLearningPrefs: false,
      },
    };
    return fallback;
  }
}

export async function claimLegacyData(): Promise<{ claimed: boolean; backupDir?: string; legacyData?: NativeAccountState['legacyData']; failedItems?: string[] }> {
  return await fetchJson('/local/legacy-data/claim', { method: 'POST' });
}

export async function dismissLegacyData(): Promise<boolean> {
  try {
    const res = await fetchJson<{ ok?: boolean }>('/local/legacy-data/dismiss', { method: 'POST' });
    return Boolean(res.ok);
  } catch {
    return false;
  }
}

const sharedPrefKeys = ['theme', 'defaultSpeed', 'subtitleEnabled', 'sidebarOpen', 'layoutMode',
  'videoFit', 'enhanceLevel', 'audioEnhance', 'autoCheckUpdate', 'videoPreload', 'onboardingCompleted'] as const;

function sharedPreferences(prefs: Partial<AppPrefs>): Partial<AppPrefs> {
  return Object.fromEntries(sharedPrefKeys.filter(key => prefs[key] !== undefined).map(key => [key, prefs[key]]));
}

export async function loadSharedPrefs(): Promise<AppPrefs> {
  let prefs: Partial<AppPrefs> = {};
  try {
    prefs = await fetchJson<Partial<AppPrefs>>('/local/prefs?sharedOnly=1', undefined, null);
  } catch (err) {
    if (isNativeHost()) throw err;
    try {
      prefs = JSON.parse(localStorage.getItem('feitian_prefs_v2') || '{}');
    } catch {
      // A browser preview may not provide storage.
    }
  }
  return {
    ...DEFAULT_PREFS, ...sharedPreferences(prefs ?? {}),
    favorites: [], favoriteLectures: [], courseRemarks: {}, watchProgress: {},
  };
}

export async function loadPrefs(): Promise<AppPrefs> {
  try {
    const data = await fetchJson<Partial<AppPrefs>>('/local/prefs');
    return {
      ...DEFAULT_PREFS,
      ...data,
      favorites: Array.isArray(data.favorites) ? data.favorites : [],
      favoriteLectures: Array.isArray(data.favoriteLectures) ? data.favoriteLectures : [],
      courseRemarks: data.courseRemarks && typeof data.courseRemarks === 'object' ? data.courseRemarks : {},
      watchProgress: data.watchProgress && typeof data.watchProgress === 'object' ? data.watchProgress : {},
    };
  } catch (err) {
    if (isNativeHost()) {
      throw err instanceof Error ? err : new LocalStorageError('读取本地设置失败');
    }
    try {
      const saved = localStorage.getItem('feitian_prefs_v2');
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<AppPrefs>;
        return { ...DEFAULT_PREFS, ...parsed };
      }
    } catch {
      // ignore
    }
    return { ...DEFAULT_PREFS };
  }
}

export async function saveSharedPrefs(prefs: Partial<AppPrefs>): Promise<boolean> {
  const shared = sharedPreferences(prefs);
  if (!isNativeHost()) {
    try {
      const saved = localStorage.getItem('feitian_prefs_v2');
      const prev = saved ? JSON.parse(saved) as Record<string, unknown> : {};
      localStorage.setItem('feitian_prefs_v2', JSON.stringify({ ...prev, ...shared }));
    } catch {
      // ignore
    }
  }
  try {
    const res = await localFetch('/local/prefs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(shared),
    });
    return res.ok;
  } catch {
    return !isNativeHost();
  }
}

export async function savePrefs(prefs: AppPrefs): Promise<boolean> {
  if (!isNativeHost()) {
    try {
      localStorage.setItem('feitian_prefs_v2', JSON.stringify(prefs));
    } catch {
      // ignore
    }
  }
  try {
    const res = await localFetch('/local/prefs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs),
    });
    return res.ok;
  } catch {
    return !isNativeHost();
  }
}

export async function loadAllNotes(): Promise<LectureNote[]> {
  try {
    const data = await fetchJson<{ notes?: LectureNote[] }>('/local/notes');
    return Array.isArray(data.notes) ? data.notes : [];
  } catch (err) {
    if (isNativeHost()) return [];
    const all: LectureNote[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('feitian_notes_')) {
          const raw = localStorage.getItem(k);
          if (raw) {
            const arr = JSON.parse(raw) as LectureNote[];
            if (Array.isArray(arr)) all.push(...arr);
          }
        }
      }
    } catch {
      // ignore
    }
    return all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
}

export async function loadNotes(courId: string): Promise<LectureNote[]> {
  try {
    const data = await fetchJson<{ notes?: LectureNote[] }>(`/local/notes/${encodeURIComponent(courId)}`);
    return Array.isArray(data.notes) ? data.notes : [];
  } catch (err) {
    if (isNativeHost() || err instanceof LocalStorageError) {
      throw err instanceof Error ? err : new LocalStorageError('读取笔记失败');
    }
    try {
      const raw = localStorage.getItem(`feitian_notes_${courId}`);
      return raw ? (JSON.parse(raw) as LectureNote[]) : [];
    } catch {
      return [];
    }
  }
}

export async function createNote(
  courId: string,
  payload: {
    timeSec: number;
    text: string;
    slideTitle?: string;
    courseName?: string;
    teclId?: string;
    teacherName?: string;
    imageDataUrl?: string;
  },
  expectedAccountId?: string | null
): Promise<LectureNote> {
  try {
    const data = await fetchJson<{ note: LectureNote }>(
      `/local/notes/${encodeURIComponent(courId)}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      expectedAccountId
    );
    if (!data.note || !data.note.id) {
      throw new LocalStorageError('笔记保存响应异常', 500, 'invalid_response');
    }
    return data.note;
  } catch (err) {
    // NEVER mask native host or HTTP 4xx/5xx failures with localStorage!
    if (isNativeHost() || err instanceof LocalStorageError) {
      throw err instanceof Error ? err : new LocalStorageError('保存笔记失败');
    }
    const note: LectureNote = {
      id: `note-${Date.now()}`,
      courId,
      teclId: payload.teclId,
      courseName: payload.courseName,
      teacherName: payload.teacherName,
      timeSec: payload.timeSec,
      text: payload.text,
      slideTitle: payload.slideTitle,
      imageUrl: payload.imageDataUrl,
      createdAt: Date.now(),
    };
    const existing = await loadNotes(courId);
    const updated = [note, ...existing];
    localStorage.setItem(`feitian_notes_${courId}`, JSON.stringify(updated));
    return note;
  }
}

export async function updateNote(
  courId: string,
  noteId: string,
  text: string,
  expectedAccountId?: string | null
): Promise<boolean> {
  try {
    await fetchJson<{ note: LectureNote }>(
      `/local/notes/${encodeURIComponent(courId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ id: noteId, text }),
      },
      expectedAccountId
    );
    return true;
  } catch (err) {
    if (isNativeHost() || err instanceof LocalStorageError) {
      throw err instanceof Error ? err : new LocalStorageError('更新笔记失败');
    }
    try {
      const existing = await loadNotes(courId);
      const updated = existing.map((n) => (n.id === noteId ? { ...n, text } : n));
      localStorage.setItem(`feitian_notes_${courId}`, JSON.stringify(updated));
      return true;
    } catch {
      return false;
    }
  }
}

export async function deleteNote(
  courId: string,
  noteId: string,
  expectedAccountId?: string | null
): Promise<void> {
  try {
    await fetchJson<{ ok?: boolean }>(
      `/local/notes/${encodeURIComponent(courId)}?id=${encodeURIComponent(noteId)}`,
      {
        method: 'DELETE',
      },
      expectedAccountId
    );
  } catch (err) {
    if (isNativeHost() || err instanceof LocalStorageError) {
      throw err instanceof Error ? err : new LocalStorageError('删除笔记失败');
    }
    const existing = await loadNotes(courId);
    const filtered = existing.filter((n) => n.id !== noteId);
    localStorage.setItem(`feitian_notes_${courId}`, JSON.stringify(filtered));
  }
}

export async function exportTextFile(
  filename: string,
  content: string,
  title = '导出字幕文件'
): Promise<boolean> {
  try {
    const res = await localFetch('/local/export-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, content, title }),
    });
    if (res.ok) {
      const d = (await res.json()) as { saved?: boolean };
      return Boolean(d.saved);
    }
  } catch {
    // Fallback browser download
  }
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}

export interface OfflineCacheDirInfo {
  customDir: string | null;
  effectiveDir: string;
  defaultDir: string;
  isCustom: boolean;
  changed?: boolean;
  cancelled?: boolean;
}

export async function getOfflineCacheDir(): Promise<OfflineCacheDirInfo> {
  return await fetchJson<OfflineCacheDirInfo>('/local/offline/cache-dir');
}

export async function pickOfflineCacheDir(): Promise<OfflineCacheDirInfo> {
  return await fetchJson<OfflineCacheDirInfo>('/local/offline/cache-dir/pick', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function resetOfflineCacheDir(): Promise<OfflineCacheDirInfo> {
  return await fetchJson<OfflineCacheDirInfo>('/local/offline/cache-dir/reset', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function exportDiagnosticLogs(extraMeta?: {
  theme?: string;
  screen?: string;
  isDemo?: boolean;
  offlineCount?: number;
}): Promise<{ saved: boolean; cancelled?: boolean }> {
  const payload = buildClientDiagnosticsPayload(extraMeta);
  if (!isNativeHost()) {
    const content = `${payload.clientSummary}\n\n----- 前端诊断日志 -----\n${payload.clientLogs || '(无)'}\n`;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `补天云课堂-诊断日志-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return { saved: true, cancelled: false };
  }
  return await fetchJson<{ saved: boolean; cancelled?: boolean }>('/local/diagnostics/export', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, null);
}

export async function clearDiagnosticLogs(): Promise<boolean> {
  clearClientDiagnosticLogs();
  if (!isNativeHost()) return true;
  try {
    await fetchJson<{ ok: boolean }>('/local/diagnostics', { method: 'DELETE' }, null);
    return true;
  } catch {
    return false;
  }
}

export async function openOfflineFolder(fileName?: string): Promise<boolean> {
  try {
    const res = await localFetch('/local/offline/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(fileName ? { fileName } : {}),
    });
    if (!res.ok) return false;
    const d = (await res.json()) as { ok?: boolean };
    return Boolean(d.ok);
  } catch {
    return false;
  }
}

export async function exportMarkdownFile(
  filename: string,
  content: string,
  imageNames: string[] = []
): Promise<MarkdownExportResult> {
  try {
    const res = await localFetch('/local/export-markdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, content, imageNames }),
    });
    const d = (await res.json().catch(() => ({}))) as MarkdownExportResult & { error?: string };
    if (res.ok) {
      return {
        saved: Boolean(d.saved),
        cancelled: Boolean(d.cancelled),
        error: d.error,
        imagesCopied: d.imagesCopied,
      };
    }
    return { saved: false, cancelled: false, error: d.error || `导出失败 (${res.status})` };
  } catch (err) {
    if (isNativeHost()) {
      return { saved: false, cancelled: false, error: err instanceof Error ? err.message : '导出 Markdown 失败' };
    }
  }
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return { saved: true, cancelled: false };
}

export async function exportNotesPdfFile(payload: {
  filename: string;
  courseName: string;
  lectureTitle: string;
  teacherName: string;
  notes: LectureNote[];
}): Promise<boolean> {
  try {
    const res = await localFetch('/local/export-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return false;
    const d = (await res.json()) as { saved?: boolean };
    return Boolean(d.saved);
  } catch {
    return false;
  }
}

export async function exportTextBatchFiles(payload: {
  folderName: string;
  title?: string;
  files: Array<{ filename: string; content: string }>;
}): Promise<number> {
  try {
    const res = await localFetch('/local/export-text-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return 0;
    const d = (await res.json()) as { savedCount?: number };
    return Number(d.savedCount ?? 0);
  } catch {
    return 0;
  }
}

export async function exportNotesHtmlFile(payload: {
  filename: string;
  courseName: string;
  lectureTitle: string;
  teacherName: string;
  notes: LectureNote[];
}): Promise<boolean> {
  try {
    const res = await localFetch('/local/export-html', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return false;
    const d = (await res.json()) as { saved?: boolean };
    return Boolean(d.saved);
  } catch {
    return false;
  }
}

export async function downloadPdfFile(url: string, filename: string): Promise<boolean> {
  let res: Response;
  try {
    res = await localFetch('/local/download-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, filename }),
    });
  } catch (err) {
    if (err instanceof LocalStorageError) throw err;
    throw new LocalStorageError('本地服务连接失败');
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    let msg = `课件下载失败 (${res.status})`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(txt) as { error?: string; errorCode?: string };
      if (parsed.error) msg = parsed.error;
      if (parsed.errorCode) code = parsed.errorCode;
    } catch {
      // ignore
    }
    throw new LocalStorageError(msg, res.status, code);
  }
  const d = (await res.json()) as { saved?: boolean };
  return Boolean(d.saved);
}

export async function getOfflineRecords(): Promise<OfflineRecord[]> {
  try {
    const data = await fetchJson<{ records?: OfflineRecord[] }>('/local/offline');
    return Array.isArray(data.records) ? data.records : [];
  } catch (err) {
    if (isNativeHost() || err instanceof LocalStorageError) throw err;
    return [];
  }
}

export async function startOfflineDownload(
  payload: {
    courId: string;
    teclId: string;
    courseName: string;
    lectureTitle: string;
    teacherName: string;
    primaryUrl: string;
    secondaryUrl?: string;
    teacherAudioUrl?: string;
    courBeginTime?: string;
    durationSec?: number;
    viewMode: OfflineViewMode;
    quality: OfflineQuality;
  },
  expectedAccountId?: string | null
): Promise<OfflineRecord | null> {
  const res = await fetchJson<{ record: OfflineRecord }>(
    '/local/offline/download',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    expectedAccountId
  );
  postNative({ type: 'offlineDownloadStarted' });
  return res.record;
}

export interface OfflineResumeUrls {
  primaryUrl?: string;
  secondaryUrl?: string;
  teacherAudioUrl?: string;
}

function buildOfflineResumeBody(courId: string, urls?: OfflineResumeUrls): Record<string, string> {
  const body: Record<string, string> = { courId };
  if (urls?.primaryUrl?.trim()) body.primaryUrl = urls.primaryUrl.trim();
  if (urls?.secondaryUrl?.trim()) body.secondaryUrl = urls.secondaryUrl.trim();
  if (urls?.teacherAudioUrl?.trim()) body.teacherAudioUrl = urls.teacherAudioUrl.trim();
  return body;
}

export async function retryOfflineDownload(courId: string, urls?: OfflineResumeUrls): Promise<OfflineRecord | null> {
  const res = await fetchJson<{ record: OfflineRecord }>('/local/offline/retry', {
    method: 'POST',
    body: JSON.stringify(buildOfflineResumeBody(courId, urls)),
  });
  return res.record;
}

export async function pauseOfflineDownload(courId: string): Promise<OfflineRecord | null> {
  const res = await fetchJson<{ record: OfflineRecord }>('/local/offline/pause', {
    method: 'POST',
    body: JSON.stringify({ courId }),
  });
  return res.record;
}

export async function resumeOfflineDownload(courId: string, urls?: OfflineResumeUrls): Promise<OfflineRecord | null> {
  const res = await fetchJson<{ record: OfflineRecord }>('/local/offline/resume', {
    method: 'POST',
    body: JSON.stringify(buildOfflineResumeBody(courId, urls)),
  });
  return res.record;
}

export interface MediaPreloadStatus {
  totalBytes: number;
  contiguousEndBytes: number;
  cachedBytes: number;
  active: boolean;
}

export async function configureMediaPreload(urls: string[], enabled: boolean): Promise<void> {
  if (!isNativeHost()) return;
  try {
    await localFetch('/local/media/preload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls, enabled }),
    });
  } catch {
    // Best-effort read-ahead cache hint
  }
}

export async function getMediaPreloadStatus(rawUrl: string): Promise<MediaPreloadStatus | null> {
  if (!isNativeHost() || !rawUrl) return null;
  try {
    const res = await localFetch(
      `/local/media/preload-status?url=${encodeURIComponent(rawUrl)}`,
      { method: 'GET' }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<MediaPreloadStatus>;
    return {
      totalBytes: Number(data.totalBytes || 0),
      contiguousEndBytes: Number(data.contiguousEndBytes || 0),
      cachedBytes: Number(data.cachedBytes || 0),
      active: Boolean(data.active),
    };
  } catch {
    return null;
  }
}

export async function removeOfflineRecord(courId: string): Promise<void> {
  await fetchJson(`/local/offline/${encodeURIComponent(courId)}`, { method: 'DELETE' });
}

export async function loadSearchIndex(): Promise<Record<string, CourseKnowledgeIndex>> {
  try {
    const data = await fetchJson<{ courses?: Record<string, CourseKnowledgeIndex> }>('/local/search-index');
    return data.courses && typeof data.courses === 'object' ? data.courses : {};
  } catch {
    if (isNativeHost()) return {};
    try {
      const saved = localStorage.getItem('feitian_search_index_v1');
      if (saved) {
        const parsed = JSON.parse(saved) as Record<string, CourseKnowledgeIndex>;
        return parsed && typeof parsed === 'object' ? parsed : {};
      }
    } catch {
      // ignore
    }
    return {};
  }
}

export async function saveCourseSearchIndex(
  teclId: string,
  index: CourseKnowledgeIndex
): Promise<boolean> {
  if (!teclId) return false;
  if (!isNativeHost()) {
    try {
      const raw = localStorage.getItem('feitian_search_index_v1');
      const all = raw ? (JSON.parse(raw) as Record<string, CourseKnowledgeIndex>) : {};
      all[teclId] = index;
      localStorage.setItem('feitian_search_index_v1', JSON.stringify(all));
    } catch {
      // ignore quota errors in browser preview
    }
  }
  try {
    const res = await localFetch(`/local/search-index/${encodeURIComponent(teclId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(index),
    });
    return res.ok;
  } catch {
    return !isNativeHost();
  }
}

export async function clearSearchIndex(): Promise<boolean> {
  if (!isNativeHost()) {
    try {
      localStorage.removeItem('feitian_search_index_v1');
    } catch {
      // ignore
    }
  }
  try {
    const res = await localFetch('/local/search-index', { method: 'DELETE' });
    return res.ok;
  } catch {
    return !isNativeHost();
  }
}
