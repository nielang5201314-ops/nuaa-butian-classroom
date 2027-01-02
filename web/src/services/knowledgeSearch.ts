import type {
  CourseItem,
  SummarySection,
  TranscriptLine,
} from '../types/api.ts';
import { escapeHtml, escapeRegex } from '../utils/format.ts';

export type LectureIndexStatus = 'indexed' | 'empty' | 'partial' | 'failed' | 'save_failed';

export interface IndexedLectureKnowledge {
  courId: string;
  title: string;
  courBeginTime: string;
  hasAi: boolean;
  status?: LectureIndexStatus;
  sourcesChecked?: boolean;
  error?: string;
  summary: Array<{ title: string; content: string; timeSec: number }>;
  transcript: Array<{ timeSec: number; text: string }>;
  updatedAt: number;
}

export interface CourseKnowledgeIndex {
  teclId: string;
  courseName: string;
  teacherName: string;
  lectures: Record<string, IndexedLectureKnowledge>;
  updatedAt: number;
}

export interface KnowledgeMatchHit {
  teclId: string;
  courseName: string;
  teacherName: string;
  courId: string;
  lectureTitle: string;
  courBeginTime: string;
  timeSec: number;
  source: 'summary' | 'transcript';
  text: string;
  snippet: string;
  score: number;
}

export interface IndexStats {
  indexedLectures: number;
  totalLectures: number;
  indexedCourses: number;
  totalCourses: number;
  emptyLectures: number;
  partialLectures: number;
  failedLectures: number;
}

export function getLectureIndexStatus(lec?: IndexedLectureKnowledge | null): LectureIndexStatus | null {
  if (!lec) return null;
  if (lec.status) return lec.status;
  if ((lec.summary?.length ?? 0) > 0 || (lec.transcript?.length ?? 0) > 0) return 'indexed';
  return 'empty';
}

export function isLectureIndexComplete(lec?: IndexedLectureKnowledge | null): boolean {
  const st = getLectureIndexStatus(lec);
  return st === 'indexed' || st === 'empty';
}

export interface KnowledgeIndexingState {
  running: boolean;
  done: number;
  total: number;
  currentCourseName?: string;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function extractCjkBigrams(text: string): string[] {
  const clean = text.toLowerCase().replace(/\s+/g, '');
  const bigrams = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) {
    const a = clean[i];
    const b = clean[i + 1];
    if (CJK_CHAR_RE.test(a) && CJK_CHAR_RE.test(b)) {
      bigrams.add(a + b);
    }
  }
  return [...bigrams];
}

export function buildSnippet(text: string, query: string, maxLen = 76): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;

  const lowerClean = clean.toLowerCase();
  const fullQ = query.trim().toLowerCase();
  let hitIdx = fullQ ? lowerClean.indexOf(fullQ) : -1;

  if (hitIdx < 0) {
    const tokens = tokenizeQuery(query);
    for (const tok of tokens) {
      const idx = lowerClean.indexOf(tok);
      if (idx >= 0) {
        hitIdx = idx;
        break;
      }
    }
  }

  if (hitIdx < 0) {
    const bigrams = extractCjkBigrams(query);
    for (const bg of bigrams) {
      const idx = lowerClean.indexOf(bg);
      if (idx >= 0) {
        hitIdx = idx;
        break;
      }
    }
  }

  if (hitIdx < 0) {
    return `${clean.slice(0, maxLen).trim()}…`;
  }

  const lead = Math.floor(maxLen * 0.32);
  let start = Math.max(0, hitIdx - lead);
  let end = start + maxLen;
  if (end > clean.length) {
    end = clean.length;
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export function highlightKnowledgeText(text: string, query: string): string {
  const safeText = escapeHtml(text);
  const rawQ = query.trim();
  if (!rawQ) return safeText;

  const terms = new Set<string>();
  const lowerText = text.toLowerCase();

  if (lowerText.includes(rawQ.toLowerCase())) {
    terms.add(rawQ);
  } else {
    const tokens = tokenizeQuery(rawQ);
    let anyTokenHit = false;
    for (const tok of tokens) {
      if (tok.length > 0 && lowerText.includes(tok)) {
        terms.add(tok);
        anyTokenHit = true;
      }
    }
    if (!anyTokenHit) {
      for (const bg of extractCjkBigrams(rawQ)) {
        if (lowerText.includes(bg)) {
          terms.add(bg);
        }
      }
    }
  }

  if (terms.size === 0) return safeText;

  const escapedTerms = [...terms]
    .sort((a, b) => b.length - a.length)
    .map((t) => escapeRegex(t));
  const re = new RegExp(`(${escapedTerms.join('|')})`, 'gi');
  let lastIdx = 0;
  let out = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!m[0]) { re.lastIndex++; continue; }
    out += escapeHtml(text.slice(lastIdx, m.index));
    out += `<mark class="ft-mark">${escapeHtml(m[0])}</mark>`;
    lastIdx = m.index + m[0].length;
  }
  out += escapeHtml(text.slice(lastIdx));
  return out;
}

