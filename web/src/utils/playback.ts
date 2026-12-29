import type { LectureItem, OfflineRecord, StreamRole, VodDetail, VodStream } from '../types/api.ts';

/**
 * Pure playback, offline metadata, audio-source selection, and transition-state helpers.
 * Kept free of DOM dependencies so both runtime and unit tests exercise the exact same logic.
 */

export function resolveAudioRole(
  streams: Array<{ role: StreamRole; hasAudio?: boolean }>
): StreamRole {
  if (!streams.length) return 'ppt';
  if (streams.length === 1) return streams[0].role;

  const teacher = streams.find((s) => s.role === 'teacher');
  const ppt = streams.find((s) => s.role === 'ppt');
  const anyWithAudio = streams.filter((s) => s.hasAudio === true);

  // If audio track metadata is known, prefer teacher when it has audio; otherwise pick the only stream with audio.
  if (anyWithAudio.length === 1) {
    return anyWithAudio[0].role;
  }
  if (teacher && teacher.hasAudio !== false) {
    return 'teacher';
  }
  if (ppt && ppt.hasAudio === true) {
    return 'ppt';
  }
  if (anyWithAudio.length > 0) {
    return anyWithAudio[0].role;
  }
  // When audio availability is unknown (legacy cache), default to teacher in dual-screen mode.
  if (teacher) return 'teacher';
  return streams[0].role;
}

export function buildLocalVodDetailFromOffline(rec: OfflineRecord): VodDetail {
  const streams: VodStream[] = [];
  const durationSec = typeof rec.durationSec === 'number' && Number.isFinite(rec.durationSec) && rec.durationSec > 0
    ? rec.durationSec
    : 0;

  const primaryRole: StreamRole =
    rec.primaryRole ?? (rec.viewMode === 'teacher' ? 'teacher' : 'ppt');
  const primaryLabel =
    primaryRole === 'teacher' ? '教师/黑板' : primaryRole === 'room' ? '教室' : 'PPT';

  streams.push({
    role: primaryRole,
    label: primaryLabel,
    viewNum: primaryRole === 'teacher' ? 2 : primaryRole === 'room' ? 3 : 5,
    vodId: `${rec.courId}-local-primary`,
    rawUrl: rec.localUrl,
    playUrl: rec.localUrl,
    durationSec,
    isHls: false,
    hasAudio: rec.primaryHasAudio,
  });

  if (rec.secondaryLocalUrl) {
    const secRole: StreamRole =
      rec.secondaryRole ?? (primaryRole === 'teacher' ? 'ppt' : 'teacher');
    const secLabel =
      secRole === 'teacher' ? '教师/黑板' : secRole === 'room' ? '教室' : 'PPT';
    streams.push({
      role: secRole,
      label: secLabel,
      viewNum: secRole === 'teacher' ? 2 : secRole === 'room' ? 3 : 5,
      vodId: `${rec.courId}-local-secondary`,
      rawUrl: rec.secondaryLocalUrl,
      playUrl: rec.secondaryLocalUrl,
      durationSec,
      isHls: false,
      hasAudio: rec.secondaryHasAudio,
    });
  }

  // Predictable ordering: ppt -> teacher -> room
  const order: Record<string, number> = { ppt: 0, teacher: 1, room: 2 };
  streams.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9));

  return {
    courId: rec.courId,
    subjName: rec.courseName || '离线课程',
    title: rec.lectureTitle || rec.courseName || '已缓存回放',
    teacherName: rec.teacherName || '',
    clroName: '',
    beginTime: rec.courBeginTime || '',
    endTime: '',
    durationSec,
    lastPlayTime: 0,
    streams,
    hasAiTranscript: false,
  };
}

export function buildOfflineLecturesForCourse(
  teclId: string,
  records: OfflineRecord[]
): LectureItem[] {
  const done = records.filter(
    (r) => r.status === 'done' && Boolean(r.localUrl) && (teclId ? r.teclId === teclId : true)
  );
  done.sort((a, b) => {
    if (a.courBeginTime && b.courBeginTime) {
      return b.courBeginTime.localeCompare(a.courBeginTime);
    }
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
  return done.map((r, idx) => ({
    courId: r.courId,
    teclId: r.teclId,
    title: r.lectureTitle || r.courseName || `已缓存课次 ${idx + 1}`,
    letiNumber: done.length - idx,
    courBeginTime: r.courBeginTime || '',
    courEndTime: '',
    clroName: '',
    durationSec: r.durationSec || 0,
    hasAi: false,
    hasPpt: (r.viewMode ?? 'ppt') !== 'teacher',
  }));
}

/**
 * Guards rapid lecture switching so an unloaded target lecture NEVER inherits
 * the previous lecture's watch progress, and stale media events are ignored.
 */
export class LectureTransitionTracker {
  private _loadedCourId = '';
  private _pendingCourId: string | null = null;
  private _isTransitioning = false;
  private _mediaGeneration = 0;

  constructor(initialCourId = '') {
    this._loadedCourId = initialCourId;
  }

  get loadedCourId(): string {
    return this._loadedCourId;
  }

  get pendingCourId(): string | null {
    return this._pendingCourId;
  }

  get isTransitioning(): boolean {
    return this._isTransitioning;
  }

  get mediaGeneration(): number {
    return this._mediaGeneration;
  }

  /**
   * Begins transitioning to `targetCourId`.
   * Returns the courId whose progress should be flushed right now, or null if
   * we were already mid-transition (so we MUST NOT save progress to an unloaded lecture).
   */
  beginTransition(targetCourId: string): { saveCourId: string | null; generation: number } {
    const saveCourId = !this._isTransitioning && this._loadedCourId ? this._loadedCourId : null;
    this._isTransitioning = true;
    this._pendingCourId = targetCourId;
    this._mediaGeneration += 1;
    return { saveCourId, generation: this._mediaGeneration };
  }

  commitLoaded(courId: string): number {
    this._loadedCourId = courId;
    this._pendingCourId = null;
    this._isTransitioning = false;
    this._mediaGeneration += 1;
    return this._mediaGeneration;
  }

  failTransition(): number {
    this._loadedCourId = '';
    this._pendingCourId = null;
    this._isTransitioning = true;
    this._mediaGeneration += 1;
    return this._mediaGeneration;
  }

  canSaveProgress(): boolean {
    return !this._isTransitioning && Boolean(this._loadedCourId);
  }

  isEventCurrent(generation: number): boolean {
    return generation === this._mediaGeneration;
  }

  shouldIgnoreLectureClick(courId: string): boolean {
    if (this._isTransitioning) {
      return this._pendingCourId === courId;
    }
    return this._loadedCourId === courId;
  }
}

/**
 * Tracks monotonic request tokens so only the latest async request may commit UI state.
 */
export class LatestRequestGuard {
  private seq = 0;

  next(): number {
    this.seq += 1;
    return this.seq;
  }

  invalidate(): void {
    this.seq += 1;
  }

  isLatest(token: number): boolean {
    return token === this.seq;
  }
}
