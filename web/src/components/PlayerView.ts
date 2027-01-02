import type Hls from 'hls.js';
import {
  clearImportedTranscript,
  configureMediaPreload,
  decorateLocalMediaUrl,
  getLocalAuthToken,
  getMediaPreloadStatus,
  loadImportedTranscript,
  saveImportedTranscript,
} from '../services/api.ts';
import { logDiag } from '../services/diagnostics.ts';
import type {
  CourseItem,
  CoursewareFile,
  EnhanceLevel,
  HeatmapPoint,
  LectureItem,
  LectureNote,
  OfflineQuality,
  OfflineViewMode,
  PlayerLayoutMode,
  PlayerSideTab,
  ResolvedTheme,
  StreamRole,
  SummarySection,
  TranscriptData,
  TranscriptLine,
  VideoFitMode,
  VodDetail,
  WatchProgressEntry,
} from '../types/api.ts';
import {
  buildMarkdownExport,
  escapeHtml,
  escapeRegex,
  formatCompactHours,
  formatLectureDateGroup,
  formatLectureTimeRange,
  formatShortDate,
  formatSpeed,
  formatTime,
  formatTranscriptAsSrt,
  formatTranscriptForCopy,
  safeFilename,
  SPEED_STEPS,
} from '../utils/format.ts';
import { LectureTransitionTracker, resolveAudioRole } from '../utils/playback.ts';
import { isAndroidPlatform, isNativeHost, isWindowsPlatform, modKeyLabel, postNative, renderWinControlsHtml } from '../services/theme.ts';
import {
  highlightKnowledgeText,
  searchKnowledgeIndex,
  type CourseKnowledgeIndex,
} from '../services/knowledgeSearch.ts';
import {
  clampSplitPercent,
  countTranscriptMatches,
  filterTranscript,
  findActiveTranscriptIndex,
  findNextLecture,
  getSubtitleChunkForTime,
  nextSpeedStep,
  shouldResyncSlave,
} from '../utils/sync.ts';
import { WebGLVideoRenderer, type CropRect } from '../utils/webglUpscaler.ts';
import { VocalEnhancer } from '../utils/audioEnhance.ts';
import { renderDemoCameraFrame, renderDemoPptFrame } from './covers.ts';
import { icons } from './icons.ts';
import { parseSubtitleFileText } from '../utils/subtitles.ts';

export interface PlayerControllerOptions {
  container: HTMLElement;
  course: CourseItem;
  lectures: LectureItem[];
  detail: VodDetail;
  transcript: TranscriptLine[];
  subtitleCues: TranscriptLine[];
  heatmap: HeatmapPoint[];
  notes: LectureNote[];
  summary: SummarySection[];
  courseware: CoursewareFile[];
  isLectureBookmarked: boolean;
  lectureRemark: string;
  isDemo: boolean;
  resolvedTheme: ResolvedTheme;
  initialLayout: PlayerLayoutMode;
  initialVideoFit: VideoFitMode;
  initialEnhanceLevel: EnhanceLevel;
  initialAudioEnhance: boolean;
  initialVideoPreload?: boolean;
  initialSpeed: number;
  initialSubtitles: boolean;
  initialSidebarOpen: boolean;
  initialFullscreen?: boolean;
  loadingStartedAt?: number;
  initialSeekSec?: number;
  lecturesLoading?: boolean;
  transcriptLoading?: boolean;
  summaryLoading?: boolean;
  coursewareLoading?: boolean;
  progressMap: Record<string, WatchProgressEntry>;
  offlineLocalUrl?: string;
  offlineSecondaryUrl?: string;
  cachedCourIds?: Set<string>;
  courseKnowledgeIndex?: CourseKnowledgeIndex;
  onBack: () => void;
  onSwitchLecture: (lecture: LectureItem, initialSeekSec?: number) => void;
  onEnsureCourseKnowledgeIndex: (forceNotify?: boolean) => Promise<void>;
  onToggleBookmarkLecture: (positionSec: number, durationSec: number) => void;
  onEditBookmarkRemark?: () => void;
  onSaveProgress: (entry: WatchProgressEntry) => void;
  onLayoutChange: (mode: PlayerLayoutMode) => void;
  onVideoFitChange: (fit: VideoFitMode) => void;
  onEnhanceChange: (level: EnhanceLevel) => void;
  onAudioEnhanceChange: (enabled: boolean) => void;
  onSpeedChange: (speed: number) => void;
  onSubtitleToggle: (enabled: boolean) => void;
  onSidebarToggle: (open: boolean) => void;
  onCreateNote: (payload: {
    courId: string;
    timeSec: number;
    text: string;
    slideTitle?: string;
    courseName?: string;
    teclId?: string;
    teacherName?: string;
    imageDataUrl?: string;
  }) => Promise<LectureNote>;
  onUpdateNote: (noteId: string, text: string, courId: string) => Promise<void>;
  onDeleteNote: (noteId: string, courId: string) => Promise<void>;
  onExportPdf: (filename: string, notes: LectureNote[]) => Promise<void>;
  onExportMarkdown: (filename: string, content: string, imageNames: string[]) => Promise<void>;
  onExportSubtitles: (filename: string, content: string) => Promise<void>;
  onDownloadPdf: (file: CoursewareFile) => Promise<void>;
  onBatchOfflineDownload: (lectures: LectureItem[], opts: { viewMode: OfflineViewMode; quality: OfflineQuality }) => Promise<void>;
  onBatchExportSubtitles: (lectures: LectureItem[], format: 'srt' | 'txt-time' | 'txt') => Promise<void>;
  onToast: (message: string, tone?: 'ok' | 'warn' | 'error') => void;
  onToggleFullscreen: () => void;
}

function renderStageBumperInnerHtml(startedAtMs?: number): string {
  const hasStart = typeof startedAtMs === 'number' && Number.isFinite(startedAtMs);
  const elapsed = hasStart ? Math.max(0, (performance.now() - startedAtMs) / 1000) : 0;
  const dotDelay = (offsetSec: number) =>
    ` style="animation-delay: -${((elapsed + offsetSec) % 1.2).toFixed(3)}s;"`;
  const shimmerDelay = ` style="animation-delay: -${(elapsed % 1.8).toFixed(3)}s;"`;

  return `
    <div class="relative flex items-center justify-center">
      <svg width="88" height="60" viewBox="0 0 96 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M22 56 A12 12 0 0 1 21.19 32.03 A11 11 0 0 1 37.63 20.55 A16 16 0 1 1 68.09 30.33 A13 13 0 1 1 71 56 Z" fill="#1F2024" stroke="#FFFFFF" stroke-width="4.2" stroke-linejoin="round" stroke-linecap="round"/>
        <circle class="ft-bili-dot" cx="34" cy="40" r="3.8" fill="#FFFFFF"${dotDelay(0)}/>
        <circle class="ft-bili-dot" cx="47" cy="40" r="3.8" fill="#FFFFFF"${dotDelay(1.0)}/>
        <circle class="ft-bili-dot" cx="60" cy="40" r="3.8" fill="#FFFFFF"${dotDelay(0.8)}/>
        <path d="M82 9.5 C82 14.3 83.7 16 88.5 16 C83.7 16 82 17.7 82 22.5 C82 17.7 80.3 16 75.5 16 C80.3 16 82 14.3 82 9.5 Z" fill="#FFFFFF"/>
      </svg>
    </div>
    <div class="ft-bili-shimmer text-[15px] font-semibold tracking-[0.06em] select-none"${shimmerDelay}>漏掉的课，补天帮你补回来</div>
  `;
}

export function renderPlayerLoadingShell(opts: {
  courseName: string;
  sidebarOpen: boolean;
  isFullscreen: boolean;
}): string {
  const isAndroid = isAndroidPlatform();
  const pendingPill = 'ft-tool-pill ft-tool-pill-pending inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium whitespace-nowrap shrink-0 text-fg-muted';
  return `
    <div class="ft-player-shell w-full h-full flex flex-col bg-bg text-fg overflow-hidden">
      <div class="ft-player-titlebar h-[28px] shrink-0 px-[84px] flex items-center justify-center mac-drag select-none">
        <h1 class="text-[12px] font-medium text-fg-muted truncate">
          <span class="text-fg font-semibold">${escapeHtml(opts.courseName)}</span><span class="text-fg-muted"> · 正在加载回放…</span>
        </h1>
      </div>

      <header class="ft-player-header ft-floating-toolbar ft-glass-toolbar ${isWindowsPlatform() ? 'h-[42px] pl-3.5 pr-0' : 'h-[40px] px-3.5'} shrink-0 flex items-center justify-between gap-2 win-drag">
        <div class="flex items-center gap-2 min-w-0">
          <button id="pLoadingBackBtn" type="button" class="win-no-drag ft-press inline-flex items-center gap-1 h-7 pl-2 pr-2.5 rounded-full text-[12px] font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors shrink-0 whitespace-nowrap" title="返回主页">
            ${icons.arrowLeft(14)}
            <span>返回</span>
          </button>
          <span id="pLoadingTitleText" class="${isWindowsPlatform() ? 'hidden md:inline max-w-[200px] lg:max-w-[280px] xl:max-w-[360px]' : opts.isFullscreen ? 'hidden xl:inline max-w-[260px]' : 'hidden'} text-[12px] font-medium text-fg-muted truncate">${escapeHtml(opts.courseName)}</span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0 h-full">
          <div class="win-no-drag ft-player-tool-group inline-flex items-center rounded-full p-0.5 shrink-0">
            <button type="button" disabled class="${pendingPill}" title="${isAndroid ? '截取当前画面保存为带图笔记' : '截取当前画面保存为带图笔记 (S)'}">
              ${icons.camera(13)}
              <span class="ft-tool-label">截图</span>
            </button>
            <button type="button" disabled class="${pendingPill}" title="${isAndroid ? '框选任意区域放大，点按缩放按钮还原' : '框选任意区域放大 (Z) · 按 Esc 还原'}">
              ${icons.crop(13)}
              <span class="ft-tool-label">自由缩放</span>
            </button>
          </div>
          <div class="win-no-drag ft-player-tool-group inline-flex items-center rounded-full p-0.5 shrink-0">
            <button type="button" disabled class="${pendingPill}" title="${isAndroid ? '搜索整门课知识点' : `搜索整门课知识点 (${modKeyLabel('K')})`}">
              ${icons.search(13)}
              <span class="ft-tool-label">搜知识点</span>
            </button>
            <button type="button" disabled class="${pendingPill}" title="查看本节 AI 课程总结">
              ${icons.sparkles(13)}
              <span class="ft-tool-label">AI 总结</span>
            </button>
            <button type="button" disabled class="${pendingPill}" title="查看或下载本节课件">
              ${icons.fileText(13)}
              <span class="ft-tool-label">课件</span>
            </button>
            <button type="button" disabled class="${pendingPill}" title="收藏本节">
              ${icons.star(13, false)}
              <span class="ft-tool-label">收藏</span>
            </button>
          </div>
          <button id="pLoadingSidebarToggle" type="button" class="win-no-drag ft-glass-control ft-press w-[30px] h-[30px] rounded-full flex items-center justify-center text-fg-muted hover:text-fg transition-colors shrink-0" title="收起/展开侧边栏">
            ${icons.panelRight(15)}
          </button>
          ${renderWinControlsHtml(true)}
        </div>
      </header>

      <div class="ft-player-body flex-1 min-h-0 flex overflow-hidden">
        <div class="ft-player-stage-wrap flex-1 min-w-0 min-h-0 flex flex-col px-4 pt-1.5 pb-3 overflow-hidden">
          <div class="flex-1 min-h-0 rounded-2xl overflow-hidden shadow-md ring-1 ring-black/10 dark:ring-white/10 flex flex-col items-center justify-center gap-3" style="background: #000000;">
            ${renderStageBumperInnerHtml()}
          </div>
        </div>

        <aside class="ft-player-sidebar ${opts.sidebarOpen ? '' : 'hidden'} w-[280px] lg:w-[300px] xl:w-[320px] 2xl:w-[340px] shrink-0 mb-3 mr-3 mt-1.5 ft-glass-surface rounded-[22px] flex flex-col overflow-hidden">
          <div class="shrink-0 p-3 pb-2">
            <div class="ft-player-seg grid grid-cols-3 p-1 rounded-full text-[12px]">
              <button type="button" class="ft-player-seg-active py-1.5 rounded-full font-medium cursor-default">课次目录</button>
              <button type="button" class="py-1.5 rounded-full font-medium text-fg-muted cursor-default">AI 字幕</button>
              <button type="button" class="py-1.5 rounded-full font-medium text-fg-muted cursor-default">笔记</button>
            </div>
          </div>
          <div class="flex-1 p-3 space-y-2.5 overflow-hidden">
            ${Array.from({ length: 6 }, () => `<div class="h-14 rounded-xl bg-surface-container animate-pulse"></div>`).join('')}
          </div>
        </aside>
      </div>
    </div>
  `;
}

export class PlayerController {
  private opts: PlayerControllerOptions;
  private layout: PlayerLayoutMode;
  private videoFit: VideoFitMode;
  private enhanceLevel: EnhanceLevel;
  private audioEnhance: boolean;
  private cropMode: 'off' | 'left55' | 'custom' = 'off';
  private customCrop: CropRect | null = null;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private resyncSuppressUntil = 0;
  private cropRenderer: WebGLVideoRenderer | null = null;
  private glRenderers = new Map<HTMLVideoElement, WebGLVideoRenderer>();
  private vocalEnhancer = new VocalEnhancer();
  private primaryRole: StreamRole = 'ppt';
  private secondaryRole: StreamRole = 'teacher';
  private singleRole: StreamRole = 'ppt';
  private splitPercent = 66;
  private pipSizePercent = 28;
  private sidebarOpen: boolean;
  private sideTab: PlayerSideTab = 'transcript';
  private speed: number;
  private subtitlesOn: boolean;
  private customTranscript: TranscriptData | null = null;
  private customSubtitleName = '';
  private fallbackTranscript: TranscriptData = { paragraphs: [], cues: [] };
  private muted = false;
  private volume = 0.85;
  private playbackBrightness = 1;
  private audioRole: StreamRole = 'teacher'; // NUAA puts mic audio on teacher camera stream
  private transcriptQuery = '';
  private transcriptMatchCursor = -1;
  private courseSearchQuery = '';
  private courseSearchOpen = false;
  private isCourseSearchComposing = false;
  private courseIndexProgressText = '';
  private isFullscreen: boolean;
  private currentTime = 0;
  private pendingInitialSeekSec: number | null = null;
  private duration = 0;
  private playing = false;
  private demoTimer: number | null = null;
  private progressSaveTimer: number | null = null;
  private hlsInstances: Hls[] = [];
  private destroyed = false;
  private keyHandler: (e: KeyboardEvent) => void;
  private docClickHandler: () => void;
  private pipWindowResizeHandler: () => void;
  private notes: LectureNote[];
  private lastActiveTranscriptIdx = -1;
  private wasPlayingBeforePause = false;
  private isTrComposing = false;
  private inMiniMode = false;
  private miniProgressCb: ((pct: number, playing: boolean) => void) | null = null;
  private autoFocusNoteId: string | null = null;
  private noteSaveTimers = new Map<string, { timer: number; flush: () => void }>();
  private suppressMediaPauseEvents = false;
  private userPickedSideTab = false;
  private openModalKind: 'summary' | 'courseware' | 'offline' | null = null;
  private stageLoadingHidden = false;
  private lectureBatchMode = false;
  private selectedLectureIds = new Set<string>();
  private cachedCourIds: Set<string>;
  private controlsHideTimer: number | null = null;
  private hoveringControls = false;
  private autoNextTimer: number | null = null;
  private autoNextRemaining = 0;
  private autoNextLecture: LectureItem | null = null;
  private playbackGestureIndicatorTimer: number | null = null;
  private isScrubbing = false;
  private isPipInteracting = false;
  private pipMirrorCanvas: HTMLCanvasElement | null = null;
  private pipMirrorRafId: number | null = null;
  private pipMirrorStopRaf1: number | null = null;
  private pipMirrorStopRaf2: number | null = null;
  private scrubOriginRatio = 0;
  private scrubLastX = 0;
  private scrubTiltResetTimer: number | null = null;
  private previewVideo: HTMLVideoElement | null = null;
  private previewCanvas: HTMLCanvasElement | null = null;
  private previewUrl = '';
  private previewFrameCache = new Map<number, string>();
  private previewDebounceTimer: number | null = null;
  private previewPendingBucket: number | null = null;
  private previewSeeking = false;
  private previewActiveBucket: number | null = null;
  private lecturesScrollTop = 0;
  private videoPreload = true;
  private preloadBufferedRatio = 0;
  private preloadPollTimer: number | null = null;
  private preloadActiveUrls: string[] = [];
  private nativeFloatingPipActive = false;

  private onToastAction: ((msg: string, tone?: 'ok' | 'warn' | 'error', action?: { label: string; onClick: () => void }) => void) | null = null;
  private transition: LectureTransitionTracker;
  private playbackStarted = false;

  // Persistent media elements (never recreated on layout switch!)
  private videoPpt: HTMLVideoElement | null = null;
  private videoTeacher: HTMLVideoElement | null = null;
  private videoRoom: HTMLVideoElement | null = null;

  constructor(opts: PlayerControllerOptions & {
    onToastAction?: (msg: string, tone?: 'ok' | 'warn' | 'error', action?: { label: string; onClick: () => void }) => void;
  }) {
    this.opts = opts;
    this.onToastAction = opts.onToastAction ?? null;
    this.transition = new LectureTransitionTracker(opts.detail.courId);
    this.layout = opts.initialLayout;
    this.videoFit = opts.initialVideoFit || 'contain';
    this.enhanceLevel = opts.initialEnhanceLevel || 'off';
    this.audioEnhance = Boolean(opts.initialAudioEnhance);
    this.videoPreload = opts.initialVideoPreload !== false;
    this.speed = opts.initialSpeed || 1.5;
    this.subtitlesOn = opts.initialSubtitles;
    this.sidebarOpen = opts.initialSidebarOpen;
    this.isFullscreen = Boolean(opts.initialFullscreen);
    this.notes = [...opts.notes];
    this.fallbackTranscript = { paragraphs: [...opts.transcript], cues: [...opts.subtitleCues] };
    const imported = loadImportedTranscript(opts.detail.courId);
    if (imported) {
      this.customTranscript = imported.data;
      this.customSubtitleName = imported.name;
      this.opts.transcript = [...imported.data.paragraphs];
      this.opts.subtitleCues = [...imported.data.cues];
      this.opts.transcriptLoading = false;
    }
    try {
      const savedPipSize = Number(localStorage.getItem('feitian_pip_size_v1'));
      if (Number.isFinite(savedPipSize)) this.pipSizePercent = Math.max(18, Math.min(48, savedPipSize));
    } catch { /* local storage may be unavailable in private previews */ }
    this.cachedCourIds = new Set(opts.cachedCourIds ?? []);
    this.duration = opts.detail.durationSec || (opts.isDemo ? 3301 : 0);

    if (typeof opts.initialSeekSec === 'number' && Number.isFinite(opts.initialSeekSec) && opts.initialSeekSec >= 0) {
      this.currentTime = this.duration > 0 ? Math.min(this.duration, opts.initialSeekSec) : opts.initialSeekSec;
    } else {
      const saved = opts.progressMap[opts.detail.courId]?.positionSec ?? opts.detail.lastPlayTime ?? 0;
      const maxSeek = this.duration > 15 ? this.duration - 15 : this.duration;
      this.currentTime = saved > 0 && (this.duration <= 0 || saved < maxSeek) ? saved : (opts.isDemo ? 18 * 60 + 24 : 0);
    }
    this.pendingInitialSeekSec = this.currentTime > 1 ? this.currentTime : null;

    // Default tab: transcript if available, otherwise lectures
    this.sideTab = opts.transcript.length > 0 ? 'transcript' : 'lectures';

    // Pick available stream roles & optimal audio source (supports dual offline + online!)
    this.selectInitialStreamRoles(opts.detail, Boolean(opts.offlineLocalUrl), Boolean(opts.offlineSecondaryUrl));

    this.keyHandler = (e) => this.handleKeyDown(e);
    this.docClickHandler = () => {
      this.opts.container.querySelector('#pSpeedMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pAudioMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pFitMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pEnhanceMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pCopySubMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pExportSubMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pExportNotesMenu')?.classList.add('hidden');
    };
    this.pipWindowResizeHandler = () => this.clampPipPosition();

    this.mount();
  }

  private selectInitialStreamRoles(detail: VodDetail, hasOfflinePrimary: boolean, hasOfflineSecondary: boolean): void {
    const streams = detail.streams;
    if (streams.length >= 2) {
      const roles = streams.map((s) => s.role);
      this.primaryRole = roles.includes('ppt') ? 'ppt' : roles[0];
      this.secondaryRole = roles.includes('teacher') && this.primaryRole !== 'teacher'
        ? 'teacher'
        : roles.find((r) => r !== this.primaryRole) ?? roles[0];
      this.audioRole = resolveAudioRole(streams);
      if (this.layout === 'single' && this.opts.initialLayout !== 'single') {
        this.layout = this.opts.initialLayout;
      }
      return;
    }
    if (streams.length === 1) {
      this.primaryRole = streams[0].role;
      this.singleRole = streams[0].role;
      this.audioRole = streams[0].role;
      this.layout = 'single';
      return;
    }
    if (hasOfflinePrimary) {
      this.primaryRole = 'ppt';
      this.singleRole = 'ppt';
      if (hasOfflineSecondary) {
        this.secondaryRole = 'teacher';
        this.audioRole = 'teacher';
      } else {
        this.audioRole = 'ppt';
        this.layout = 'single';
      }
    }
  }

  public isTransitioning(): boolean {
    return this.transition.isTransitioning;
  }

  public getLoadedCourId(): string {
    return this.transition.loadedCourId;
  }

  public updateTheme(theme: ResolvedTheme): void {
    this.opts.resolvedTheme = theme;
    if (this.opts.isDemo) {
      const pptSlot = this.opts.container.querySelector('[data-demo-stream="ppt"]');
      if (pptSlot) pptSlot.innerHTML = renderDemoPptFrame(this.opts.detail.title.split('·').pop()?.trim() || this.opts.detail.title, theme);
    }
    this.applyZoomTransform();
  }

  public setNotes(notes: LectureNote[]): void {
    if (this.destroyed || this.transition.isTransitioning) return;
    this.notes = [...notes];
    this.renderSidePanelContent();
    this.renderTimelineMarkers();
  }

  public setLectures(lectures: LectureItem[]): void {
    this.opts.lectures = lectures;
    this.opts.lecturesLoading = false;
    if (this.sideTab === 'lectures') {
      this.renderSidePanelContent();
    }
  }

  public setTranscriptData(paragraphs: TranscriptLine[], cues: TranscriptLine[]): void {
    this.fallbackTranscript = { paragraphs: [...paragraphs], cues: [...cues] };
    const active = this.customTranscript ?? this.fallbackTranscript;
    this.opts.transcript = [...active.paragraphs];
    this.opts.subtitleCues = [...(active.cues.length > 0 ? active.cues : active.paragraphs)];
    this.opts.transcriptLoading = false;
    if (this.opts.transcript.length === 0 && !this.userPickedSideTab && this.sideTab === 'transcript') {
      this.sideTab = 'lectures';
      this.syncSideTabs();
      this.renderSidePanelContent();
    } else if (this.sideTab === 'transcript') {
      this.renderSidePanelContent();
    }
    this.updateTimeDisplay();
  }

  public setHeatmap(heatmap: HeatmapPoint[]): void {
    this.opts.heatmap = heatmap;
    const svg = this.opts.container.querySelector('#pHeatSvg');
    if (svg) svg.classList.toggle('hidden', heatmap.length === 0);
    this.renderHeatmap();
  }

  public setSummary(summary: SummarySection[]): void {
    this.opts.summary = summary;
    this.opts.summaryLoading = false;
    if (this.openModalKind === 'summary') {
      this.showSummaryModal();
    }
  }

  public setCourseware(courseware: CoursewareFile[]): void {
    this.opts.courseware = courseware;
    this.opts.coursewareLoading = false;
    if (this.openModalKind === 'courseware') {
      this.showCoursewareModal();
    }
  }

  private hideStageLoading(): void {
    if (this.stageLoadingHidden) return;
    this.stageLoadingHidden = true;
    const overlay = this.opts.container.querySelector<HTMLElement>('#pStageLoading');
    if (!overlay) return;
    overlay.classList.add('opacity-0');
    window.setTimeout(() => {
      if (this.stageLoadingHidden) overlay.classList.add('hidden');
    }, 220);
  }

  private showStageLoading(): void {
    this.stageLoadingHidden = false;
    const overlay = this.opts.container.querySelector<HTMLElement>('#pStageLoading');
    if (!overlay) return;
    overlay.classList.remove('hidden');
    void overlay.offsetWidth;
    overlay.classList.remove('opacity-0');
  }

  private controlToggleClass(active: boolean, extra = ''): string {
    return `${extra} transition-colors whitespace-nowrap ${
      active
        ? 'bg-[#BDC5EE] text-[#13172B] font-semibold shadow-sm hover:bg-[#CDD4F5]'
        : 'text-white/65 hover:text-white hover:bg-white/12'
    }`;
  }

  private isAnyControlMenuOpen(): boolean {
    const ids = ['#pSpeedMenu', '#pAudioMenu', '#pFitMenu', '#pEnhanceMenu'];
    return ids.some((id) => {
      const el = this.opts.container.querySelector(id);
      return Boolean(el && !el.classList.contains('hidden'));
    });
  }

  private showControls(autoHideAfterMs = 2600): void {
    if (this.destroyed) return;
    const bar = this.opts.container.querySelector<HTMLElement>('#pControlsOverlay');
    const sub = this.opts.container.querySelector<HTMLElement>('#pSubOverlay');
    const pip = this.opts.container.querySelector<HTMLElement>('#pPipShell');
    bar?.classList.remove('ft-controls-hidden');
    if (sub) {
      sub.classList.remove('bottom-4');
      sub.classList.add('bottom-[88px]');
    }
    if (pip && pip.style.top === '') pip.style.bottom = '104px';
    this.scheduleControlsHide(autoHideAfterMs);
  }

  private scheduleControlsHide(delayMs = 2600): void {
    if (this.controlsHideTimer !== null) {
      window.clearTimeout(this.controlsHideTimer);
      this.controlsHideTimer = null;
    }
    if (!this.playing || this.hoveringControls || this.isScrubbing || this.isAnyControlMenuOpen() || this.autoNextTimer !== null) {
      return;
    }
    this.controlsHideTimer = window.setTimeout(() => {
      this.controlsHideTimer = null;
      if (this.destroyed || !this.playing || this.hoveringControls || this.isAnyControlMenuOpen() || this.autoNextTimer !== null) {
        return;
      }
      const bar = this.opts.container.querySelector<HTMLElement>('#pControlsOverlay');
      const sub = this.opts.container.querySelector<HTMLElement>('#pSubOverlay');
      bar?.classList.add('ft-controls-hidden');
      if (sub) {
        sub.classList.remove('bottom-[88px]');
        sub.classList.add('bottom-4');
      }
    }, delayMs);
  }

  private cancelAutoNextCountdown(): void {
    if (this.autoNextTimer !== null) {
      window.clearInterval(this.autoNextTimer);
      this.autoNextTimer = null;
    }
    this.autoNextLecture = null;
    this.autoNextRemaining = 0;
    const card = this.opts.container.querySelector<HTMLElement>('#pAutoNextCard');
    card?.classList.add('hidden');
  }

  private startAutoNextCountdown(): void {
    this.cancelAutoNextCountdown();
    const nextLec = findNextLecture(this.opts.lectures, this.opts.detail.courId);
    if (!nextLec) {
      this.opts.onToast('本门课程已全部播完');
      this.showControls();
      return;
    }
    this.autoNextLecture = nextLec;
    this.autoNextRemaining = 5;
    const card = this.opts.container.querySelector<HTMLElement>('#pAutoNextCard');
    const titleEl = this.opts.container.querySelector<HTMLElement>('#pAutoNextTitle');
    const secEl = this.opts.container.querySelector<HTMLElement>('#pAutoNextSec');
    if (titleEl) {
      titleEl.textContent = nextLec.title.replace(/^\d{2}-\d{2}\s+\d{2}:\d{2}\s*·\s*/, '');
    }
    if (secEl) secEl.textContent = `${this.autoNextRemaining}s`;
    card?.classList.remove('hidden');
    this.showControls();
    this.opts.onToast('本节已播完，5 秒后自动播放下一节');

    this.autoNextTimer = window.setInterval(() => {
      if (this.destroyed) {
        this.cancelAutoNextCountdown();
        return;
      }
      this.autoNextRemaining -= 1;
      if (secEl) secEl.textContent = `${Math.max(0, this.autoNextRemaining)}s`;
      if (this.autoNextRemaining <= 0) {
        const target = this.autoNextLecture;
        this.cancelAutoNextCountdown();
        if (target) this.opts.onSwitchLecture(target);
      }
    }, 1000);
  }

  private stopMediaPreload(notifyNative = true): void {
    if (this.preloadPollTimer !== null) {
      window.clearInterval(this.preloadPollTimer);
      this.preloadPollTimer = null;
    }
    const hadActive = this.preloadActiveUrls.length > 0;
    this.preloadActiveUrls = [];
    this.preloadBufferedRatio = 0;
    if (notifyNative && hadActive) {
      void configureMediaPreload([], false);
    }
  }

  private syncMediaPreload(): void {
    if (this.destroyed || this.opts.isDemo || this.opts.offlineLocalUrl || !this.videoPreload) {
      this.stopMediaPreload(true);
      this.updateBufferDisplay();
      return;
    }
    const visibleRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const ordered = [...this.opts.detail.streams]
      .filter((s) => {
        const raw = (s.rawUrl || '').trim();
        return raw.startsWith('http') && !raw.toLowerCase().includes('.m3u8');
      })
      .sort((a, b) => {
        const score = (role: StreamRole) => (role === this.audioRole ? 0 : role === visibleRole ? 1 : 2);
        return score(a.role) - score(b.role);
      })
      .map((s) => s.rawUrl.trim());

    const unique = [...new Set(ordered)];
    if (unique.length === 0) {
      this.stopMediaPreload(true);
      return;
    }

    const gen = this.transition.mediaGeneration;
    this.preloadActiveUrls = unique;
    void configureMediaPreload(unique, true);

    if (this.preloadPollTimer !== null) {
      window.clearInterval(this.preloadPollTimer);
      this.preloadPollTimer = null;
    }
    const poll = () => {
      if (this.destroyed || !this.transition.isEventCurrent(gen) || !this.videoPreload) return;
      const targetUrl = this.preloadActiveUrls[0];
      if (!targetUrl) return;
      void getMediaPreloadStatus(targetUrl).then((st) => {
        if (!st || this.destroyed || !this.transition.isEventCurrent(gen)) return;
        const ratio = st.totalBytes > 0 ? Math.max(0, Math.min(1, st.contiguousEndBytes / st.totalBytes)) : 0;
        if (Math.abs(ratio - this.preloadBufferedRatio) > 0.002) {
          this.preloadBufferedRatio = ratio;
          this.updateBufferDisplay();
        }
      });
    };
    poll();
    this.preloadPollTimer = window.setInterval(poll, 2500);
  }