function scoreTextMatch(
  text: string,
  fullQueryLower: string,
  tokens: string[],
  queryBigrams: string[],
  isSummary: boolean,
  allowFuzzy: boolean
): number {
  const lower = text.toLowerCase();
  if (!lower) return 0;

  if (fullQueryLower && lower.includes(fullQueryLower)) {
    return isSummary ? 100 : 60;
  }

  if (tokens.length > 1 && tokens.every((t) => lower.includes(t))) {
    return isSummary ? 80 : 52;
  }

  if (allowFuzzy && queryBigrams.length >= 2) {
    let matched = 0;
    for (const bg of queryBigrams) {
      if (lower.includes(bg)) matched++;
    }
    if (matched / queryBigrams.length >= 0.66) {
      return 30;
    }
  }

  return 0;
}

export function searchKnowledgeIndex(
  indices: Record<string, CourseKnowledgeIndex>,
  query: string,
  opts?: {
    teclId?: string;
    maxPerLecture?: number;
    maxTotal?: number;
    dedupWindowSec?: number;
  }
): KnowledgeMatchHit[] {
  const rawQ = query.trim();
  if (rawQ.length < 1) return [];

  const fullQueryLower = rawQ.toLowerCase();
  const tokens = tokenizeQuery(rawQ);
  const compactLen = rawQ.replace(/\s+/g, '').length;
  const allowFuzzy = compactLen >= 4;
  const queryBigrams = allowFuzzy ? extractCjkBigrams(rawQ) : [];
  const maxPerLecture = opts?.maxPerLecture ?? 3;
  const maxTotal = opts?.maxTotal ?? 60;
  const dedupWindowSec = opts?.dedupWindowSec ?? 20;

  const targetCourses = opts?.teclId
    ? (indices[opts.teclId] ? [indices[opts.teclId]] : [])
    : Object.values(indices);

  const allHits: KnowledgeMatchHit[] = [];

  for (const course of targetCourses) {
    const lectures = Object.values(course.lectures || {});
    for (const lec of lectures) {
      const candidates: KnowledgeMatchHit[] = [];

      for (const s of lec.summary || []) {
        const joined = [s.title, s.content].filter(Boolean).join('：');
        const titleScore = scoreTextMatch(s.title || '', fullQueryLower, tokens, queryBigrams, true, allowFuzzy);
        const contentScore = scoreTextMatch(s.content || '', fullQueryLower, tokens, queryBigrams, true, allowFuzzy);
        const score = Math.max(titleScore, contentScore);
        if (score <= 0) continue;
        const snippetSource =
          titleScore >= contentScore && s.title ? `${s.title}${s.content ? ` — ${s.content}` : ''}` : joined;
        candidates.push({
          teclId: course.teclId,
          courseName: course.courseName,
          teacherName: course.teacherName,
          courId: lec.courId,
          lectureTitle: lec.title,
          courBeginTime: lec.courBeginTime || '',
          timeSec: Math.max(0, Number(s.timeSec) || 0),
          source: 'summary',
          text: snippetSource,
          snippet: buildSnippet(snippetSource, rawQ),
          score,
        });
      }

      for (const line of lec.transcript || []) {
        const score = scoreTextMatch(line.text || '', fullQueryLower, tokens, queryBigrams, false, allowFuzzy);
        if (score <= 0) continue;
        candidates.push({
          teclId: course.teclId,
          courseName: course.courseName,
          teacherName: course.teacherName,
          courId: lec.courId,
          lectureTitle: lec.title,
          courBeginTime: lec.courBeginTime || '',
          timeSec: Math.max(0, Number(line.timeSec) || 0),
          source: 'transcript',
          text: line.text,
          snippet: buildSnippet(line.text, rawQ),
          score,
        });
      }

      if (candidates.length === 0) continue;

      // Sort lecture candidates by score desc, then earlier timestamp first
      candidates.sort((a, b) => b.score - a.score || a.timeSec - b.timeSec);

      const keptForLecture: KnowledgeMatchHit[] = [];
      for (const cand of candidates) {
        const dup = keptForLecture.some(
          (k) => Math.abs(k.timeSec - cand.timeSec) < dedupWindowSec
        );
        if (dup) continue;
        keptForLecture.push(cand);
        if (keptForLecture.length >= maxPerLecture) break;
      }

      allHits.push(...keptForLecture);
    }
  }

  allHits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateCmp = (b.courBeginTime || '').localeCompare(a.courBeginTime || '');
    if (dateCmp !== 0) return dateCmp;
    return a.timeSec - b.timeSec;
  });

  return allHits.slice(0, maxTotal);
}

