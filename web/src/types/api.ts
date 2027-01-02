export type ThemeMode = 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export type NavSection = 'courses' | 'history' | 'favorites' | 'notes' | 'offline' | 'settings';
export type PlayerLayoutMode = 'pip' | 'split' | 'single';
export type VideoFitMode = 'contain' | 'cover' | 'fill';
export type EnhanceLevel = 'off' | 'text' | 'strong';
export type StreamRole = 'ppt' | 'teacher' | 'room';
export type PlayerSideTab = 'lectures' | 'transcript' | 'notes';
export type OfflineViewMode = 'ppt' | 'teacher' | 'dual';
export type OfflineQuality = 'original' | '720p' | '540p' | '480p';

export interface UserInfo {
  id: string;
  userName: string;
  orgaName: string;
  roleName?: string;
}

export interface TermInfo {
  id: string;
  acyeCode: string;
  acteTerm: number;
  currentTerm: boolean;
  label: string;
}

export interface CourseItem {
  teclId: string;
  latestCourId: string;
  subjName: string;
  teacNames: string;
  clroName: string;
  acteId: string;
  courTimes: number;
  courPlayCount: number;
  hasAiTranscript: boolean;
  hasPptSlice: boolean;
  coverUrl?: string;
  coverSeed: number;
  updateTime: string;
  totalDurationSec?: number; // exact summed duration in seconds when known
  durationEstimated?: boolean; // true if estimated from courTimes * 45min
  // Local/derived state
  watchedLectures: number;
  lastProgressSec: number;
  lastDurationSec: number;
  lastLectureTitle: string;
  lastCourId: string;
}

export interface LectureItem {
  courId: string;
  teclId: string;
  title: string;
  letiNumber: number;
  courBeginTime: string;
  courEndTime: string;
  clroName: string;
  durationSec: number;
  hasAi: boolean;
  hasPpt: boolean;
}

export interface VodStream {
  role: StreamRole;
  label: string;
  viewNum: number;
  vodId: string;
  rawUrl: string;
  playUrl: string;
  durationSec: number;
  isHls: boolean;
  hasAudio?: boolean;
}

export interface VodDetail {
  courId: string;
  subjName: string;
  title: string;
  teacherName: string;
  clroName: string;
  beginTime: string;
  endTime: string;
  durationSec: number;
  lastPlayTime: number;
  streams: VodStream[];
  hasAiTranscript: boolean;
}

export interface TranscriptLine {
  bgMs: number;
  edMs: number;
  timeSec: number;
  text: string;
}

export interface TranscriptData {
  paragraphs: TranscriptLine[];
  cues: TranscriptLine[];
}

export interface HeatmapPoint {
  timeSec: number;
  count: number;
  norm: number; // 0..1
}

export interface SummarySection {
  title: string;
  content: string;
  timeSec?: number;
  endTimeSec?: number;
  points?: Array<{ label: string; timeSec?: number }>;
}

export interface CoursewareFile {
  name: string;
  url: string;
  sizeText?: string;
  kind: 'ppt-pdf' | 'file';
}

export interface LectureNote {
  id: string;
  courId: string;
  teclId?: string;
  courseName?: string;
  teacherName?: string;
  timeSec: number;
  text: string;
  imageName?: string;
  imageUrl?: string;
  slideTitle?: string;
  createdAt: number;
}

export interface OfflineRecord {
  courId: string;
  teclId: string;
  courseName: string;
  lectureTitle: string;
  teacherName: string;
  fileName: string;
  localUrl: string;
  secondaryFileName?: string;
  secondaryLocalUrl?: string;
  viewMode?: OfflineViewMode;
  viewLabel?: string;
  quality?: OfflineQuality;
  qualityLabel?: string;
  actualResolution?: string;
  speedBytesPerSec?: number;
  stage?: string;
  progress: number; // 0..1
  status: 'downloading' | 'paused' | 'done' | 'error';
  totalBytes: number;
  receivedBytes: number;
  error?: string;
  createdAt: number;
  courBeginTime?: string;
  durationSec?: number;
  primaryRole?: StreamRole;
  secondaryRole?: StreamRole;
  primaryHasAudio?: boolean;
  secondaryHasAudio?: boolean;
  primaryUrl?: string;
  secondaryUrl?: string;
  audioUrl?: string;
}

export interface LegacyDataSummary {
  hasUnclaimed: boolean;
  claimedBy?: string;
  dismissed?: boolean;
  canSupplement?: boolean;
  previousIncomplete?: boolean;
  failedItems?: string[];
  notesCount: number;
  offlineCount: number;
  searchIndexCount: number;
  hasLearningPrefs: boolean;
}

export interface NativeAccountInfo {
  id: string;
  userName: string;
  orgaName: string;
  updatedAt?: number;
}

export interface NativeAccountState {
  sessionId?: string;
  activeUserId: string | null;
  lastActiveAccount: NativeAccountInfo | null;
  knownAccounts: NativeAccountInfo[];
  legacyData: LegacyDataSummary;
}

export interface MarkdownExportResult {
  saved: boolean;
  cancelled?: boolean;
  error?: string;
  imagesCopied?: number;
}

export interface WatchProgressEntry {
  courId: string;
  teclId: string;
  courseName: string;
  lectureTitle: string;
  teacherName: string;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  updatedAt: number;
}

export interface FavoriteLectureEntry {
  courId: string;
  teclId: string;
  courseName: string;
  lectureTitle: string;
  teacherName: string;
  remark: string;
  positionSec: number;
  durationSec: number;
  savedAt: number;
}

export interface AppUpdateState {
  status: 'idle' | 'checking' | 'up_to_date' | 'available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  message?: string;
}

export interface AppPrefs {
  theme: ThemeMode;
  favorites: string[]; // teclId[] pinned whole courses
  favoriteLectures: FavoriteLectureEntry[]; // bookmarked specific lectures with remarks
  courseRemarks: Record<string, string>; // teclId -> remark
  defaultSpeed: number;
  subtitleEnabled: boolean;
  sidebarOpen: boolean;
  layoutMode: PlayerLayoutMode;
  videoFit: VideoFitMode;
  enhanceLevel: EnhanceLevel;
  audioEnhance: boolean;
  autoCheckUpdate?: boolean;
  videoPreload?: boolean;
  onboardingCompleted?: boolean;
  watchProgress: Record<string, WatchProgressEntry>; // keyed by courId
}