  public setVideoPreload(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.videoPreload === next) return;
    this.videoPreload = next;
    this.syncMediaPreload();
  }

  public getFloatingPipPayload(): {
    url: string;
    audioUrl?: string;
    timeSec: number;
    durationSec: number;
    playbackRate: number;
    title: string;
    playing: boolean;
    poster?: string;
  } | null {
    if (this.opts.isDemo) return null;
    const role = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const visibleVideo = this.getMediaEl(role) || this.getMasterVideo();
    const master = this.getMasterVideo();
    if (!visibleVideo) return null;
    const resolveAbs = (raw: string): string => {
      if (!raw || raw.startsWith('blob:')) return '';
      try {
        return new URL(raw, window.location.href).href;
      } catch {
        return raw;
      }
    };
    const streamUrlForRole = (r: StreamRole): string => {
      const stream = this.opts.detail.streams.find((s) => s.role === r);
      if (stream?.playUrl) return resolveAbs(stream.playUrl);
      if (r === 'ppt' && this.opts.offlineLocalUrl) return resolveAbs(this.opts.offlineLocalUrl);
      if (r === 'teacher' && this.opts.offlineSecondaryUrl) return resolveAbs(this.opts.offlineSecondaryUrl);
      return '';
    };
    const toAbs = (v: HTMLVideoElement | null, fallbackRole: StreamRole): string => {
      if (!v) return streamUrlForRole(fallbackRole);
      const fromEl = resolveAbs(v.currentSrc || v.src || '');
      if (fromEl) return fromEl;
      return streamUrlForRole(fallbackRole);
    };
    const url = toAbs(visibleVideo, role);
    if (!url) return null;
    const audioUrl = master && master !== visibleVideo ? toAbs(master, this.audioRole) || undefined : undefined;
    const timeSec = Number.isFinite(master?.currentTime)
      ? master!.currentTime
      : Number.isFinite(visibleVideo.currentTime)
        ? visibleVideo.currentTime
        : this.currentTime;
    let poster: string | undefined;
    if (visibleVideo.readyState >= 2 && visibleVideo.videoWidth > 0 && visibleVideo.videoHeight > 0 && typeof document !== 'undefined') {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          const scale = Math.min(canvas.width / visibleVideo.videoWidth, canvas.height / visibleVideo.videoHeight);
          const dw = visibleVideo.videoWidth * scale;
          const dh = visibleVideo.videoHeight * scale;
          ctx.drawImage(visibleVideo, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
          poster = canvas.toDataURL('image/jpeg', 0.78);
        }
      } catch {
        // Ignore tainted or unsupported canvas environments
      }
    }
    return {
      url,
      audioUrl,
      timeSec,
      durationSec: Number.isFinite(this.duration) && this.duration > 0 ? this.duration : 0,
      playbackRate: Number.isFinite(this.speed) && this.speed > 0 ? this.speed : 1,
      title: `${this.opts.detail.subjName || this.opts.course.subjName} · ${this.opts.detail.title}`,
      playing: this.playing || !this.playbackStarted,
      poster,
    };
  }

  public openNativeFloatingPip(): boolean {
    const payload = this.getFloatingPipPayload();
    if (!payload) return false;
    this.wasPlayingBeforePause = payload.playing;
    if (this.playing) {
      this.togglePlay();
    }
    this.vocalEnhancer.setPaused(true);
    for (const v of this.getAllVideos()) {
      try { v.pause(); } catch { /* ignore */ }
    }
    this.saveProgressNow();
    this.nativeFloatingPipActive = true;
    this.opts.container.querySelector('#pPipActiveOverlay')?.classList.remove('hidden');
    postNative({ type: 'openFloatingPip', ...payload });
    return true;
  }

  public closeNativeFloatingPip(): void {
    this.opts.container.querySelector('#pPipActiveOverlay')?.classList.add('hidden');
    if (!this.nativeFloatingPipActive) return;
    this.nativeFloatingPipActive = false;
    postNative({ type: 'closeFloatingPip' });
  }

  public async toggleSystemPictureInPicture(): Promise<'web' | 'native' | 'unsupported'> {
    if (this.opts.isDemo) return 'unsupported';
    // macOS WKWebView HTML5 PiP is unreliable; always use our native floating NSPanel!
    if (isNativeHost() && !isWindowsPlatform() && !isAndroidPlatform()) {
      return this.openNativeFloatingPip() ? 'native' : 'unsupported';
    }
    const v = this.getMasterVideo() ?? this.getMediaEl(this.layout === 'single' ? this.singleRole : this.primaryRole);
    if (!v) return 'unsupported';
    const doc = document as Document & {
      pictureInPictureElement?: Element | null;
      pictureInPictureEnabled?: boolean;
      exitPictureInPicture?: () => Promise<void>;
    };
    if (doc.pictureInPictureElement === v && typeof doc.exitPictureInPicture === 'function') {
      try {
        await doc.exitPictureInPicture();
        return 'web';
      } catch { /* fall through */ }
    }
    const vid = v as HTMLVideoElement & {
      requestPictureInPicture?: () => Promise<unknown>;
      webkitSupportsPresentationMode?: (mode: string) => boolean;
      webkitSetPresentationMode?: (mode: string) => void;
      webkitPresentationMode?: string;
    };
    if (typeof vid.requestPictureInPicture === 'function' && doc.pictureInPictureEnabled !== false) {
      try {
        await vid.requestPictureInPicture();
        return 'web';
      } catch { /* fall back to native floating panel */ }
    }
    if (typeof vid.webkitSupportsPresentationMode === 'function' && vid.webkitSupportsPresentationMode('picture-in-picture')) {
      try {
        vid.webkitSetPresentationMode?.(vid.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
        return 'web';
      } catch { /* fall back to native floating panel */ }
    }
    return this.openNativeFloatingPip() ? 'native' : 'unsupported';
  }

  public syncFromFloatingPip(timeSec: number, shouldPlay: boolean): void {
    this.nativeFloatingPipActive = false;
    this.opts.container.querySelector('#pPipActiveOverlay')?.classList.add('hidden');
    if (Number.isFinite(timeSec) && timeSec >= 0) {
      this.seekTo(timeSec);
    }
    this.wasPlayingBeforePause = shouldPlay;
    if (shouldPlay && !this.playing) {
      this.togglePlay();
    } else if (!shouldPlay && this.playing) {
      this.togglePlay();
    }
  }

  private teardownMediaOnly(): void {
    this.opts.container.querySelector('#pPipActiveOverlay')?.classList.add('hidden');
    if (this.nativeFloatingPipActive) {
      this.nativeFloatingPipActive = false;
      postNative({ type: 'closeFloatingPip' });
    }
    this.stopMediaPreload(true);
    this.stopPipCanvasMirror(true);
    this.resetHoverPreview();
    this.hidePlaybackGestureIndicator();
    this.isScrubbing = false;
    if (this.scrubTiltResetTimer !== null) {
      window.clearTimeout(this.scrubTiltResetTimer);
      this.scrubTiltResetTimer = null;
    }
    this.playbackStarted = false;
    if (this.demoTimer !== null) {
      window.clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    for (const h of this.hlsInstances) {
      try { h.destroy(); } catch { /* ignore */ }
    }
    this.hlsInstances = [];
    for (const r of this.glRenderers.values()) {
      r.canvas.remove();
      r.destroy();
    }
    this.glRenderers.clear();
    this.cropRenderer?.destroy();
    this.cropRenderer = null;
    for (const v of [this.videoPpt, this.videoTeacher, this.videoRoom]) {
      if (v) {
        v.pause();
        v.remove();
        v.removeAttribute('src');
        v.load();
      }
    }
    this.videoPpt = null;
    this.videoTeacher = null;
    this.videoRoom = null;
    if (typeof window !== 'undefined' && window.__feitianSubtitleFileSelected) {
      window.__feitianSubtitleFileSelected = undefined;
    }
  }

  public beginLectureTransition(targetLecture: LectureItem): void {
    this.flushNoteEdits();
    this.cancelAutoNextCountdown();
    this.pendingInitialSeekSec = null;
    // Only flush progress when a real lecture was completely loaded (never overwrite unloaded targets!)
    const { saveCourId } = this.transition.beginTransition(targetLecture.courId);
    const imported = loadImportedTranscript(targetLecture.courId);
    this.customTranscript = imported?.data ?? null;
    this.customSubtitleName = imported?.name ?? '';
    if (saveCourId) {
      this.saveProgressNow(false, saveCourId);
    }
    this.playing = false;
    this.currentTime = 0;
    this.duration = 0;
    this.updatePlayIcon();
    this.teardownMediaOnly();
    this.notes = [];
    this.autoFocusNoteId = null;

    // Update visible header title to show loading target, WITHOUT mutating `this.opts.detail.courId` yet!
    const titleEl = this.opts.container.querySelector<HTMLElement>('#pHeaderTitle');
    if (titleEl) {
      titleEl.innerHTML = `<span class="text-fg font-semibold">${escapeHtml(this.opts.course.subjName)}</span><span class="text-fg-muted"> · 正在切换至 ${escapeHtml(targetLecture.title)}…</span>`;
    }
    const fsTitleEl = this.opts.container.querySelector<HTMLElement>('#pFsTitleText');
    if (fsTitleEl) {
      fsTitleEl.textContent = `${this.opts.course.subjName} · ${targetLecture.title}`;
    }
    this.fallbackTranscript = { paragraphs: [], cues: [] };
    this.opts.transcript = this.customTranscript ? [...this.customTranscript.paragraphs] : [];
    this.opts.subtitleCues = this.customTranscript ? [...this.customTranscript.cues] : [];
    this.opts.transcriptLoading = !this.customTranscript;
    this.opts.summary = [];
    this.opts.summaryLoading = true;
    this.opts.courseware = [];
    this.opts.coursewareLoading = true;
    this.opts.heatmap = [];
    this.lastActiveTranscriptIdx = -1;
    this.renderHeatmap();
    this.renderTimelineMarkers();
    this.updateTimeDisplay();
    this.renderSidePanelContent();
    this.showStageError(null);
    this.showStageLoading();
  }

  public failLectureTransition(message: string): void {
    if (this.destroyed) return;
    const targetId = this.transition.pendingCourId ?? this.transition.loadedCourId;
    this.transition.failTransition();
    this.teardownMediaOnly();
    this.playing = false;
    this.currentTime = 0;
    this.duration = 0;
    this.updatePlayIcon();
    this.hideStageLoading();
    this.showStageError(message, targetId);
    this.updateTimeDisplay();
    if (this.sideTab === 'lectures') {
      this.renderSidePanelContent();
    }
  }

  private showStageError(message: string | null, targetId?: string): void {
    const el = this.opts.container.querySelector<HTMLElement>('#pStageError');
    if (!el) return;
    if (!message) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const retry = this.opts.lectures.find((lec) => lec.courId === targetId)
      ?? (targetId === this.opts.detail.courId ? {
        courId: targetId, teclId: this.opts.course.teclId, title: this.opts.detail.title,
        courBeginTime: this.opts.detail.beginTime, courEndTime: this.opts.detail.endTime,
        clroName: this.opts.detail.clroName, durationSec: this.opts.detail.durationSec,
        letiNumber: 0, hasAi: this.opts.detail.hasAiTranscript, hasPpt: this.opts.detail.streams.some((s) => s.role === 'ppt'),
      } : null);
    el.classList.remove('hidden');
    el.innerHTML = `<div class="max-w-[360px] text-center space-y-2.5 px-4">
      <div class="text-[14px] font-semibold text-white">加载回放失败</div>
      <div class="text-[12px] text-white/75 leading-relaxed">${escapeHtml(message)}</div>
      ${retry ? '<button type="button" id="pRetryLecture" class="rounded-full bg-white/20 px-4 py-2 text-[12px] text-white">重新加载本节</button>' : `<div class="text-[11px] text-white/55">${isAndroidPlatform() ? '可在课次目录中再次点按本节尝试' : '可重新点击右侧课次目录再次尝试'}</div>`}
    </div>`;
    if (retry) el.querySelector('#pRetryLecture')?.addEventListener('click', () => this.opts.onSwitchLecture(retry));
  }

  public applySwitchedLecture(payload: {
    detail: VodDetail;
    notes: LectureNote[];
    isBookmarked: boolean;
    lectureRemark: string;
    offlineLocalUrl?: string;
    offlineSecondaryUrl?: string;
    initialSeekSec?: number;
  }): void {
    if (this.destroyed) return;
    this.teardownMediaOnly();
    this.showStageError(null);
    this.transition.commitLoaded(payload.detail.courId);
    this.opts.detail = payload.detail;
    const imported = loadImportedTranscript(payload.detail.courId);
    this.customTranscript = imported?.data ?? null;
    this.customSubtitleName = imported?.name ?? '';
    this.fallbackTranscript = { paragraphs: [], cues: [] };
    this.opts.transcript = this.customTranscript ? [...this.customTranscript.paragraphs] : [];
    this.opts.subtitleCues = this.customTranscript ? [...this.customTranscript.cues] : [];
    this.opts.transcriptLoading = !this.customTranscript;
    this.opts.offlineLocalUrl = payload.offlineLocalUrl;
    this.opts.offlineSecondaryUrl = payload.offlineSecondaryUrl;
    this.opts.isLectureBookmarked = payload.isBookmarked;
    this.opts.lectureRemark = payload.lectureRemark;
    this.notes = [...payload.notes];
    this.duration = payload.detail.durationSec || (this.opts.isDemo ? 3301 : 0);
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.cropMode = 'off';
    this.customCrop = null;

    if (typeof payload.initialSeekSec === 'number' && Number.isFinite(payload.initialSeekSec) && payload.initialSeekSec >= 0) {
      this.currentTime = this.duration > 0 ? Math.min(this.duration, payload.initialSeekSec) : payload.initialSeekSec;
    } else {
      const saved = this.opts.progressMap[payload.detail.courId]?.positionSec ?? payload.detail.lastPlayTime ?? 0;
      const maxSeek = this.duration > 15 ? this.duration - 15 : this.duration;
      this.currentTime = saved > 0 && (this.duration <= 0 || saved < maxSeek) ? saved : (this.opts.isDemo ? 18 * 60 + 24 : 0);
    }
    this.pendingInitialSeekSec = this.currentTime > 1 ? this.currentTime : null;

    // Re-pick available stream roles & optimal audio source (supports dual offline!)
    this.selectInitialStreamRoles(payload.detail, Boolean(payload.offlineLocalUrl), Boolean(payload.offlineSecondaryUrl));

    // Update header metadata, stream badge & bookmark state
    const titleEl = this.opts.container.querySelector<HTMLElement>('#pHeaderTitle');
    if (titleEl) {
      titleEl.innerHTML = `<span class="text-fg font-semibold">${escapeHtml(payload.detail.subjName || this.opts.course.subjName)}</span><span class="text-fg-muted"> · ${escapeHtml(payload.detail.title)}</span>`;
    }
    const fsTitleEl = this.opts.container.querySelector<HTMLElement>('#pFsTitleText');
    if (fsTitleEl) {
      fsTitleEl.textContent = `${payload.detail.subjName || this.opts.course.subjName} · ${payload.detail.title}`;
    }
    const streamBadge = this.opts.container.querySelector<HTMLElement>('#pStreamBadge');
    if (streamBadge) streamBadge.textContent = this.streamCountLabel;
    const offlineBadge = this.opts.container.querySelector<HTMLElement>('#pLocalOfflineBadge');
    if (offlineBadge) offlineBadge.classList.toggle('hidden', !payload.offlineLocalUrl);
    this.updateBookmarkState(payload.isBookmarked, payload.lectureRemark);
    this.renderMultiStreamControls();
    this.renderAudioSourceControl();

    this.initMediaElements();
    this.renderHeatmap();
    this.renderTimelineMarkers();
    this.applyLayout();
    this.syncSideTabs();
    this.renderSidePanelContent();
    this.updateTimeDisplay();
    this.applyZoomTransform();
    this.showControls();

    if (this.opts.isDemo) {
      this.hideStageLoading();
      this.playing = false;
      this.togglePlay();
    } else {
      this.startAutoplay();
    }
  }

  private renderMultiStreamControls(): void {
    const wrap = this.opts.container.querySelector<HTMLElement>('#pMultiStreamControls');
    if (!wrap) return;
    const isMultiStream = this.effectiveStreamCount >= 2;
    if (!isMultiStream) {
      wrap.innerHTML = '';
      wrap.classList.add('hidden');
      return;
    }
    const hasTeacher = this.opts.isDemo
      ? true
      : this.opts.offlineLocalUrl
        ? Boolean(this.opts.offlineSecondaryUrl)
        : this.opts.detail.streams.some((s) => s.role === 'teacher');
    const hasRoom = this.opts.isDemo
      ? true
      : !this.opts.offlineLocalUrl && this.opts.detail.streams.some((s) => s.role === 'room');

    wrap.classList.remove('hidden');
    wrap.innerHTML = `
      <div class="ft-player-tool-group inline-flex items-center rounded-full p-0.5 text-[12px] shrink-0 whitespace-nowrap">
        ${(['pip', 'split', 'single'] as PlayerLayoutMode[])
          .map((m) => {
            const label = m === 'pip' ? '画中画' : m === 'split' ? '分屏' : '单屏';
            return `<button type="button" data-layout="${m}" class="px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors">${label}</button>`;
          })
          .join('')}
      </div>
      <div class="ft-player-tool-group inline-flex items-center rounded-full p-0.5 text-[12px] shrink-0 whitespace-nowrap">
        <button type="button" data-cam="ppt" class="px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors">PPT</button>
        ${hasTeacher ? `<button type="button" data-cam="teacher" class="px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors">教师</button>` : ''}
        ${hasRoom ? `<button type="button" data-cam="room" class="px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors">教室</button>` : ''}
      </div>
    `;

    wrap.querySelectorAll<HTMLButtonElement>('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.layout as PlayerLayoutMode;
        if (mode !== 'single' && this.effectiveStreamCount < 2 && !this.opts.isDemo) {
          this.opts.onToast('本节课仅包含单路视频流', 'warn');
          return;
        }
        this.layout = mode;
        this.opts.onLayoutChange(mode);
        this.applyLayout();
      });
    });

    wrap.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cam = btn.dataset.cam as StreamRole;
        if (this.layout === 'single') {
          this.singleRole = cam;
        } else {
          if (cam === this.secondaryRole) {
            this.swapScreens();
            return;
          }
          this.primaryRole = cam;
        }
        this.applyLayout();
      });
    });
  }

  private renderAudioSourceControl(): void {
    const slot = this.opts.container.querySelector<HTMLElement>('#pAudioSourceSlot');
    if (!slot) return;
    if (this.opts.detail.streams.length < 2) {
      slot.innerHTML = '';
      return;
    }
    slot.innerHTML = `
      <button id="pAudioMenuBtn" type="button" class="w-5 h-7 rounded-md flex items-center justify-center text-white/70 hover:text-white hover:bg-white/15 transition-colors" title="声音来源（若听不到声音点这里切换）">
        ${icons.chevronDown(12)}
      </button>
      <div id="pAudioMenu" class="hidden ft-popover-up absolute bottom-10 right-0 w-[248px] rounded-xl bg-[#181a24]/95 backdrop-blur-xl border border-white/15 shadow-2xl p-2 z-40 space-y-1 text-white">
        <div class="px-2 pt-1 pb-1">
          <div class="text-[12px] font-semibold text-white">声音来源</div>
          <div class="text-[12px] text-white/55 leading-snug mt-0.5">学校麦克风通常录在「教师/黑板」画面中，若无声可切换</div>
        </div>
        ${this.opts.detail.streams
          .map((s) => {
            const base =
              s.role === 'teacher'
                ? '教师/黑板麦克风（推荐）'
                : s.role === 'ppt'
                  ? (isAndroidPlatform() ? '课件声音' : 'PPT 电脑声音')
                  : '教室全景声音';
            const tag = s.hasAudio === false ? ' · 无音轨' : '';
            return `<button type="button" data-audio-role="${s.role}" class="w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between hover:bg-white/10 transition-colors ${
              s.role === this.audioRole ? 'text-[#BDC5EE] font-medium' : s.hasAudio === false ? 'text-white/45' : 'text-white/80'
            }"><span>${base}${tag}</span>${s.role === this.audioRole ? icons.check(13) : ''}</button>`;
          })
          .join('')}
      </div>
    `;
    const audioMenuBtn = slot.querySelector('#pAudioMenuBtn');
    const audioMenu = slot.querySelector('#pAudioMenu');
    audioMenuBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      audioMenu?.classList.toggle('hidden');
      this.opts.container.querySelector('#pSpeedMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pFitMenu')?.classList.add('hidden');
      this.opts.container.querySelector('#pEnhanceMenu')?.classList.add('hidden');
      this.showControls();
    });
    slot.querySelectorAll<HTMLButtonElement>('[data-audio-role]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const role = btn.dataset.audioRole as StreamRole;
        this.switchAudioSource(role);
        audioMenu?.classList.add('hidden');
        this.renderAudioSourceControl();
        this.opts.onToast(`声音来源已切换为：${this.roleLabel(role)}`);
      });
    });
  }

  private switchAudioSource(nextRole: StreamRole): void {
    const prevTime = this.currentTime;
    this.audioRole = nextRole;
    this.resyncSuppressUntil = Date.now() + 700;

    const nextMaster = this.getMediaEl(nextRole) || this.getMasterVideo();
    if (nextMaster) {
      if (Number.isFinite(nextMaster.duration) && nextMaster.duration > 0) {
        this.duration = nextMaster.duration;
      }
      if (Math.abs(nextMaster.currentTime - prevTime) > 0.25 && Number.isFinite(prevTime)) {
        try { nextMaster.currentTime = prevTime; } catch { /* ignore */ }
      }
      nextMaster.playbackRate = this.speed;
      if (this.audioEnhance) {
        this.vocalEnhancer.attach(nextMaster);
        this.vocalEnhancer.setEnabled(true);
      }
    }
    // A previously hidden stream can be minutes behind. Align the clock before
    // applyLayout copies its time to visible streams, including while paused.
    this.applyLayout();
    this.setVolume(this.volume, this.muted);
    this.updateTimeDisplay();
  }

  public pauseForBackground(): void {
    this.wasPlayingBeforePause = this.playing;
    if (this.playing) {
      this.togglePlay();
    }
    this.saveProgressNow();
    window.removeEventListener('keydown', this.keyHandler);
    window.removeEventListener('resize', this.pipWindowResizeHandler);
    document.removeEventListener('click', this.docClickHandler);
  }

  public resumeFromBackground(): void {
    window.addEventListener('keydown', this.keyHandler);
    window.addEventListener('resize', this.pipWindowResizeHandler);
    document.addEventListener('click', this.docClickHandler);
    this.updateTimeDisplay();
    if (this.wasPlayingBeforePause && !this.playing) {
      this.togglePlay();
    }
  }

  public updateCachedCourIds(ids: Set<string>): void {
    this.cachedCourIds = new Set(ids);
    if (this.sideTab === 'lectures' && !this.lectureBatchMode) {
      this.renderSidePanelContent();
    }
  }

  public updateProgressMap(map: Record<string, WatchProgressEntry>): void {
    this.opts.progressMap = map;
  }

  public setFullscreenState(isFs: boolean): void {
    this.isFullscreen = isFs;
    const fsWrap = this.opts.container.querySelector<HTMLElement>('#pFsTitleWrap');
    if (fsWrap) {
      const vis = isWindowsPlatform()
        ? 'hidden md:flex max-w-[200px] lg:max-w-[280px] xl:max-w-[360px]'
        : isFs
          ? 'hidden xl:flex max-w-[260px]'
          : 'hidden';
      fsWrap.className = `${vis} items-center min-w-0 text-[12px] font-medium text-fg-muted`;
    }
  }

  public updateCourseKnowledgeIndex(index?: CourseKnowledgeIndex, progressText = ''): void {
    if (index) {
      this.opts.courseKnowledgeIndex = index;
    }
    this.courseIndexProgressText = progressText;
    if (this.courseSearchOpen) {
      this.refreshCourseSearchModalHeaderAndResults();
    }
  }

  private get effectiveStreamCount(): number {
    if (this.opts.isDemo) return 3;
    if (this.opts.offlineLocalUrl) return this.opts.offlineSecondaryUrl ? 2 : 1;
    return Math.max(1, this.opts.detail.streams.length);
  }

  private get streamCountLabel(): string {
    const n = this.effectiveStreamCount;
    return n <= 1 ? '单机位' : n === 2 ? '双机位' : '多机位';
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public getMiniMeta(): { courseName: string; lectureTitle: string; progressPct: number; playing: boolean } {
    const pct = this.duration > 0 ? Math.max(0, Math.min(100, (this.currentTime / this.duration) * 100)) : 0;
    return {
      courseName: this.opts.detail.subjName || this.opts.course.subjName,
      lectureTitle: this.opts.detail.title,
      progressPct: pct,
      playing: this.playing,
    };
  }

  public togglePlayExternal(): void {
    this.togglePlay();
  }

  public seekExternal(sec: number): void {
    this.seekTo(sec);
  }

  public attachMiniStage(slot: HTMLElement, onProgress?: (pct: number, playing: boolean) => void): void {
    this.inMiniMode = true;
    this.miniProgressCb = onProgress ?? null;
    this.suppressMediaPauseEvents = true;
    const wasPlaying = this.playing;
    window.removeEventListener('keydown', this.keyHandler);
    window.removeEventListener('resize', this.pipWindowResizeHandler);
    document.removeEventListener('click', this.docClickHandler);

    const role = this.layout === 'single' ? this.singleRole : this.primaryRole;
    slot.innerHTML = '';
    if (this.opts.isDemo) {
      slot.appendChild(this.createDemoNode(role));
    } else {
      const target = this.getMediaEl(role) || this.getMasterVideo();
      if (target) {
        const renderer = this.glRenderers.get(target);
        if (renderer) {
          renderer.canvas.classList.add('hidden');
        }
        target.classList.remove('absolute', 'opacity-0', 'pointer-events-none', 'w-px', 'h-px', 'object-cover', 'object-fill');
        target.classList.add('w-full', 'h-full', 'object-contain', 'bg-black');
        slot.appendChild(target);
        if (wasPlaying) {
          this.playVideo(target);
          requestAnimationFrame(() => {
            if (this.inMiniMode && this.playing && target.paused) this.playVideo(target);
          });
        }
      }
    }
    this.playing = wasPlaying;
    window.setTimeout(() => { this.suppressMediaPauseEvents = false; }, 120);
    this.emitMiniProgress();
  }

  public detachMiniStage(): void {
    if (!this.inMiniMode) return;
    this.inMiniMode = false;
    this.miniProgressCb = null;
    this.applyLayout();
    this.applyVideoFitAndEnhance();
    this.applyZoomTransform();
    window.addEventListener('keydown', this.keyHandler);
    window.addEventListener('resize', this.pipWindowResizeHandler);
    document.addEventListener('click', this.docClickHandler);
  }

  public closeActiveModal(): boolean {
    const csModal = this.opts.container.querySelector<HTMLElement>('#pCourseSearchModal');
    if (csModal && !csModal.classList.contains('hidden')) {
      this.closeCourseSearchModal();
      return true;
    }
    const modal = this.opts.container.querySelector<HTMLElement>('#pModal');
    if (modal && !modal.classList.contains('hidden')) {
      this.openModalKind = null;
      modal.classList.add('hidden');
      return true;
    }
    return false;
  }

  private emitMiniProgress(): void {
    if (!this.inMiniMode || !this.miniProgressCb) return;
    const pct = this.duration > 0 ? Math.max(0, Math.min(100, (this.currentTime / this.duration) * 100)) : 0;
    this.miniProgressCb(pct, this.playing);
  }

  public updateBookmarkState(bookmarked: boolean, remark = ''): void {
    this.opts.isLectureBookmarked = bookmarked;
    this.opts.lectureRemark = remark;
    const btn = this.opts.container.querySelector<HTMLButtonElement>('#pFavBtn');
    if (btn) {
      btn.innerHTML = `${icons.star(13, bookmarked)}<span class="ft-tool-label">${bookmarked ? '已收藏' : '收藏'}</span>`;
      btn.className = this.toolbarPillClass(bookmarked);
      btn.title = bookmarked ? '点击取消收藏' : '收藏本节';
    }
    const remarkBtn = this.opts.container.querySelector<HTMLButtonElement>('#pFavRemarkBtn');
    if (remarkBtn) {
      remarkBtn.classList.toggle('hidden', !bookmarked);
    }
  }

  public destroy(): void {
    this.flushNoteEdits();
    this.destroyed = true;
    this.stopPipCanvasMirror(true);
    this.cancelAutoNextCountdown();
    if (this.controlsHideTimer !== null) {
      window.clearTimeout(this.controlsHideTimer);
      this.controlsHideTimer = null;
    }
    this.saveProgressNow();
    window.removeEventListener('keydown', this.keyHandler);
    window.removeEventListener('resize', this.pipWindowResizeHandler);
    document.removeEventListener('click', this.docClickHandler);
    if (this.progressSaveTimer !== null) {
      window.clearInterval(this.progressSaveTimer);
      this.progressSaveTimer = null;
    }
    this.teardownMediaOnly();
    this.vocalEnhancer.destroy();
  }

  private toolbarPillClass(active = false): string {
    return `ft-tool-pill ft-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium whitespace-nowrap shrink-0 transition-colors ${
      active ? 'ft-tool-pill-active' : 'text-fg-muted hover:text-fg'
    }`;
  }

  private mount(): void {
    const c = this.opts.container;
    const isAndroid = isAndroidPlatform();
    const isMultiStream = this.effectiveStreamCount >= 2;
    const pipResizeLabels = {
      n: '上',
      ne: '右上',
      e: '右',
      se: '右下',
      s: '下',
      sw: '左下',
      w: '左',
      nw: '左上',
    } as const;

    c.innerHTML = `
      <div class="ft-player-shell w-full h-full flex flex-col bg-bg text-fg overflow-hidden">
        <!-- Native 28px macOS Titlebar Strip (hidden automatically in fullscreen) -->
        <div id="pTitlebarStrip" class="ft-player-titlebar h-[28px] shrink-0 px-[84px] flex items-center justify-center mac-drag select-none">
          <h1 id="pHeaderTitle" class="text-[12px] font-medium text-fg-muted truncate">
            <span class="text-fg font-semibold">${escapeHtml(this.opts.detail.subjName || this.opts.course.subjName)}</span><span class="text-fg-muted"> · ${escapeHtml(this.opts.detail.title)}</span>
          </h1>
        </div>

        <!-- Soft Seamless Interactive Toolbar (A1 unified frameless header on Windows) -->
        <header class="ft-player-header ft-floating-toolbar ft-glass-toolbar ${isWindowsPlatform() ? 'h-[42px] pl-3.5 pr-0' : 'h-[40px] px-3.5'} shrink-0 flex items-center justify-between gap-2 win-drag">
          <div class="flex items-center gap-2 min-w-0">
            <button id="pBackBtn" type="button" class="win-no-drag ft-press inline-flex items-center gap-1 h-7 pl-2 pr-2.5 rounded-full text-[12px] font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors shrink-0 whitespace-nowrap" title="返回主页（小窗继续播放）">
              ${icons.arrowLeft(14)}
              <span>返回</span>
            </button>
            <div id="pFsTitleWrap" class="${isWindowsPlatform() ? 'hidden md:flex max-w-[200px] lg:max-w-[280px] xl:max-w-[360px]' : this.isFullscreen ? 'hidden xl:flex max-w-[260px]' : 'hidden'} items-center min-w-0 text-[12px] font-medium text-fg-muted">
              <span id="pFsTitleText" class="truncate">${escapeHtml(`${this.opts.detail.subjName || this.opts.course.subjName} · ${this.opts.detail.title}`)}</span>
            </div>
            <span id="pStreamBadge" class="${isMultiStream ? 'hidden 2xl:inline-flex' : 'hidden sm:inline-flex'} px-2 py-0.5 rounded-full text-[11px] bg-surface-container text-fg-muted shrink-0 whitespace-nowrap">${this.streamCountLabel}</span>
            ${this.opts.isDemo ? `<span class="hidden sm:inline-flex px-2 py-0.5 rounded-full text-[11px] bg-secondary-container text-primary shrink-0 whitespace-nowrap">演示</span>` : ''}
            <span id="pLocalOfflineBadge" class="${this.opts.offlineLocalUrl ? 'hidden sm:inline-flex' : 'hidden'} px-2 py-0.5 rounded-full text-[11px] bg-surface-high text-success shrink-0 whitespace-nowrap">本地离线</span>
            <div id="pMultiStreamControls" class="win-no-drag flex items-center gap-1.5 shrink-0 ${isMultiStream ? '' : 'hidden'}"></div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0 h-full">
            <!-- Frame Tools Group: Screenshot + Free Zoom -->
            <div class="win-no-drag ft-player-tool-group inline-flex items-center rounded-full p-0.5 shrink-0">
              <button id="pCaptureBtn" type="button" class="${this.toolbarPillClass(false)}" title="${isAndroid ? '截取当前画面保存为带图笔记' : '截取当前画面保存为带图笔记 (S)'}">
                ${icons.camera(13)}
                <span class="ft-tool-label">截图</span>
              </button>
              <button id="pCropBtn" type="button" class="${this.toolbarPillClass(false)}" title="${isAndroid ? '框选任意区域放大，点按缩放按钮还原' : '框选任意区域放大 (Z) · 按 Esc 还原'}">
                ${icons.crop(13)}
                <span id="pCropBtnLabel" class="ft-tool-label">自由缩放</span>
              </button>
            </div>

            <!-- Course Tools Group: Knowledge Search + AI Summary + Courseware + Bookmark -->
            <div class="win-no-drag ft-player-tool-group inline-flex items-center rounded-full p-0.5 shrink-0">
              <button id="pCourseSearchBtn" type="button" class="${this.toolbarPillClass(false)}" title="${isAndroid ? '搜索整门课知识点' : `搜索整门课知识点 (${modKeyLabel('K')})`}">
                ${icons.search(13)}
                <span class="ft-tool-label">搜知识点</span>
              </button>
              <button id="pSummaryBtn" type="button" class="${this.toolbarPillClass(false)}" title="查看本节 AI 课程总结">
                ${icons.sparkles(13)}
                <span class="ft-tool-label">AI 总结</span>
              </button>
              <button id="pCoursewareBtn" type="button" class="${this.toolbarPillClass(false)}" title="查看或下载本节课件">
                ${icons.fileText(13)}
                <span class="ft-tool-label">课件</span>
              </button>
              <button id="pFavBtn" type="button" class="${this.toolbarPillClass(this.opts.isLectureBookmarked)}" title="${this.opts.isLectureBookmarked ? '点击取消收藏' : '收藏本节'}">
                ${icons.star(13, this.opts.isLectureBookmarked)}
                <span class="ft-tool-label">${this.opts.isLectureBookmarked ? '已收藏' : '收藏'}</span>
              </button>
              <button id="pFavRemarkBtn" type="button" class="${this.opts.isLectureBookmarked ? '' : 'hidden '}ft-press w-6 h-6 rounded-full inline-flex items-center justify-center text-fg-muted hover:text-fg hover:bg-surface-high transition-colors shrink-0" title="编辑收藏备注">
                ${icons.edit(12)}
              </button>
            </div>

            <!-- Sidebar Toggle -->
            <button id="pSidebarToggle" type="button" class="win-no-drag ft-glass-control ft-press w-[30px] h-[30px] rounded-full flex items-center justify-center text-fg-muted hover:text-fg transition-colors shrink-0" title="收起/展开侧边栏">
              ${icons.panelRight(15)}
            </button>

            ${renderWinControlsHtml(true)}
          </div>
        </header>

        <!-- Main Body: Left Video Column + Floating Rounded Study Sidebar -->
        <div class="ft-player-body flex-1 min-h-0 flex overflow-hidden">
          <!-- Left Stage + Floating Auto-Hide Controls -->
          <div class="ft-player-stage-wrap flex-1 min-w-0 min-h-0 flex flex-col px-4 pt-1.5 pb-3 overflow-hidden">
            <!-- Video Stage Container -->
            <div class="flex-1 min-h-0 flex flex-col rounded-2xl overflow-hidden shadow-md ring-1 ring-black/10 dark:ring-white/10" style="background: var(--stage-bg);">
              <!-- Persistent Stage -->
              <div id="pStage" class="ft-player-stage relative flex-1 min-h-0 w-full overflow-hidden flex">
                <div id="pPrimarySlot" class="relative flex-1 min-w-0 h-full overflow-hidden flex items-center justify-center"></div>
                <div id="pSplitHandle" class="ft-split-handle hidden" title="拖动调整分屏比例"><div class="ft-split-bar"></div></div>
                <div id="pSecondarySlot" class="hidden relative min-w-0 h-full overflow-hidden flex items-center justify-center"></div>

                <!-- Draggable PiP Shell -->
                <div id="pPipShell" class="ft-pip hidden" style="right: 16px; bottom: 104px;">
                  <div id="pPipInner" class="relative w-full h-full"></div>
                  ${(['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const)
                    .map((direction) => `<div data-pip-resize="${direction}" class="ft-pip-resize-handle ft-pip-resize-${direction}" role="button" tabindex="0" aria-label="从${pipResizeLabels[direction]}边调整画中画窗口大小"></div>`)
                    .join('')}
                  <div class="ft-pip-controls absolute inset-0 flex flex-col justify-between p-3 pb-4" style="background: rgba(13,14,18,0.34);">
                    <div class="flex items-center justify-between">
                      <span id="pPipLabel" class="px-2 py-0.5 rounded text-[12px] text-white" style="background: rgba(0,0,0,0.55);">老师</span>
                    </div>
                    <div class="flex justify-center">
                      <button id="pPipSwapBtn" type="button" class="px-2.5 py-1 rounded-full text-[12px] font-medium text-white inline-flex items-center gap-1 hover:opacity-95" style="background: rgba(81,93,140,0.92);">
                        ${icons.swap(13)}
                        <span>互换</span>
                      </button>
                    </div>
                  </div>
                </div>

                <!-- Swap button in Split Mode -->
                <button id="pSplitSwapBtn" type="button" class="hidden absolute top-3 left-3 z-20 px-2.5 py-1 rounded-full text-[12px] font-medium text-white inline-flex items-center gap-1 backdrop-blur-md hover:opacity-95" style="background: rgba(24,25,32,0.78); border: 1px solid rgba(255,255,255,0.14);">
                  ${icons.swap(13)}
                  <span>互换左右</span>
                </button>

                <!-- Hidden host that keeps the active audio <video> mounted when viewing a different camera in Single mode -->
                <div id="pAudioHost" class="sr-only pointer-events-none" aria-hidden="true"></div>

                <!-- Bilibili-style placeholder while playing in native floating PiP -->
                <div id="pPipActiveOverlay" class="hidden absolute inset-0 z-[26] flex flex-col items-center justify-center gap-3 text-white" style="background: rgba(11, 13, 18, 0.96);">
                  <div class="text-white/75">${icons.pip(42)}</div>
                  <div class="text-[13px] font-medium text-white/80">此视频正在以画中画模式播放。</div>
                  <button id="pExitPipBtn" type="button" class="ft-press mt-1 px-4 py-1.5 rounded-full text-[12px] font-medium text-white/95 hover:text-white transition-colors" style="background: rgba(255,255,255,0.14); border: 1px solid rgba(255,255,255,0.22);">回到当前窗口播放</button>
                </div>

                <!-- Calm Monochrome Frosted Buffering Bumper -->
                <div id="pStageLoading" class="${this.opts.isDemo ? 'hidden' : ''} pointer-events-none absolute inset-0 z-[28] flex flex-col items-center justify-center gap-3 transition-opacity duration-200" style="background: #000000;">
                  ${renderStageBumperInnerHtml(this.opts.loadingStartedAt)}
                </div>

                <!-- Transition / Playback Error Overlay -->
                <div id="pStageError" class="hidden absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/88 backdrop-blur-sm"></div>

                <!-- Centered Play/Pause Flash Feedback -->
                <div id="pCenterFlash" class="pointer-events-none hidden absolute inset-0 z-30 flex items-center justify-center">
                  <div class="w-16 h-16 rounded-full flex items-center justify-center text-white backdrop-blur-md ft-center-flash" style="background: rgba(13,14,18,0.62);"></div>
                </div>

                <!-- Android Bilibili-style vertical gesture feedback -->
                <div id="pPlaybackGestureIndicator" class="pointer-events-none hidden absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-[40] min-w-[124px] px-4 py-3 rounded-2xl flex flex-col items-center gap-1 text-white backdrop-blur-md" style="background: rgba(13,14,18,0.78);">
                  <div id="pPlaybackGestureIcon" class="h-6 flex items-center justify-center"></div>
                  <div id="pPlaybackGestureLabel" class="text-[13px] font-medium whitespace-nowrap"></div>
                </div>

                <!-- Clean Synced Subtitle Overlay -->
                <div id="pSubOverlay" class="pointer-events-none absolute bottom-[88px] left-1/2 -translate-x-1/2 max-w-[84%] z-[22] hidden transition-all duration-200">
                  <div class="px-4 py-1.5 rounded-xl text-[14px] leading-snug text-white text-center backdrop-blur-md shadow-lg" style="background: rgba(8,9,14,0.74);">
                    <span id="pSubText"></span>
                  </div>
                </div>

                <!-- Auto-Advance Next Lecture Countdown Card -->
                <div id="pAutoNextCard" class="hidden ft-popover-up absolute right-4 bottom-[96px] z-30 w-[300px] rounded-2xl p-3.5 backdrop-blur-xl border border-white/15 text-white shadow-2xl space-y-2.5" style="background: rgba(18, 21, 34, 0.88);">
                  <div class="flex items-center justify-between gap-2 text-[12px]">
                    <span class="text-white/70 font-medium">即将播放下一节</span>
                    <span id="pAutoNextSec" class="px-2 py-0.5 rounded-full bg-white/15 text-[#BDC5EE] font-mono tabular-nums font-semibold">5s</span>
                  </div>
                  <div id="pAutoNextTitle" class="text-[13px] font-semibold text-white truncate"></div>
                  <div class="flex items-center justify-end gap-2 pt-0.5">
                    <button id="pAutoNextCancelBtn" type="button" class="ft-press px-3 py-1 rounded-full text-[12px] text-white/75 hover:text-white hover:bg-white/12 transition-colors">取消</button>
                    <button id="pAutoNextNowBtn" type="button" class="ft-press px-3.5 py-1 rounded-full text-[12px] font-semibold bg-[#BDC5EE] text-[#171B2E] hover:opacity-95 transition-opacity">立即播放</button>
                  </div>
                </div>

                <!-- Interactive Crop Selection Overlay (drag rectangle over PPT/blackboard) -->
                <div id="pCropOverlay" class="hidden absolute inset-0 z-[32] cursor-crosshair select-none" style="background: rgba(8,9,12,0.32); touch-action: none;">
                  <div class="absolute top-3 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full text-[12px] font-medium text-white shadow-lg" style="background: rgba(24,25,32,0.88);">
                    ${isAndroid ? '拖动画面选择要放大的 PPT 或黑板区域 · 点按缩放按钮取消' : '拖动鼠标框选要放大的 PPT 或黑板区域 · 按 Esc 取消'}
                  </div>
                  <div id="pCropRectBox" class="hidden absolute border-2 border-primary rounded" style="background: rgba(189,197,238,0.16);"></div>
                </div>

                <!-- Floating Auto-Hiding Glass Control Overlay -->
                <div id="pControlsOverlay" class="ft-controls-overlay pointer-events-none absolute inset-x-0 bottom-0 z-[35] pt-10 pb-2.5 px-4" style="background: linear-gradient(to top, rgba(8,10,18,0.90) 0%, rgba(8,10,18,0.56) 62%, rgba(8,10,18,0) 100%);">
                  <div id="pControlsInner" class="pointer-events-auto space-y-1.5">
                  <!-- Brand Cloud Mascot Heatmap + Live Directional Scrub Bar -->
                  <div id="pTimeline" data-scrub-dir="idle" class="ft-timeline relative pt-2.5 pb-1.5 cursor-pointer group" role="slider" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" style="touch-action: none;">
                    <svg id="pHeatSvg" viewBox="0 0 1000 24" preserveAspectRatio="none" class="ft-heat-svg w-full h-[18px] block overflow-visible ${this.opts.heatmap.length ? '' : 'hidden'}">
                      <defs>
                        <clipPath id="pHeatScrubClip">
                          <rect id="pHeatScrubRect" x="0" y="0" width="0" height="24"></rect>
                        </clipPath>
                      </defs>
                      <path id="pHeatArea" d="" style="fill: rgba(255, 255, 255, 0.14);"></path>
                      <path id="pHeatLine" d="" fill="none" stroke-width="1.3" style="stroke: rgba(224, 231, 255, 0.42);"></path>
                      <g clip-path="url(#pHeatScrubClip)">
                        <path id="pHeatActiveArea" class="ft-heat-active-area" d=""></path>
                        <path id="pHeatActiveLine" class="ft-heat-active-line" d="" fill="none" stroke-width="1.6"></path>
                      </g>
                    </svg>
                    <div id="pScrubNeedle" class="ft-scrub-needle pointer-events-none hidden" style="left: 0%;"></div>
                    <div class="ft-timeline-bar-wrap relative flex items-center">
                      <div class="ft-timeline-track w-full">
                        <div id="pBufferFill" class="ft-timeline-buffer" style="width: 0%;"></div>
                        <div id="pProgressFill" class="ft-timeline-fill" style="width: 0%;"></div>
                        <div id="pScrubRange" class="ft-timeline-scrub-range hidden" style="left: 0%; width: 0%;"></div>
                      </div>
                      <div id="pTimelineMarkers" class="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 z-[4]"></div>
                      <div id="pProgressThumb" data-scrub-dir="idle" class="ft-scrub-thumb" style="left: 0%;">
                        <svg viewBox="0 0 32 24" width="28" height="21" aria-hidden="true" class="block overflow-visible">
                          <ellipse cx="15.8" cy="21.8" rx="10.2" ry="1.6" fill="rgba(0, 0, 0, 0.28)"/>
                          <path d="M8.8 20.5 C4.8 20.5 2.4 17.9 2.4 14.6 C2.4 11.6 4.7 9.2 7.6 8.8 C8.8 5.4 12.1 3.1 16.0 3.1 C20.6 3.1 24.3 6.5 24.6 10.9 C27.2 11.3 29.2 13.3 29.2 15.8 C29.2 18.4 27.0 20.5 24.2 20.5 Z" fill="#FFFFFF" stroke="rgba(15, 23, 42, 0.46)" stroke-width="1.4" stroke-linejoin="round"/>
                          <g class="ft-cloud-eyes">
                            <rect x="12.2" y="10.8" width="2.3" height="4.8" rx="1.15" fill="#1E294B"/>
                            <rect x="19.5" y="10.8" width="2.3" height="4.8" rx="1.15" fill="#1E294B"/>
                            <ellipse cx="10.2" cy="15.4" rx="1.5" ry="0.85" fill="rgba(56, 189, 248, 0.34)"/>
                            <ellipse cx="23.8" cy="15.4" rx="1.5" ry="0.85" fill="rgba(56, 189, 248, 0.34)"/>
                          </g>
                        </svg>
                      </div>
                    </div>
                    <div id="pHoverTip" class="ft-scrub-tip pointer-events-none hidden">
                      <div id="pHoverPreviewWrap" class="hidden relative w-[176px] aspect-video rounded-[7px] overflow-hidden bg-black">
                        <img id="pHoverPreviewImg" class="w-full h-full object-contain hidden" alt="" />
                        <div id="pHoverPreviewLoading" class="absolute inset-0 flex items-center justify-center text-[11px] text-white/45">预览加载中…</div>
                      </div>
                      <div class="flex items-center justify-center gap-1.5 px-1.5 pt-1 pb-0.5">
                        <span id="pHoverTipTime" class="text-[12px] font-mono tabular-nums font-medium text-white">00:00</span>
                        <span id="pHoverTipDelta" class="hidden text-[11px] font-mono tabular-nums font-medium"></span>
                      </div>
                      <div id="pHoverTipSub" class="hidden px-1.5 pb-0.5 text-[11px] leading-tight text-white/78 max-w-[176px] truncate text-center"></div>
                    </div>
                  </div>

                  <!-- Glass Transport Row -->
                  <div class="flex items-center justify-between gap-2 text-white min-w-0">
                    <div class="flex items-center gap-1 min-w-0 shrink-0">
                      <button id="pPlayBtn" type="button" class="ft-press w-8 h-8 rounded-full flex items-center justify-center text-white hover:bg-white/15 transition-colors shrink-0" title="${isAndroid ? '播放 / 暂停' : '播放 / 暂停 (Space)'}">
                        ${icons.play(17)}
                      </button>
                      <button id="pBack5Btn" type="button" class="px-2 py-1 rounded-full text-[12px] text-white/75 hover:text-white hover:bg-white/14 transition-colors tabular-nums whitespace-nowrap shrink-0" title="${isAndroid ? '后退 5 秒' : '后退 5 秒 (←)'}">-5s</button>
                      <button id="pFwd5Btn" type="button" class="px-2 py-1 rounded-full text-[12px] text-white/75 hover:text-white hover:bg-white/14 transition-colors tabular-nums whitespace-nowrap shrink-0" title="${isAndroid ? '前进 5 秒' : '前进 5 秒 (→)'}">+5s</button>
                      <span id="pTimeText" class="text-[12px] font-mono tabular-nums text-white/85 ml-1 whitespace-nowrap shrink-0">00:00 / 00:00</span>
                      <span id="pResBadge" class="hidden sm:inline-flex px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums bg-white/14 text-white/85 whitespace-nowrap shrink-0" title="当前实际视频分辨率"></span>
                    </div>

                    <div class="flex items-center gap-1 shrink-0">
                      <!-- Fit / Remove Black Bars Popover (fixed min-width to prevent shift) -->
                      <div class="relative shrink-0">
                        <button id="pFitBtn" type="button" class="${this.controlToggleClass(this.videoFit !== 'contain', 'inline-flex items-center justify-center min-w-[56px] h-7 px-2 rounded-full text-[12px] whitespace-nowrap shrink-0')}" title="画面比例（去除上下黑边）">
                          <span id="pFitLabel">${this.videoFit === 'cover' ? '去黑边' : this.videoFit === 'fill' ? '拉伸' : '适应'}</span>
                        </button>
                        <div id="pFitMenu" class="hidden ft-popover-up absolute bottom-10 right-0 w-36 rounded-xl bg-[#181a24]/95 backdrop-blur-xl border border-white/15 shadow-2xl p-1.5 z-40 space-y-0.5 text-white">
                          ${(
                            [
                              ['contain', '适应（完整画面）'],
                              ['cover', '去黑边（裁剪）'],
                              ['fill', '拉伸铺满'],
                            ] as Array<[VideoFitMode, string]>
                          )
                            .map(
                              ([m, lbl]) => `
                            <button type="button" data-fit="${m}" class="w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between hover:bg-white/10 transition-colors ${
                              this.videoFit === m ? 'text-[#BDC5EE] font-medium' : 'text-white/80'
                            }"><span>${lbl}</span>${this.videoFit === m ? icons.check(13) : ''}</button>`
                            )
                            .join('')}
                        </div>
                      </div>

                      <!-- Warm Non-Harsh Vocal Enhancement Toggle -->
                      <button id="pAudioEnhBtn" type="button" class="${this.controlToggleClass(this.audioEnhance, 'inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-full text-[12px] whitespace-nowrap shrink-0')}" title="人声增强">
                        ${icons.waveform(14)}
                        <span class="ft-audio-enh-label">人声增强</span>
                      </button>

                      <!-- 2-Pass Retina WebGL2 Super-Resolution Popover (fixed min-width so neighbors never shift!) -->
                      <div class="relative shrink-0">
                        <button id="pEnhanceBtn" type="button" class="${this.controlToggleClass(this.enhanceLevel !== 'off', 'inline-flex items-center justify-center min-w-[80px] h-7 px-2 rounded-full text-[12px] whitespace-nowrap shrink-0')}" title="画面超分">
                          <span id="pEnhanceLabel">${this.enhanceLevel === 'text' ? '超分·清晰' : this.enhanceLevel === 'strong' ? '超分·板书' : '超分关闭'}</span>
                        </button>
                        <div id="pEnhanceMenu" class="hidden ft-popover-up absolute bottom-10 right-0 w-36 rounded-xl bg-[#181a24]/95 backdrop-blur-xl border border-white/15 shadow-2xl p-1.5 z-40 space-y-0.5 text-white">
                          ${(
                            [
                              ['off', '关闭'],
                              ['text', '清晰超分'],
                              ['strong', '板书增强'],
                            ] as Array<[EnhanceLevel, string]>
                          )
                            .map(
                              ([lv, lbl]) => `
                            <button type="button" data-enhance="${lv}" class="w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between hover:bg-white/10 transition-colors ${
                              this.enhanceLevel === lv ? 'text-[#BDC5EE] font-medium' : 'text-white/80'
                            }"><span>${lbl}</span>${this.enhanceLevel === lv ? icons.check(13) : ''}</button>`
                            )
                            .join('')}
                        </div>
                      </div>

                      <!-- Speed Dropdown (fixed min-width) -->
                      <div class="relative">
                        <button id="pSpeedBtn" type="button" class="inline-flex items-center justify-center min-w-[48px] h-7 px-2 rounded-full text-[12px] font-mono font-medium tabular-nums text-white/95 hover:bg-white/14 transition-colors" title="${isAndroid ? '调整倍速' : '倍速 ([ / ])'}">
                          ${formatSpeed(this.speed)}
                        </button>
                        <div id="pSpeedMenu" class="hidden ft-popover-up absolute bottom-10 right-0 w-24 rounded-xl bg-[#181a24]/95 backdrop-blur-xl border border-white/15 shadow-2xl py-1 z-40 text-white">
                          ${SPEED_STEPS.map(
                            (s) => `
                            <button type="button" data-speed="${s}" class="w-full px-3 py-1.5 text-left text-[12px] font-mono tabular-nums hover:bg-white/10 transition-colors ${
                              Math.abs(s - this.speed) < 0.01 ? 'text-[#BDC5EE] font-semibold' : 'text-white/80'
                            }">${formatSpeed(s)}</button>`
                          ).join('')}
                        </div>
                      </div>

                      <!-- Subtitle Toggle -->
                      <button id="pSubBtn" type="button" class="${this.controlToggleClass(this.subtitlesOn, 'w-8 h-8 rounded-full flex items-center justify-center')}" title="字幕开关">
                        ${icons.subtitles(16)}
                      </button>

                      <!-- Volume + Subtle Audio Source Popover (dynamically refreshed on switch) -->
                      <div class="relative flex items-center gap-0.5">
                        <button id="pMuteBtn" type="button" class="w-8 h-8 rounded-full flex items-center justify-center text-white/85 hover:text-white hover:bg-white/14 transition-colors" title="静音">
                          ${icons.volumeOn(16)}
                        </button>
                        <div id="pAudioSourceSlot" class="relative flex items-center"></div>
                      </div>
                      <input id="pVolSlider" type="range" min="0" max="100" value="85" class="ft-range-light hidden sm:block w-16" aria-label="音量" />

                      <!-- Cross-window Always-on-Top PiP -->
                      <button id="pSysPipBtn" type="button" class="w-8 h-8 rounded-full flex items-center justify-center text-white/85 hover:text-white hover:bg-white/14 transition-colors" title="画中画">
                        ${icons.pip(15)}
                      </button>

                      <!-- Fullscreen -->
                      <button id="pFullBtn" type="button" class="w-8 h-8 rounded-full flex items-center justify-center text-white/85 hover:text-white hover:bg-white/14 transition-colors" title="${isAndroid ? '全屏' : '全屏 (F)'}">
                        ${icons.maximize(16)}
                      </button>
                    </div>
                  </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Right Collapsible Floating Rounded Study Panel -->
          <aside id="pSidebar" class="ft-player-sidebar ${this.sidebarOpen ? '' : 'hidden'} w-[280px] lg:w-[300px] xl:w-[320px] 2xl:w-[340px] shrink-0 mb-3 mr-3 mt-1.5 ft-glass-surface rounded-[22px] flex flex-col overflow-hidden">
            <!-- 3-Tab Segmented Header -->
            <div class="shrink-0 p-3 pb-2">
              <div class="ft-player-seg grid grid-cols-3 p-1 rounded-full text-[12px]">
                <button type="button" data-side="lectures" class="py-1.5 rounded-full font-medium transition-colors">课次目录</button>
                <button type="button" data-side="transcript" class="py-1.5 rounded-full font-medium transition-colors">AI 字幕</button>
                <button type="button" data-side="notes" class="py-1.5 rounded-full font-medium transition-colors">笔记 <span id="pNotesBadge" class="opacity-70">${this.notes.length}</span></button>
              </div>
            </div>

            <!-- Dynamic Panel Body -->
            <div id="pSideBody" class="flex-1 min-h-0 flex flex-col overflow-hidden"></div>
          </aside>
        </div>

        <!-- Slide-over Modal for AI Summary / Courseware -->
        <div id="pModal" class="hidden fixed inset-0 z-50 ft-modal-backdrop flex items-center justify-center p-6">
          <div class="w-full max-w-[520px] max-h-[80vh] rounded-2xl border border-hairline shadow-2xl flex flex-col overflow-hidden ft-modal-panel">
            <div class="px-5 py-3.5 border-b border-hairline flex items-center justify-between">
              <h3 id="pModalTitle" class="text-[14px] font-semibold text-fg"></h3>
              <button id="pModalClose" type="button" class="w-7 h-7 rounded-full flex items-center justify-center text-fg-muted hover:text-fg hover:bg-surface-high">${icons.close(16)}</button>
            </div>
            <div id="pModalBody" class="flex-1 overflow-y-auto ft-scroll p-5 space-y-3 text-[13px]"></div>
          </div>
        </div>

        <!-- Spotlight Course-Wide Knowledge Search Modal (⌘K) -->
        <div id="pCourseSearchModal" class="hidden fixed inset-0 z-[55] ft-modal-backdrop flex items-start justify-center pt-[10vh] px-6 pb-6">
          <div class="w-full max-w-[600px] max-h-[76vh] rounded-3xl border border-hairline shadow-2xl flex flex-col overflow-hidden ft-modal-panel">
            <div class="px-4 py-3 border-b border-hairline flex items-center gap-2.5">
              <span class="text-primary shrink-0">${icons.search(17)}</span>
              <input
                id="pCourseSearchInput"
                type="text"
                placeholder="搜索《${escapeHtml(this.opts.course.subjName)}》全课知识点..."
                class="flex-1 min-w-0 bg-transparent text-[14px] text-fg placeholder:text-fg-subtle outline-none"
              />
              <button id="pCourseSearchClear" type="button" class="hidden w-7 h-7 rounded-full items-center justify-center text-fg-muted hover:text-fg hover:bg-surface-high shrink-0" aria-label="清除课程搜索" title="清除搜索">${icons.close(14)}</button>
              ${isAndroid ? '' : '<kbd class="hidden sm:inline-block px-1.5 py-0.5 rounded bg-surface-low border border-hairline text-[11px] font-mono text-fg-subtle shrink-0">ESC</kbd>'}
              <button id="pCourseSearchClose" type="button" class="w-7 h-7 rounded-full flex items-center justify-center text-fg-muted hover:text-fg hover:bg-surface-high shrink-0">${icons.close(15)}</button>
            </div>
            <div class="px-4 py-2 bg-surface-low/60 border-b border-hairline flex items-center justify-between gap-2 text-[12px]">
              <span id="pCourseModalStats" class="text-fg-subtle tabular-nums truncate"></span>
              <button id="pCourseModalRefreshBtn" type="button" class="ft-press inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-surface-container text-primary hover:bg-surface-high font-medium shrink-0">
                ${icons.refresh(11)}
                <span>刷新索引</span>
              </button>
            </div>
            <div id="pCourseSearchResults" class="flex-1 overflow-y-auto ft-scroll p-3.5 space-y-2.5"></div>
          </div>
        </div>
      </div>
    `;

    this.renderMultiStreamControls();
    this.renderAudioSourceControl();
    this.initMediaElements();
    this.renderHeatmap();
    this.renderTimelineMarkers();
    this.applyLayout();
    this.syncSideTabs();
    this.renderSidePanelContent();
    this.updateTimeDisplay();
    this.bindEvents();
    this.bindPipDrag();
    this.bindPipResize();
    this.bindSplitDrag();
    this.bindZoomAndPan();
    this.applyZoomTransform();

    window.addEventListener('keydown', this.keyHandler);
    document.addEventListener('click', this.docClickHandler);

    // Autoplay immediately upon entering a course
    if (!this.opts.isDemo) {
      this.startAutoplay();
    } else {
      this.togglePlay();
    }

    // Periodic progress saver every 8s
    this.progressSaveTimer = window.setInterval(() => {
      if (this.playing) this.saveProgressNow();
    }, 8000);
  }

  private startAutoplay(): void {
    const videos = this.getActiveVideos();
    if (!videos.length) {
      this.failLectureTransition('本节没有可播放的视频流');
      return;
    }
    this.playing = true;
    this.vocalEnhancer.setPaused(false);
    this.updatePlayIcon();
    for (const v of videos) this.playVideo(v);
  }

  private playVideo(v: HTMLVideoElement): void {
    if (this.destroyed || !this.playing || !this.getActiveVideos().includes(v)) return;
    const gen = this.transition.mediaGeneration;
    v.play().catch((err) => {
      if (this.destroyed || !this.playing || !this.transition.isEventCurrent(gen) || v !== this.getMasterVideo()) return;
      // Seeking, reparenting or pausing a stream can interrupt its outstanding play request.
      if (err?.name === 'AbortError') return;
      if (err?.name === 'NotAllowedError') {
        this.togglePlay();
        this.hideStageLoading();
        this.opts.onToast('自动播放受限，请点击播放按钮', 'warn');
        return;
      }
      this.failLectureTransition('视频无法播放，请检查网络连接或本地缓存后重试');
    });
  }

  private applyCssCropFallback(video: HTMLVideoElement, crop: CropRect | null): void {
    if (!crop || crop.w <= 0 || crop.h <= 0) {
      video.style.transform = '';
      video.style.transformOrigin = '';
      video.style.objectFit = '';
      return;
    }
    // Android WebView can run without a usable WebGL video texture. Keep crop
    // usable with a CSS fallback while the native renderer is unavailable.
    video.style.objectFit = 'fill';
    video.style.transformOrigin = '0 0';
    video.style.transform = `scale(${(1 / crop.w).toFixed(4)}, ${(1 / crop.h).toFixed(4)}) translate(${-crop.x * 100}%, ${-crop.y * 100}%)`;
  }

  private applyVideoFitAndEnhance(): void {
    const fitClass =
      this.videoFit === 'cover'
        ? 'object-cover'
        : this.videoFit === 'fill'
          ? 'object-fill'
          : 'object-contain';

    const activePrimaryVideo =
      this.getMediaEl(this.layout === 'single' ? this.singleRole : this.primaryRole) ||
      this.getMasterVideo();

    for (const v of this.getAllVideos()) {
      v.classList.remove('object-contain', 'object-cover', 'object-fill');
      v.classList.add(fitClass);
      v.style.filter = '';
      if (v !== activePrimaryVideo) this.applyCssCropFallback(v, null);

      let renderer = this.glRenderers.get(v);
      if (!renderer && !this.opts.isDemo) {
        renderer = new WebGLVideoRenderer(v);
        if (renderer.isSupported()) {
          this.glRenderers.set(v, renderer);
        } else {
          renderer = undefined;
        }
      }
      if (renderer) {
        const parent = v.parentElement;
        const useCrop = this.cropMode !== 'off' && v === activePrimaryVideo;
        const shouldUseGL = Boolean(parent) && (this.enhanceLevel !== 'off' || useCrop);

        if (!parent || !shouldUseGL) {
          renderer.setState('off', this.videoFit, null);
          renderer.canvas.classList.add('hidden');
          if (renderer.canvas.parentElement) renderer.canvas.remove();
          v.classList.remove('absolute', 'opacity-0', 'pointer-events-none', 'w-px', 'h-px');
          this.applyCssCropFallback(v, useCrop ? this.getActiveCropRect() : null);
        } else {
          const rect = useCrop ? this.getActiveCropRect() : null;
          renderer.setState(this.enhanceLevel, this.videoFit, rect);
          renderer.canvas.className = 'w-full h-full block pointer-events-none';
          if (renderer.canvas.parentElement !== parent) {
            parent.appendChild(renderer.canvas);
          }
          // Only hide raw <video> once a real frame is decoded so switching cameras never flashes black!
          const hasFrame = v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0;
          if (hasFrame) {
            renderer.canvas.classList.remove('hidden');
            renderer.renderOnce();
            v.classList.add('absolute', 'opacity-0', 'pointer-events-none', 'w-px', 'h-px');
            this.applyCssCropFallback(v, null);
          } else {
            renderer.canvas.classList.add('hidden');
            v.classList.remove('absolute', 'opacity-0', 'pointer-events-none', 'w-px', 'h-px');
            this.applyCssCropFallback(v, useCrop ? this.getActiveCropRect() : null);
          }
        }
      } else if (this.cropMode !== 'off' && v === activePrimaryVideo) {
        // WebGLVideoRenderer is unavailable in some Android WebViews.
        this.applyCssCropFallback(v, this.getActiveCropRect());
      }
    }
    this.applyPlaybackBrightness();
    this.updateResolutionBadge();
  }

  private getActiveCropRect(): CropRect | null {
    if (this.cropMode === 'left55') return { x: 0, y: 0, w: 0.55, h: 1 };
    if (this.cropMode === 'custom' && this.customCrop) return this.customCrop;
    return null;
  }

  private updateResolutionBadge(): void {
    const badge = this.opts.container.querySelector<HTMLElement>('#pResBadge');
    const master = this.getMediaEl(this.primaryRole) || this.getMasterVideo();
    if (!badge || !master || !master.videoWidth || !master.videoHeight) return;
    const shortSide = Math.min(master.videoWidth, master.videoHeight);
    const label = shortSide >= 1000 ? '1080P' : shortSide >= 700 ? '720P' : shortSide >= 500 ? '540P' : `${shortSide}P`;
    badge.textContent = label;
    badge.title = `当前实际分辨率：${master.videoWidth}×${master.videoHeight}`;
  }

  private roleLabel(role: StreamRole): string {
    return role === 'ppt' ? 'PPT' : role === 'teacher' ? '教师/黑板' : '教室';
  }

  private createVideoEl(streamUrl: string, role: StreamRole, eagerPreload = true): HTMLVideoElement {
    const gen = this.transition.mediaGeneration;
    const v = document.createElement('video');
    v.playsInline = true;
    v.preload = eagerPreload ? 'auto' : 'none';
    v.crossOrigin = 'anonymous';
    v.className = 'w-full h-full object-contain bg-black';
    v.muted = this.muted || role !== this.audioRole;
    v.volume = this.volume;
    v.defaultPlaybackRate = this.speed;
    v.playbackRate = this.speed;
    (v as HTMLVideoElement & { preservesPitch?: boolean }).preservesPitch = true;

    const isCurrentMaster = () =>
      !this.destroyed && this.transition.isEventCurrent(gen) && v === this.getMasterVideo();

    const handleMediaError = () => {
      const visibleRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
      const isCurrentVisible = !this.destroyed && this.transition.isEventCurrent(gen) && role === visibleRole;
      if (isCurrentMaster() || isCurrentVisible) {
        logDiag('error', 'player', `Media error on ${role} (${v.error?.code ?? 'unknown'})`);
        this.failLectureTransition('视频无法加载，请检查网络连接或本地缓存后重试');
      }
    };
    v.addEventListener('error', handleMediaError);

    const resolvedStreamUrl = decorateLocalMediaUrl(streamUrl);
    if (resolvedStreamUrl.toLowerCase().includes('.m3u8')) {
      void import('hls.js')
        .then(({ default: HlsCtor }) => {
          if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
          if (HlsCtor.isSupported()) {
            const hls = new HlsCtor({
              enableWorker: true,
              maxBufferLength: this.videoPreload ? 120 : 20,
              maxMaxBufferLength: this.videoPreload ? 300 : 30,
              maxBufferSize: this.videoPreload ? 150 * 1024 * 1024 : 30 * 1024 * 1024,
              backBufferLength: 60,
              xhrSetup: (xhr, reqUrl) => {
                const tok = getLocalAuthToken();
                if (!tok) return;
                const isSameOriginLocal =
                  reqUrl.startsWith('/media') ||
                  reqUrl.startsWith('/api') ||
                  reqUrl.startsWith('/local/') ||
                  (typeof window !== 'undefined' &&
                    reqUrl.startsWith(window.location.origin) &&
                    /\/(media|api|local)(\/|\?|$)/.test(reqUrl.slice(window.location.origin.length)));
                if (isSameOriginLocal) {
                  xhr.setRequestHeader('X-Feitian-Token', tok);
                }
              },
            });
            hls.on(HlsCtor.Events.ERROR, (_, data) => {
              if (data.fatal) handleMediaError();
            });
            hls.loadSource(resolvedStreamUrl);
            hls.attachMedia(v);
            this.hlsInstances.push(hls);
          } else {
            v.src = resolvedStreamUrl;
          }
        })
        .catch(() => {
          if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
          handleMediaError();
        });
    } else {
      v.src = resolvedStreamUrl;
    }

    v.addEventListener('loadedmetadata', () => {
      if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
      if (isCurrentMaster() && Number.isFinite(v.duration) && v.duration > 0) {
        this.duration = v.duration;
        this.updateTimeDisplay();
      }
      const targetSeek = this.pendingInitialSeekSec ?? (this.currentTime > 1 ? this.currentTime : null);
      if (targetSeek !== null && v.currentTime < 1) {
        v.currentTime = Math.min(targetSeek, v.duration || targetSeek);
      }
      if (Math.abs(v.playbackRate - this.speed) > 0.01) {
        v.playbackRate = this.speed;
      }
      this.updateResolutionBadge();
      if (this.enhanceLevel !== 'off' || this.cropMode !== 'off') {
        this.applyVideoFitAndEnhance();
      }
    });

    v.addEventListener('loadeddata', () => {
      if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
      const visibleRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
      if (isCurrentMaster() || role === visibleRole) this.hideStageLoading();
      if (this.enhanceLevel !== 'off' || this.cropMode !== 'off') {
        this.applyVideoFitAndEnhance();
      }
    });
    v.addEventListener('canplay', () => {
      if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
      const visibleRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
      if (isCurrentMaster() || role === visibleRole) this.hideStageLoading();
      if (this.enhanceLevel !== 'off' || this.cropMode !== 'off') {
        this.applyVideoFitAndEnhance();
      }
    });
    v.addEventListener('seeked', () => {
      if (this.destroyed || !this.transition.isEventCurrent(gen)) return;
      if (isCurrentMaster() && this.pendingInitialSeekSec !== null && Math.abs(v.currentTime - this.pendingInitialSeekSec) < 3) {
        this.pendingInitialSeekSec = null;
      }
      const r = this.glRenderers.get(v);
      if (r && (this.enhanceLevel !== 'off' || this.cropMode !== 'off')) {
        r.renderOnce();
      }
    });

    // Attach clock/state listeners to EVERY stream element, gated dynamically on `v === this.getMasterVideo()`
    // so switching audio sources seamlessly transfers timeupdate, subtitles, progress & auto-next (P2-03)!
    v.addEventListener('progress', () => {
      if (!isCurrentMaster()) return;
      this.updateBufferDisplay();
    });
    v.addEventListener('timeupdate', () => {
      if (!isCurrentMaster()) return;
      if (this.pendingInitialSeekSec !== null) {
        if (v.currentTime < 1 && this.pendingInitialSeekSec > 2) {
          if (v.readyState >= 1) {
            try {
              v.currentTime = Math.min(this.pendingInitialSeekSec, v.duration || this.pendingInitialSeekSec);
            } catch { /* ignore */ }
          }
          return;
        }
        if (Math.abs(v.currentTime - this.pendingInitialSeekSec) < 5) {
          this.pendingInitialSeekSec = null;
        }
      }
      this.currentTime = v.currentTime;
      this.syncSlaves();
      this.updateTimeDisplay();
    });
    v.addEventListener('ended', () => {
      if (!isCurrentMaster() || !this.playbackStarted) return;
      this.playing = false;
      this.vocalEnhancer.setPaused(true);
      this.updatePlayIcon();
      this.saveProgressNow(true);
      this.startAutoNextCountdown();
    });
    v.addEventListener('playing', () => {
      if (!isCurrentMaster()) return;
      this.playbackStarted = true;
      this.hideStageLoading();
      if (!this.playing) {
        this.playing = true;
        this.vocalEnhancer.setPaused(false);
        this.updatePlayIcon();
      }
      this.scheduleControlsHide();
    });
    v.addEventListener('pause', () => {
      if (!isCurrentMaster()) return;
      if (this.playing && !this.suppressMediaPauseEvents) {
        this.playing = false;
        this.vocalEnhancer.setPaused(true);
        this.updatePlayIcon();
        this.showControls();
      }
    });

    // Only attach Web Audio vocal enhancement when explicitly enabled!
    if (role === this.audioRole && this.audioEnhance) {
      this.vocalEnhancer.attach(v);
      this.vocalEnhancer.setEnabled(true);
    }

    return v;
  }

  private initMediaElements(): void {
    if (this.opts.isDemo) return;

    const streams = this.opts.detail.streams;
    if (streams.length > 0) {
      for (const s of streams) {
        const isMaster = s.role === this.audioRole;
        const isInitiallyVisible =
          s.role === (this.layout === 'single' ? this.singleRole : this.primaryRole) ||
          (this.layout !== 'single' && s.role === this.secondaryRole);
        const v = this.createVideoEl(s.playUrl, s.role, isMaster || isInitiallyVisible);
        if (s.role === 'ppt') this.videoPpt = v;
        else if (s.role === 'teacher') this.videoTeacher = v;
        else if (s.role === 'room') this.videoRoom = v;
      }
      this.syncMediaPreload();
      return;
    }

    if (this.opts.offlineLocalUrl) {
      this.audioRole = this.opts.offlineSecondaryUrl ? 'teacher' : 'ppt';
      this.videoPpt = this.createVideoEl(this.opts.offlineLocalUrl, 'ppt', true);
      if (this.opts.offlineSecondaryUrl) {
        this.videoTeacher = this.createVideoEl(this.opts.offlineSecondaryUrl, 'teacher', true);
      }
      this.stopMediaPreload(true);
      return;
    }
    this.syncMediaPreload();
  }

  private getMediaEl(role: StreamRole): HTMLVideoElement | null {
    if (role === 'ppt') return this.videoPpt;
    if (role === 'teacher') return this.videoTeacher;
    return this.videoRoom;
  }

  private getMasterVideo(): HTMLVideoElement | null {
    return (
      this.getMediaEl(this.audioRole) ||
      this.videoPpt ||
      this.videoTeacher ||
      this.videoRoom
    );
  }

  private getAllVideos(): HTMLVideoElement[] {
    return [this.videoPpt, this.videoTeacher, this.videoRoom].filter(
      (v): v is HTMLVideoElement => Boolean(v)
    );
  }

  private getActiveVideos(): HTMLVideoElement[] {
    const activeSet = new Set<HTMLVideoElement>();
    const master = this.getMasterVideo();
    if (master) activeSet.add(master);
    const prim = this.getMediaEl(this.layout === 'single' ? this.singleRole : this.primaryRole);
    if (prim) activeSet.add(prim);
    if (this.layout === 'split' || this.layout === 'pip') {
      const sec = this.getMediaEl(this.secondaryRole);
      if (sec) activeSet.add(sec);
    }
    return [...activeSet];
  }

  private createDemoNode(role: StreamRole): HTMLElement {
    const div = document.createElement('div');
    div.className = 'w-full h-full flex items-center justify-center';
    div.dataset.demoStream = role;
    if (role === 'ppt') {
      div.innerHTML = renderDemoPptFrame(
        this.opts.detail.title.split('·').pop()?.trim() || this.opts.detail.title,
        this.opts.resolvedTheme
      );
    } else {
      div.innerHTML = renderDemoCameraFrame(
        role === 'room' ? 'room' : 'teacher',
        this.opts.detail.teacherName || '李野',
        this.opts.detail.clroName || 'D1203'
      );
    }
    return div;
  }

  private placeStreamInSlot(slot: HTMLElement, role: StreamRole): void {
    if (this.opts.isDemo) {
      const existing = slot.querySelector<HTMLElement>(`[data-demo-stream="${role}"]`);
      if (!existing || slot.children.length !== 1) {
        slot.innerHTML = '';
        slot.appendChild(this.createDemoNode(role));
      }
      return;
    }

    const target = this.getMediaEl(role) || this.getMasterVideo();
    if (!target) {
      slot.innerHTML = `<div class="text-[13px] text-fg-muted">暂无可用视频流</div>`;
      return;
    }
    this.prepareVisibleStream(target);
    // Move existing <video> element without destroying/reloading or firing unnecessary pause!
    if (target.parentElement !== slot) {
      for (const child of [...slot.children]) {
        if (child !== target) child.remove();
      }
      slot.appendChild(target);
    }
  }

  /**
   * Streams that were outside the initial layout are created with preload=none.
   * WebView does not always begin fetching after only changing preload, which
   * leaves a newly selected camera showing a permanent black frame. Warm the
   * native media element before it is moved into the visible slot.
   */
  private prepareVisibleStream(video: HTMLVideoElement): void {
    if (video.preload === 'none') {
      video.preload = 'auto';
      const src = video.currentSrc || video.src || '';
      if (src && !src.startsWith('blob:') && video.readyState === 0) {
        try {
          video.load();
        } catch {
          // A provider-managed HLS element may reject an explicit reload.
        }
      }
    }
  }

  private applyLayout(): void {
    const wasPlaying = this.playing;
    this.suppressMediaPauseEvents = true;
    const c = this.opts.container;
    const primary = c.querySelector<HTMLElement>('#pPrimarySlot')!;
    const secondary = c.querySelector<HTMLElement>('#pSecondarySlot')!;
    const handle = c.querySelector<HTMLElement>('#pSplitHandle')!;
    const pipShell = c.querySelector<HTMLElement>('#pPipShell')!;
    const pipInner = c.querySelector<HTMLElement>('#pPipInner')!;
    const splitSwap = c.querySelector<HTMLElement>('#pSplitSwapBtn')!;
    const pipLabel = c.querySelector<HTMLElement>('#pPipLabel')!;
    const visibleRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const visibleVideo = this.getMediaEl(visibleRole);
    const visibleVideoNeedsLoad = Boolean(
      visibleVideo && (visibleVideo.readyState < 2 || visibleVideo.videoWidth <= 0)
    );
    if (visibleVideoNeedsLoad) this.showStageLoading();
    pipShell.style.width = `${this.pipSizePercent}%`;
    pipShell.style.minWidth = isAndroidPlatform() ? '140px' : '240px';
    pipShell.style.maxWidth = isAndroidPlatform() ? '320px' : '480px';

    if (this.layout === 'pip') {
      primary.style.flex = '1';
      primary.style.width = '';
      secondary.classList.add('hidden');
      handle.classList.add('hidden');
      splitSwap.classList.add('hidden');

      this.placeStreamInSlot(primary, this.primaryRole);
      this.placeStreamInSlot(pipInner, this.secondaryRole);
      pipLabel.textContent = this.roleLabel(this.secondaryRole);

      pipShell.classList.remove('hidden');
      requestAnimationFrame(() => this.clampPipPosition());
    } else if (this.layout === 'split') {
      primary.style.flex = 'none';
      primary.style.width = `${this.splitPercent}%`;
      secondary.style.flex = '1';
      secondary.style.width = '';
      secondary.classList.remove('hidden');
      handle.classList.remove('hidden');
      splitSwap.classList.remove('hidden');
      pipShell.classList.add('hidden');

      this.placeStreamInSlot(primary, this.primaryRole);
      this.placeStreamInSlot(secondary, this.secondaryRole);
    } else {
      primary.style.flex = '1';
      primary.style.width = '';
      secondary.classList.add('hidden');
      handle.classList.add('hidden');
      splitSwap.classList.add('hidden');
      pipShell.classList.add('hidden');

      this.placeStreamInSlot(primary, this.singleRole);
    }

    if (visibleVideo && !visibleVideoNeedsLoad && visibleVideo.readyState >= 2) {
      this.hideStageLoading();
    }

    // Update top bar segmented buttons
    c.querySelectorAll<HTMLButtonElement>('[data-layout]').forEach((btn) => {
      const active = btn.dataset.layout === this.layout;
      btn.className = `px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors ${
        active ? 'ft-player-seg-active' : 'text-fg-muted hover:text-fg'
      }`;
      btn.style.background = '';
    });

    const activeCam = this.layout === 'single' ? this.singleRole : this.primaryRole;
    c.querySelectorAll<HTMLButtonElement>('[data-cam]').forEach((btn) => {
      const active = btn.dataset.cam === activeCam;
      btn.className = `px-2.5 py-1 rounded-full font-medium whitespace-nowrap shrink-0 transition-colors ${
        active ? 'ft-player-seg-active' : 'text-fg-muted hover:text-fg'
      }`;
      btn.style.background = '';
    });

    // Ensure the active audio master stays mounted in #pAudioHost when viewing another camera (e.g. Single mode!)
    if (!this.opts.isDemo) {
      const audioHost = c.querySelector<HTMLElement>('#pAudioHost');
      const master = this.getMasterVideo();
      if (audioHost && master) {
        const visibleRoles = new Set<StreamRole>();
        if (this.layout === 'single') {
          visibleRoles.add(this.singleRole);
        } else {
          visibleRoles.add(this.primaryRole);
          if (this.layout === 'split' || this.layout === 'pip') {
            visibleRoles.add(this.secondaryRole);
          }
        }
        if (!visibleRoles.has(this.audioRole) && master.parentElement !== audioHost) {
          audioHost.appendChild(master);
        }
      }
    }

    // Pause hidden non-audio streams & keep visible + audio streams smoothly playing without pausing!
    if (!this.opts.isDemo) {
      const activeSet = new Set(this.getActiveVideos());
      const master = this.getMasterVideo();
      for (const v of this.getAllVideos()) {
        v.muted = this.muted || v !== master;
        if (activeSet.has(v)) {
          if (v.preload === 'none') v.preload = 'auto';
          if (master && v !== master && shouldResyncSlave(master.currentTime, v.currentTime, 0.35)) {
            try { v.currentTime = master.currentTime; } catch { /* ignore */ }
          }
          if (Math.abs(v.playbackRate - this.speed) > 0.01) v.playbackRate = this.speed;
          if (wasPlaying) {
            if (this.audioEnhance && v === master) this.vocalEnhancer.resumeIfNeeded();
            this.playVideo(v);
          }
        } else if (!v.paused) {
          v.pause();
        }
      }
      if (wasPlaying) {
        requestAnimationFrame(() => {
          if (this.destroyed || !this.playing) return;
          for (const v of this.getActiveVideos()) {
            if (v.paused) this.playVideo(v);
          }
        });
      }
    }

    this.playing = wasPlaying;
    this.updatePlayIcon();
    this.applyVideoFitAndEnhance();
    this.applyZoomTransform();
    requestAnimationFrame(() => {
      if (!this.destroyed && !this.inMiniMode) {
        this.applyVideoFitAndEnhance();
      }
    });
    window.setTimeout(() => { this.suppressMediaPauseEvents = false; }, 120);
  }

  private resetHoverPreview(): void {
    if (this.previewDebounceTimer !== null) {
      window.clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
    this.previewPendingBucket = null;
    this.previewActiveBucket = null;
    this.previewSeeking = false;
    this.previewFrameCache.clear();
    if (this.previewVideo) {
      try {
        this.previewVideo.pause();
        this.previewVideo.removeAttribute('src');
        this.previewVideo.load();
      } catch { /* ignore */ }
      this.previewVideo = null;
    }
    this.previewUrl = '';
    const img = this.opts.container.querySelector<HTMLImageElement>('#pHoverPreviewImg');
    if (img) {
      img.removeAttribute('src');
      img.classList.add('hidden');
    }
  }

  private getPreviewSourceUrl(): string {
    if (this.opts.isDemo) return '';
    const role = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const stream = this.opts.detail.streams.find((s) => s.role === role);
    let raw = stream?.playUrl || '';
    if (!raw && role === 'ppt' && this.opts.offlineLocalUrl) raw = this.opts.offlineLocalUrl;
    if (!raw && role === 'teacher' && this.opts.offlineSecondaryUrl) raw = this.opts.offlineSecondaryUrl;
    if (!raw || raw.startsWith('blob:') || raw.toLowerCase().includes('.m3u8')) return '';
    const decorated = decorateLocalMediaUrl(raw);
    const hashIdx = decorated.indexOf('#');
    const base = hashIdx >= 0 ? decorated.slice(0, hashIdx) : decorated;
    const hash = hashIdx >= 0 ? decorated.slice(hashIdx) : '';
    if (base.includes('/media?') && !base.includes('preview=1')) {
      return `${base}&preview=1${hash}`;
    }
    return decorated;
  }

  private showHoverPreviewImage(dataUrl: string): void {
    const img = this.opts.container.querySelector<HTMLImageElement>('#pHoverPreviewImg');
    const loading = this.opts.container.querySelector<HTMLElement>('#pHoverPreviewLoading');
    if (img) {
      img.src = dataUrl;
      img.classList.remove('hidden');
    }
    loading?.classList.add('hidden');
  }

  private storePreviewFrame(bucket: number, dataUrl: string): void {
    this.previewFrameCache.set(bucket, dataUrl);
    if (this.previewFrameCache.size > 80) {
      const oldest = this.previewFrameCache.keys().next().value;
      if (oldest !== undefined) this.previewFrameCache.delete(oldest);
    }
  }

  private ensurePreviewVideo(url: string): HTMLVideoElement | null {
    if (this.previewVideo && this.previewUrl === url) return this.previewVideo;
    if (typeof document === 'undefined') return null;
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    v.src = url;
    v.addEventListener('seeked', () => {
      const bucket = this.previewActiveBucket;
      this.previewSeeking = false;
      if (bucket !== null && this.previewUrl === url && v.videoWidth > 0 && v.videoHeight > 0) {
        try {
          if (!this.previewCanvas) {
            this.previewCanvas = document.createElement('canvas');
            this.previewCanvas.width = 240;
            this.previewCanvas.height = 135;
          }
          const ctx = this.previewCanvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, this.previewCanvas.width, this.previewCanvas.height);
            const scale = Math.min(this.previewCanvas.width / v.videoWidth, this.previewCanvas.height / v.videoHeight);
            const dw = v.videoWidth * scale;
            const dh = v.videoHeight * scale;
            const dx = (this.previewCanvas.width - dw) / 2;
            const dy = (this.previewCanvas.height - dh) / 2;
            ctx.drawImage(v, dx, dy, dw, dh);
            const dataUrl = this.previewCanvas.toDataURL('image/jpeg', 0.72);
            this.storePreviewFrame(bucket, dataUrl);
            if (this.previewPendingBucket === null || this.previewPendingBucket === bucket) {
              this.showHoverPreviewImage(dataUrl);
            }
          }
        } catch { /* ignore tainted or unsupported canvas errors */ }
      }
      if (this.previewPendingBucket !== null && this.previewPendingBucket !== bucket) {
        const next = this.previewPendingBucket;
        this.previewPendingBucket = null;
        this.seekPreviewVideo(next);
      }
    });
    v.addEventListener('error', () => {
      this.previewSeeking = false;
      this.previewActiveBucket = null;
    });
    this.previewVideo = v;
    this.previewUrl = url;
    return v;
  }

  private seekPreviewVideo(bucket: number): void {
    const url = this.getPreviewSourceUrl();
    if (!url) return;
    const v = this.ensurePreviewVideo(url);
    if (!v) return;
    if (this.previewSeeking) {
      this.previewPendingBucket = bucket;
      return;
    }
    this.previewSeeking = true;
    this.previewActiveBucket = bucket;
    const target = this.duration > 0 ? Math.max(0, Math.min(this.duration - 0.5, bucket)) : Math.max(0, bucket);
    try {
      v.currentTime = target;
    } catch {
      this.previewSeeking = false;
    }
  }

  private updateHoverPreview(targetTime: number): void {
    const wrap = this.opts.container.querySelector<HTMLElement>('#pHoverPreviewWrap');
    const img = this.opts.container.querySelector<HTMLImageElement>('#pHoverPreviewImg');
    const loading = this.opts.container.querySelector<HTMLElement>('#pHoverPreviewLoading');
    const url = this.getPreviewSourceUrl();
    if (!wrap || !url || !Number.isFinite(targetTime) || this.duration <= 0) {
      wrap?.classList.add('hidden');
      return;
    }
    if (this.previewUrl && this.previewUrl !== url) {
      this.resetHoverPreview();
    }
    wrap.classList.remove('hidden');
    const bucket = Math.max(0, Math.round(targetTime / 5) * 5);
    const cached = this.previewFrameCache.get(bucket);
    if (cached) {
      this.showHoverPreviewImage(cached);
      return;
    }

    // Fast path: capture directly from the live visible <video> when hovering nearby.
    const role = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const live = this.getMediaEl(role);
    if (live && live.readyState >= 2 && live.videoWidth > 0 && Math.abs((live.currentTime || 0) - targetTime) <= 2.5) {
      try {
        if (!this.previewCanvas) {
          this.previewCanvas = document.createElement('canvas');
          this.previewCanvas.width = 240;
          this.previewCanvas.height = 135;
        }
        const ctx = this.previewCanvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, this.previewCanvas.width, this.previewCanvas.height);
          const scale = Math.min(this.previewCanvas.width / live.videoWidth, this.previewCanvas.height / live.videoHeight);
          const dw = live.videoWidth * scale;
          const dh = live.videoHeight * scale;
          ctx.drawImage(live, (this.previewCanvas.width - dw) / 2, (this.previewCanvas.height - dh) / 2, dw, dh);
          const dataUrl = this.previewCanvas.toDataURL('image/jpeg', 0.72);
          this.storePreviewFrame(bucket, dataUrl);
          this.showHoverPreviewImage(dataUrl);
          return;
        }
      } catch { /* fall through to hidden preview video */ }
    }

    if (img && !img.src) img.classList.add('hidden');
    loading?.classList.remove('hidden');
    if (this.previewDebounceTimer !== null) window.clearTimeout(this.previewDebounceTimer);
    this.previewDebounceTimer = window.setTimeout(() => {
      this.previewDebounceTimer = null;
      this.seekPreviewVideo(bucket);
    }, 110);
  }

  private swapScreens(): void {
    const tmp = this.primaryRole;
    this.primaryRole = this.secondaryRole;
    this.secondaryRole = tmp;
    this.applyLayout();
    this.opts.onToast('已互换主副画面');
  }

  private syncSlaves(): void {
    if (Date.now() < this.resyncSuppressUntil) return;
    const master = this.getMasterVideo();
    if (!master) return;
    for (const v of this.getActiveVideos()) {
      if (v === master) continue;
      if (shouldResyncSlave(master.currentTime, v.currentTime, 0.35)) {
        v.currentTime = master.currentTime;
      }
      if (Math.abs(v.playbackRate - master.playbackRate) > 0.01) {
        v.playbackRate = master.playbackRate;
      }
    }
  }

  private togglePlay(): void {
    if (this.destroyed || this.transition.isTransitioning) return;
    this.cancelAutoNextCountdown();
    this.playing = !this.playing;
    if (this.opts.isDemo) {
      if (this.demoTimer !== null) {
        window.clearInterval(this.demoTimer);
        this.demoTimer = null;
      }
      if (this.playing) {
        this.demoTimer = window.setInterval(() => {
          this.currentTime = Math.min(this.duration, this.currentTime + this.speed);
          if (this.currentTime >= this.duration) {
            this.playing = false;
            this.updatePlayIcon();
            if (this.demoTimer !== null) window.clearInterval(this.demoTimer);
            this.startAutoNextCountdown();
          }
          this.updateTimeDisplay();
        }, 1000);
      }
    } else {
      if (!this.playing) {
        // Instant 0ms silence on Web Audio pipeline before pausing decoders
        this.vocalEnhancer.setPaused(true);
        const master = this.getMasterVideo();
        if (master) master.pause();
        for (const v of this.getAllVideos()) {
          if (v !== master) v.pause();
        }
      } else {
        const master = this.getMediaEl(this.audioRole) || this.getMasterVideo();
        if (this.audioEnhance && master) {
          this.vocalEnhancer.attach(master);
          this.vocalEnhancer.setEnabled(true);
        }
        this.vocalEnhancer.setPaused(false);
        if (master) {
          if (Math.abs(master.playbackRate - this.speed) > 0.01) master.playbackRate = this.speed;
          this.playVideo(master);
        }
        for (const v of this.getActiveVideos()) {
          if (v === master) continue;
          if (Math.abs(v.playbackRate - this.speed) > 0.01) v.playbackRate = this.speed;
          this.playVideo(v);
        }
      }
    }
    this.updatePlayIcon();
    this.showControls();
    this.emitMiniProgress();
  }

  private updatePlayIcon(): void {
    const btn = this.opts.container.querySelector('#pPlayBtn');
    if (btn) btn.innerHTML = this.playing ? icons.pause(17) : icons.play(17);
  }

  private seekTo(sec: number): void {
    this.cancelAutoNextCountdown();
    this.pendingInitialSeekSec = null;
    const target = Math.max(0, Math.min(this.duration, sec));
    this.currentTime = target;
    this.resyncSuppressUntil = Date.now() + 700;
    const master = this.getMasterVideo();
    for (const v of this.getActiveVideos()) {
      try {
        v.currentTime = target;
      } catch { /* ignore */ }
    }
    if (this.audioEnhance) {
      this.vocalEnhancer.resumeIfNeeded();
    }
    if (master && this.playing) {
      master.addEventListener(
        'seeked',
        () => {
          if (this.destroyed || !this.playing) return;
          if (this.audioEnhance) this.vocalEnhancer.resumeIfNeeded();
          if (Math.abs(master.playbackRate - this.speed) > 0.01) master.playbackRate = this.speed;
          this.playVideo(master);
        },
        { once: true }
      );
    }
    this.updateTimeDisplay();
  }

  private setSpeed(speed: number): void {
    this.speed = speed;
    this.resyncSuppressUntil = Date.now() + 700;
    for (const v of this.getActiveVideos()) {
      v.playbackRate = speed;
    }
    if (this.audioEnhance) {
      this.vocalEnhancer.resumeIfNeeded();
    }
    const btn = this.opts.container.querySelector('#pSpeedBtn');
    if (btn) btn.textContent = formatSpeed(speed);
    this.opts.container.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((o) => {
      const s = Number(o.dataset.speed);
      o.className = `w-full px-3 py-1.5 text-left text-[12px] font-mono tabular-nums hover:bg-surface-highest transition-colors ${
        Math.abs(s - speed) < 0.01 ? 'text-primary font-semibold' : 'text-fg-muted'
      }`;
    });
    this.opts.onSpeedChange(speed);
  }

  private setVolume(vol: number, muted: boolean, syncSystemVolume = false): void {
    this.volume = Math.max(0, Math.min(1, vol));
    this.muted = muted;
    // Instant 0ms mute/unmute on Web Audio masterGain node
    this.vocalEnhancer.setMuted(muted);
    for (const v of this.getAllVideos()) {
      v.volume = muted ? 0 : this.volume;
      v.muted = muted || (v !== this.getMediaEl(this.audioRole));
    }
    const muteBtn = this.opts.container.querySelector('#pMuteBtn');
    const volumeSlider = this.opts.container.querySelector<HTMLInputElement>('#pVolSlider');
    if (volumeSlider) volumeSlider.value = String(Math.round(this.volume * 100));
    if (muteBtn) muteBtn.innerHTML = muted || this.volume === 0 ? icons.volumeOff(16) : icons.volumeOn(16);
    if (syncSystemVolume && isAndroidPlatform()) {
      postNative({ type: 'setSystemVolume', volume: this.volume, muted: this.muted });
    }
  }

  private renderHeatmap(): void {
    const pts = this.opts.heatmap;
    const lineEl = this.opts.container.querySelector('#pHeatLine');
    const areaEl = this.opts.container.querySelector('#pHeatArea');
    const activeLineEl = this.opts.container.querySelector('#pHeatActiveLine');
    const activeAreaEl = this.opts.container.querySelector('#pHeatActiveArea');
    if (!lineEl || !areaEl) return;

    if (!pts.length) {
      lineEl.setAttribute('d', 'M0,24 L1000,24');
      areaEl.setAttribute('d', '');
      activeLineEl?.setAttribute('d', 'M0,24 L1000,24');
      activeAreaEl?.setAttribute('d', '');
      return;
    }

    const w = 1000;
    const h = 24;
    const step = w / Math.max(1, pts.length - 1);
    let dLine = '';
    pts.forEach((p, i) => {
      const x = (i * step).toFixed(1);
      const y = (h - p.norm * (h - 3)).toFixed(1);
      dLine += `${i === 0 ? 'M' : 'L'}${x},${y} `;
    });
    const dArea = `${dLine}L${w},${h} L0,${h} Z`;
    lineEl.setAttribute('d', dLine);
    areaEl.setAttribute('d', dArea);
    activeLineEl?.setAttribute('d', dLine);
    activeAreaEl?.setAttribute('d', dArea);
  }

  private renderTimelineMarkers(): void {
    const el = this.opts.container.querySelector('#pTimelineMarkers');
    if (!el || this.duration <= 0) return;
    el.innerHTML = this.notes
      .map((n) => {
        const pct = Math.max(0, Math.min(100, (n.timeSec / this.duration) * 100));
        return `<span title="${escapeHtml(formatTime(n.timeSec))}" style="position:absolute;left:${pct}%;transform:translateX(-50%);width:5px;height:5px;border-radius:999px;background:var(--star);"></span>`;
      })
      .join('');
  }

  private updateBufferDisplay(): void {
    const bufferFill = this.opts.container.querySelector<HTMLElement>('#pBufferFill');
    if (!bufferFill) return;
    if (this.duration <= 0) {
      bufferFill.style.width = `${Math.max(0, Math.min(100, this.preloadBufferedRatio * 100))}%`;
      return;
    }
    let videoRatio = 0;
    const buffered = this.getMasterVideo()?.buffered;
    if (buffered && buffered.length > 0) {
      let bufEnd = 0;
      let covered = false;
      for (let i = 0; i < buffered.length; i++) {
        const start = buffered.start(i);
        const end = buffered.end(i);
        if (this.currentTime >= start - 1 && this.currentTime <= end + 1) {
          bufEnd = end;
          covered = true;
          break;
        }
        if (end >= this.currentTime && end > bufEnd) {
          bufEnd = end;
        }
      }
      if (!covered && this.currentTime > 0) {
        bufEnd = Math.max(this.currentTime, bufEnd);
      }
      videoRatio = Math.max(0, Math.min(1, bufEnd / this.duration));
    }
    const mergedRatio = Math.max(videoRatio, this.preloadBufferedRatio);
    if (mergedRatio > 0 || buffered?.length === 0) {
      bufferFill.style.width = `${Math.max(0, Math.min(100, mergedRatio * 100))}%`;
    }
  }

  private updateTimeDisplay(): void {
    const pct = this.duration > 0 ? Math.max(0, Math.min(100, (this.currentTime / this.duration) * 100)) : 0;
    this.updateBufferDisplay();
    if (!this.isScrubbing) {
      const tl = this.opts.container.querySelector<HTMLElement>('#pTimeline');
      const fill = this.opts.container.querySelector<HTMLElement>('#pProgressFill');
      const thumb = this.opts.container.querySelector<HTMLElement>('#pProgressThumb');
      const timeText = this.opts.container.querySelector('#pTimeText');
      if (fill) fill.style.width = `${pct}%`;
      if (thumb) thumb.style.left = `${pct}%`;
      if (timeText) timeText.textContent = `${formatTime(this.currentTime)} / ${formatTime(this.duration)}`;
      tl?.setAttribute('aria-valuenow', String(Math.round(pct)));
    }

    // Sync fine-grained on-screen subtitles (from beforeAssemblyList when available) + paragraph highlight
    const cueList = this.opts.subtitleCues.length > 0 ? this.opts.subtitleCues : this.opts.transcript;
    const activeCueIdx = findActiveTranscriptIndex(cueList, this.currentTime);
    const subOverlay = this.opts.container.querySelector('#pSubOverlay');
    const subText = this.opts.container.querySelector('#pSubText');
    if (subOverlay && subText) {
      if (this.subtitlesOn && activeCueIdx >= 0 && cueList[activeCueIdx]) {
        const cue = cueList[activeCueIdx];
        subOverlay.classList.remove('hidden');
        subText.textContent =
          cue.text.length > 26
            ? getSubtitleChunkForTime(cue, this.currentTime, 24)
            : cue.text;
      } else {
        subOverlay.classList.add('hidden');
      }
    }

    const activeIdx = findActiveTranscriptIndex(this.opts.transcript, this.currentTime);
    if (activeIdx !== this.lastActiveTranscriptIdx && this.sideTab === 'transcript') {
      this.lastActiveTranscriptIdx = activeIdx;
      this.highlightActiveTranscript(activeIdx);
    }
    this.emitMiniProgress();
  }

  private highlightActiveTranscript(activeIdx: number): void {
    const activeLine = this.opts.transcript[activeIdx];
    this.opts.container.querySelectorAll<HTMLElement>('[data-tr-time]').forEach((el) => {
      const t = Number(el.dataset.trTime);
      const isNow = activeLine && Math.abs(t - activeLine.timeSec) < 0.1;
      el.className = `w-full text-left p-3 rounded-xl transition-colors ${
        isNow ? 'bg-surface-high' : 'hover:bg-surface-container'
      }`;
      const badge = el.querySelector('[data-now-badge]');
      if (badge) badge.classList.toggle('hidden', !isNow);
    });
  }

  private syncSideTabs(): void {
    this.opts.container.querySelectorAll<HTMLButtonElement>('[data-side]').forEach((btn) => {
      const active = btn.dataset.side === this.sideTab;
      btn.className = `py-1.5 rounded-full font-medium transition-colors ${
        active ? 'ft-player-seg-active' : 'text-fg-muted hover:text-fg'
      }`;
      btn.style.background = '';
    });
    const badge = this.opts.container.querySelector('#pNotesBadge');
    if (badge) badge.textContent = String(this.notes.length);
  }

  private renderSidePanelContent(): void {
    const body = this.opts.container.querySelector<HTMLElement>('#pSideBody');
    if (!body) return;
    const prevLecturesScroll = body.querySelector<HTMLElement>('[data-lectures-scroll]');
    if (prevLecturesScroll) {
      this.lecturesScrollTop = prevLecturesScroll.scrollTop;
    }
    const badge = this.opts.container.querySelector('#pNotesBadge');
    if (badge) badge.textContent = String(this.notes.length);

    if (this.sideTab === 'lectures') {
      if (this.opts.lecturesLoading && this.opts.lectures.length === 0) {
        body.innerHTML = `<div class="flex-1 flex flex-col items-center justify-center gap-2 text-[12px] text-fg-muted">
          <div class="w-5 h-5 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
          <span>正在加载课次目录...</span>
        </div>`;
        return;
      }

      const lectures = this.opts.lectures;
      const allSelected = lectures.length > 0 && lectures.every((l) => this.selectedLectureIds.has(l.courId));
      const selectedCount = this.selectedLectureIds.size;

      // Group consecutive lectures by calendar date
      const groups: Array<{ label: string; items: LectureItem[] }> = [];
      for (const lec of lectures) {
        const label = formatLectureDateGroup(lec.courBeginTime);
        const last = groups[groups.length - 1];
        if (last && last.label === label) {
          last.items.push(lec);
        } else {
          groups.push({ label, items: [lec] });
        }
      }

      body.innerHTML = `
        <div class="shrink-0 px-3 pb-2 flex items-center justify-between gap-2">
          ${
            this.lectureBatchMode
              ? `<div class="flex items-center gap-2 text-[12px]">
                  <button id="pLecSelectAllBtn" type="button" class="ft-press px-2.5 py-1 rounded-full bg-surface-container text-primary hover:bg-surface-high font-medium">${allSelected ? '取消全选' : '全选'}</button>
                  <span class="text-fg-subtle tabular-nums">已选 ${selectedCount} 节</span>
                </div>
                <button id="pLecBatchDoneBtn" type="button" class="ft-press px-2.5 py-1 rounded-full bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high text-[12px]">完成</button>`
              : `<span class="text-[12px] text-fg-subtle tabular-nums">共 ${lectures.length} 节</span>
                ${
                  lectures.length > 0
                    ? `<button id="pLecBatchToggleBtn" type="button" class="ft-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium bg-surface-container text-primary hover:bg-surface-high">
                        ${icons.download(12)}
                        <span>下载</span>
                      </button>`
                    : ''
                }`
          }
        </div>
        <div data-lectures-scroll class="flex-1 overflow-y-auto ft-scroll ft-scroll-fade px-3 pb-3 space-y-3">
          ${groups
            .map(
              (grp) => `
            <div class="space-y-1.5">
              <div class="flex items-center justify-between px-1 pt-1 text-[11px] font-medium text-fg-subtle tracking-wide">
                <span>${escapeHtml(grp.label)}</span>
                <span class="tabular-nums opacity-80">${grp.items.length} 节</span>
              </div>
              <div class="space-y-2">
                ${grp.items
                  .map((lec) => {
                    const isCurrent = this.transition.pendingCourId
                      ? lec.courId === this.transition.pendingCourId
                      : lec.courId === this.transition.loadedCourId;
                    const isLoadingThis = this.transition.isTransitioning && lec.courId === this.transition.pendingCourId;
                    const isSelected = this.selectedLectureIds.has(lec.courId);
                    const isCached = this.cachedCourIds.has(lec.courId);
                    const p = this.opts.progressMap[lec.courId];
                    const pct = p && p.durationSec > 0 ? Math.min(100, Math.round((p.positionSec / p.durationSec) * 100)) : 0;
                    const cleanTitle = lec.title.replace(/^\d{2}-\d{2}\s+\d{2}:\d{2}\s*·\s*/, '');
                    const timeRange = formatLectureTimeRange(lec.courBeginTime, lec.courEndTime) || formatShortDate(lec.courBeginTime);
                    const durText = formatCompactHours(lec.durationSec || 0);

                    const cardCls = isSelected && this.lectureBatchMode
                      ? 'bg-secondary-container/60 border-primary/60'
                      : isCurrent
                        ? 'bg-secondary-container/65 border-primary/50'
                        : 'bg-surface-container border-hairline hover:bg-surface-high hover:border-outline-variant';

                    return `
                      <button type="button" data-lec-id="${escapeHtml(lec.courId)}" class="w-full text-left px-3 py-2.5 rounded-xl border transition-colors ${cardCls}">
                        <div class="flex items-start gap-2.5">
                          ${
                            this.lectureBatchMode
                              ? `<span class="mt-0.5 w-4 h-4 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                                  isSelected
                                    ? 'bg-primary border-primary text-primary-fg'
                                    : 'border-outline bg-surface-low'
                                }">${isSelected ? icons.check(11) : ''}</span>`
                              : ''
                          }
                          <div class="min-w-0 flex-1 space-y-1">
                            <div class="flex items-center justify-between gap-2">
                              <span class="text-[13px] font-medium ${isCurrent ? 'text-primary' : 'text-fg'} truncate">${escapeHtml(cleanTitle)}</span>
                              <div class="flex items-center gap-1 shrink-0">
                                ${isLoadingThis ? `<span class="px-1.5 py-0.5 rounded text-[11px] font-medium bg-primary/15 text-primary">加载中</span>` : isCurrent ? `<span class="px-1.5 py-0.5 rounded text-[11px] font-medium bg-primary/15 text-primary">播放中</span>` : ''}
                                ${isCached ? `<span class="px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface-high text-success">已缓存</span>` : ''}
                                ${lec.hasAi ? `<span class="px-1.5 py-0.5 rounded text-[11px] text-primary bg-surface-high/70">AI</span>` : ''}
                              </div>
                            </div>
                            <div class="flex items-center justify-between gap-2 text-[12px] text-fg-subtle tabular-nums">
                              <span class="truncate">${escapeHtml(timeRange)}${durText ? ` · ${durText}` : ''}</span>
                              <span class="shrink-0">${pct >= 95 ? '已看完' : pct > 0 ? `${pct}%` : ''}</span>
                            </div>
                            ${
                              pct > 0
                                ? `<div class="pt-0.5"><div class="h-[2.5px] rounded-full overflow-hidden bg-surface-highest"><div class="h-full bg-primary" style="width:${pct}%;"></div></div></div>`
                                : ''
                            }
                          </div>
                        </div>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
            )
            .join('')}
        </div>
        ${
          this.lectureBatchMode
            ? `<div class="shrink-0 p-3 pt-2 border-t border-hairline bg-surface-low grid grid-cols-2 gap-2">
                <button id="pBatchVideoBtn" type="button" ${selectedCount === 0 ? 'disabled' : ''} class="ft-press h-9 px-3 rounded-full bg-primary text-primary-fg text-[12px] font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed hover:opacity-90">
                  ${icons.download(13)}
                  <span class="tabular-nums">下载视频 (${selectedCount})</span>
                </button>
                <button id="pBatchSubBtn" type="button" ${selectedCount === 0 ? 'disabled' : ''} class="ft-press h-9 px-3 rounded-full bg-surface-container border border-hairline text-fg text-[12px] font-medium inline-flex items-center justify-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-surface-high">
                  ${icons.subtitles(13)}
                  <span class="tabular-nums">下载字幕 (${selectedCount})</span>
                </button>
              </div>`
            : ''
        }
      `;

      const lecturesScrollEl = body.querySelector<HTMLElement>('[data-lectures-scroll]');
      if (lecturesScrollEl) {
        lecturesScrollEl.scrollTop = this.lecturesScrollTop;
        lecturesScrollEl.addEventListener('scroll', () => {
          this.lecturesScrollTop = lecturesScrollEl.scrollTop;
        }, { passive: true });
      }
      body.querySelector('#pLecBatchToggleBtn')?.addEventListener('click', () => {
        this.lectureBatchMode = true;
        this.selectedLectureIds.clear();
        this.renderSidePanelContent();
      });
      body.querySelector('#pLecBatchDoneBtn')?.addEventListener('click', () => {
        this.lectureBatchMode = false;
        this.selectedLectureIds.clear();
        this.renderSidePanelContent();
      });
      body.querySelector('#pLecSelectAllBtn')?.addEventListener('click', () => {
        if (allSelected) {
          this.selectedLectureIds.clear();
        } else {
          for (const l of lectures) this.selectedLectureIds.add(l.courId);
        }
        this.renderSidePanelContent();
      });
      body.querySelector('#pBatchVideoBtn')?.addEventListener('click', () => {
        const picked = lectures.filter((l) => this.selectedLectureIds.has(l.courId));
        if (picked.length) this.openBatchOfflineModal(picked);
      });
      body.querySelector('#pBatchSubBtn')?.addEventListener('click', () => {
        const picked = lectures.filter((l) => this.selectedLectureIds.has(l.courId));
        if (picked.length) this.openBatchSubtitleModal(picked);
      });
      body.querySelectorAll<HTMLButtonElement>('[data-lec-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const lec = lectures.find((l) => l.courId === btn.dataset.lecId);
          if (!lec) return;
          if (this.lectureBatchMode) {
            if (this.selectedLectureIds.has(lec.courId)) this.selectedLectureIds.delete(lec.courId);
            else this.selectedLectureIds.add(lec.courId);
            this.renderSidePanelContent();
            return;
          }
          if (!this.transition.shouldIgnoreLectureClick(lec.courId)) {
            this.opts.onSwitchLecture(lec);
          }
        });
      });
      return;
    }

    if (this.sideTab === 'transcript') {
      body.innerHTML = `
        <div class="shrink-0 px-3 pb-2 space-y-2">
          <div class="relative flex items-center">
            <span class="absolute left-3 text-fg-subtle pointer-events-none">${icons.search(15)}</span>
            <input
              id="pTrSearch"
              type="text"
              value="${escapeHtml(this.transcriptQuery)}"
              placeholder="搜索${this.customTranscript ? '自定义' : 'AI'}字幕关键词..."
              class="ft-field w-full h-9 pl-9 pr-14 rounded-full bg-surface-container border border-transparent text-[12px] text-fg placeholder:text-fg-subtle focus:bg-surface-high"
            />
            <span id="pTrMatchCount" class="absolute right-9 text-[12px] text-fg-subtle tabular-nums"></span>
            <button id="pTrClearBtn" type="button" class="hidden absolute right-2 w-6 h-6 rounded-full items-center justify-center text-fg-subtle hover:text-fg hover:bg-surface-high" aria-label="清除字幕搜索" title="清除搜索">
              ${icons.close(13)}
            </button>
          </div>
          <div class="flex items-center justify-between gap-2 px-0.5 min-h-8">
            <div class="min-w-0 flex-1 flex items-center gap-1.5 overflow-hidden">
              <span class="text-[12px] text-fg-subtle tabular-nums">${this.opts.transcript.length > 0 ? `共 ${this.opts.transcript.length} 条` : '暂无字幕'}</span>
              ${this.customTranscript ? `<span class="min-w-0 max-w-[110px] truncate px-1.5 py-0.5 rounded-full bg-secondary-container text-primary text-[11px] font-medium" title="${escapeHtml(this.customSubtitleName)}">已使用校正字幕</span>` : ''}
            </div>
            <div class="flex items-center justify-end gap-1 shrink-0 h-8">
              <div class="relative">
                <input id="pSubFileInput" type="file" accept=".srt,.vtt,.txt,text/plain,text/vtt,application/x-subrip" class="absolute inset-0 z-10 w-full h-full opacity-0 cursor-pointer pointer-events-none" aria-label="选择字幕文件" />
                <button id="pImportSubBtn" type="button" class="ft-press h-8 min-h-8 box-border inline-flex items-center justify-center gap-1 px-2.5 rounded-full text-[12px] leading-none font-medium bg-surface-container text-primary hover:bg-surface-high transition-colors" title="${isAndroidPlatform() ? '从 Android 系统文件选择器导入字幕' : '导入校正字幕，需含时间戳（SRT/VTT 或 [00:00:05] 文本）'}" aria-label="导入校正字幕，需包含时间戳">
                  ${icons.fileText(12)}<span>导入</span>
                </button>
              </div>
              <div class="relative">
                <button id="pCopySubBtn" type="button" class="ft-press h-8 min-h-8 box-border inline-flex items-center justify-center gap-1 px-2.5 rounded-full text-[12px] leading-none font-medium bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
                  ${icons.copy(12)}
                  <span>复制</span>
                  ${icons.chevronDown(12)}
                </button>
                <div id="pCopySubMenu" class="hidden ft-popover absolute right-0 top-8 w-[224px] rounded-2xl bg-surface-high border border-hairline shadow-xl p-1.5 z-40 space-y-0.5">
                  <button type="button" data-sub-copy="plain" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest space-y-0.5">
                    <div class="text-[12px] font-medium text-fg">复制纯文本</div>
                    <div class="text-[11px] text-fg-subtle">无时间轴，适合直接粘贴整理</div>
                  </button>
                  <button type="button" data-sub-copy="time" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest space-y-0.5">
                    <div class="text-[12px] font-medium text-primary">复制带时间戳文稿</div>
                    <div class="text-[11px] text-fg-subtle">每行附带对应时间点</div>
                  </button>
                </div>
              </div>
              <div class="relative">
                <button id="pExportSubBtn" type="button" class="ft-press h-8 min-h-8 box-border inline-flex items-center justify-center gap-1 px-2.5 rounded-full text-[12px] leading-none font-medium bg-surface-container text-primary hover:bg-surface-high transition-colors">
                  <span>导出</span>
                  ${icons.chevronDown(12)}
                </button>
                <div id="pExportSubMenu" class="hidden ft-popover absolute right-0 top-8 w-[216px] rounded-2xl bg-surface-high border border-hairline shadow-xl p-1.5 z-40 space-y-0.5">
                  <button type="button" data-sub-exp="srt" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest text-[12px] font-medium text-primary">导出 .srt 字幕文件</button>
                  <button type="button" data-sub-exp="txt-time" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest text-[12px] text-fg">导出 .txt（带时间戳）</button>
                  <button type="button" data-sub-exp="txt" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest text-[12px] text-fg-muted">导出 .txt（纯文本）</button>
                </div>
              </div>
              ${this.customTranscript ? `<button id="pClearSubBtn" type="button" class="ft-press h-8 min-h-8 box-border px-2.5 rounded-full text-[12px] leading-none font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors" title="恢复 AI 字幕">恢复 AI</button>` : ''}
            </div>
          </div>
        </div>
        <div id="pTrList" class="flex-1 overflow-y-auto ft-scroll ft-scroll-fade px-3 pb-3 space-y-1"></div>
        <!-- ChatGPT-style bottom quick note composer -->
        <div class="shrink-0 p-3 pt-2 border-t border-hairline">
          <div class="flex items-center gap-2 rounded-2xl bg-surface-container px-3 py-1.5">
            <input id="pQuickNoteInput" type="text" placeholder="在当前时间点记一条笔记..." class="flex-1 min-w-0 bg-transparent text-[12px] text-fg placeholder:text-fg-subtle outline-none" />
            <button id="pQuickNoteSend" type="button" class="w-7 h-7 rounded-full bg-primary text-primary-fg flex items-center justify-center hover:opacity-90 shrink-0" title="添加笔记">
              ${icons.send(13)}
            </button>
          </div>
        </div>
      `;

      // IME-safe Chinese search: keep <input> alive and ONLY update #pTrList + #pTrMatchCount!
      const trSearch = body.querySelector<HTMLInputElement>('#pTrSearch');
      trSearch?.addEventListener('compositionstart', () => {
        this.isTrComposing = true;
      });
      trSearch?.addEventListener('compositionend', () => {
        this.isTrComposing = false;
        this.transcriptQuery = trSearch.value;
        this.transcriptMatchCursor = -1;
        this.renderTranscriptListOnly();
      });
      trSearch?.addEventListener('input', () => {
        if (this.isTrComposing) return;
        this.transcriptQuery = trSearch.value;
        this.transcriptMatchCursor = -1;
        this.renderTranscriptListOnly();
      });
      trSearch?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || this.isTrComposing) return;
        e.preventDefault();
        this.jumpToTranscriptMatch(e.shiftKey ? -1 : 1);
      });
      body.querySelector<HTMLButtonElement>('#pTrClearBtn')?.addEventListener('click', () => {
        if (!trSearch) return;
        trSearch.value = '';
        this.transcriptQuery = '';
        this.transcriptMatchCursor = -1;
        this.renderTranscriptListOnly();
        trSearch.focus();
      });

      const subFileInput = body.querySelector<HTMLInputElement>('#pSubFileInput');
      const importSubtitleText = (raw: string, fileName: string) => {
        const importCourId = this.opts.detail.courId;
        const importGeneration = this.transition.mediaGeneration;
        try {
          if (
            this.destroyed ||
            this.transition.isTransitioning ||
            this.opts.detail.courId !== importCourId ||
            this.transition.loadedCourId !== importCourId ||
            !this.transition.isEventCurrent(importGeneration)
          ) return;
          const parsed = parseSubtitleFileText(raw, fileName);
          if (!saveImportedTranscript(importCourId, parsed.data, fileName)) {
            throw new Error('字幕保存失败，请检查应用存储空间');
          }
          this.customTranscript = parsed.data;
          this.customSubtitleName = fileName;
          this.fallbackTranscript = this.fallbackTranscript.paragraphs.length > 0
            ? this.fallbackTranscript
            : { paragraphs: [...this.opts.transcript], cues: [...this.opts.subtitleCues] };
          this.opts.transcript = [...parsed.data.paragraphs];
          this.opts.subtitleCues = [...parsed.data.cues];
          this.opts.transcriptLoading = false;
          this.transcriptQuery = '';
          this.renderSidePanelContent();
          this.updateTimeDisplay();
          this.opts.onToast(`已导入校正字幕（${parsed.data.paragraphs.length} 条）`);
        } catch (error) {
          this.opts.onToast(error instanceof Error ? error.message : '字幕导入失败', 'error');
        }
      };
      body.querySelector('#pImportSubBtn')?.addEventListener('click', () => {
        if (isAndroidPlatform()) {
          window.__feitianSubtitleFileSelected = (raw, fileName) => {
            window.__feitianSubtitleFileSelected = undefined;
            if (!raw || !fileName) return;
            importSubtitleText(raw, fileName);
          };
          postNative({ type: 'pickSubtitle' });
        } else {
          subFileInput?.click();
        }
      });
      subFileInput?.addEventListener('change', () => {
        const file = subFileInput.files?.[0];
        subFileInput.value = '';
        if (!file) return;
        void file.text().then((raw) => importSubtitleText(raw, file.name)).catch(() => {
          this.opts.onToast('无法读取字幕文件', 'error');
        });
      });
      body.querySelector('#pClearSubBtn')?.addEventListener('click', () => {
        if (!clearImportedTranscript(this.opts.detail.courId)) {
          this.opts.onToast('恢复 AI 字幕失败，请稍后重试', 'error');
          return;
        }
        this.customTranscript = null;
        this.customSubtitleName = '';
        this.opts.transcript = [...this.fallbackTranscript.paragraphs];
        this.opts.subtitleCues = [...this.fallbackTranscript.cues];
        this.opts.transcriptLoading = false;
        this.transcriptQuery = '';
        this.renderSidePanelContent();
        this.updateTimeDisplay();
        this.opts.onToast(this.opts.transcript.length > 0 ? '已恢复 AI 字幕' : '已移除校正字幕');
      });

      const copyAll = (withTime: boolean) => {
        const text = formatTranscriptForCopy(this.opts.transcript, withTime);
        if (!text) return;
        postNative({ type: 'copyText', text });
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).catch(() => { /* native handled */ });
        }
        this.opts.onToast(
          withTime
            ? `已复制带时间轴字幕（共 ${this.opts.transcript.length} 条）`
            : `已复制全部字幕（共 ${this.opts.transcript.length} 条）`
        );
      };
      const copySubBtn = body.querySelector('#pCopySubBtn');
      const copySubMenu = body.querySelector('#pCopySubMenu');
      const subExpBtn = body.querySelector('#pExportSubBtn');
      const subExpMenu = body.querySelector('#pExportSubMenu');

      copySubBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        subExpMenu?.classList.add('hidden');
        copySubMenu?.classList.toggle('hidden');
      });
      body.querySelectorAll<HTMLButtonElement>('[data-sub-copy]').forEach((btn) => {
        btn.addEventListener('click', () => {
          copySubMenu?.classList.add('hidden');
          copyAll(btn.dataset.subCopy === 'time');
        });
      });

      subExpBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        copySubMenu?.classList.add('hidden');
        subExpMenu?.classList.toggle('hidden');
      });
      body.querySelectorAll<HTMLButtonElement>('[data-sub-exp]').forEach((btn) => {
        btn.addEventListener('click', () => {
          subExpMenu?.classList.add('hidden');
          const mode = btn.dataset.subExp;
          const base = `${safeFilename(this.opts.detail.subjName || this.opts.course.subjName)}_${safeFilename(this.opts.detail.title)}`;
          if (mode === 'srt') {
            const src = this.opts.subtitleCues.length > 0 ? this.opts.subtitleCues : this.opts.transcript;
            void this.opts.onExportSubtitles(`${base}.srt`, formatTranscriptAsSrt(src));
          } else if (mode === 'txt-time') {
            void this.opts.onExportSubtitles(`${base}_字幕.txt`, formatTranscriptForCopy(this.opts.transcript, true));
          } else {
            void this.opts.onExportSubtitles(`${base}_字幕.txt`, formatTranscriptForCopy(this.opts.transcript, false));
          }
        });
      });

      this.renderTranscriptListOnly();
      this.bindQuickNoteComposer(body);
      return;
    }

    // Notes tab
    const sortedNotes = [...this.notes].sort((a, b) => a.timeSec - b.timeSec);
    body.innerHTML = `
      <div class="shrink-0 px-3 pb-2 flex items-center justify-between">
        <span class="text-[12px] text-fg-subtle">共 ${sortedNotes.length} 条笔记</span>
        <div class="relative">
          <button id="pExportNotesBtn" type="button" class="ft-press inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium bg-surface-container text-primary hover:bg-surface-high transition-colors">
            ${icons.download(12)}
            <span>导出</span>
            ${icons.chevronDown(12)}
          </button>
          <div id="pExportNotesMenu" class="hidden ft-popover absolute right-0 top-8 w-[216px] rounded-2xl bg-surface-high border border-hairline shadow-xl p-1.5 z-40 space-y-0.5">
            <button type="button" data-note-exp="pdf" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest space-y-0.5">
              <div class="text-[12px] font-medium text-fg">导出 PDF 笔记</div>
              <div class="text-[11px] text-fg-subtle">图文一体，适合打印与归档</div>
            </button>
            <button type="button" data-note-exp="md" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest space-y-0.5">
              <div class="text-[12px] font-medium text-primary">导出 Markdown</div>
              <div class="text-[11px] text-fg-subtle">按时间排序，含 images/ 截图目录</div>
            </button>
          </div>
        </div>
      </div>
      <div class="flex-1 overflow-y-auto ft-scroll ft-scroll-fade px-3 pb-3 space-y-2.5">
        ${
          sortedNotes.length === 0
            ? `<div class="py-12 text-center text-[12px] text-fg-muted space-y-1">
                <div>还没有笔记</div>
                <div class="text-fg-subtle">${isAndroidPlatform() ? '点按顶部「截图」保存带图笔记' : '点击顶部「截图」或按 S 保存带图笔记'}</div>
              </div>`
            : sortedNotes
                .map(
                  (n) => `
                <article class="rounded-xl bg-surface-container p-3 space-y-2">
                  <div class="flex items-center justify-between gap-2">
                    <button type="button" data-note-jump="${n.timeSec}" class="px-2 py-0.5 rounded-md bg-secondary-container text-primary text-[12px] font-mono tabular-nums font-medium">
                      ${formatTime(n.timeSec)}
                    </button>
                    <button type="button" data-note-del="${escapeHtml(n.id)}" class="p-1 rounded text-fg-subtle hover:text-danger transition-colors" title="删除笔记">
                      ${icons.trash(13)}
                    </button>
                  </div>
                  ${
                    n.imageUrl
                      ? `<img src="${escapeHtml(decorateLocalMediaUrl(n.imageUrl))}" alt="课堂截图" class="w-full rounded-lg border border-hairline object-contain bg-black/40" />`
                      : ''
                  }
                  <textarea
                    data-note-edit="${escapeHtml(n.id)}"
                    rows="2"
                    placeholder="输入笔记或重点标注..."
                    class="ft-field w-full rounded-lg bg-surface-low border border-hairline px-2.5 py-2 text-[13px] leading-relaxed text-fg placeholder:text-fg-subtle resize-y select-text"
                  >${escapeHtml(n.text)}</textarea>
                </article>`
                )
                .join('')
        }
      </div>
      <div class="shrink-0 p-3 pt-2 border-t border-hairline">
        <div class="flex items-center gap-2 rounded-2xl bg-surface-container px-3 py-1.5">
          <input id="pQuickNoteInput" type="text" placeholder="记录当前时间点笔记..." class="flex-1 min-w-0 bg-transparent text-[12px] text-fg placeholder:text-fg-subtle outline-none" />
          <button id="pQuickNoteSend" type="button" class="w-7 h-7 rounded-full bg-primary text-primary-fg flex items-center justify-center hover:opacity-90 shrink-0">
            ${icons.send(13)}
          </button>
        </div>
      </div>
    `;

    const expNotesBtn = body.querySelector('#pExportNotesBtn');
    const expNotesMenu = body.querySelector('#pExportNotesMenu');
    expNotesBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      expNotesMenu?.classList.toggle('hidden');
    });
    body.querySelectorAll<HTMLButtonElement>('[data-note-exp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        expNotesMenu?.classList.add('hidden');
        if (!this.notes.length) {
          this.opts.onToast('暂无可导出的笔记', 'warn');
          return;
        }
        const courseName = this.opts.detail.subjName || this.opts.course.subjName;
        const lectureTitle = this.opts.detail.title;
        const teacherName = this.opts.detail.teacherName || this.opts.course.teacNames;
        const base = `${safeFilename(courseName)}_${safeFilename(lectureTitle)}`;
        if (btn.dataset.noteExp === 'md') {
          const md = buildMarkdownExport(courseName, lectureTitle, teacherName, [...this.notes]);
          const imageNames = this.notes
            .map((n) => n.imageName)
            .filter((name): name is string => typeof name === 'string' && name.length > 0);
          void this.opts.onExportMarkdown(`${base}.md`, md, imageNames);
        } else {
          void this.opts.onExportPdf(`${base}.pdf`, [...this.notes]);
        }
      });
    });

    body.querySelectorAll<HTMLButtonElement>('[data-note-jump]').forEach((btn) => {
      btn.addEventListener('click', () => this.seekTo(Number(btn.dataset.noteJump)));
    });
    const courId = this.transition.loadedCourId;
    const generation = this.transition.mediaGeneration;
    const isCurrent = () => this.isCurrentLecture(courId, generation);

    body.querySelectorAll<HTMLButtonElement>('[data-note-del]').forEach((btn) => {
      const id = btn.dataset.noteDel || '';
      const removeNote = async () => {
        if (this.destroyed) return;
        try {
          await this.opts.onDeleteNote(id, courId);
          if (!isCurrent()) return;
          this.notes = this.notes.filter((n) => n.id !== id);
          this.renderSidePanelContent();
          this.renderTimelineMarkers();
        } catch (err) {
          this.reportNoteError(err, '删除笔记失败', removeNote);
        }
      };
      btn.addEventListener('click', () => {
        if (isCurrent()) void removeNote();
      });
    });

    // Bind each edit to the lecture and text at submission, including retries.
    body.querySelectorAll<HTMLTextAreaElement>('[data-note-edit]').forEach((ta) => {
      const id = ta.dataset.noteEdit || '';
      const commit = async (text: string) => {
        if (this.destroyed) return;
        try {
          await this.opts.onUpdateNote(id, text, courId);
          if (!isCurrent() || ta.value !== text) return;
          const target = this.notes.find((n) => n.id === id);
          if (target) target.text = text;
        } catch (err) {
          if (ta.value === text) this.reportNoteError(err, '保存笔记修改失败', () => commit(text));
        }
      };
      const flush = () => {
        const pending = this.noteSaveTimers.get(id);
        if (pending?.flush !== flush) return;
        window.clearTimeout(pending.timer);
        this.noteSaveTimers.delete(id);
        void commit(ta.value);
      };
      ta.addEventListener('input', () => {
        if (!isCurrent()) return;
        const prev = this.noteSaveTimers.get(id);
        if (prev) window.clearTimeout(prev.timer);
        this.noteSaveTimers.set(id, { timer: window.setTimeout(flush, 450), flush });
      });
      ta.addEventListener('blur', flush);
    });

    if (this.autoFocusNoteId) {
      const targetTa = body.querySelector<HTMLTextAreaElement>(`[data-note-edit="${CSS.escape(this.autoFocusNoteId)}"]`);
      this.autoFocusNoteId = null;
      if (targetTa) {
        window.setTimeout(() => targetTa.focus(), 40);
      }
    }

    this.bindQuickNoteComposer(body);
  }

  private renderTranscriptListOnly(): void {
    const listEl = this.opts.container.querySelector<HTMLElement>('#pTrList');
    const countEl = this.opts.container.querySelector<HTMLElement>('#pTrMatchCount');
    if (!listEl) return;

    const q = this.transcriptQuery.trim();
    const filtered = filterTranscript(this.opts.transcript, this.transcriptQuery);
    const matchCount = countTranscriptMatches(this.opts.transcript, this.transcriptQuery);
    const activeIdx = findActiveTranscriptIndex(this.opts.transcript, this.currentTime);
    const activeLine = this.opts.transcript[activeIdx];

    if (countEl) {
      countEl.textContent = q ? `${matchCount} 处` : '';
    }
    const clearBtn = this.opts.container.querySelector<HTMLButtonElement>('#pTrClearBtn');
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', !q);
      clearBtn.classList.toggle('inline-flex', Boolean(q));
    }

    listEl.innerHTML =
      this.opts.transcriptLoading && this.opts.transcript.length === 0
        ? `<div class="py-12 flex flex-col items-center justify-center gap-2 text-[12px] text-fg-muted">
            <div class="w-5 h-5 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
            <span>正在加载 AI 字幕...</span>
          </div>`
        : this.opts.transcript.length === 0
          ? `<div class="py-12 text-center text-[12px] text-fg-muted">本节课暂无 AI 语音字幕</div>`
        : filtered.length === 0
          ? `<div class="py-12 text-center text-[12px] text-fg-muted">未找到包含「${escapeHtml(q)}」的片段</div>`
          : filtered
              .map((line) => {
                const isNow = activeLine && Math.abs(line.timeSec - activeLine.timeSec) < 0.1;
                const safeText = escapeHtml(line.text);
                let highlighted = safeText;
                if (q) {
                  const rawTerms = q
                    .split(/\s+/)
                    .filter(Boolean)
                    .sort((a, b) => b.length - a.length)
                    .map((term) => escapeRegex(term));
                  if (rawTerms.length) {
                    const re = new RegExp(`(${rawTerms.join('|')})`, 'gi');
                    let lastIdx = 0;
                    let out = '';
                    let m: RegExpExecArray | null;
                    while ((m = re.exec(line.text)) !== null) {
                      if (!m[0]) { re.lastIndex++; continue; }
                      out += escapeHtml(line.text.slice(lastIdx, m.index));
                      out += `<mark class="ft-mark">${escapeHtml(m[0])}</mark>`;
                      lastIdx = m.index + m[0].length;
                    }
                    out += escapeHtml(line.text.slice(lastIdx));
                    highlighted = out;
                  }
                }
                return `
                  <div data-tr-time="${line.timeSec}" class="w-full text-left p-3 rounded-xl transition-colors cursor-pointer ${
                    isNow ? 'bg-surface-high' : 'hover:bg-surface-container'
                  }">
                    <div class="flex items-center justify-between text-[12px] mb-1">
                      <button type="button" data-tr-jump="${line.timeSec}" class="font-mono tabular-nums text-fg-subtle hover:text-primary transition-colors">${formatTime(line.timeSec)}</button>
                      <span data-now-badge class="text-primary font-medium ${isNow ? '' : 'hidden'}">正在播放</span>
                    </div>
                    <p class="text-[13px] leading-relaxed text-fg select-text cursor-text">${highlighted}</p>
                  </div>
                `;
              })
              .join('');

    listEl.querySelectorAll<HTMLButtonElement>('[data-tr-jump]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.seekTo(Number(btn.dataset.trJump));
      });
    });
    listEl.querySelectorAll<HTMLElement>('[data-tr-time]').forEach((card) => {
      card.addEventListener('click', () => {
        // Allow free drag-selection & copy without triggering seek!
        const sel = window.getSelection()?.toString().trim();
        if (sel) return;
        this.seekTo(Number(card.dataset.trTime));
      });
    });
  }

  private jumpToTranscriptMatch(direction: 1 | -1): void {
    const query = this.transcriptQuery.trim();
    if (!query) return;
    const matches = filterTranscript(this.opts.transcript, query);
    if (matches.length === 0) return;
    this.transcriptMatchCursor = (this.transcriptMatchCursor + direction + matches.length) % matches.length;
    const match = matches[this.transcriptMatchCursor];
    this.seekTo(match.timeSec);
    const card = [...this.opts.container.querySelectorAll<HTMLElement>('[data-tr-time]')]
      .find((el) => el.dataset.trTime === String(match.timeSec));
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  private flushNoteEdits(): void {
    for (const pending of this.noteSaveTimers.values()) pending.flush();
  }

  private isCurrentLecture(courId: string, generation: number): boolean {
    return !this.destroyed && !this.transition.isTransitioning &&
      this.transition.isEventCurrent(generation) && this.transition.loadedCourId === courId;
  }

  private reportNoteError(err: unknown, fallback: string, retry: () => Promise<void>): void {
    if (this.destroyed) return;
    const msg = err instanceof Error ? err.message : fallback;
    if (this.onToastAction) {
      this.onToastAction(msg, 'error', { label: '重试', onClick: () => void retry() });
    } else {
      this.opts.onToast(msg, 'error');
    }
  }

  private bindQuickNoteComposer(body: HTMLElement): void {
    const input = body.querySelector<HTMLInputElement>('#pQuickNoteInput');
    const send = body.querySelector<HTMLButtonElement>('#pQuickNoteSend');
    const courId = this.transition.loadedCourId;
    const generation = this.transition.mediaGeneration;
    const submit = () => {
      const text = input?.value.trim();
      if (!input || !text || send?.disabled || !this.isCurrentLecture(courId, generation)) return;
      void this.submitNewNote({
        courId,
        timeSec: Math.round(this.currentTime),
        text,
        slideTitle: this.opts.detail.title,
        courseName: this.opts.detail.subjName || this.opts.course.subjName,
        teclId: this.opts.course.teclId,
        teacherName: this.opts.detail.teacherName || this.opts.course.teacNames,
      }, generation, input, send);
    };
    send?.addEventListener('click', () => void submit());
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void submit();
      }
    });
  }

  private async capturePptScreenshot(): Promise<void> {
    if (this.destroyed || this.transition.isTransitioning) return;
    let imageDataUrl: string | undefined;
    const activeRole = this.layout === 'single' ? this.singleRole : this.primaryRole;
    const activeVideo = this.getMediaEl(activeRole) || this.getMasterVideo();

    if (!this.opts.isDemo && activeVideo && activeVideo.videoWidth > 0 && activeVideo.videoHeight > 0) {
      try {
        const vw = activeVideo.videoWidth;
        const vh = activeVideo.videoHeight;
        let crop: CropRect = this.getActiveCropRect() ?? { x: 0, y: 0, w: 1, h: 1 };

        // Map visible viewport when zoomed in so screenshot matches EXACTLY what user sees
        if (this.zoom > 1.01) {
          const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
          const renderer = this.glRenderers.get(activeVideo);
          const visEl: HTMLElement =
            renderer && !renderer.canvas.classList.contains('hidden') ? renderer.canvas : activeVideo;
          if (stage) {
            const sRect = stage.getBoundingClientRect();
            const eRect = visEl.getBoundingClientRect();
            // Compute actual rendered video content rect inside eRect (accounting for object-fit)
            const cropAspect = (vw * crop.w) / Math.max(1, vh * crop.h);
            const boxAspect = eRect.width / Math.max(1, eRect.height);
            let contentLeft = eRect.left;
            let contentTop = eRect.top;
            let contentW = eRect.width;
            let contentH = eRect.height;
            if (this.videoFit === 'contain') {
              if (boxAspect > cropAspect) {
                contentW = eRect.height * cropAspect;
                contentLeft = eRect.left + (eRect.width - contentW) / 2;
              } else {
                contentH = eRect.width / cropAspect;
                contentTop = eRect.top + (eRect.height - contentH) / 2;
              }
            } else if (this.videoFit === 'cover') {
              if (boxAspect > cropAspect) {
                contentH = eRect.width / cropAspect;
                contentTop = eRect.top + (eRect.height - contentH) / 2;
              } else {
                contentW = eRect.height * cropAspect;
                contentLeft = eRect.left + (eRect.width - contentW) / 2;
              }
            }
            const visL = Math.max(contentLeft, sRect.left);
            const visT = Math.max(contentTop, sRect.top);
            const visR = Math.min(contentLeft + contentW, sRect.right);
            const visB = Math.min(contentTop + contentH, sRect.bottom);
            if (visR > visL + 2 && visB > visT + 2 && contentW > 2 && contentH > 2) {
              const rx = (visL - contentLeft) / contentW;
              const ry = (visT - contentTop) / contentH;
              const rw = (visR - visL) / contentW;
              const rh = (visB - visT) / contentH;
              crop = {
                x: crop.x + rx * crop.w,
                y: crop.y + ry * crop.h,
                w: rw * crop.w,
                h: rh * crop.h,
              };
            }
          }
        }

        const sx = Math.max(0, Math.min(vw - 2, Math.round(crop.x * vw)));
        const sy = Math.max(0, Math.min(vh - 2, Math.round(crop.y * vh)));
        const sw = Math.max(2, Math.min(vw - sx, Math.round(crop.w * vw)));
        const sh = Math.max(2, Math.min(vh - sy, Math.round(crop.h * vh)));

        const canvas = document.createElement('canvas');
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(activeVideo, sx, sy, sw, sh, 0, 0, sw, sh);
          imageDataUrl = canvas.toDataURL('image/png');
        }
      } catch {
        this.opts.onToast('截图失败，已改为保存空白时间戳笔记', 'warn');
      }
    }

    await this.submitNewNote({
      courId: this.transition.loadedCourId,
      timeSec: Math.round(this.currentTime),
      text: '',
      slideTitle: this.opts.detail.title,
      courseName: this.opts.detail.subjName || this.opts.course.subjName,
      teclId: this.opts.course.teclId,
      teacherName: this.opts.detail.teacherName || this.opts.course.teacNames,
      imageDataUrl,
    }, this.transition.mediaGeneration);
  }

  private async submitNewNote(
    payload: Parameters<PlayerControllerOptions['onCreateNote']>[0],
    generation: number,
    input?: HTMLInputElement,
    send?: HTMLButtonElement | null
  ): Promise<void> {
    if (this.destroyed || send?.disabled) return;
    if (send) send.disabled = true;
    try {
      const note = await this.opts.onCreateNote(payload);
      if (!this.isCurrentLecture(payload.courId, generation)) return;
      this.notes.unshift(note);
      // A new draft may have been typed while the write was pending.
      if (input && input.value.trim() !== payload.text) {
        this.syncSideTabs();
        this.renderTimelineMarkers();
        return;
      }
      if (input) input.value = '';
      else this.autoFocusNoteId = note.id;
      this.sideTab = 'notes';
      this.syncSideTabs();
      this.renderSidePanelContent();
      this.renderTimelineMarkers();
      this.opts.onToast(input ? `已记录至 ${formatTime(note.timeSec)}` : `已保存截图笔记（${formatTime(note.timeSec)}）`);
    } catch (err) {
      this.reportNoteError(err, '保存笔记失败', () => this.submitNewNote(payload, generation, input, send));
    } finally {
      if (send) send.disabled = false;
    }
  }

  private openModal(title: string, html: string, kind: 'summary' | 'courseware' | 'offline' | null = null): void {
    this.openModalKind = kind;
    const modal = this.opts.container.querySelector('#pModal');
    const titleEl = this.opts.container.querySelector('#pModalTitle');
    const bodyEl = this.opts.container.querySelector('#pModalBody');
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.innerHTML = html;
    modal?.classList.remove('hidden');

    bodyEl?.querySelectorAll<HTMLButtonElement>('[data-modal-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.seekTo(Number(btn.dataset.modalJump));
        this.openModalKind = null;
        modal?.classList.add('hidden');
      });
    });

    bodyEl?.querySelectorAll<HTMLButtonElement>('[data-dl-cw]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.dlCw);
        const file = this.opts.courseware[idx];
        if (file) void this.opts.onDownloadPdf(file);
      });
    });
  }

  private showSummaryModal(): void {
    if (this.opts.summaryLoading && !this.opts.summary.length) {
      this.openModal(
        'AI 课程总结',
        `<div class="py-10 flex flex-col items-center justify-center gap-2 text-fg-muted text-[13px]">
          <div class="w-5 h-5 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
          <span>正在加载 AI 总结...</span>
        </div>`,
        'summary'
      );
      return;
    }
    if (!this.opts.summary.length) {
      this.openModal('AI 课程总结', `<p class="text-fg-muted py-4 text-center">本节课学校后台尚未生成 AI 总结。</p>`, 'summary');
      return;
    }
    this.openModal(
      'AI 课程总结',
      this.opts.summary
        .map((s) => {
          const hasStart = typeof s.timeSec === 'number';
          const hasEnd = typeof s.endTimeSec === 'number';
          const rangeText = hasStart
            ? hasEnd
              ? `${formatTime(s.timeSec!)} – ${formatTime(s.endTimeSec!)}`
              : formatTime(s.timeSec!)
            : '';
          const pointsHtml =
            s.points && s.points.length > 0
              ? `<div class="flex flex-wrap gap-1.5 pt-1">
                  ${s.points
                    .map((pt) =>
                      typeof pt.timeSec === 'number'
                        ? `<button type="button" data-modal-jump="${pt.timeSec}" class="px-2 py-0.5 rounded-full text-[12px] bg-surface-container text-fg-muted hover:text-primary hover:bg-surface-highest transition-colors">${escapeHtml(pt.label)} · ${formatTime(pt.timeSec)}</button>`
                        : `<span class="px-2 py-0.5 rounded-full text-[12px] bg-surface-container text-fg-muted">${escapeHtml(pt.label)}</span>`
                    )
                    .join('')}
                </div>`
              : '';
          return `
            <div class="rounded-xl bg-surface-high p-3.5 space-y-2">
              <div class="flex items-start justify-between gap-2">
                <span class="font-semibold text-fg leading-snug">${escapeHtml(s.title)}</span>
                ${
                  hasStart
                    ? `<button type="button" data-modal-jump="${s.timeSec}" class="px-2 py-0.5 rounded bg-secondary-container text-primary text-[12px] font-mono tabular-nums shrink-0">${rangeText}</button>`
                    : ''
                }
              </div>
              <p class="text-fg-muted leading-relaxed whitespace-pre-wrap">${escapeHtml(s.content)}</p>
              ${pointsHtml}
            </div>`;
        })
        .join(''),
      'summary'
    );
  }

  private showCoursewareModal(): void {
    if (this.opts.coursewareLoading && !this.opts.courseware.length) {
      this.openModal(
        '课程资料与课件',
        `<div class="py-10 flex flex-col items-center justify-center gap-2 text-fg-muted text-[13px]">
          <div class="w-5 h-5 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
          <span>正在检查可下载课件...</span>
        </div>`,
        'courseware'
      );
      return;
    }
    if (!this.opts.courseware.length) {
      this.openModal('课程资料与课件', `<p class="text-fg-muted py-6 text-center">本节课暂无可下载的 PPT 或附件课件。</p>`, 'courseware');
      return;
    }
    this.openModal(
      '课程资料与课件',
      this.opts.courseware
        .map(
          (f, idx) => `
        <div class="rounded-xl bg-surface-high p-3.5 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="font-medium text-fg truncate">${escapeHtml(f.name)}</div>
            <div class="text-[12px] text-fg-subtle">${f.kind === 'ppt-pdf' ? 'AI 提取课件 PDF' : '课程附件'}${f.sizeText ? ` · ${escapeHtml(f.sizeText)}` : ''}</div>
          </div>
          <button type="button" data-dl-cw="${idx}" class="px-3.5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90 shrink-0">下载</button>
        </div>`
        )
        .join(''),
      'courseware'
    );
  }

  private bindEvents(): void {
    const c = this.opts.container;

    c.querySelector('#pBackBtn')?.addEventListener('click', () => this.opts.onBack());
    c.querySelector('#pPlayBtn')?.addEventListener('click', () => this.togglePlay());
    c.querySelector('#pBack5Btn')?.addEventListener('click', () => this.seekTo(this.currentTime - 5));
    c.querySelector('#pFwd5Btn')?.addEventListener('click', () => this.seekTo(this.currentTime + 5));

    // Auto-next countdown controls
    c.querySelector('#pAutoNextCancelBtn')?.addEventListener('click', () => {
      this.cancelAutoNextCountdown();
      this.opts.onToast('已取消自动播放下一节');
    });
    c.querySelector('#pAutoNextNowBtn')?.addEventListener('click', () => {
      const target = this.autoNextLecture;
      this.cancelAutoNextCountdown();
      if (target) this.opts.onSwitchLecture(target);
    });

    // Suppress cluttered default browser right-click menus on the player shell
    // while keeping native copy/paste inside inputs, notes, and text selections.
    const playerShell = c.querySelector<HTMLElement>('.ft-player-shell');
    playerShell?.addEventListener('contextmenu', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"], .select-text')) return;
      const selection = typeof window !== 'undefined' ? window.getSelection?.()?.toString().trim() : '';
      if (selection) return;
      e.preventDefault();
    });

    // Floating control bar auto-hide interactions
    const stageEl = c.querySelector<HTMLElement>('#pStage');
    const controlsHoverEl = c.querySelector<HTMLElement>('#pControlsInner') || c.querySelector<HTMLElement>('#pControlsOverlay');
    stageEl?.addEventListener('pointermove', () => this.showControls());
    stageEl?.addEventListener('pointerdown', () => this.showControls());
    stageEl?.addEventListener('pointerleave', () => {
      if (this.playing) this.scheduleControlsHide(800);
    });
    controlsHoverEl?.addEventListener('pointerenter', () => {
      this.hoveringControls = true;
      this.showControls();
    });
    controlsHoverEl?.addEventListener('pointerleave', () => {
      this.hoveringControls = false;
      this.scheduleControlsHide(1400);
    });

    c.querySelector('#pSidebarToggle')?.addEventListener('click', () => {
      this.sidebarOpen = !this.sidebarOpen;
      c.querySelector('#pSidebar')?.classList.toggle('hidden', !this.sidebarOpen);
      this.opts.onSidebarToggle(this.sidebarOpen);
    });

    // PiP buttons
    c.querySelector('#pPipSwapBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.swapScreens();
    });
    c.querySelector('#pSplitSwapBtn')?.addEventListener('click', () => this.swapScreens());

    // Timeline scrubbing (Brand cloud thumb centered on track + distinct left/right drag direction FX)
    const tl = c.querySelector<HTMLElement>('#pTimeline');
    const tip = c.querySelector<HTMLElement>('#pHoverTip');
    const tipTime = c.querySelector<HTMLElement>('#pHoverTipTime');
    const tipDelta = c.querySelector<HTMLElement>('#pHoverTipDelta');
    const tipSub = c.querySelector<HTMLElement>('#pHoverTipSub');
    const needle = c.querySelector<HTMLElement>('#pScrubNeedle');
    const fill = c.querySelector<HTMLElement>('#pProgressFill');
    const thumb = c.querySelector<HTMLElement>('#pProgressThumb');
    const timeText = c.querySelector<HTMLElement>('#pTimeText');
    const scrubRange = c.querySelector<HTMLElement>('#pScrubRange');
    const heatScrubRect = c.querySelector<SVGElement>('#pHeatScrubRect');
    if (tl) {
      let cachedRect: { left: number; width: number } | null = null;
      const ratioFromClientX = (clientX: number) => {
        const rect = this.isScrubbing && cachedRect ? cachedRect : tl.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      };
      const setScrubDir = (dir: 'idle' | 'left' | 'right') => {
        tl.setAttribute('data-scrub-dir', dir);
        thumb?.setAttribute('data-scrub-dir', dir);
      };
      const hideHoverOverlay = () => {
        tip?.classList.add('hidden');
        tipDelta?.classList.add('hidden');
        tipDelta?.classList.remove('is-forward', 'is-backward');
        tipSub?.classList.add('hidden');
        needle?.classList.add('hidden');
      };
      const applyScrubVisual = (ratio: number, isDragging: boolean, deltaX = 0) => {
        const clamped = Math.max(0, Math.min(1, ratio));
        const pct = clamped * 100;
        const targetTime = clamped * this.duration;
        if (tip) {
          tip.classList.remove('hidden');
          const tlWidth = tl.clientWidth || 0;
          if (tlWidth > 200) {
            const halfW = 96;
            const px = Math.max(halfW, Math.min(tlWidth - halfW, clamped * tlWidth));
            tip.style.left = `${px}px`;
          } else {
            tip.style.left = `${Math.max(6, Math.min(94, pct))}%`;
          }
        }
        this.updateHoverPreview(targetTime);
        if (tipTime) {
          tipTime.textContent = formatTime(targetTime);
        } else if (tip) {
          tip.textContent = formatTime(targetTime);
        }
        if (tipDelta) {
          if (isDragging && this.duration > 0) {
            const diffSec = Math.round(targetTime - this.scrubOriginRatio * this.duration);
            if (Math.abs(diffSec) >= 1) {
              if (diffSec > 0) {
                tipDelta.textContent = `+${formatTime(diffSec)}`;
                tipDelta.classList.add('is-forward');
                tipDelta.classList.remove('is-backward');
              } else {
                tipDelta.textContent = `-${formatTime(Math.abs(diffSec))}`;
                tipDelta.classList.add('is-backward');
                tipDelta.classList.remove('is-forward');
              }
              tipDelta.classList.remove('hidden');
            } else {
              tipDelta.classList.add('hidden');
              tipDelta.classList.remove('is-forward', 'is-backward');
            }
          } else {
            tipDelta.classList.add('hidden');
            tipDelta.classList.remove('is-forward', 'is-backward');
          }
        }
        if (tipSub) {
          const cueList = this.opts.subtitleCues.length > 0 ? this.opts.subtitleCues : this.opts.transcript;
          const cueIdx = cueList.length > 0 ? findActiveTranscriptIndex(cueList, targetTime) : -1;
          const cueText = cueIdx >= 0 ? cueList[cueIdx]?.text.trim() : '';
          if (cueText) {
            tipSub.textContent = cueText.length > 26 ? `${cueText.slice(0, 26)}…` : cueText;
            tipSub.classList.remove('hidden');
          } else {
            tipSub.classList.add('hidden');
          }
        }
        if (needle) {
          needle.classList.remove('hidden');
          needle.style.left = `${pct}%`;
        }
        if (isDragging) {
          if (fill) fill.style.width = `${pct}%`;
          if (thumb) {
            thumb.style.left = `${pct}%`;
          }
          if (deltaX >= 4) {
            setScrubDir('right');
            if (this.scrubTiltResetTimer !== null) window.clearTimeout(this.scrubTiltResetTimer);
            this.scrubTiltResetTimer = window.setTimeout(() => {
              this.scrubTiltResetTimer = null;
              setScrubDir('idle');
            }, 550);
          } else if (deltaX <= -4) {
            setScrubDir('left');
            if (this.scrubTiltResetTimer !== null) window.clearTimeout(this.scrubTiltResetTimer);
            this.scrubTiltResetTimer = window.setTimeout(() => {
              this.scrubTiltResetTimer = null;
              setScrubDir('idle');
            }, 550);
          }
          if (timeText) timeText.textContent = `${formatTime(targetTime)} / ${formatTime(this.duration)}`;
          tl.setAttribute('aria-valuenow', String(Math.round(pct)));

          const minRatio = Math.min(this.scrubOriginRatio, clamped);
          const spanRatio = Math.abs(clamped - this.scrubOriginRatio);
          if (heatScrubRect) {
            heatScrubRect.setAttribute('x', (minRatio * 1000).toFixed(1));
            heatScrubRect.setAttribute('width', (spanRatio * 1000).toFixed(1));
          }
          if (scrubRange) {
            if (spanRatio > 0.002) {
              scrubRange.style.left = `${minRatio * 100}%`;
              scrubRange.style.width = `${spanRatio * 100}%`;
              scrubRange.classList.remove('hidden');
            } else {
              scrubRange.classList.add('hidden');
            }
          }
        }
        return clamped;
      };

      let scrubMoved = false;
      let scrubStartX = 0;
      let suppressTimelineClickUntil = 0;
      let pointerHovering = false;
      tl.addEventListener('mouseenter', () => {
        if (this.isPipInteracting) return;
        pointerHovering = true;
      });
      tl.addEventListener('mousemove', (e) => {
        if (this.isPipInteracting) return;
        if (!this.isScrubbing) applyScrubVisual(ratioFromClientX(e.clientX), false);
      });
      tl.addEventListener('mouseleave', () => {
        pointerHovering = false;
        if (!this.isScrubbing) hideHoverOverlay();
      });
      tl.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.isScrubbing = true;
        const r = tl.getBoundingClientRect();
        cachedRect = r.width > 0 ? { left: r.left, width: r.width } : null;
        this.scrubOriginRatio = this.duration > 0 ? Math.max(0, Math.min(1, this.currentTime / this.duration)) : 0;
        this.scrubLastX = e.clientX;
        scrubMoved = false;
        scrubStartX = e.clientX;
        const downRatio = ratioFromClientX(e.clientX);
        if (downRatio > this.scrubOriginRatio + 0.002) {
          setScrubDir('right');
        } else if (downRatio < this.scrubOriginRatio - 0.002) {
          setScrubDir('left');
        } else {
          setScrubDir('idle');
        }
        tl.classList.add('is-scrubbing');
        tl.setPointerCapture?.(e.pointerId);
        this.showControls();
        applyScrubVisual(downRatio, true, 0);
      });
      tl.addEventListener('pointermove', (e) => {
        if (!this.isScrubbing) return;
        e.preventDefault();
        e.stopPropagation();
        const deltaX = e.clientX - this.scrubLastX;
        this.scrubLastX = e.clientX;
        if (Math.abs(e.clientX - scrubStartX) > 3) scrubMoved = true;
        applyScrubVisual(ratioFromClientX(e.clientX), true, deltaX);
      });
      const finishScrub = (e: PointerEvent) => {
        if (!this.isScrubbing) return;
        const canceled = e.type === 'pointercancel';
        e.preventDefault();
        e.stopPropagation();
        const ratio = ratioFromClientX(e.clientX);
        this.isScrubbing = false;
        cachedRect = null;
        tl.classList.remove('is-scrubbing');
        setScrubDir('idle');
        scrubRange?.classList.add('hidden');
        heatScrubRect?.setAttribute('width', '0');
        if (this.scrubTiltResetTimer !== null) {
          window.clearTimeout(this.scrubTiltResetTimer);
          this.scrubTiltResetTimer = null;
        }
        try { tl.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
        if (!canceled) {
          this.seekTo(ratio * this.duration);
        } else {
          this.updateTimeDisplay();
        }
        if (e.pointerType !== 'mouse' || !pointerHovering) {
          hideHoverOverlay();
        } else {
          applyScrubVisual(ratio, false);
        }
        if (scrubMoved) suppressTimelineClickUntil = Date.now() + 300;
        this.scheduleControlsHide();
      };
      tl.addEventListener('pointerup', finishScrub);
      tl.addEventListener('pointercancel', finishScrub);
      tl.addEventListener('click', (e) => {
        if (Date.now() < suppressTimelineClickUntil) return;
        this.seekTo(ratioFromClientX(e.clientX) * this.duration);
      });
    }

    // Fit / Black-bar Removal Popover
    const fitBtn = c.querySelector('#pFitBtn');
    const fitMenu = c.querySelector('#pFitMenu');
    fitBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      fitMenu?.classList.toggle('hidden');
      c.querySelector('#pEnhanceMenu')?.classList.add('hidden');
      c.querySelector('#pSpeedMenu')?.classList.add('hidden');
      c.querySelector('#pAudioMenu')?.classList.add('hidden');
    });
    c.querySelectorAll<HTMLButtonElement>('[data-fit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fit = btn.dataset.fit as VideoFitMode;
        this.videoFit = fit;
        this.applyVideoFitAndEnhance();
        const lbl = c.querySelector('#pFitLabel');
        if (lbl) lbl.textContent = fit === 'cover' ? '去黑边' : fit === 'fill' ? '拉伸' : '适应';
        const fitBtnEl = c.querySelector<HTMLButtonElement>('#pFitBtn');
        if (fitBtnEl) {
          fitBtnEl.className = this.controlToggleClass(
            fit !== 'contain',
            'inline-flex items-center justify-center min-w-[56px] h-7 px-2 rounded-full text-[12px]'
          );
        }
        c.querySelectorAll<HTMLButtonElement>('[data-fit]').forEach((b) => {
          const active = b.dataset.fit === fit;
          b.className = `w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between hover:bg-white/10 transition-colors ${
            active ? 'text-[#BDC5EE] font-medium' : 'text-white/80'
          }`;
          const span = b.querySelector('span')?.outerHTML || '';
          b.innerHTML = `${span}${active ? icons.check(13) : ''}`;
        });
        fitMenu?.classList.add('hidden');
        this.opts.onVideoFitChange(fit);
        this.opts.onToast(fit === 'cover' ? '已开启去黑边裁剪' : fit === 'fill' ? '已拉伸铺满画面' : '已恢复完整适应画面');
      });
    });

    // Warm Vocal Enhancement Toggle
    c.querySelector<HTMLButtonElement>('#pAudioEnhBtn')?.addEventListener('click', (e) => {
      this.audioEnhance = !this.audioEnhance;
      const master = this.getMediaEl(this.audioRole) || this.getMasterVideo();
      if (this.audioEnhance && master) {
        this.vocalEnhancer.attach(master);
        this.vocalEnhancer.setEnabled(true);
        if (this.playing) this.playVideo(master);
      } else {
        this.vocalEnhancer.setEnabled(false);
      }
      const btn = e.currentTarget as HTMLButtonElement;
      btn.className = this.controlToggleClass(
        this.audioEnhance,
        'inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-full text-[12px]'
      );
      this.opts.onAudioEnhanceChange(this.audioEnhance);
      this.opts.onToast(this.audioEnhance ? '已开启人声增强' : '已关闭人声增强');
    });

    // Direct 1-Click Free Zoom: inactive -> immediately start drag-box selection; active -> immediately reset!
    const cropBtn = c.querySelector<HTMLButtonElement>('#pCropBtn');
    cropBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.zoom > 1.01 || this.cropMode !== 'off') {
        this.resetZoomAndCrop();
      } else {
        this.startInteractiveCrop();
      }
    });

    // 2-Pass Retina GPU Super-Resolution Popover
    const enhBtn = c.querySelector<HTMLButtonElement>('#pEnhanceBtn');
    const enhMenu = c.querySelector('#pEnhanceMenu');
    enhBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      enhMenu?.classList.toggle('hidden');
      c.querySelector('#pFitMenu')?.classList.add('hidden');
      c.querySelector('#pSpeedMenu')?.classList.add('hidden');
      c.querySelector('#pAudioMenu')?.classList.add('hidden');
    });
    c.querySelectorAll<HTMLButtonElement>('[data-enhance]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lv = btn.dataset.enhance as EnhanceLevel;
        this.enhanceLevel = lv;
        this.applyVideoFitAndEnhance();
        const lbl = c.querySelector('#pEnhanceLabel');
        if (lbl) lbl.textContent = lv === 'text' ? '超分·清晰' : lv === 'strong' ? '超分·板书' : '超分关闭';
        const enhBtn = c.querySelector<HTMLButtonElement>('#pEnhanceBtn');
        if (enhBtn) {
          enhBtn.className = this.controlToggleClass(
            lv !== 'off',
            'inline-flex items-center justify-center min-w-[80px] h-7 px-2 rounded-full text-[12px]'
          );
        }
        c.querySelectorAll<HTMLButtonElement>('[data-enhance]').forEach((b) => {
          const active = b.dataset.enhance === lv;
          b.className = `w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between hover:bg-white/10 transition-colors ${
            active ? 'text-[#BDC5EE] font-medium' : 'text-white/80'
          }`;
          const span = b.querySelector('span')?.outerHTML || '';
          b.innerHTML = `${span}${active ? icons.check(13) : ''}`;
        });
        c.querySelector('#pEnhanceMenu')?.classList.add('hidden');
        this.opts.onEnhanceChange(lv);
        this.opts.onToast(lv === 'text' ? '已开启清晰超分' : lv === 'strong' ? '已开启板书增强' : '已关闭超分');
      });
    });

    // Speed dropdown
    const speedBtn = c.querySelector('#pSpeedBtn');
    const speedMenu = c.querySelector('#pSpeedMenu');
    speedBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      speedMenu?.classList.toggle('hidden');
      c.querySelector('#pFitMenu')?.classList.add('hidden');
      c.querySelector('#pEnhanceMenu')?.classList.add('hidden');
      c.querySelector('#pAudioMenu')?.classList.add('hidden');
    });
    c.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach((o) => {
      o.addEventListener('click', () => {
        this.setSpeed(Number(o.dataset.speed));
        speedMenu?.classList.add('hidden');
      });
    });

    // Subtitle toggle
    c.querySelector('#pSubBtn')?.addEventListener('click', (e) => {
      this.subtitlesOn = !this.subtitlesOn;
      const btn = e.currentTarget as HTMLButtonElement;
      btn.className = this.controlToggleClass(
        this.subtitlesOn,
        'w-8 h-8 rounded-full flex items-center justify-center'
      );
      this.opts.onSubtitleToggle(this.subtitlesOn);
      this.updateTimeDisplay();
    });

    // Volume
    const volSlider = c.querySelector<HTMLInputElement>('#pVolSlider');
    c.querySelector('#pMuteBtn')?.addEventListener('click', () => {
      const nextMuted = !this.muted;
      if (volSlider) volSlider.value = nextMuted ? '0' : String(Math.round(this.volume * 100));
      this.setVolume(this.volume, nextMuted, true);
    });
    volSlider?.addEventListener('input', () => {
      const val = Number(volSlider.value) / 100;
      this.setVolume(val, val === 0, true);
    });

    c.querySelector('#pSysPipBtn')?.addEventListener('click', () => {
      void this.toggleSystemPictureInPicture().then((mode) => {
        if (mode === 'unsupported') {
          this.opts.onToast('当前视频暂不支持画中画', 'warn');
        }
      });
    });
    c.querySelector('#pExitPipBtn')?.addEventListener('click', () => {
      postNative({ type: 'closeFloatingPip', syncBack: true });
    });
    c.querySelector('#pFullBtn')?.addEventListener('click', () => this.opts.onToggleFullscreen());

    // Action pill buttons
    c.querySelector('#pCaptureBtn')?.addEventListener('click', () => void this.capturePptScreenshot());
    c.querySelector('#pFavBtn')?.addEventListener('click', () =>
      this.opts.onToggleBookmarkLecture(Math.round(this.currentTime), Math.round(this.duration))
    );
    c.querySelector('#pFavRemarkBtn')?.addEventListener('click', () =>
      this.opts.onEditBookmarkRemark?.()
    );

    c.querySelector('#pCourseSearchBtn')?.addEventListener('click', () => this.openCourseSearchModal());
    c.querySelector('#pSummaryBtn')?.addEventListener('click', () => this.showSummaryModal());

    c.querySelector('#pCoursewareBtn')?.addEventListener('click', () => this.showCoursewareModal());

    // Spotlight Course-Wide Knowledge Search modal wiring
    const csModal = c.querySelector<HTMLElement>('#pCourseSearchModal');
    const csInput = c.querySelector<HTMLInputElement>('#pCourseSearchInput');
    c.querySelector('#pCourseSearchClose')?.addEventListener('click', () => this.closeCourseSearchModal());
    csModal?.addEventListener('click', (e) => {
      if (e.target === csModal) this.closeCourseSearchModal();
    });
    c.querySelector('#pCourseModalRefreshBtn')?.addEventListener('click', () => {
      void this.opts.onEnsureCourseKnowledgeIndex(true);
    });
    csInput?.addEventListener('compositionstart', () => {
      this.isCourseSearchComposing = true;
    });
    csInput?.addEventListener('compositionend', () => {
      this.isCourseSearchComposing = false;
      this.courseSearchQuery = csInput.value;
      this.refreshCourseSearchModalHeaderAndResults();
    });
    csInput?.addEventListener('input', () => {
      if (this.isCourseSearchComposing) return;
      this.courseSearchQuery = csInput.value;
      this.refreshCourseSearchModalHeaderAndResults();
    });
    c.querySelector<HTMLButtonElement>('#pCourseSearchClear')?.addEventListener('click', () => {
      if (!csInput) return;
      csInput.value = '';
      this.courseSearchQuery = '';
      this.refreshCourseSearchModalHeaderAndResults();
      csInput.focus();
    });

    // Right sidebar tabs
    c.querySelectorAll<HTMLButtonElement>('[data-side]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prevLecturesScroll = c.querySelector<HTMLElement>('#pSideBody [data-lectures-scroll]');
        if (prevLecturesScroll) {
          this.lecturesScrollTop = prevLecturesScroll.scrollTop;
        }
        this.userPickedSideTab = true;
        this.sideTab = btn.dataset.side as PlayerSideTab;
        this.syncSideTabs();
        this.renderSidePanelContent();
      });
    });

    // Modal close
    const modal = c.querySelector('#pModal');
    c.querySelector('#pModalClose')?.addEventListener('click', () => {
      this.openModalKind = null;
      modal?.classList.add('hidden');
    });
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) {
        this.openModalKind = null;
        modal.classList.add('hidden');
      }
    });
  }

  private hideTimelineHoverArtifacts(): void {
    this.opts.container.querySelector('#pHoverTip')?.classList.add('hidden');
    this.opts.container.querySelector('#pScrubNeedle')?.classList.add('hidden');
  }

  private cancelAnyRaf(id: number | null): void {
    if (id === null) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    else clearTimeout(id);
  }

  private startPipCanvasMirror(pipWidth: number, pipHeight: number): void {
    this.cancelAnyRaf(this.pipMirrorStopRaf1);
    this.cancelAnyRaf(this.pipMirrorStopRaf2);
    this.pipMirrorStopRaf1 = null;
    this.pipMirrorStopRaf2 = null;
    this.cancelAnyRaf(this.pipMirrorRafId);
    this.pipMirrorRafId = null;

    const pipInner = this.opts.container.querySelector<HTMLElement>('#pPipInner');
    const video = pipInner?.querySelector<HTMLVideoElement>('video');
    if (!pipInner || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    const canvas = this.pipMirrorCanvas ?? document.createElement('canvas');
    canvas.className = 'ft-pip-mirror-canvas pointer-events-none absolute inset-0 w-full h-full block';
    canvas.style.zIndex = '2';
    canvas.style.transform = 'translateZ(0)';
    const ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    const dpr = Math.min(2, typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1);
    const cw = Math.max(240, Math.min(640, Math.round(pipWidth * dpr)));
    const ch = Math.max(135, Math.min(360, Math.round(pipHeight * dpr)));
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;

    const drawFrame = () => {
      try {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, cw, ch);
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (vw > 0 && vh > 0) {
          const scale = Math.min(cw / vw, ch / vh);
          const dw = vw * scale;
          const dh = vh * scale;
          ctx.drawImage(video, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
        }
      } catch {
        // Ignore cross-origin / tainted frame errors and leave native video visible.
      }
    };

    drawFrame();
    if (canvas.parentElement !== pipInner) {
      pipInner.appendChild(canvas);
    }
    this.pipMirrorCanvas = canvas;

    const tick = () => {
      if (!this.isPipInteracting || this.pipMirrorCanvas !== canvas || this.destroyed) {
        this.pipMirrorRafId = null;
        return;
      }
      drawFrame();
      this.pipMirrorRafId = requestAnimationFrame(tick);
    };
    this.pipMirrorRafId = requestAnimationFrame(tick);
  }

  private stopPipCanvasMirror(immediate = false): void {
    this.cancelAnyRaf(this.pipMirrorRafId);
    this.pipMirrorRafId = null;
    this.cancelAnyRaf(this.pipMirrorStopRaf1);
    this.cancelAnyRaf(this.pipMirrorStopRaf2);
    this.pipMirrorStopRaf1 = null;
    this.pipMirrorStopRaf2 = null;

    const removeCanvas = () => {
      if (this.pipMirrorCanvas) {
        this.pipMirrorCanvas.remove();
        this.pipMirrorCanvas = null;
      }
    };
    if (immediate || !this.pipMirrorCanvas) {
      removeCanvas();
      return;
    }
    // Keep the last mirror frame visible for 2 vsync frames so the GPUProcess
    // AVPlayerLayer settles at the final committed coordinates with zero flash.
    this.pipMirrorStopRaf1 = requestAnimationFrame(() => {
      this.pipMirrorStopRaf1 = null;
      this.pipMirrorStopRaf2 = requestAnimationFrame(() => {
        this.pipMirrorStopRaf2 = null;
        removeCanvas();
      });
    });
  }

  private bindPipDrag(): void {
    const pip = this.opts.container.querySelector<HTMLElement>('#pPipShell');
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    if (!pip || !stage) return;

    let dragging = false;
    let moved = false;
    let anchorConverted = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let maxX = 8;
    let maxY = 8;
    let lastTx = 0;
    let lastTy = 0;
    let rafId: number | null = null;

    const cancelPendingRaf = () => {
      if (rafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
        rafId = null;
      }
    };

    const applyTransform = () => {
      rafId = null;
      if (!dragging || !moved) return;
      if (!anchorConverted) {
        anchorConverted = true;
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.left = `${Math.round(origLeft)}px`;
        pip.style.top = `${Math.round(origTop)}px`;
      }
      pip.style.transform = `translate3d(${Math.round(lastTx)}px, ${Math.round(lastTy)}px, 0)`;
    };

    pip.addEventListener('pointerdown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button,[data-pip-resize]')) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      moved = false;
      anchorConverted = false;
      lastTx = 0;
      lastTy = 0;
      this.isPipInteracting = true;
      this.hideTimelineHoverArtifacts();
      pip.classList.add('is-pip-interacting');
      pip.setPointerCapture?.(e.pointerId);
      const sRect = stage.getBoundingClientRect();
      const pRect = pip.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = pRect.left - sRect.left;
      origTop = pRect.top - sRect.top;
      maxX = Math.max(8, sRect.width - pRect.width - 8);
      maxY = Math.max(8, sRect.height - pRect.height - 8);
      this.startPipCanvasMirror(pRect.width, pRect.height);
    });

    pip.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 4) moved = true;
      if (!moved) return;
      const nx = Math.max(8, Math.min(maxX, origLeft + dx));
      const ny = Math.max(8, Math.min(maxY, origTop + dy));
      lastTx = nx - origLeft;
      lastTy = ny - origTop;
      if (rafId === null) {
        rafId = requestAnimationFrame(applyTransform);
      }
    });

    const stop = (e: PointerEvent) => {
      if (!dragging) return;
      cancelPendingRaf();
      const wasTap = !moved;
      dragging = false;
      if (moved) {
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.left = `${Math.round(origLeft + lastTx)}px`;
        pip.style.top = `${Math.round(origTop + lastTy)}px`;
        pip.style.transform = '';
      }
      pip.classList.remove('is-pip-interacting');
      this.isPipInteracting = false;
      this.stopPipCanvasMirror(false);
      if (wasTap && e.type !== 'pointercancel' && !(e.target as HTMLElement).closest('button,[data-pip-resize]')) {
        pip.classList.toggle('pip-controls-visible');
      }
    };
    pip.addEventListener('pointerup', stop);
    pip.addEventListener('pointercancel', stop);
  }

  private getPipWidthLimits(stageWidth: number): { minWidth: number; maxWidth: number } {
    const isAndroid = isAndroidPlatform();
    const minWidth = isAndroid ? 140 : 240;
    const hardMax = isAndroid ? 320 : 480;
    const ratioCap = Math.round(stageWidth * (isAndroid ? 0.50 : 0.48));
    const maxWidth = Math.max(minWidth, Math.min(hardMax, ratioCap));
    return { minWidth, maxWidth };
  }

  private clampPipPosition(): void {
    if (this.isPipInteracting) return;
    const pip = this.opts.container.querySelector<HTMLElement>('#pPipShell');
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    if (!pip || !stage || pip.classList.contains('hidden') || !pip.style.left || !pip.style.top) return;
    const stageRect = stage.getBoundingClientRect();
    let pipRect = pip.getBoundingClientRect();
    const { maxWidth } = this.getPipWidthLimits(stageRect.width);
    if (pipRect.width > maxWidth) {
      pip.style.width = `${maxWidth}px`;
      pipRect = pip.getBoundingClientRect();
    }
    const maxLeft = Math.max(8, stageRect.width - pipRect.width - 8);
    const maxTop = Math.max(8, stageRect.height - pipRect.height - 8);
    const currentLeft = pipRect.left - stageRect.left;
    const currentTop = pipRect.top - stageRect.top;
    pip.style.left = `${Math.max(8, Math.min(maxLeft, currentLeft))}px`;
    pip.style.top = `${Math.max(8, Math.min(maxTop, currentTop))}px`;
    pip.style.right = 'auto';
    pip.style.bottom = 'auto';
  }

  private bindPipResize(): void {
    const pip = this.opts.container.querySelector<HTMLElement>('#pPipShell');
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    if (!pip || !stage) return;

    this.opts.container.querySelectorAll<HTMLElement>('[data-pip-resize]').forEach((handle) => {
      let resizing = false;
      let startX = 0;
      let startY = 0;
      let startWidth = 0;
      let startHeight = 0;
      let startLeft = 0;
      let startTop = 0;
      let lockedStartW = 1;
      let lockedStartL = 0;
      let lockedStartT = 0;
      let stageWidth = 0;
      let stageHeight = 0;
      let ratio = 16 / 9;
      let direction = '';
      let pendingFrame: { width: number; left: number; top: number } | null = null;
      let lastFrame: { width: number; left: number; top: number } | null = null;
      let rafId: number | null = null;

      const cancelPendingRaf = () => {
        if (rafId !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
          else clearTimeout(rafId);
          rafId = null;
        }
      };

      const applyTransformFrame = (frame: { width: number; left: number; top: number }) => {
        const scale = frame.width / lockedStartW;
        const tx = frame.left - lockedStartL;
        const ty = frame.top - lockedStartT;
        pip.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
      };

      const flushFrame = () => {
        rafId = null;
        if (!pendingFrame) return;
        const frame = pendingFrame;
        pendingFrame = null;
        lastFrame = frame;
        applyTransformFrame(frame);
      };

      handle.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const stageRect = stage.getBoundingClientRect();
        const pipRect = pip.getBoundingClientRect();
        resizing = true;
        pendingFrame = null;
        lastFrame = null;
        direction = handle.dataset.pipResize || '';
        this.isPipInteracting = true;
        this.hideTimelineHoverArtifacts();
        handle.setPointerCapture?.(event.pointerId);
        startX = event.clientX;
        startY = event.clientY;
        startWidth = Math.max(1, pipRect.width);
        ratio = pipRect.width / Math.max(1, pipRect.height);
        startHeight = startWidth / ratio;
        startLeft = pipRect.left - stageRect.left;
        startTop = pipRect.top - stageRect.top;
        lockedStartW = Math.max(1, Math.round(startWidth));
        lockedStartL = Math.round(startLeft);
        lockedStartT = Math.round(startTop);
        stageWidth = Math.max(1, stageRect.width);
        stageHeight = Math.max(1, stageRect.height);
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.width = `${lockedStartW}px`;
        pip.style.height = `${Math.round(startHeight)}px`;
        pip.style.left = `${lockedStartL}px`;
        pip.style.top = `${lockedStartT}px`;
        pip.style.transformOrigin = '0 0';
        pip.style.transform = '';
        pip.classList.add('is-pip-resizing');
        handle.classList.add('is-resizing');
        this.startPipCanvasMirror(startWidth, startHeight);
      });

      handle.addEventListener('pointermove', (event) => {
        if (!resizing) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        const hasWest = direction.includes('w');
        const hasEast = direction.includes('e');
        const hasNorth = direction.includes('n');
        const hasSouth = direction.includes('s');
        const h = hasEast ? dx : hasWest ? -dx : 0;
        const v = hasSouth ? dy : hasNorth ? -dy : 0;
        let delta = 0;
        if ((hasEast || hasWest) && (hasNorth || hasSouth)) {
          delta = (h * ratio * ratio + v * ratio) / (ratio * ratio + 1);
        } else if (hasEast || hasWest) {
          delta = h;
        } else {
          delta = v * ratio;
        }

        const edgeMaxW = hasWest
          ? startLeft + startWidth - 8
          : hasEast
            ? stageWidth - startLeft - 8
            : stageWidth - 16;
        const edgeMaxH = hasNorth
          ? startTop + startHeight - 8
          : hasSouth
            ? stageHeight - startTop - 8
            : stageHeight - 16;
        const { minWidth, maxWidth: capWidth } = this.getPipWidthLimits(stageWidth);
        const maxWidth = Math.max(minWidth, Math.min(capWidth, edgeMaxW, edgeMaxH * ratio));
        const nextWidth = Math.round(Math.max(minWidth, Math.min(maxWidth, startWidth + delta)));
        const nextHeight = Math.round(nextWidth / ratio);
        const nextLeft = hasWest
          ? startLeft + startWidth - nextWidth
          : hasEast
            ? startLeft
            : startLeft + (startWidth - nextWidth) / 2;
        const nextTop = hasNorth
          ? startTop + startHeight - nextHeight
          : hasSouth
            ? startTop
            : startTop + (startHeight - nextHeight) / 2;
        const maxLeft = Math.max(8, stageWidth - nextWidth - 8);
        const maxTop = Math.max(8, stageHeight - nextHeight - 8);
        pendingFrame = {
          width: nextWidth,
          left: Math.round(Math.max(8, Math.min(maxLeft, nextLeft))),
          top: Math.round(Math.max(8, Math.min(maxTop, nextTop))),
        };
        if (rafId === null) {
          rafId = requestAnimationFrame(flushFrame);
        }
      });

      const stop = () => {
        if (!resizing) return;
        cancelPendingRaf();
        const finalFrame = pendingFrame ?? lastFrame;
        pendingFrame = null;
        lastFrame = null;
        if (finalFrame) {
          pip.style.width = `${finalFrame.width}px`;
          pip.style.left = `${finalFrame.left}px`;
          pip.style.top = `${finalFrame.top}px`;
          this.pipSizePercent = Math.max(18, Math.min(48, (finalFrame.width / stageWidth) * 100));
        }
        pip.style.height = '';
        pip.style.transform = '';
        pip.style.transformOrigin = '';
        resizing = false;
        pip.classList.remove('is-pip-resizing');
        handle.classList.remove('is-resizing');
        this.isPipInteracting = false;
        this.stopPipCanvasMirror(false);
        try { localStorage.setItem('feitian_pip_size_v1', String(this.pipSizePercent)); } catch { /* ignore unavailable storage */ }
      };
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);

      handle.addEventListener('keydown', (event) => {
        const key = event.key;
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) return;
        const hasWest = direction.includes('w');
        const hasEast = direction.includes('e');
        const hasNorth = direction.includes('n');
        const hasSouth = direction.includes('s');
        const stageRect = stage.getBoundingClientRect();
        const pipRect = pip.getBoundingClientRect();
        const ratio = pipRect.width / Math.max(1, pipRect.height);
        const step = Math.max(4, stageRect.width * (event.shiftKey ? 0.05 : 0.02));
        let delta = 0;
        if (hasEast && key === 'ArrowRight') delta = step;
        if (hasEast && key === 'ArrowLeft') delta = -step;
        if (hasWest && key === 'ArrowLeft') delta = step;
        if (hasWest && key === 'ArrowRight') delta = -step;
        if (hasSouth && key === 'ArrowDown') delta = step;
        if (hasSouth && key === 'ArrowUp') delta = -step;
        if (hasNorth && key === 'ArrowUp') delta = step;
        if (hasNorth && key === 'ArrowDown') delta = -step;
        if (!delta) return;

        event.preventDefault();
        event.stopPropagation();
        const startLeft = pipRect.left - stageRect.left;
        const startTop = pipRect.top - stageRect.top;
        const { minWidth, maxWidth } = this.getPipWidthLimits(stageRect.width);
        const nextWidth = Math.max(minWidth, Math.min(maxWidth, pipRect.width + delta));
        const nextLeft = hasWest ? startLeft + pipRect.width - nextWidth : startLeft;
        const nextTop = hasNorth ? startTop + pipRect.height - nextWidth / ratio : startTop;
        const maxLeft = Math.max(8, stageRect.width - nextWidth - 8);
        const maxTop = Math.max(8, stageRect.height - nextWidth / ratio - 8);
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.width = `${nextWidth}px`;
        pip.style.left = `${Math.max(8, Math.min(maxLeft, nextLeft))}px`;
        pip.style.top = `${Math.max(8, Math.min(maxTop, nextTop))}px`;
        this.pipSizePercent = Math.max(18, Math.min(48, (nextWidth / stageRect.width) * 100));
        try { localStorage.setItem('feitian_pip_size_v1', String(this.pipSizePercent)); } catch { /* ignore unavailable storage */ }
      });
    });
  }

  private bindSplitDrag(): void {
    const handle = this.opts.container.querySelector<HTMLElement>('#pSplitHandle');
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    const primary = this.opts.container.querySelector<HTMLElement>('#pPrimarySlot');
    if (!handle || !stage || !primary) return;

    let dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      dragging = true;
      handle.classList.add('is-dragging');
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = stage.getBoundingClientRect();
      this.splitPercent = clampSplitPercent(((e.clientX - rect.left) / Math.max(1, rect.width)) * 100);
      primary.style.width = `${this.splitPercent}%`;
    });
    const stop = () => {
      dragging = false;
      handle.classList.remove('is-dragging');
    };
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }

  private openCourseSearchModal(): void {
    const modal = this.opts.container.querySelector<HTMLElement>('#pCourseSearchModal');
    const input = this.opts.container.querySelector<HTMLInputElement>('#pCourseSearchInput');
    if (!modal) return;
    this.courseSearchOpen = true;
    modal.classList.remove('hidden');
    modal.classList.toggle('ft-course-search-keyboard-safe', isAndroidPlatform());
    if (input) {
      input.value = this.courseSearchQuery;
      window.setTimeout(() => {
        input.focus();
        input.select();
      }, 20);
    }
    this.refreshCourseSearchModalHeaderAndResults();
    // Silent check: only indexes missing lectures; zero toast spam if already complete!
    void this.opts.onEnsureCourseKnowledgeIndex(false);
  }

  private closeCourseSearchModal(): void {
    this.courseSearchOpen = false;
    const modal = this.opts.container.querySelector<HTMLElement>('#pCourseSearchModal');
    modal?.classList.add('hidden');
    modal?.classList.remove('ft-course-search-keyboard-safe');
  }

  private refreshCourseSearchModalHeaderAndResults(): void {
    const statsEl = this.opts.container.querySelector<HTMLElement>('#pCourseModalStats');
    const refreshBtn = this.opts.container.querySelector<HTMLButtonElement>('#pCourseModalRefreshBtn');
    const resEl = this.opts.container.querySelector<HTMLElement>('#pCourseSearchResults');
    if (!resEl) return;

    const indexedCount = this.opts.courseKnowledgeIndex
      ? Object.keys(this.opts.courseKnowledgeIndex.lectures || {}).length
      : 0;
    const aiCount = this.opts.lectures.filter((l) => l.hasAi).length;
    const statsLabel =
      this.courseIndexProgressText ||
      (aiCount > indexedCount ? `已索引 ${indexedCount}/${aiCount} 节 AI 课次` : `已索引 ${indexedCount} 节`);

    if (statsEl) {
      statsEl.textContent = statsLabel;
      statsEl.className = `tabular-nums truncate ${
        this.courseIndexProgressText ? 'text-primary font-medium' : 'text-fg-subtle'
      }`;
    }
    if (refreshBtn) {
      refreshBtn.classList.toggle('hidden', Boolean(this.courseIndexProgressText));
    }
    const clearEl = this.opts.container.querySelector<HTMLButtonElement>('#pCourseSearchClear');
    if (clearEl) {
      const hasQuery = this.courseSearchQuery.trim().length > 0;
      clearEl.classList.toggle('hidden', !hasQuery);
      clearEl.classList.toggle('inline-flex', hasQuery);
    }

    const q = this.courseSearchQuery.trim();
    if (q.length < 1) {
      resEl.innerHTML = `<div class="py-12 px-4 text-center space-y-2">
        <div class="inline-flex items-center justify-center w-11 h-11 rounded-2xl bg-secondary-container text-primary mx-auto">
          ${icons.sparkles(20)}
        </div>
        <div class="text-[14px] font-medium text-fg">搜知识点 · 定位到具体哪一节与几分几秒</div>
        <p class="text-[12px] text-fg-muted">输入关键词（例如：拉普拉斯变换、特征值、收敛域），同时检索整门课的 AI 总结与字幕。</p>
      </div>`;
      return;
    }

    if (indexedCount === 0 && this.courseIndexProgressText) {
      resEl.innerHTML = `<div class="py-12 flex flex-col items-center justify-center gap-2 text-[12px] text-fg-muted">
        <div class="w-5 h-5 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
        <span>${escapeHtml(this.courseIndexProgressText)}</span>
      </div>`;
      return;
    }

    const idxMap = this.opts.courseKnowledgeIndex
      ? { [this.opts.course.teclId]: this.opts.courseKnowledgeIndex }
      : {};
    const hits = searchKnowledgeIndex(idxMap, this.courseSearchQuery, {
      teclId: this.opts.course.teclId,
      maxPerLecture: 4,
      maxTotal: 60,
    });

    if (hits.length === 0) {
      resEl.innerHTML = `<div class="py-12 px-4 text-center text-[13px] text-fg-muted">
        ${indexedCount === 0 ? '暂未建立本课索引，点击右上角「刷新索引」开始扫描。' : `在已索引的 ${indexedCount} 节课中未找到「${escapeHtml(q)}」`}
      </div>`;
      return;
    }

    const byLecture = new Map<string, { title: string; courId: string; items: Array<{ hit: typeof hits[number]; idx: number }> }>();
    hits.forEach((hit, idx) => {
      let g = byLecture.get(hit.courId);
      if (!g) {
        g = { title: hit.lectureTitle, courId: hit.courId, items: [] };
        byLecture.set(hit.courId, g);
      }
      g.items.push({ hit, idx });
    });

    resEl.innerHTML = [...byLecture.values()]
      .map((grp) => {
        const isCur = grp.courId === this.opts.detail.courId;
        const cleanTitle = grp.title.replace(/^\d{2}-\d{2}\s+\d{2}:\d{2}\s*·\s*/, '');
        return `<div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2 px-1">
            <span class="text-[12px] font-semibold ${isCur ? 'text-primary' : 'text-fg'} truncate">${escapeHtml(cleanTitle)}</span>
            ${isCur ? `<span class="px-1.5 py-0.5 rounded bg-secondary-container text-primary text-[11px] font-medium shrink-0">当前节</span>` : `<span class="text-[11px] text-fg-subtle tabular-nums shrink-0">${grp.items.length} 处</span>`}
          </div>
          <div class="space-y-1.5">
            ${grp.items
              .map(({ hit, idx }) => {
                const isSummary = hit.source === 'summary';
                return `<button type="button" data-cs-hit="${idx}" class="w-full text-left px-3.5 py-2.5 rounded-xl bg-surface-low hover:bg-surface-high border border-hairline transition-colors space-y-1">
                  <div class="flex items-center justify-between gap-2">
                    <span class="px-2 py-0.5 rounded-md bg-secondary-container text-primary text-[11px] font-mono tabular-nums font-semibold">${formatTime(hit.timeSec)}</span>
                    <span class="px-2 py-0.5 rounded-full text-[11px] ${isSummary ? 'bg-secondary-container text-primary font-medium' : 'bg-surface-container text-fg-muted'}">${isSummary ? 'AI 总结' : 'AI 字幕'}</span>
                  </div>
                  <p class="text-[12px] leading-relaxed text-fg">${highlightKnowledgeText(hit.snippet, this.courseSearchQuery)}</p>
                </button>`;
              })
              .join('')}
          </div>
        </div>`;
      })
      .join('');

    resEl.querySelectorAll<HTMLButtonElement>('[data-cs-hit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hit = hits[Number(btn.dataset.csHit)];
        if (!hit) return;
        this.closeCourseSearchModal();
        if (hit.courId === this.opts.detail.courId) {
          this.seekTo(hit.timeSec);
          return;
        }
        const matched = this.opts.lectures.find((l) => l.courId === hit.courId);
        const target: LectureItem = matched ?? {
          courId: hit.courId,
          teclId: hit.teclId,
          title: hit.lectureTitle,
          letiNumber: 0,
          courBeginTime: hit.courBeginTime,
          courEndTime: '',
          clroName: this.opts.course.clroName,
          durationSec: 0,
          hasAi: true,
          hasPpt: false,
        };
        this.opts.onSwitchLecture(target, hit.timeSec);
      });
    });
  }

  private handleKeyDown(e: KeyboardEvent): void {
    // Allow ⌘K / Ctrl+K Spotlight course-wide knowledge search!
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (this.courseSearchOpen) this.closeCourseSearchModal();
      else this.openCourseSearchModal();
      return;
    }
    if (e.key === 'Escape' && this.courseSearchOpen) {
      e.preventDefault();
      this.closeCourseSearchModal();
      return;
    }
    // NEVER hijack system shortcuts like Cmd+C / Cmd+V / Cmd+A / Ctrl+C!
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = ((e.target as HTMLElement)?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    if (e.key === 'Escape') {
      const modal = this.opts.container.querySelector('#pModal');
      if (modal && !modal.classList.contains('hidden')) {
        this.openModalKind = null;
        modal.classList.add('hidden');
        return;
      }
      if (this.zoom > 1.01 || this.cropMode !== 'off') {
        e.preventDefault();
        this.resetZoomAndCrop();
      }
    } else if (e.code === 'Space') {
      e.preventDefault();
      this.togglePlay();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.seekTo(this.currentTime - 5);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.seekTo(this.currentTime + 5);
    } else if (e.key === 'Tab' && this.effectiveStreamCount >= 2 && this.layout !== 'single') {
      e.preventDefault();
      this.swapScreens();
    } else if (e.key === '[') {
      this.setSpeed(nextSpeedStep(this.speed, -1));
      this.opts.onToast(`倍速 ${formatSpeed(this.speed)}`);
    } else if (e.key === ']') {
      this.setSpeed(nextSpeedStep(this.speed, 1));
      this.opts.onToast(`倍速 ${formatSpeed(this.speed)}`);
    } else if (e.key.toLowerCase() === 's') {
      e.preventDefault();
      void this.capturePptScreenshot();
    } else if (e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (this.zoom > 1.01 || this.cropMode !== 'off') {
        this.resetZoomAndCrop();
      } else {
        this.startInteractiveCrop();
      }
    } else if (e.key.toLowerCase() === 'f') {
      this.opts.onToggleFullscreen();
    }
  }

  private startInteractiveCrop(): void {
    const overlay = this.opts.container.querySelector<HTMLElement>('#pCropOverlay');
    const box = this.opts.container.querySelector<HTMLElement>('#pCropRectBox');
    if (!overlay || !box) return;

    overlay.classList.remove('hidden');
    box.classList.add('hidden');
    let startX = 0;
    let startY = 0;
    let dragging = false;

    const cleanup = () => {
      overlay.classList.add('hidden');
      box.classList.add('hidden');
      overlay.removeEventListener('pointerdown', onDown);
      overlay.removeEventListener('pointermove', onMove);
      overlay.removeEventListener('pointerup', onUp);
      overlay.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onEsc);
    };

    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cleanup();
    };

    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      dragging = true;
      overlay.setPointerCapture(e.pointerId);
      const r = overlay.getBoundingClientRect();
      startX = e.clientX - r.left;
      startY = e.clientY - r.top;
      box.style.left = `${startX}px`;
      box.style.top = `${startY}px`;
      box.style.width = '0px';
      box.style.height = '0px';
      box.classList.remove('hidden');
    };

    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      e.preventDefault();
      const r = overlay.getBoundingClientRect();
      const curX = Math.max(0, Math.min(r.width, e.clientX - r.left));
      const curY = Math.max(0, Math.min(r.height, e.clientY - r.top));
      const x = Math.min(startX, curX);
      const y = Math.min(startY, curY);
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${Math.abs(curX - startX)}px`;
      box.style.height = `${Math.abs(curY - startY)}px`;
    };

    const onUp = (e: PointerEvent) => {
      if (!dragging) return;
      e.preventDefault();
      dragging = false;
      const r = overlay.getBoundingClientRect();
      const curX = Math.max(0, Math.min(r.width, e.clientX - r.left));
      const curY = Math.max(0, Math.min(r.height, e.clientY - r.top));
      const w = Math.abs(curX - startX) / Math.max(1, r.width);
      const h = Math.abs(curY - startY) / Math.max(1, r.height);
      const x = Math.min(startX, curX) / Math.max(1, r.width);
      const y = Math.min(startY, curY) / Math.max(1, r.height);
      cleanup();

      if (w > 0.08 && h > 0.08) {
        this.cropMode = 'custom';
        this.customCrop = { x, y, w, h };
        this.applyVideoFitAndEnhance();
        this.applyZoomTransform();
        this.opts.onToast('已放大区域');
      }
    };

    const onCancel = () => {
      dragging = false;
      cleanup();
    };

    overlay.addEventListener('pointerdown', onDown);
    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', onUp);
    overlay.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onEsc);
  }

  private setZoom(nextZoom: number, pivotClientX?: number, pivotClientY?: number): void {
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    const clamped = Math.max(1, Math.min(4, nextZoom));
    if (stage && pivotClientX !== undefined && pivotClientY !== undefined && clamped > 1) {
      const rect = stage.getBoundingClientRect();
      const cx = pivotClientX - (rect.left + rect.width / 2);
      const cy = pivotClientY - (rect.top + rect.height / 2);
      const ratio = clamped / Math.max(0.01, this.zoom);
      this.panX = this.panX * ratio - cx * (ratio - 1);
      this.panY = this.panY * ratio - cy * (ratio - 1);
    }
    this.zoom = clamped <= 1.01 ? 1 : clamped;
    if (this.zoom === 1) {
      this.panX = 0;
      this.panY = 0;
    }
    this.applyZoomTransform();
  }

  private resetZoomAndCrop(): void {
    const changed = this.zoom > 1.01 || this.panX !== 0 || this.panY !== 0 || this.cropMode !== 'off';
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.cropMode = 'off';
    this.customCrop = null;
    this.applyVideoFitAndEnhance();
    this.applyZoomTransform();
    if (changed) this.opts.onToast('已还原画面');
  }

  private applyZoomTransform(): void {
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    const primary = this.opts.container.querySelector<HTMLElement>('#pPrimarySlot');
    const cropBtn = this.opts.container.querySelector<HTMLButtonElement>('#pCropBtn');
    const cropLbl = this.opts.container.querySelector<HTMLElement>('#pCropBtnLabel');
    if (!primary || !stage) return;

    if (this.zoom > 1.01) {
      const rect = stage.getBoundingClientRect();
      const maxX = Math.max(0, (rect.width * (this.zoom - 1)) / 2);
      const maxY = Math.max(0, (rect.height * (this.zoom - 1)) / 2);
      this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
      this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
      primary.style.transformOrigin = 'center center';
      primary.style.transform = `translate(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px) scale(${this.zoom.toFixed(3)})`;
      stage.classList.add('cursor-grab');
    } else {
      primary.style.transform = '';
      stage.classList.remove('cursor-grab', 'cursor-grabbing');
    }

    const isZoomed = this.zoom > 1.01;
    const isCropped = this.cropMode !== 'off';
    const isActive = isZoomed || isCropped;

    if (cropLbl) {
      cropLbl.textContent = isZoomed ? `${this.zoom.toFixed(1)}× · 还原` : isCropped ? '还原画面' : '自由缩放';
    }
    if (cropBtn) {
      cropBtn.className = this.toolbarPillClass(isActive);
      cropBtn.title = isActive
        ? isAndroidPlatform() ? '点击还原画面' : '点击或按 Z / Esc 还原画面'
        : isAndroidPlatform() ? '框选任意区域放大' : '框选任意区域放大 (Z) · 按 Esc 还原';
      cropBtn.style.background = '';
    }
  }

  private flashCenterPlayIcon(): void {
    const host = this.opts.container.querySelector<HTMLElement>('#pCenterFlash');
    const inner = host?.querySelector<HTMLElement>('div');
    if (!host || !inner) return;
    inner.innerHTML = this.playing ? icons.pause(26) : icons.play(26);
    host.classList.remove('hidden');
    inner.classList.remove('ft-center-flash');
    void inner.offsetWidth;
    inner.classList.add('ft-center-flash');
    window.setTimeout(() => {
      if (!this.destroyed) host.classList.add('hidden');
    }, 420);
  }

  private applyPlaybackBrightness(): void {
    const filter = `brightness(${this.playbackBrightness.toFixed(3)})`;
    for (const video of this.getAllVideos()) video.style.filter = filter;
    for (const renderer of this.glRenderers.values()) renderer.canvas.style.filter = filter;
  }

  private setPlaybackBrightness(value: number): void {
    this.playbackBrightness = Math.max(0.35, Math.min(1.45, value));
    this.applyPlaybackBrightness();
  }

  private hidePlaybackGestureIndicator(): void {
    if (this.playbackGestureIndicatorTimer !== null) {
      window.clearTimeout(this.playbackGestureIndicatorTimer);
      this.playbackGestureIndicatorTimer = null;
    }
    this.opts.container.querySelector<HTMLElement>('#pPlaybackGestureIndicator')?.classList.add('hidden');
  }

  private showPlaybackGestureIndicator(kind: 'brightness' | 'volume'): void {
    const host = this.opts.container.querySelector<HTMLElement>('#pPlaybackGestureIndicator');
    const icon = this.opts.container.querySelector<HTMLElement>('#pPlaybackGestureIcon');
    const label = this.opts.container.querySelector<HTMLElement>('#pPlaybackGestureLabel');
    if (!host || !icon || !label) return;
    const percent = Math.round(
      kind === 'brightness'
        ? ((this.playbackBrightness - 0.35) / (1.45 - 0.35)) * 100
        : this.volume * 100
    );
    icon.innerHTML = kind === 'brightness' ? icons.sun(20) : (this.muted || this.volume <= 0 ? icons.volumeOff(20) : icons.volumeOn(20));
    label.textContent = `${kind === 'brightness' ? '亮度' : '音量'} ${Math.max(0, Math.min(100, percent))}%`;
    host.classList.remove('hidden');
    if (this.playbackGestureIndicatorTimer !== null) window.clearTimeout(this.playbackGestureIndicatorTimer);
    this.playbackGestureIndicatorTimer = window.setTimeout(() => {
      this.playbackGestureIndicatorTimer = null;
      if (!this.destroyed) host.classList.add('hidden');
    }, 650);
  }

  private bindZoomAndPan(): void {
    const stage = this.opts.container.querySelector<HTMLElement>('#pStage');
    if (!stage) return;
    const isAndroid = isAndroidPlatform();

    // Android WebView does not expose trackpad pinch events. Handle two-finger
    // pinch directly through PointerEvents and keep the gesture inside the stage.
    if (isAndroid) stage.style.touchAction = 'none';

    // Trackpad pinch-to-zoom (Ctrl+wheel) & Cmd+wheel
    stage.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.01);
        this.setZoom(this.zoom * factor, e.clientX, e.clientY);
      },
      { passive: false }
    );

    let panning = false;
    let startX = 0;
    let startY = 0;
    let origPanX = 0;
    let origPanY = 0;
    let downX = 0;
    let downY = 0;
    let clickTimer: number | null = null;
    let androidTapTimer: number | null = null;
    let androidLastTapAt = 0;
    let androidLastTapX = 0;
    let androidLastTapY = 0;
    let gestureMoved = false;
    let suppressClickUntil = 0;
    let pinchStartDistance = 0;
    let pinchStartZoom = 1;
    let verticalGestureCandidate = false;
    let verticalGestureActive = false;
    let verticalGestureKind: 'brightness' | 'volume' = 'brightness';
    let verticalGestureStartBrightness = this.playbackBrightness;
    let verticalGestureStartVolume = this.volume;
    const pointers = new Map<number, { x: number; y: number }>();

    const pointerDistance = () => {
      const values = [...pointers.values()];
      if (values.length < 2) return 0;
      return Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y);
    };

    const pointerCenter = () => {
      const values = [...pointers.values()];
      if (values.length < 2) return { x: downX, y: downY };
      return { x: (values[0].x + values[1].x) / 2, y: (values[0].y + values[1].y) / 2 };
    };

    const stopPan = () => {
      if (!panning) return;
      panning = false;
      stage.classList.remove('cursor-grabbing');
      if (this.zoom > 1.01) stage.classList.add('cursor-grab');
    };

    stage.addEventListener('pointerdown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button, #pPipShell, #pSplitHandle, #pCropOverlay, #pControlsOverlay, #pAutoNextCard')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      downX = e.clientX;
      downY = e.clientY;
      gestureMoved = false;
      verticalGestureCandidate = isAndroid && e.pointerType === 'touch';
      verticalGestureActive = false;
      verticalGestureStartBrightness = this.playbackBrightness;
      verticalGestureStartVolume = this.volume;
      if (verticalGestureCandidate) stage.setPointerCapture?.(e.pointerId);

      if (pointers.size >= 2) {
        e.preventDefault();
        verticalGestureCandidate = false;
        verticalGestureActive = false;
        stopPan();
        pinchStartDistance = Math.max(1, pointerDistance());
        pinchStartZoom = this.zoom;
        gestureMoved = true;
        stage.setPointerCapture?.(e.pointerId);
        return;
      }
      if (this.zoom <= 1.01) return;
      panning = true;
      startX = e.clientX;
      startY = e.clientY;
      origPanX = this.panX;
      origPanY = this.panY;
      stage.classList.add('cursor-grabbing');
      stage.classList.remove('cursor-grab');
      stage.setPointerCapture?.(e.pointerId);
    });

    stage.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size >= 2) {
        e.preventDefault();
        verticalGestureCandidate = false;
        verticalGestureActive = false;
        const distance = pointerDistance();
        if (pinchStartDistance > 0 && distance > 0) {
          const center = pointerCenter();
          this.setZoom(pinchStartZoom * (distance / pinchStartDistance), center.x, center.y);
          gestureMoved = true;
        }
        return;
      }
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) gestureMoved = true;
      if (verticalGestureCandidate && e.pointerType === 'touch') {
        const dx = e.clientX - downX;
        const dy = e.clientY - downY;
        if (!verticalGestureActive && Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          verticalGestureActive = true;
          gestureMoved = true;
          stopPan();
          const rect = stage.getBoundingClientRect();
          verticalGestureKind = downX < rect.left + rect.width / 2 ? 'brightness' : 'volume';
        }
        if (verticalGestureActive) {
          e.preventDefault();
          const rect = stage.getBoundingClientRect();
          const delta = -(e.clientY - downY) / Math.max(1, rect.height);
          if (verticalGestureKind === 'brightness') {
            this.setPlaybackBrightness(verticalGestureStartBrightness + delta * 1.1);
            this.showPlaybackGestureIndicator('brightness');
          } else {
            this.setVolume(verticalGestureStartVolume + delta * 1.1, false, true);
            this.showPlaybackGestureIndicator('volume');
          }
          return;
        }
        if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          verticalGestureCandidate = false;
        }
      }
      if (!panning) return;
      this.panX = origPanX + (e.clientX - startX);
      this.panY = origPanY + (e.clientY - startY);
      this.applyZoomTransform();
    });

    const finishPointer = (e: PointerEvent) => {
      const wasTracked = pointers.has(e.pointerId);
      pointers.delete(e.pointerId);
      if (e.type === 'pointercancel') {
        if (pointers.size === 0) {
          stopPan();
          pinchStartDistance = 0;
          verticalGestureCandidate = false;
          verticalGestureActive = false;
        } else if (pointers.size === 1) {
          stopPan();
        }
        return;
      }
      if (!wasTracked) return;
      if (pointers.size === 0) {
        stopPan();
        if (gestureMoved) suppressClickUntil = Date.now() + 180;
        pinchStartDistance = 0;
        verticalGestureCandidate = false;
        verticalGestureActive = false;
        if (isAndroid && !gestureMoved) {
          const now = Date.now();
          const tapDistance = Math.hypot(e.clientX - androidLastTapX, e.clientY - androidLastTapY);
          const isSecondTap = androidLastTapAt > 0 && now - androidLastTapAt <= 320 && tapDistance <= 42;
          if (isSecondTap) {
            if (androidTapTimer !== null) window.clearTimeout(androidTapTimer);
            androidTapTimer = null;
            androidLastTapAt = 0;
            this.togglePlay();
            this.flashCenterPlayIcon();
          } else {
            androidLastTapAt = now;
            androidLastTapX = e.clientX;
            androidLastTapY = e.clientY;
            if (androidTapTimer !== null) window.clearTimeout(androidTapTimer);
            androidTapTimer = window.setTimeout(() => {
              androidTapTimer = null;
              androidLastTapAt = 0;
            }, 320);
          }
        }
      } else if (pointers.size === 1) {
        stopPan();
      }
    };
    stage.addEventListener('pointerup', finishPointer);
    stage.addEventListener('pointercancel', finishPointer);
    stage.addEventListener('lostpointercapture', (e) => {
      pointers.delete((e as PointerEvent).pointerId);
      if (pointers.size === 0) stopPan();
    });

    stage.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button, #pPipShell, #pSplitHandle, #pCropOverlay, #pControlsOverlay, #pAutoNextCard')) return;
      // A single finger tap on Android is too easy to trigger accidentally
      // while scrolling or changing the viewing angle. Android playback is
      // controlled by the double-tap handler below.
      if (isAndroid) return;
      if (Date.now() < suppressClickUntil) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) >= 5) return;
      if (this.zoom > 1.01 || this.cropMode !== 'off') {
        if (clickTimer !== null) window.clearTimeout(clickTimer);
        clickTimer = window.setTimeout(() => {
          clickTimer = null;
          this.togglePlay();
          this.flashCenterPlayIcon();
        }, 140);
      } else {
        this.togglePlay();
        this.flashCenterPlayIcon();
      }
    });

    // Desktop keeps double-click for resetting zoom and crop. Android handles
    // the gesture from pointerup so WebViews without a touch dblclick event
    // still pause only after a deliberate double tap.
    stage.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button, #pPipShell, #pSplitHandle, #pCropOverlay, #pControlsOverlay, #pAutoNextCard')) return;
      if (clickTimer !== null) {
        window.clearTimeout(clickTimer);
        clickTimer = null;
      }
      if (isAndroid) return;
      if (this.zoom > 1.01 || this.cropMode !== 'off') this.resetZoomAndCrop();
    });
  }

  private openBatchOfflineModal(lectures: LectureItem[]): void {
    let selectedView: OfflineViewMode = 'ppt';
    let selectedQuality: OfflineQuality = 'original';
    const alreadyCachedCount = lectures.filter((l) => this.cachedCourIds.has(l.courId)).length;

    const renderViewBtn = (mode: OfflineViewMode, title: string, desc: string) => `
      <button type="button" data-boff-view="${mode}" class="w-full text-left p-3 rounded-xl border transition-colors ${
        selectedView === mode
          ? 'border-primary bg-secondary-container'
          : 'border-hairline bg-surface-high hover:border-outline-variant'
      }">
        <div class="text-[13px] font-medium text-fg">${title}</div>
        <div class="text-[12px] text-fg-muted mt-0.5">${desc}</div>
      </button>
    `;

    const renderQualBtn = (q: OfflineQuality, title: string, desc: string) => `
      <button type="button" data-boff-qual="${q}" class="p-2.5 rounded-xl border text-left transition-colors ${
        selectedQuality === q
          ? 'border-primary bg-secondary-container'
          : 'border-hairline bg-surface-high hover:border-outline-variant'
      }">
        <div class="text-[13px] font-medium text-fg">${title}</div>
        <div class="text-[12px] text-fg-muted mt-0.5">${desc}</div>
      </button>
    `;

    const draw = () => {
      this.openModal(
        `离线缓存（已选 ${lectures.length} 节）`,
        `<div class="space-y-4">
          ${
            alreadyCachedCount > 0
              ? `<div class="px-3 py-2 rounded-xl bg-surface-high text-[12px] text-fg-muted">其中 ${alreadyCachedCount} 节已缓存，将自动跳过。</div>`
              : ''
          }
          <div class="space-y-2">
            <div class="text-[12px] font-medium text-fg-muted">画面偏好（单机位课次自动按原画面下载）</div>
            <div class="space-y-2">
              ${renderViewBtn('ppt', '仅 PPT（推荐 · 自动合成老师人声）', '只存清晰 PPT 画面并保留讲课声音，最省硬盘')}
              ${renderViewBtn('teacher', '仅教师 / 黑板', '适合以板书推演为主的课程')}
              ${renderViewBtn('dual', '双屏（PPT + 教师/黑板）', '同时保存两路视频，占用空间约翻倍')}
            </div>
          </div>

          <div class="space-y-2">
            <div class="text-[12px] font-medium text-fg-muted">清晰度</div>
            <div class="grid grid-cols-2 gap-2">
              ${renderQualBtn('original', '原画（推荐）', '无损直存，下载最快')}
              ${renderQualBtn('720p', '720P 均衡', '最终文件更小，但需要本地转码')}
              ${renderQualBtn('540p', '540P 省空间', '最终文件更小，但需要本地转码')}
              ${renderQualBtn('480p', '480P 极小', '最终文件更小，但需要本地转码')}
            </div>
          </div>

          ${selectedQuality === 'original' ? '' : `
            <div class="px-3 py-2.5 rounded-xl border border-warning/30 bg-warning/10 text-[12px] leading-5 text-fg-muted">
              低画质由本机生成。服务端没有对应的低画质视频，系统会先下载原视频，再在本地压缩转码。下载进度会先显示原视频大小，完成后才得到较小的 480P、540P 或 720P 文件。过程中需要额外的临时磁盘空间和等待时间。
            </div>
          `}

          <div class="text-[12px] text-fg-subtle">系统会自动排队并发 3 路下载，避免占满网速与 CPU。</div>

          <div class="pt-1 flex items-center justify-end gap-2">
            <button id="boffCancelBtn" type="button" class="px-4 py-2 rounded-full text-[12px] font-medium text-fg-muted hover:bg-surface-high">取消</button>
            <button id="boffStartBtn" type="button" class="px-5 py-2 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">加入下载队列</button>
          </div>
        </div>`,
        'offline'
      );

      const body = this.opts.container.querySelector('#pModalBody');
      body?.querySelectorAll<HTMLButtonElement>('[data-boff-view]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedView = b.dataset.boffView as OfflineViewMode;
          draw();
        });
      });
      body?.querySelectorAll<HTMLButtonElement>('[data-boff-qual]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedQuality = b.dataset.boffQual as OfflineQuality;
          draw();
        });
      });
      body?.querySelector('#boffCancelBtn')?.addEventListener('click', () => {
        this.openModalKind = null;
        this.opts.container.querySelector('#pModal')?.classList.add('hidden');
      });
      body?.querySelector('#boffStartBtn')?.addEventListener('click', () => {
        this.openModalKind = null;
        this.opts.container.querySelector('#pModal')?.classList.add('hidden');
        this.lectureBatchMode = false;
        this.selectedLectureIds.clear();
        this.renderSidePanelContent();
        void this.opts.onBatchOfflineDownload(lectures, { viewMode: selectedView, quality: selectedQuality });
      });
    };

    draw();
  }

  private openBatchSubtitleModal(lectures: LectureItem[]): void {
    let selectedFmt: 'srt' | 'txt-time' | 'txt' = 'srt';
    const noAiCount = lectures.filter((l) => !l.hasAi).length;

    const renderFmtBtn = (fmt: 'srt' | 'txt-time' | 'txt', title: string, desc: string) => `
      <button type="button" data-bsub-fmt="${fmt}" class="w-full text-left p-3 rounded-xl border transition-colors ${
        selectedFmt === fmt
          ? 'border-primary bg-secondary-container'
          : 'border-hairline bg-surface-high hover:border-outline-variant'
      }">
        <div class="text-[13px] font-medium text-fg">${title}</div>
        <div class="text-[12px] text-fg-muted mt-0.5">${desc}</div>
      </button>
    `;

    const draw = () => {
      this.openModal(
        `导出字幕（已选 ${lectures.length} 节）`,
        `<div class="space-y-4">
          <div class="text-[12px] text-fg-muted">将统一保存到一个新建文件夹中${noAiCount > 0 ? `（其中 ${noAiCount} 节未标注 AI 字幕，无字幕将自动跳过）` : ''}。</div>
          <div class="space-y-2">
            ${renderFmtBtn('srt', '.srt 字幕文件（推荐）', '兼容本地播放器挂载字幕，精确到毫秒')}
            ${renderFmtBtn('txt-time', '.txt 文稿（带时间戳）', '适合丢给 AI 总结或复习检索')}
            ${renderFmtBtn('txt', '.txt 文稿（纯文本）', '干净连续正文，方便阅读与复制')}
          </div>
          <div class="pt-1 flex items-center justify-end gap-2">
            <button id="bsubCancelBtn" type="button" class="px-4 py-2 rounded-full text-[12px] font-medium text-fg-muted hover:bg-surface-high">取消</button>
            <button id="bsubStartBtn" type="button" class="px-5 py-2 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">选择文件夹并导出</button>
          </div>
        </div>`,
        'offline'
      );

      const body = this.opts.container.querySelector('#pModalBody');
      body?.querySelectorAll<HTMLButtonElement>('[data-bsub-fmt]').forEach((b) => {
        b.addEventListener('click', () => {
          selectedFmt = b.dataset.bsubFmt as 'srt' | 'txt-time' | 'txt';
          draw();
        });
      });
      body?.querySelector('#bsubCancelBtn')?.addEventListener('click', () => {
        this.openModalKind = null;
        this.opts.container.querySelector('#pModal')?.classList.add('hidden');
      });
      body?.querySelector('#bsubStartBtn')?.addEventListener('click', () => {
        this.openModalKind = null;
        this.opts.container.querySelector('#pModal')?.classList.add('hidden');
        this.lectureBatchMode = false;
        this.selectedLectureIds.clear();
        this.renderSidePanelContent();
        void this.opts.onBatchExportSubtitles(lectures, selectedFmt);
      });
    };

    draw();
  }

  private saveProgressNow(completed = false, overrideCourId?: string): void {
    // Metadata and a requested seek (even one near the end) do not prove playback started.
    if (!this.opts.isDemo && !this.playbackStarted) return;
    const courId = overrideCourId ?? this.transition.loadedCourId;
    if (!overrideCourId && !this.transition.canSaveProgress()) return;
    if (!courId || this.duration <= 0) return;
    if (this.currentTime <= 2 && !completed) return;
    this.opts.onSaveProgress({
      courId,
      teclId: this.opts.course.teclId,
      courseName: this.opts.detail.subjName || this.opts.course.subjName,
      lectureTitle: this.opts.detail.title,
      teacherName: this.opts.detail.teacherName || this.opts.course.teacNames,
      positionSec: Math.round(this.currentTime),
      durationSec: Math.round(this.duration),
      completed: completed || (this.duration > 0 && this.currentTime / this.duration > 0.94),
      updatedAt: Date.now(),
    });
  }
}