export function computeIndexStats(
  courses: CourseItem[],
  indices: Record<string, CourseKnowledgeIndex>,
  teclId?: string,
  opts?: { scopeToCourses?: boolean }
): IndexStats {
  const tallyLectures = (idx?: CourseKnowledgeIndex) => {
    let complete = 0;
    let empty = 0;
    let partial = 0;
    let failed = 0;
    if (!idx) return { complete, empty, partial, failed };
    for (const lec of Object.values(idx.lectures || {})) {
      const st = getLectureIndexStatus(lec);
      if (st === 'indexed') complete++;
      else if (st === 'empty') { complete++; empty++; }
      else if (st === 'partial') partial++;
      else if (st === 'failed' || st === 'save_failed') failed++;
    }
    return { complete, empty, partial, failed };
  };

  if (teclId) {
    const course = courses.find((c) => c.teclId === teclId);
    const t = tallyLectures(indices[teclId]);
    const expectedLectures = course?.hasAiTranscript === false ? 0 : (course?.courTimes || 0);
    const totalLectures = Math.max(t.complete + t.partial + t.failed, expectedLectures);
    return {
      indexedLectures: t.complete,
      totalLectures,
      indexedCourses: t.complete > 0 ? 1 : 0,
      totalCourses: 1,
      emptyLectures: t.empty,
      partialLectures: t.partial,
      failedLectures: t.failed,
    };
  }

  let indexedLectures = 0;
  let totalLectures = 0;
  let indexedCourses = 0;
  let extraCourses = 0;
  let emptyLectures = 0;
  let partialLectures = 0;
  let failedLectures = 0;
  const counted = new Set<string>();

  for (const c of courses) {
    if (!c.teclId || counted.has(c.teclId)) continue;
    counted.add(c.teclId);
    const t = tallyLectures(indices[c.teclId]);
    indexedLectures += t.complete;
    emptyLectures += t.empty;
    partialLectures += t.partial;
    failedLectures += t.failed;
    const expectedLectures = c.hasAiTranscript === false ? 0 : (c.courTimes || 0);
    totalLectures += Math.max(t.complete + t.partial + t.failed, expectedLectures);
    if (t.complete > 0) indexedCourses++;
  }

  if (!opts?.scopeToCourses) {
    for (const [id, idx] of Object.entries(indices)) {
      if (counted.has(id)) continue;
      const t = tallyLectures(idx);
      const allCount = t.complete + t.partial + t.failed;
      if (allCount > 0) {
        counted.add(id);
        extraCourses++;
        indexedLectures += t.complete;
        emptyLectures += t.empty;
        partialLectures += t.partial;
        failedLectures += t.failed;
        totalLectures += allCount;
        if (t.complete > 0) indexedCourses++;
      }
    }
  }

  const totalCourses = opts?.scopeToCourses
    ? counted.size
    : counted.size > 0
      ? counted.size
      : extraCourses;

  return {
    indexedLectures,
    totalLectures,
    indexedCourses,
    totalCourses,
    emptyLectures,
    partialLectures,
    failedLectures,
  };
}

export function upsertLectureInIndex(
  indices: Record<string, CourseKnowledgeIndex>,
  meta: {
    teclId: string;
    courseName: string;
    teacherName: string;
    courId: string;
    lectureTitle: string;
    courBeginTime: string;
    hasAi: boolean;
    status?: LectureIndexStatus;
    sourcesChecked?: boolean;
    error?: string;
  },
  transcript: TranscriptLine[],
  summary: SummarySection[]
): CourseKnowledgeIndex {
  const existing = indices[meta.teclId];
  const prevLec = existing?.lectures?.[meta.courId];
  const now = Date.now();

  const compactSummary = summary
    .map((s) => {
      const pointText = s.points?.map((p) => p.label).filter(Boolean).join('、') || '';
      const content = [s.content?.trim() || '', pointText].filter(Boolean).join(' ').trim();
      return {
        title: (s.title || '').trim(),
        content,
        timeSec: typeof s.timeSec === 'number' && Number.isFinite(s.timeSec) ? Math.round(s.timeSec) : 0,
      };
    })
    .filter((s) => s.title || s.content);

  const compactTranscript = transcript
    .map((t) => ({
      timeSec: Math.max(0, Math.round(t.timeSec || 0)),
      text: (t.text || '').trim(),
    }))
    .filter((t) => t.text.length > 0);

  const mergedSummary = compactSummary.length > 0 ? compactSummary : (prevLec?.summary ?? []);
  const mergedTranscript = compactTranscript.length > 0 ? compactTranscript : (prevLec?.transcript ?? []);
  const computedStatus: LectureIndexStatus =
    meta.status ?? (mergedSummary.length > 0 || mergedTranscript.length > 0 ? 'indexed' : 'empty');

  const nextLec: IndexedLectureKnowledge = {
    courId: meta.courId,
    title: meta.lectureTitle || prevLec?.title || '课程回放',
    courBeginTime: meta.courBeginTime || prevLec?.courBeginTime || '',
    hasAi: meta.hasAi || mergedSummary.length > 0 || mergedTranscript.length > 0 || Boolean(prevLec?.hasAi),
    status: computedStatus,
    ...(meta.sourcesChecked ? { sourcesChecked: true } : {}),
    ...(meta.error ? { error: meta.error } : {}),
    summary: mergedSummary,
    transcript: mergedTranscript,
    updatedAt: now,
  };

  const courseIdx: CourseKnowledgeIndex = {
    teclId: meta.teclId,
    courseName: meta.courseName || existing?.courseName || '未命名课程',
    teacherName: meta.teacherName || existing?.teacherName || '',
    lectures: {
      ...(existing?.lectures ?? {}),
      [meta.courId]: nextLec,
    },
    updatedAt: now,
  };

  indices[meta.teclId] = courseIdx;
  return courseIdx;
}
