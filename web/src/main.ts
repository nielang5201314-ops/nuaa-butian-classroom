/// <reference types="vite/client" />
import './styles/tokens.css';
import type {
  AppPrefs,
  AppUpdateState,
  CourseItem,
  FavoriteLectureEntry,
  LectureItem,
  LectureNote,
  LegacyDataSummary,
  NativeAccountState,
  NavSection,
  OfflineRecord,
  OfflineViewMode,
  TermInfo,
  UserInfo,
  VodDetail,
  WatchProgressEntry,
} from './types/api.ts';
import {
  AuthRequiredError,
  claimLegacyData,
  clearSearchIndex,
  clearSessionCache,
  createNote,
  DEFAULT_PREFS,
  deleteNote,
  dismissLegacyData,
  downloadPdfFile,
  exportDiagnosticLogs,
  exportMarkdownFile,
  exportNotesPdfFile,
  exportTextBatchFiles,
  exportTextFile,
  fetchAiSummaryResult,
  fetchTranscriptDataResult,
  getAiSummary,
  getAllTermsCourseListDetailed,
  getCourseList,
  getCourseware,
  getCurrentUser,
  getHeatmap,
  getLastPlayCourId,
  getLectures,
  getNativeAccountState,
  getOfflineCacheDir,
  getOfflineRecords,
  getRecentWatchRecords,
  getTerms,
  getTranscriptData,
  getVodDetail,
  loadAllNotes,
  loadNotes,
  loadPrefs,
  loadSharedPrefs,
  loadSearchIndex,
  LocalStorageError,
  NetworkUnavailableError,
  openOfflineFolder,
  pauseOfflineDownload,
  pickOfflineCacheDir,
  removeOfflineRecord,
  resetOfflineCacheDir,
  resumeOfflineDownload,
  retryOfflineDownload,
  saveCourseSearchIndex,
  savePrefs,
  saveSharedPrefs,
  sendKeepAlive,
  setNativeAccount,
  startOfflineDownload,
  updateNote,
  warmMediaHost,
  type OfflineCacheDirInfo,
  type OfflineResumeUrls,
} from './services/api.ts';
import { installGlobalErrorCapture, logDiag } from './services/diagnostics.ts';
import { buildMarkdownExport, escapeHtml, formatTranscriptAsSrt, formatTranscriptForCopy, safeFilename } from './utils/format.ts';
import {
  buildLocalVodDetailFromOffline,
  buildOfflineLecturesForCourse,
  LatestRequestGuard,
} from './utils/playback.ts';
import {
  computeIndexStats,
  isLectureIndexComplete,
  upsertLectureInIndex,
  type CourseKnowledgeIndex,
  type KnowledgeIndexingState,
  type KnowledgeMatchHit,
  type LectureIndexStatus,
} from './services/knowledgeSearch.ts';
import { icons } from './components/icons.ts';
import { MAX_WATCH_HISTORY, pruneWatchHistory } from './utils/sync.ts';
import {
  DEMO_COURSES,
  DEMO_COURSEWARE,
  DEMO_HEATMAP,
  DEMO_NOTES,
  DEMO_OFFLINE,
  DEMO_SUMMARY,
  DEMO_TERMS,
  DEMO_TRANSCRIPT,
  DEMO_USER,
  getDemoLectures,
  getDemoVodDetail,
} from './services/demoData.ts';
import { installWinTitlebarHandlers, isAndroidPlatform, isNativeHost, isWindowsPlatform, postNative, renderWinControlsHtml, themeController, themeModeLabel } from './services/theme.ts';
import { renderLoginGate } from './components/LoginGate.ts';
import { renderRail } from './components/Rail.ts';
import { renderHomeView, updateHomeMain } from './components/HomeView.ts';
import { renderSettingsView, updateSettingsIndexingUI, updateSettingsUpdateUI, type SettingsViewProps } from './components/SettingsView.ts';
import { openOnboardingModal } from './components/OnboardingModal.ts';
import { PlayerController, renderPlayerLoadingShell } from './components/PlayerView.ts';
import { APP_VERSION } from './version.ts';

type Screen = 'loading' | 'login' | 'home' | 'player';

// Demo data is available for local development and tests only. Production
// builds never expose the demo route or the demo entry point.
const DEMO_ENABLED = import.meta.env.DEV || import.meta.env.MODE === 'test';

export class FeitianApp {
  private root: HTMLElement;
  private screen: Screen = 'loading';
  private prefs: AppPrefs = { ...DEFAULT_PREFS };
  private isDemo = false;
  private isOfflineMode = false;
  private networkOfflineOnBoot = false;
  private accountState: NativeAccountState | null = null;
  private legacyData: LegacyDataSummary | null = null;
  private sessionSeq = 0;
  private notesRequest = 0;
  private importing = false;
  private termLoadGuard = new LatestRequestGuard();
  private user: UserInfo | null = null;
  private terms: TermInfo[] = [];
  private selectedTermId = '';
  private courses: CourseItem[] = [];
  private knownCourses = new Map<string, CourseItem>();
  private termCoursesCache = new Map<string, { courses: CourseItem[]; fetchedAt: number }>();
  private allTermsCatalogLoaded = false;
  private allTermsCatalogLoading = false;
  private serverHistory: WatchProgressEntry[] = [];
  private offlineRecords: OfflineRecord[] = [];
  private offlineResumeInFlight = new Set<string>();
  private offlineCacheDir: OfflineCacheDirInfo | null = null;
  private offlineCacheDirLoaded = false;
  private offlineCacheDirLoading = false;
  private updateState: AppUpdateState = { status: 'idle', currentVersion: APP_VERSION };
  private nav: NavSection = 'courses';
  private favGroupMode: 'course' | 'time' = 'course';
  private favCourseFilter = 'ALL';
  private allNotes: LectureNote[] = [];
  private notesGroupMode: 'course' | 'time' = 'course';
  private notesCourseFilter = 'ALL';
  private searchQuery = '';
  private knowledgeIndex: Record<string, CourseKnowledgeIndex> = {};
  private indexingState: KnowledgeIndexingState = { running: false, done: 0, total: 0 };
  private indexSeq = 0;
  private indexWrites = new Map<string, Promise<void>>();
  private indexRevision = 0;
  private isFullscreen = false;
  private onboardingShownThisSession = false;
  private homeLoading = false;
  private player: PlayerController | null = null;
  private activeCourId = '';
  private openSeq = 0;
  private durationHydrateSeq = 0;
  private homeLayer: HTMLElement;
  private playerLayer: HTMLElement;
  private miniEl: HTMLElement;
  private miniVisible = false;
  private miniControlsTimer: number | null = null;
  private stopMiniCanvasMirrorFn: ((immediate?: boolean) => void) | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: number | null = null;
  private toastActionCb: (() => void) | null = null;
  private offlinePollTimer: number | null = null;
  private keepAliveTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.root.className = 'relative w-full h-full overflow-hidden bg-bg';

    this.homeLayer = document.createElement('div');
    this.homeLayer.className = 'ft-layer ft-layer-active bg-bg';
    this.playerLayer = document.createElement('div');
    this.playerLayer.className = 'ft-layer ft-layer-player-hidden bg-bg';
    this.playerLayer.setAttribute('aria-hidden', 'true');
    this.root.appendChild(this.homeLayer);
    this.root.appendChild(this.playerLayer);

    this.miniEl = this.createMiniPlayerHost();
    this.root.appendChild(this.miniEl);

    this.setupToast();
    installWinTitlebarHandlers();
    installGlobalErrorCapture();

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      let resizeTimer: number | null = null;
      window.addEventListener(
        'resize',
        () => {
          document.documentElement?.classList?.add('ft-resizing');
          if (resizeTimer !== null) window.clearTimeout(resizeTimer);
          resizeTimer = window.setTimeout(() => {
            resizeTimer = null;
            document.documentElement?.classList?.remove('ft-resizing');
          }, 140);
        },
        { passive: true }
      );
    }

    // Sync theme changes across UI & active player
    themeController.onChange((_mode, resolved) => {
      if (this.player) {
        this.player.updateTheme(resolved);
      }
      if (this.screen === 'home' || this.screen === 'login' || this.screen === 'loading') {
        this.render();
      }
    });

    // Expose native bridge callbacks
    window.__feitianAuthUpdated = () => {
      this.isDemo = false;
      void this.bootstrapSession();
    };
    window.__feitianHandleBack = () => this.handleAndroidBack();
    window.__feitianNativeEvent = (ev) => {
      if (ev.type === 'cycleTheme') {
        this.cycleTheme();
      } else if (ev.type === 'setTheme' && ev.payload && typeof ev.payload === 'string') {
        this.setTheme(ev.payload as AppPrefs['theme']);
      } else if (ev.type === 'reload') {
        void this.bootstrapSession();
      } else if (ev.type === 'openSettings') {
        this.openSettingsView();
      } else if (ev.type === 'updateState' && ev.payload && typeof ev.payload === 'object') {
        const next = ev.payload as AppUpdateState;
        if (next.status) {
          this.updateState = {
            status: next.status,
            currentVersion: next.currentVersion || APP_VERSION,
            latestVersion: next.latestVersion,
            releaseNotes: next.releaseNotes,
            message: next.message,
          };
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (this.screen === 'home' && this.nav === 'settings' && homeSlot) {
            const ok = updateSettingsUpdateUI(homeSlot, this.updateState, () => this.triggerDownloadUpdate());
            if (!ok) renderSettingsView(homeSlot, this.buildSettingsProps());
          } else if (this.updateState.status === 'available' && this.updateState.latestVersion) {
            this.toast(`发现新版本 ${this.updateState.latestVersion}`, 'ok', {
              label: '前往更新',
              onClick: () => this.openSettingsView(),
            });
          }
        }
      } else if (ev.type === 'floatingPipClosed' && ev.payload && typeof ev.payload === 'object') {
        const p = ev.payload as { timeSec?: number; playing?: boolean; expand?: boolean };
        const closedTime = Number(p.timeSec ?? 0);
        const wasPlaying = Boolean(p.playing);
        const shouldExpand = Boolean(p.expand);
        if (this.screen === 'player') {
          this.player?.syncFromFloatingPip(closedTime, shouldExpand && wasPlaying);
          if (shouldExpand) {
            this.player?.resumeFromBackground?.();
          }
        } else {
          this.player?.syncFromFloatingPip(closedTime, shouldExpand && wasPlaying);
          if (shouldExpand) {
            this.expandFromMiniPlayer();
          } else {
            this.player?.pauseForBackground();
          }
        }
      } else if (ev.type === 'fullscreenChange') {
        this.isFullscreen = Boolean(ev.payload);
        document.documentElement.classList.toggle('ft-fullscreen', this.isFullscreen);
        this.player?.setFullscreenState(this.isFullscreen);
      } else if (ev.type === 'windowStateChange') {
        const payload = ev.payload as { maximized?: boolean; fullscreen?: boolean } | undefined;
        const maximized = Boolean(payload?.maximized);
        document.documentElement.classList.toggle('ft-win-maximized', maximized);
        if (typeof payload?.fullscreen === 'boolean') {
          this.isFullscreen = payload.fullscreen;
          document.documentElement.classList.toggle('ft-fullscreen', this.isFullscreen);
          this.player?.setFullscreenState(this.isFullscreen);
        }
      }
    };

    window.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        this.openSettingsView();
      }
    });

    // Development-only URL shortcut (?demo=1 for fast visual testing)
    const params = new URLSearchParams(window.location.search);
    if (DEMO_ENABLED && params.get('demo') === '1') {
      void this.initWithDemo(params.get('view') === 'player', params.get('theme') as AppPrefs['theme'] | null);
    } else {
      void this.bootstrapSession();
    }
  }

  private setupToast(): void {
    const el = document.createElement('div');
    el.className =
      'ft-toast pointer-events-none fixed top-14 left-1/2 -translate-x-1/2 z-[100] opacity-0 -translate-y-2 scale-95';
    el.innerHTML = `<div class="pointer-events-auto px-5 py-2.5 rounded-2xl text-[13px] font-medium shadow-2xl border border-hairline bg-surface-high text-fg flex items-center gap-3 backdrop-blur-md">
      <span id="ftToastDot" class="w-2.5 h-2.5 rounded-full bg-primary shrink-0"></span>
      <span id="ftToastText" class="max-w-[65vw] break-words"></span>
      <button id="ftToastAction" type="button" class="hidden px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-secondary-container text-primary hover:opacity-90 whitespace-nowrap"></button>
    </div>`;
    el.querySelector('#ftToastAction')?.addEventListener('click', () => {
      const fn = this.toastActionCb;
      this.toastActionCb = null;
      this.hideToast();
      fn?.();
    });
    document.body.appendChild(el);
    this.toastEl = el;
  }

  private hideToast(): void {
    this.toastEl?.classList.remove('opacity-100', 'translate-y-0', 'scale-100');
    this.toastEl?.classList.add('opacity-0', '-translate-y-2', 'scale-95');
  }

  private toast(
    msg: string,
    tone: 'ok' | 'warn' | 'error' = 'ok',
    action?: { label: string; onClick: () => void }
  ): void {
    if (!this.toastEl) return;
    const dot = this.toastEl.querySelector<HTMLElement>('#ftToastDot');
    const txt = this.toastEl.querySelector<HTMLElement>('#ftToastText');
    const actBtn = this.toastEl.querySelector<HTMLButtonElement>('#ftToastAction');
    if (dot) {
      dot.style.background =
        tone === 'error' ? 'var(--danger)' : tone === 'warn' ? 'var(--warning)' : 'var(--success)';
    }
    if (txt) txt.textContent = msg;
    if (actBtn) {
      if (action) {
        const session = this.sessionSeq;
        this.toastActionCb = () => {
          if (session === this.sessionSeq) action.onClick();
        };
        actBtn.textContent = action.label;
        actBtn.classList.remove('hidden');
      } else {
        this.toastActionCb = null;
        actBtn.classList.add('hidden');
      }
    }
    this.toastEl.classList.remove('opacity-0', '-translate-y-2', 'scale-95');
    this.toastEl.classList.add('opacity-100', 'translate-y-0', 'scale-100');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.hideToast(), action ? 4200 : 3000);
  }

  private showHomeLayer(): void {
    this.homeLayer.classList.remove('ft-layer-hidden');
    this.homeLayer.classList.add('ft-layer-active');
    this.homeLayer.setAttribute('aria-hidden', 'false');
    this.playerLayer.classList.remove('ft-layer-active');
    this.playerLayer.classList.add('ft-layer-player-hidden');
    this.playerLayer.setAttribute('aria-hidden', 'true');
  }

  private showPlayerLayer(): void {
    this.playerLayer.classList.remove('ft-layer-player-hidden');
    this.playerLayer.classList.add('ft-layer-active');
    this.playerLayer.setAttribute('aria-hidden', 'false');
    this.homeLayer.classList.remove('ft-layer-active');
    this.homeLayer.classList.add('ft-layer-hidden');
    this.homeLayer.setAttribute('aria-hidden', 'true');
  }

  private withAllTerm(list: TermInfo[]): TermInfo[] {
    const rest = list.filter((t) => t.id !== 'ALL');
    return [{ id: 'ALL', acyeCode: '', acteTerm: 0, currentTerm: false, label: '全部学期' }, ...rest];
  }

  private resetAccountState(preserveSharedPrefs = true): void {
    // Flush pending edits while the outgoing player's binding is still valid.
    this.destroyPlayer();
    this.sessionSeq += 1;
    this.toastActionCb = null;
    this.hideToast();
    this.importing = false;
    this.nav = 'courses';
    this.accountState = null;
    this.isDemo = false;
    this.openSeq += 1;
    this.indexSeq += 1;
    this.indexRevision += 1;
    this.indexWrites.clear();
    this.durationHydrateSeq += 1;
    this.termLoadGuard.invalidate();
    if (this.offlinePollTimer !== null) {
      window.clearInterval(this.offlinePollTimer);
      this.offlinePollTimer = null;
    }
    clearSessionCache();

    this.user = null;
    this.isOfflineMode = false;
    this.terms = [];
    this.selectedTermId = '';
    this.courses = [];
    this.offlineCacheDir = null;
    this.offlineCacheDirLoaded = false;
    this.offlineCacheDirLoading = false;
    this.knownCourses.clear();
    this.termCoursesCache.clear();
    this.offlineResumeInFlight.clear();
    this.allTermsCatalogLoaded = false;
    this.allTermsCatalogLoading = false;
    this.serverHistory = [];
    this.offlineRecords = [];
    this.allNotes = [];
    this.knowledgeIndex = {};
    this.indexingState = { running: false, done: 0, total: 0 };
    this.searchQuery = '';
    this.favCourseFilter = 'ALL';
    this.notesCourseFilter = 'ALL';
    this.homeLoading = false;
    this.legacyData = null;

    if (preserveSharedPrefs) {
      this.prefs = {
        ...DEFAULT_PREFS,
        theme: this.prefs.theme,
        defaultSpeed: this.prefs.defaultSpeed,
        subtitleEnabled: this.prefs.subtitleEnabled,
        sidebarOpen: this.prefs.sidebarOpen,
        layoutMode: this.prefs.layoutMode,
        videoFit: this.prefs.videoFit,
        enhanceLevel: this.prefs.enhanceLevel,
        audioEnhance: this.prefs.audioEnhance,
        onboardingCompleted: this.prefs.onboardingCompleted,
        favorites: [],
        favoriteLectures: [],
        courseRemarks: {},
        watchProgress: {},
      };
    } else {
      this.prefs = { ...DEFAULT_PREFS };
    }
  }

  private persistPrefs(): void {
    if (this.isDemo) {
      // Demo mode ONLY persists shared UI appearance/playback defaults, NEVER learning data!
      void saveSharedPrefs(this.prefs);
      return;
    }
    if (!this.user) return;
    const session = this.sessionSeq;
    void savePrefs(this.prefs).then(ok => {
      if (!ok && this.sessionSeq === session) this.toast('学习记录保存失败，请重试', 'error');
    });
  }

  private showLoginError(
    err: unknown,
    retry?: () => void,
    opts?: { unbindNative?: boolean; silent?: boolean }
  ): void {
    const hadBound = Boolean(this.user || this.accountState?.activeUserId);
    this.resetAccountState();
    this.networkOfflineOnBoot = err instanceof NetworkUnavailableError;
    this.screen = 'login';
    this.render();
    if (opts?.unbindNative === true || (opts?.unbindNative !== false && hadBound)) {
      void setNativeAccount({ userId: null, persistLastActive: false, clearLastActive: false }).catch(() => {});
    }
    if (!opts?.silent) {
      this.toast(err instanceof Error ? err.message : '无法连接本地服务，请重试', 'error',
        retry ? { label: '重试', onClick: retry } : undefined);
    }
  }

  private async performLogout(): Promise<void> {
    this.resetAccountState();
    const session = this.sessionSeq;
    this.networkOfflineOnBoot = false;
    this.screen = 'loading';
    this.render();
    postNative({ type: 'logout' });
    try {
      await setNativeAccount({ userId: null, persistLastActive: false, clearLastActive: true });
      if (session !== this.sessionSeq) return;
      this.screen = 'login';
      this.render();
    } catch {
      if (session !== this.sessionSeq) return;
      this.showLoginError(new Error('退出未完成，无法清除本地账号记录'), () => void this.performLogout(), { unbindNative: false });
    }
  }

  private async initWithDemo(openPlayer: boolean, themeOverride: AppPrefs['theme'] | null): Promise<void> {
    const session = this.sessionSeq;
    const prefs = await loadSharedPrefs().catch(() => ({ ...DEFAULT_PREFS }));
    if (session !== this.sessionSeq) return;
    this.prefs = prefs;
    if (themeOverride === 'dark' || themeOverride === 'light' || themeOverride === 'system') {
      this.prefs.theme = themeOverride;
    }
    themeController.setMode(this.prefs.theme, true);
    await this.enterDemoMode(openPlayer);
  }

  private async bootstrapSession(): Promise<void> {
    const hadUser = Boolean(this.user);
    this.resetAccountState(true);
    const session = this.sessionSeq;
    this.isDemo = false;
    this.networkOfflineOnBoot = false;
    this.screen = 'loading';
    this.render();

    const userPromise = getCurrentUser().then(
      (user) => ({ ok: true as const, user }),
      (err: unknown) => ({ ok: false as const, err })
    );
    const [shared, previous] = await Promise.all([
      loadSharedPrefs().catch(() => ({ ...DEFAULT_PREFS })),
      getNativeAccountState(),
    ]);
    if (session !== this.sessionSeq) return;
    this.prefs = shared;
    themeController.setMode(shared.theme, true);
    this.accountState = previous;
    let boundOk = false;
    try {
      const userResult = await userPromise;
      if (session !== this.sessionSeq) return;
      if (!userResult.ok) throw userResult.err;
      const user = userResult.user;
      const bound = await setNativeAccount({
        userId: user.id,
        userName: user.userName,
        orgaName: user.orgaName,
        persistLastActive: true,
        clearLastActive: false,
      });
      if (session !== this.sessionSeq) return;
      boundOk = true;
      this.accountState = bound;
      const [prefs, apiTerms, offline, searchIdx] = await Promise.all([
        loadPrefs(),
        getTerms(),
        getOfflineRecords().catch((err) => {
          if (session === this.sessionSeq && !(err instanceof LocalStorageError && err.errorCode === 'account_mismatch')) {
            this.toast(`离线记录加载失败：${err instanceof Error ? err.message : '请稍后重试'}`, 'warn');
          }
          return [] as OfflineRecord[];
        }),
        loadSearchIndex(),
        warmMediaHost(),
      ]);
      if (session !== this.sessionSeq) return;
      this.user = user;
      this.legacyData = bound.legacyData ?? null;
      this.prefs = prefs;
      const rawCount = Object.keys(this.prefs.watchProgress || {}).length;
      this.prefs.watchProgress = pruneWatchHistory(this.prefs.watchProgress, MAX_WATCH_HISTORY);
      if (Object.keys(this.prefs.watchProgress).length !== rawCount) {
        this.persistPrefs();
      }
      themeController.setMode(this.prefs.theme, true);

      this.terms = this.withAllTerm(apiTerms);
      const current = apiTerms.find((t) => t.currentTerm) ?? apiTerms[0];
      this.selectedTermId = current?.id ?? 'ALL';
      this.offlineRecords = offline;
      this.knowledgeIndex = searchIdx;
      void this.refreshAllNotes();
      void getRecentWatchRecords().then((srvHist) => {
        if (session !== this.sessionSeq || this.isDemo || this.isOfflineMode) return;
        this.serverHistory = srvHist;
        if (this.screen === 'home' && (this.nav === 'courses' || this.nav === 'history')) {
          this.refreshHomeContentOnly(false);
        }
      });
      this.screen = 'home';
      this.render();
      if (this.selectedTermId) {
        await this.loadCoursesForTerm(this.selectedTermId);
      }
      if (session !== this.sessionSeq) return;
      this.prefetchRemainingTerms(session);
      this.startOfflinePolling();
      this.maybeShowFirstRunOnboarding();
    } catch (err) {
      if (session !== this.sessionSeq) return;
      if (err instanceof NetworkUnavailableError) {
        this.networkOfflineOnBoot = true;
        if (this.accountState?.lastActiveAccount?.id) {
          await this.enterOfflineModeForLastAccount();
          return;
        }
      }
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err, undefined, {
          silent: !hadUser,
          unbindNative: Boolean(this.accountState?.activeUserId),
        });
      } else {
        this.showLoginError(err, () => void this.bootstrapSession(), {
          unbindNative: boundOk || (Boolean(this.accountState?.activeUserId) && !(err instanceof LocalStorageError)),
        });
      }
    }
  }

  private async enterOfflineModeForLastAccount(): Promise<void> {
    const last = this.accountState?.lastActiveAccount;
    if (!last?.id || !this.networkOfflineOnBoot) return;
    this.resetAccountState();
    const session = this.sessionSeq;
    let boundOk = false;
    try {
      const bound = await setNativeAccount({
        userId: last.id, userName: last.userName, orgaName: last.orgaName,
        persistLastActive: false, clearLastActive: false,
      });
      if (session !== this.sessionSeq) return;
      boundOk = true;
      const [prefs, offline, index] = await Promise.all([loadPrefs(), getOfflineRecords(), loadSearchIndex()]);
      if (session !== this.sessionSeq) return;
      if (!offline.some(r => r.status === 'done' && r.localUrl)) {
        throw new NetworkUnavailableError('校园网不可用，当前账号没有可播放的缓存');
      }
      this.accountState = bound;
      this.isOfflineMode = true;
      this.user = { id: last.id, userName: last.userName || '离线用户', orgaName: last.orgaName || '本地离线模式' };
      this.prefs = prefs;
      this.offlineRecords = offline;
      this.knowledgeIndex = index;
      this.nav = 'offline';
      void this.refreshAllNotes();
      this.screen = 'home';
      this.render();
      this.startOfflinePolling();
      this.toast('当前无法连接校园网，已进入离线缓存模式', 'warn');
    } catch (err) {
      if (session === this.sessionSeq) {
        this.showLoginError(err, () => void this.bootstrapSession(), { unbindNative: boundOk });
      }
    }
  }

  private async enterDemoMode(openPlayer = false): Promise<void> {
    if (!DEMO_ENABLED) {
      this.toast('正式版本不提供演示模式', 'warn');
      return;
    }
    this.resetAccountState();
    const session = this.sessionSeq;
    this.screen = 'loading';
    this.render();
    try {
      await setNativeAccount({ userId: null, persistLastActive: false, clearLastActive: false });
    } catch (err) {
      if (session === this.sessionSeq) {
        this.showLoginError(err, () => void this.enterDemoMode(openPlayer), { unbindNative: false });
      }
      return;
    }
    if (session !== this.sessionSeq) return;

    this.isDemo = true;
    this.isOfflineMode = false;
    this.user = DEMO_USER;
    this.terms = this.withAllTerm(DEMO_TERMS);
    this.selectedTermId = DEMO_TERMS[0].id;
    this.offlineRecords = DEMO_OFFLINE.map((r) => ({ ...r }));
    this.prefs.favorites = ['demo-dlcp', 'demo-aero'];
    this.prefs.favoriteLectures = [];
    this.prefs.courseRemarks = {};
    this.prefs.watchProgress = {};
    this.courses = DEMO_COURSES.filter((c) => c.acteId === this.selectedTermId).map((c) => ({ ...c }));
    this.rememberCourses(DEMO_COURSES);
    this.allTermsCatalogLoaded = true;
    this.allNotes = DEMO_NOTES.map((n) => ({
      ...n,
      courseName: this.courses[0]?.subjName || '演示课程',
      teclId: this.courses[0]?.teclId,
      teacherName: this.courses[0]?.teacNames,
    }));
    this.knowledgeIndex = {};
    this.seedDemoKnowledgeIndex();
    this.screen = 'home';
    this.render();
    if (openPlayer && this.courses[0]) {
      void this.openCourse(this.courses[0]);
    }
  }

  private applyProgressToCourses(courses: CourseItem[]): CourseItem[] {
    const progressEntries = Object.values(this.prefs.watchProgress || {});
    return courses.map((course) => {
      const entries = progressEntries
        .filter((p) => p.teclId === course.teclId)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      if (!entries.length) {
        return { ...course };
      }
      const latest = entries[0];
      const watchedLectures = entries.filter((p) => p.completed || p.positionSec > 30).length;
      return {
        ...course,
        watchedLectures: Math.min(course.courTimes || watchedLectures, watchedLectures),
        lastProgressSec: latest?.positionSec ?? course.lastProgressSec,
        lastDurationSec: latest?.durationSec ?? course.lastDurationSec,
        lastLectureTitle: latest?.lectureTitle ?? course.lastLectureTitle,
        lastCourId: latest?.courId ?? course.lastCourId,
      };
    });
  }

  private getCachedCoursesForTerm(termId: string): { courses: CourseItem[]; fetchedAt: number } | null {
    const direct = this.termCoursesCache.get(termId);
    if (direct) return direct;
    if (termId === 'ALL') {
      const realTerms = this.terms
        .filter((t) => t.id && t.id !== 'ALL')
        .sort((a, b) => {
          const yearCmp = b.acyeCode.localeCompare(a.acyeCode);
          if (yearCmp !== 0) return yearCmp;
          return (b.acteTerm || 0) - (a.acteTerm || 0);
        });
      if (!realTerms.length) return null;
      if (!realTerms.every((t) => this.termCoursesCache.has(t.id))) return null;
      const seen = new Set<string>();
      const merged: CourseItem[] = [];
      let oldestFetchedAt = Infinity;
      for (const term of realTerms) {
        const entry = this.termCoursesCache.get(term.id)!;
        if (entry.fetchedAt < oldestFetchedAt) oldestFetchedAt = entry.fetchedAt;
        for (const c of entry.courses) {
          if (!c.teclId || seen.has(c.teclId)) continue;
          seen.add(c.teclId);
          merged.push(c);
        }
      }
      return { courses: merged, fetchedAt: Number.isFinite(oldestFetchedAt) ? oldestFetchedAt : Date.now() };
    }
    const allEntry = this.termCoursesCache.get('ALL');
    if (allEntry) {
      return {
        courses: allEntry.courses.filter((c) => c.acteId === termId),
        fetchedAt: allEntry.fetchedAt,
      };
    }
    return null;
  }

  private prefetchRemainingTerms(session: number): void {
    if (this.isDemo || this.isOfflineMode) return;
    const targets = this.terms.filter((t) => t.id && t.id !== 'ALL' && !this.termCoursesCache.has(t.id));
    if (!targets.length) return;
    let idx = 0;
    const worker = async () => {
      while (idx < targets.length) {
        if (session !== this.sessionSeq || this.isDemo || this.isOfflineMode) return;
        const term = targets[idx++];
        if (this.termCoursesCache.has(term.id)) continue;
        try {
          const courses = await getCourseList(term.id, this.prefs.watchProgress);
          if (session !== this.sessionSeq) return;
          this.termCoursesCache.set(term.id, { courses, fetchedAt: Date.now() });
          this.rememberCourses(courses);
          if (this.terms.filter((t) => t.id && t.id !== 'ALL').every((t) => this.termCoursesCache.has(t.id))) {
            this.allTermsCatalogLoaded = true;
          }
        } catch (err) {
          if (err instanceof AuthRequiredError) return;
        }
      }
    };
    const concurrency = Math.min(2, targets.length);
    for (let i = 0; i < concurrency; i++) {
      void worker();
    }
  }

  private async loadCoursesForTerm(termId: string): Promise<void> {
    if (this.isDemo) {
      this.courses = termId === 'ALL'
        ? DEMO_COURSES.map((c) => ({ ...c }))
        : DEMO_COURSES.filter((c) => c.acteId === termId).map((c) => ({ ...c }));
      this.refreshHomeContentOnly();
      return;
    }
    if (this.isOfflineMode) {
      this.homeLoading = false;
      this.refreshHomeContentOnly();
      return;
    }
    const token = this.termLoadGuard.next();
    const session = this.sessionSeq;
    const cached = this.getCachedCoursesForTerm(termId);
    const cacheStaleMs = 5 * 60 * 1000;
    if (cached) {
      this.courses = this.applyProgressToCourses(cached.courses);
      this.homeLoading = false;
      this.refreshHomeContentOnly(false);
      void this.hydrateCourseDurations(this.courses);
      if (Date.now() - cached.fetchedAt <= cacheStaleMs) {
        return;
      }
    } else {
      this.homeLoading = true;
      this.refreshHomeContentOnly();
    }
    try {
      const result = termId === 'ALL'
        ? await getAllTermsCourseListDetailed(this.terms, this.prefs.watchProgress)
        : { courses: await getCourseList(termId, this.prefs.watchProgress), succeededTerms: [], failedTerms: [] };
      if (session !== this.sessionSeq || !this.termLoadGuard.isLatest(token)) return;
      const now = Date.now();
      if (termId === 'ALL') {
        const byTerm = new Map<string, CourseItem[]>();
        for (const c of result.courses) {
          const key = c.acteId;
          if (!key) continue;
          const bucket = byTerm.get(key) ?? [];
          bucket.push(c);
          byTerm.set(key, bucket);
        }
        for (const t of result.succeededTerms) {
          this.termCoursesCache.set(t.id, { courses: byTerm.get(t.id) ?? [], fetchedAt: now });
        }
        if (result.failedTerms.length === 0) {
          this.termCoursesCache.set('ALL', { courses: result.courses, fetchedAt: now });
          this.allTermsCatalogLoaded = true;
        }
      } else {
        this.termCoursesCache.set(termId, { courses: result.courses, fetchedAt: now });
        this.termCoursesCache.delete('ALL');
      }
      this.courses = result.courses;
      this.rememberCourses(result.courses);
      if (result.failedTerms.length) this.toast(`有 ${result.failedTerms.length} 个学期读取失败，请重试`, 'warn');
      void this.hydrateCourseDurations(this.courses);
    } catch (err) {
      if (session !== this.sessionSeq || !this.termLoadGuard.isLatest(token)) return;
      if (cached) return;
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err);
      } else {
        this.toast('获取课程列表失败，请检查校园网或 VPN', 'error');
      }
    } finally {
      if (session === this.sessionSeq && this.termLoadGuard.isLatest(token)) {
        this.homeLoading = false;
        this.refreshHomeContentOnly();
      }
    }
  }

  private async hydrateCourseDurations(courses: CourseItem[]): Promise<void> {
    const session = this.sessionSeq;
    const seq = ++this.durationHydrateSeq;
    const targets = courses.filter((c) => c.durationEstimated && c.teclId);
    if (!targets.length) return;
    let idx = 0;
    const concurrency = 3;
    const worker = async () => {
      while (idx < targets.length) {
        if (session !== this.sessionSeq || seq !== this.durationHydrateSeq) return;
        const course = targets[idx++];
        try {
          const lecs = await getLectures(course.teclId);
          if (session !== this.sessionSeq || seq !== this.durationHydrateSeq) return;
          if (lecs.length > 0) {
            const sum = lecs.reduce((acc, l) => acc + (l.durationSec > 0 ? l.durationSec : 45 * 60), 0);
            course.totalDurationSec = sum;
            course.durationEstimated = false;
            for (const entry of this.termCoursesCache.values()) {
              const found = entry.courses.find((c) => c.teclId === course.teclId);
              if (found) {
                found.totalDurationSec = sum;
                found.durationEstimated = false;
              }
            }
          }
        } catch {
          // Keep estimated fallback quietly
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
    if (session !== this.sessionSeq || seq !== this.durationHydrateSeq) return;
    if (this.screen === 'home' && this.nav === 'courses') {
      const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
      if (homeSlot) this.refreshHomeMainOnly(homeSlot);
    }
  }

  private startOfflinePolling(): void {
    if (this.offlinePollTimer !== null) window.clearInterval(this.offlinePollTimer);
    this.offlinePollTimer = window.setInterval(async () => {
      const session = this.sessionSeq;
      if (this.isDemo || !this.user) return;
      const hadActive = this.offlineRecords.some((r) => r.status === 'downloading');
      if (!hadActive && this.nav !== 'offline') return;
      let next: OfflineRecord[];
      try {
        next = await getOfflineRecords();
      } catch {
        return;
      }
      if (session !== this.sessionSeq || this.isDemo) return;
      this.offlineRecords = next;
      // Update cached badges live in lecture list
      if (this.player && this.activeCourId) {
        this.player.updateCachedCourIds(new Set(next.filter((r) => r.status === 'done').map((r) => r.courId)));
      }
      // Update ONLY offline view or rail badge — NEVER destroy active search input!
      if (this.screen === 'home') {
        if (this.nav === 'offline') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) {
            this.refreshHomeMainOnly(homeSlot);
          } else {
            this.render();
          }
        }
        const railSlot = this.homeLayer.querySelector<HTMLElement>('#railSlot');
        if (railSlot) {
          const activeCount = next.filter((r) => r.status === 'downloading').length;
          renderRail(railSlot, {
            activeNav: this.nav,
            themeMode: themeController.getMode(),
            resolvedTheme: themeController.getResolved(),
            user: this.user,
            isDemo: this.isDemo,
            activeDownloads: activeCount,
            onSelectNav: (nav) => this.handleNavSelect(nav),
            onSetTheme: (mode) => this.setTheme(mode),
            onOpenSettings: () => this.openSettingsView(),
            onOpenAccount: () => {
              if (this.isDemo) postNative({ type: 'openLogin' });
              else this.showAccountDialog();
            },
          });
        }
      }
    }, 1000);
  }

  private setTheme(mode: AppPrefs['theme']): void {
    this.prefs.theme = mode;
    themeController.setMode(mode, true);
    void saveSharedPrefs({ theme: mode });
    this.toast(`外观已切换为：${themeModeLabel(mode)}`);
  }

  private cycleTheme(): void {
    const next = themeController.cycleMode();
    this.prefs.theme = next;
    void saveSharedPrefs({ theme: next });
    this.toast(`外观已切换为：${themeModeLabel(next)}`);
  }

  private async toggleFavorite(teclId: string): Promise<void> {
    const set = new Set(this.prefs.favorites);
    if (set.has(teclId)) {
      set.delete(teclId);
      this.toast('已取消置顶课程');
    } else {
      set.add(teclId);
      this.toast('已置顶该课程');
    }
    this.prefs.favorites = [...set];
    this.persistPrefs();
    if (this.screen === 'home') {
      const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
      if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      else this.render();
    }
  }

  private openRemarkModal(
    title: string,
    placeholder: string,
    initialValue: string,
    onSave: (remark: string) => void,
    onRemove?: () => void
  ): void {
    const session = this.sessionSeq;
    const backdrop = document.createElement('div');
    backdrop.className = 'fixed inset-0 z-[90] ft-modal-backdrop flex items-center justify-center p-6';
    backdrop.innerHTML = `
      <div class="w-full max-w-[420px] rounded-2xl bg-surface-container border border-hairline shadow-2xl p-5 space-y-4 ft-modal-panel">
        <div class="text-[15px] font-semibold text-fg">${escapeHtml(title)}</div>
        <textarea id="rmInput" rows="3" placeholder="${escapeHtml(placeholder)}" class="ft-field w-full rounded-xl bg-surface-high border border-hairline p-3 text-[13px] text-fg placeholder:text-fg-subtle resize-none">${escapeHtml(initialValue)}</textarea>
        <div class="flex items-center justify-between gap-2">
          ${onRemove ? `<button id="rmDelete" type="button" class="px-3 py-1.5 rounded-full text-[12px] text-danger hover:bg-surface-high">取消收藏</button>` : '<span></span>'}
          <div class="flex items-center gap-2">
            <button id="rmCancel" type="button" class="px-4 py-1.5 rounded-full text-[12px] text-fg-muted hover:bg-surface-high">取消</button>
            <button id="rmSave" type="button" class="px-5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">保存</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const input = backdrop.querySelector<HTMLTextAreaElement>('#rmInput')!;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
    backdrop.querySelector('#rmCancel')?.addEventListener('click', () => backdrop.remove());
    backdrop.querySelector('#rmDelete')?.addEventListener('click', () => {
      backdrop.remove();
      if (session === this.sessionSeq) onRemove?.();
    });
    backdrop.querySelector('#rmSave')?.addEventListener('click', () => {
      const val = input.value.trim();
      backdrop.remove();
      if (session === this.sessionSeq) onSave(val);
    });
  }

  private saveProgress(entry: WatchProgressEntry): void {
    this.prefs.watchProgress[entry.courId] = entry;
    this.prefs.watchProgress = pruneWatchHistory(this.prefs.watchProgress, MAX_WATCH_HISTORY);
    this.player?.updateProgressMap(this.prefs.watchProgress);
    // Update cached course summary
    const course = this.courses.find((c) => c.teclId === entry.teclId);
    if (course) {
      course.lastCourId = entry.courId;
      course.lastLectureTitle = entry.lectureTitle;
      course.lastProgressSec = entry.positionSec;
      course.lastDurationSec = entry.durationSec;
      const entries = Object.values(this.prefs.watchProgress).filter((p) => p.teclId === entry.teclId);
      course.watchedLectures = Math.min(
        course.courTimes || entries.length,
        entries.filter((p) => p.completed || p.positionSec > 30).length
      );
    }
    this.persistPrefs();
  }

  private createMiniPlayerHost(): HTMLElement {
    const el = document.createElement('div');
    el.id = 'ftMiniPlayer';
    el.className = 'ft-mini-player hidden';
    const dirs: Array<[string, string]> = [
      ['n', '上'], ['ne', '右上'], ['e', '右'], ['se', '右下'],
      ['s', '下'], ['sw', '左下'], ['w', '左'], ['nw', '左上'],
    ];
    const handlesHtml = dirs
      .map(
        ([d, label]) =>
          `<div data-mini-resize="${d}" class="ft-pip-resize-handle ft-pip-resize-${d}" role="separator" aria-label="调整小窗大小（${label}）" tabindex="0"></div>`
      )
      .join('');
    el.innerHTML = `
      <div id="ftMiniVideoSlot" class="relative w-full h-full bg-black flex items-center justify-center"></div>
      <div class="ft-mini-controls pointer-events-none absolute inset-0 flex flex-col justify-between p-3" style="background: linear-gradient(180deg, rgba(8,9,12,0.52) 0%, rgba(8,9,12,0.06) 45%, rgba(8,9,12,0.62) 100%);">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div id="ftMiniTitle" class="text-[12px] font-semibold text-white truncate"></div>
            <div id="ftMiniSub" class="text-[12px] text-white/75 truncate"></div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0 pointer-events-auto">
            <button id="ftMiniSysPipBtn" type="button" class="pointer-events-auto w-6 h-6 rounded-full flex items-center justify-center text-white/90 hover:text-white shrink-0" style="background: rgba(0,0,0,0.48);" title="画中画">
              ${icons.pip(13)}
            </button>
            <button id="ftMiniCloseBtn" type="button" class="pointer-events-auto w-6 h-6 rounded-full flex items-center justify-center text-white/90 hover:text-white shrink-0" style="background: rgba(0,0,0,0.48);" title="关闭小窗并暂停">
              ${icons.close(13)}
            </button>
          </div>
        </div>
        <div class="flex items-center justify-between gap-2 pointer-events-auto">
          <button id="ftMiniPlayBtn" type="button" class="pointer-events-auto w-8 h-8 rounded-full flex items-center justify-center text-white hover:opacity-90" style="background: rgba(24,25,32,0.72);" title="播放 / 暂停">
            ${icons.pause(15)}
          </button>
          <button id="ftMiniExpandBtn" type="button" class="pointer-events-auto px-2.5 py-1 rounded-full text-[12px] font-medium text-white hover:opacity-90" style="background: rgba(24,25,32,0.72);">返回播放页</button>
        </div>
      </div>
      <div class="pointer-events-none absolute bottom-0 left-0 right-0 h-[3px]" style="background: rgba(255,255,255,0.22);">
        <div id="ftMiniProgress" class="h-full bg-primary" style="width: 0%;"></div>
      </div>
      ${handlesHtml}
    `;

    // Live <canvas> mirror prevents GPUProcess AVPlayerLayer from lagging behind
    // the WebProcess container and exposing side black bars during fast drag/resize.
    let mirrorCanvas: HTMLCanvasElement | null = null;
    let mirrorRafId: number | null = null;
    let mirrorStopRaf1: number | null = null;
    let mirrorStopRaf2: number | null = null;
    let miniInteracting = false;
    const cancelMiniRaf = (id: number | null) => {
      if (id === null) return;
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    };
    const startMiniCanvasMirror = (w: number, h: number) => {
      cancelMiniRaf(mirrorStopRaf1);
      cancelMiniRaf(mirrorStopRaf2);
      cancelMiniRaf(mirrorRafId);
      mirrorStopRaf1 = null;
      mirrorStopRaf2 = null;
      mirrorRafId = null;
      const slot = el.querySelector<HTMLElement>('#ftMiniVideoSlot');
      const video = slot?.querySelector<HTMLVideoElement>('video');
      if (!slot || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
        return;
      }
      const canvas = mirrorCanvas ?? document.createElement('canvas');
      canvas.className = 'ft-pip-mirror-canvas pointer-events-none absolute inset-0 w-full h-full block';
      canvas.style.zIndex = '2';
      canvas.style.transform = 'translateZ(0)';
      const ctx = canvas.getContext?.('2d');
      if (!ctx) return;
      const dpr = Math.min(2, typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1);
      const cw = Math.max(240, Math.min(640, Math.round(w * dpr)));
      const ch = Math.max(135, Math.min(360, Math.round(h * dpr)));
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
          // Ignore tainted frame errors.
        }
      };
      drawFrame();
      if (canvas.parentElement !== slot) slot.appendChild(canvas);
      mirrorCanvas = canvas;
      const tick = () => {
        if (!miniInteracting || mirrorCanvas !== canvas) {
          mirrorRafId = null;
          return;
        }
        drawFrame();
        mirrorRafId = requestAnimationFrame(tick);
      };
      mirrorRafId = requestAnimationFrame(tick);
    };
    const stopMiniCanvasMirror = (immediate = false) => {
      cancelMiniRaf(mirrorRafId);
      cancelMiniRaf(mirrorStopRaf1);
      cancelMiniRaf(mirrorStopRaf2);
      mirrorRafId = null;
      mirrorStopRaf1 = null;
      mirrorStopRaf2 = null;
      const removeCanvas = () => {
        if (mirrorCanvas) {
          mirrorCanvas.remove();
          mirrorCanvas = null;
        }
      };
      if (immediate || !mirrorCanvas) {
        removeCanvas();
        return;
      }
      mirrorStopRaf1 = requestAnimationFrame(() => {
        mirrorStopRaf1 = null;
        mirrorStopRaf2 = requestAnimationFrame(() => {
          mirrorStopRaf2 = null;
          removeCanvas();
        });
      });
    };
    this.stopMiniCanvasMirrorFn = stopMiniCanvasMirror;

    el.addEventListener('animationend', () => {
      el.classList.remove('ft-mini-enter');
    });

    // Free drag anywhere inside viewport (distinguish click vs drag)
    let dragging = false;
    let activeDragPointerId: number | null = null;
    let moved = false;
    let anchorConverted = false;
    let suppressNextClick = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let origLeft = 0;
    let origTop = 0;
    let minLeft = 12;
    let minTop = 12;
    let maxLeft = 12;
    let maxTop = 12;
    let lastTx = 0;
    let lastTy = 0;
    let dragRafId: number | null = null;
    const cancelDragRaf = () => {
      if (dragRafId !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dragRafId);
        else clearTimeout(dragRafId);
        dragRafId = null;
      }
    };
    const applyDragTransform = () => {
      dragRafId = null;
      if (!dragging || !moved) return;
      if (!anchorConverted) {
        anchorConverted = true;
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.left = `${Math.round(origLeft)}px`;
        el.style.top = `${Math.round(origTop)}px`;
      }
      el.style.transform = `translate3d(${Math.round(lastTx)}px, ${Math.round(lastTy)}px, 0)`;
    };
    el.addEventListener('pointerdown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest('button,[data-mini-resize]')) return;
      if (activeDragPointerId !== null) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.remove('ft-mini-enter');
      dragging = true;
      activeDragPointerId = e.pointerId;
      moved = false;
      anchorConverted = false;
      lastTx = 0;
      lastTy = 0;
      el.classList.add('is-pip-interacting');
      el.setPointerCapture?.(e.pointerId);
      const rect = el.getBoundingClientRect();
      const bounds = this.getMiniBounds();
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      minLeft = bounds.leftPad;
      minTop = bounds.topPad;
      maxLeft = Math.max(minLeft, window.innerWidth - rect.width - bounds.rightPad);
      maxTop = Math.max(minTop, window.innerHeight - rect.height - bounds.bottomPad);
      miniInteracting = true;
      startMiniCanvasMirror(rect.width, rect.height);
    });
    el.addEventListener('pointermove', (e) => {
      if (!dragging || e.pointerId !== activeDragPointerId) return;
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (!moved && Math.hypot(dx, dy) > 4) moved = true;
      if (!moved) return;
      const nextLeft = Math.max(minLeft, Math.min(maxLeft, origLeft + dx));
      const nextTop = Math.max(minTop, Math.min(maxTop, origTop + dy));
      lastTx = nextLeft - origLeft;
      lastTy = nextTop - origTop;
      if (dragRafId === null) {
        dragRafId = requestAnimationFrame(applyDragTransform);
      }
    });
    const endDrag = (e: PointerEvent) => {
      if (!dragging || (activeDragPointerId !== null && e.pointerId !== activeDragPointerId)) return;
      cancelDragRaf();
      dragging = false;
      activeDragPointerId = null;
      miniInteracting = false;
      stopMiniCanvasMirror(false);
      el.classList.remove('is-pip-interacting');
      if (moved) {
        const finalLeft = Math.round(origLeft + lastTx);
        const finalTop = Math.round(origTop + lastTy);
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.left = `${finalLeft}px`;
        el.style.top = `${finalTop}px`;
        el.style.transform = '';
        suppressNextClick = true;
        window.setTimeout(() => { suppressNextClick = false; }, 120);
        try {
          localStorage.setItem('feitian_mini_pos_v1', JSON.stringify({ left: finalLeft, top: finalTop }));
        } catch { /* ignore */ }
      }
    };
    el.addEventListener('pointerup', endDrag);
    el.addEventListener('pointercancel', endDrag);

    // 8-direction aspect-locked 16:9 resize matching multi-cam PiP
    const ratio = 16 / 9;
    el.querySelectorAll<HTMLElement>('[data-mini-resize]').forEach((handle) => {
      let resizing = false;
      let direction = '';
      let rStartX = 0;
      let rStartY = 0;
      let startW = 0;
      let startH = 0;
      let startL = 0;
      let startT = 0;
      let lockedStartW = 1;
      let lockedStartL = 0;
      let lockedStartT = 0;
      let pendingFrame: { width: number; left: number; top: number } | null = null;
      let lastFrame: { width: number; left: number; top: number } | null = null;
      let resizeRafId: number | null = null;
      const cancelResizeRaf = () => {
        if (resizeRafId !== null) {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(resizeRafId);
          else clearTimeout(resizeRafId);
          resizeRafId = null;
        }
      };
      const applyResizeTransform = (frame: { width: number; left: number; top: number }) => {
        const scale = frame.width / lockedStartW;
        const tx = frame.left - lockedStartL;
        const ty = frame.top - lockedStartT;
        el.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
      };
      const flushResizeFrame = () => {
        resizeRafId = null;
        if (!pendingFrame) return;
        const frame = pendingFrame;
        pendingFrame = null;
        lastFrame = frame;
        applyResizeTransform(frame);
      };
      handle.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        el.classList.remove('ft-mini-enter');
        resizing = true;
        pendingFrame = null;
        lastFrame = null;
        direction = handle.dataset.miniResize || '';
        handle.setPointerCapture?.(event.pointerId);
        const rect = el.getBoundingClientRect();
        rStartX = event.clientX;
        rStartY = event.clientY;
        startW = Math.max(1, rect.width);
        startH = startW / ratio;
        startL = rect.left;
        startT = rect.top;
        lockedStartW = Math.max(1, Math.round(startW));
        lockedStartL = Math.round(startL);
        lockedStartT = Math.round(startT);
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        el.style.width = `${lockedStartW}px`;
        el.style.height = `${Math.round(startH)}px`;
        el.style.left = `${lockedStartL}px`;
        el.style.top = `${lockedStartT}px`;
        el.style.transformOrigin = '0 0';
        el.style.transform = '';
        el.classList.add('is-pip-resizing');
        handle.classList.add('is-resizing');
        miniInteracting = true;
        startMiniCanvasMirror(startW, startH);
      });
      handle.addEventListener('pointermove', (event) => {
        if (!resizing) return;
        const dx = event.clientX - rStartX;
        const dy = event.clientY - rStartY;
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

        const bounds = this.getMiniBounds();
        const isAndroid = isAndroidPlatform();
        const minW = isAndroid ? 180 : 260;
        const maxW = Math.max(minW, Math.min(isAndroid ? 320 : 560, Math.round(window.innerWidth * (isAndroid ? 0.65 : 0.48))));
        const edgeMaxW = hasWest
          ? startL + startW - bounds.leftPad
          : hasEast
            ? window.innerWidth - startL - bounds.rightPad
            : window.innerWidth - bounds.leftPad - bounds.rightPad;
        const edgeMaxH = hasNorth
          ? startT + startH - bounds.topPad
          : hasSouth
            ? window.innerHeight - startT - bounds.bottomPad
            : window.innerHeight - bounds.topPad - bounds.bottomPad;
        const nextW = Math.round(Math.max(minW, Math.min(maxW, edgeMaxW, edgeMaxH * ratio, startW + delta)));
        const nextH = Math.round(nextW / ratio);
        const nextL = hasWest
          ? startL + startW - nextW
          : hasEast
            ? startL
            : startL + (startW - nextW) / 2;
        const nextT = hasNorth
          ? startT + startH - nextH
          : hasSouth
            ? startT
            : startT + (startH - nextH) / 2;
        pendingFrame = {
          width: nextW,
          left: Math.round(Math.max(bounds.leftPad, Math.min(window.innerWidth - nextW - bounds.rightPad, nextL))),
          top: Math.round(Math.max(bounds.topPad, Math.min(window.innerHeight - nextH - bounds.bottomPad, nextT))),
        };
        if (resizeRafId === null) {
          resizeRafId = requestAnimationFrame(flushResizeFrame);
        }
      });
      const stopResize = () => {
        if (!resizing) return;
        cancelResizeRaf();
        const finalFrame = pendingFrame ?? lastFrame;
        pendingFrame = null;
        lastFrame = null;
        if (finalFrame) {
          el.style.width = `${finalFrame.width}px`;
          el.style.left = `${finalFrame.left}px`;
          el.style.top = `${finalFrame.top}px`;
        }
        el.style.height = '';
        el.style.transform = '';
        el.style.transformOrigin = '';
        resizing = false;
        miniInteracting = false;
        stopMiniCanvasMirror(false);
        el.classList.remove('is-pip-resizing');
        handle.classList.remove('is-resizing');
        const rect = el.getBoundingClientRect();
        try {
          localStorage.setItem('feitian_mini_size_v1', String(Math.round(rect.width)));
          localStorage.setItem('feitian_mini_pos_v1', JSON.stringify({ left: rect.left, top: rect.top }));
        } catch { /* ignore */ }
      };
      handle.addEventListener('pointerup', stopResize);
      handle.addEventListener('pointercancel', stopResize);
    });

    el.addEventListener('click', (e) => {
      if (suppressNextClick) return;
      if ((e.target as HTMLElement).closest('button,[data-mini-resize]')) return;
      if (isAndroidPlatform() && !el.classList.contains('ft-mini-controls-visible')) {
        this.setMiniControlsVisible(true, true);
        return;
      }
      this.expandFromMiniPlayer();
    });
    el.querySelector('#ftMiniExpandBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.expandFromMiniPlayer();
    });
    el.querySelector('#ftMiniSysPipBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.openSystemPipFromMini();
    });
    el.querySelector('#ftMiniPlayBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.player?.togglePlayExternal();
      if (isAndroidPlatform()) this.setMiniControlsVisible(true, true);
    });
    el.querySelector('#ftMiniCloseBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.dismissMiniPlayer(true);
    });
    window.addEventListener('resize', () => this.clampMiniPlayerBounds());
    return el;
  }

  private getMiniBounds(): { leftPad: number; rightPad: number; topPad: number; bottomPad: number } {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
    const readSafe = (name: string) => {
      const raw = cs?.getPropertyValue(name)?.trim() || '0';
      const parsed = parseFloat(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    };
    const isAndroid = isAndroidPlatform();
    const safeTop = isAndroid ? readSafe('--ft-safe-top') : 0;
    const safeRight = isAndroid ? readSafe('--ft-safe-right') : 0;
    const safeBottom = isAndroid ? readSafe('--ft-safe-bottom') : 0;
    const safeLeft = isAndroid ? readSafe('--ft-safe-left') : 0;
    return {
      leftPad: safeLeft + 12,
      rightPad: safeRight + 12,
      topPad: safeTop + 12,
      bottomPad: safeBottom + (isAndroid && window.innerWidth <= 767 ? 84 : 12),
    };
  }

  private setMiniControlsVisible(visible: boolean, autoHide = true): void {
    if (this.miniControlsTimer !== null) {
      window.clearTimeout(this.miniControlsTimer);
      this.miniControlsTimer = null;
    }
    this.miniEl.classList.toggle('ft-mini-controls-visible', visible);
    if (visible && autoHide) {
      this.miniControlsTimer = window.setTimeout(() => {
        this.miniControlsTimer = null;
        this.miniEl.classList.remove('ft-mini-controls-visible');
      }, 3500);
    }
  }

  private clampMiniPlayerBounds(): void {
    if (!this.miniVisible || !this.miniEl.style.left || !this.miniEl.style.top) return;
    const rect = this.miniEl.getBoundingClientRect();
    const bounds = this.getMiniBounds();
    const isAndroid = isAndroidPlatform();
    const minW = isAndroid ? 180 : 260;
    const maxW = Math.max(minW, Math.min(isAndroid ? 320 : 560, Math.round(window.innerWidth * (isAndroid ? 0.65 : 0.48))));
    const width = Math.max(minW, Math.min(maxW, rect.width || 360));
    const height = width * (9 / 16);
    this.miniEl.style.width = `${width}px`;
    this.miniEl.style.left = `${Math.max(bounds.leftPad, Math.min(window.innerWidth - width - bounds.rightPad, rect.left))}px`;
    this.miniEl.style.top = `${Math.max(bounds.topPad, Math.min(window.innerHeight - height - bounds.bottomPad, rect.top))}px`;
  }

  private async openSystemPipFromMini(): Promise<void> {
    if (!this.player) return;
    const mode = await this.player.toggleSystemPictureInPicture();
    if (mode === 'native') {
      this.miniVisible = false;
      this.miniEl.classList.add('hidden');
      this.player.detachMiniStage();
    } else if (mode === 'unsupported') {
      this.toast('当前视频暂不支持画中画', 'warn');
    }
  }

  private showMiniPlayer(): void {
    if (!this.player) return;
    // On macOS desktop, automatically open the native always-on-top floating NSPanel
    // so the mini-player stays visible over BOTH Home and every other macOS window/Space!
    if (isNativeHost() && !isWindowsPlatform() && !isAndroidPlatform() && !this.isDemo) {
      if (this.player.openNativeFloatingPip?.()) {
        this.miniVisible = false;
        this.miniEl.classList.add('hidden');
        return;
      }
    }
    const slot = this.miniEl.querySelector<HTMLElement>('#ftMiniVideoSlot');
    const titleEl = this.miniEl.querySelector<HTMLElement>('#ftMiniTitle');
    const subEl = this.miniEl.querySelector<HTMLElement>('#ftMiniSub');
    const progEl = this.miniEl.querySelector<HTMLElement>('#ftMiniProgress');
    const playBtn = this.miniEl.querySelector<HTMLButtonElement>('#ftMiniPlayBtn');
    if (!slot) return;

    try {
      const savedW = Number(localStorage.getItem('feitian_mini_size_v1'));
      if (Number.isFinite(savedW) && savedW > 0) {
        const isAndroid = isAndroidPlatform();
        const minW = isAndroid ? 180 : 260;
        const maxW = Math.max(minW, Math.min(isAndroid ? 320 : 560, Math.round(window.innerWidth * (isAndroid ? 0.65 : 0.48))));
        this.miniEl.style.width = `${Math.max(minW, Math.min(maxW, savedW))}px`;
      }
      const savedPosRaw = localStorage.getItem('feitian_mini_pos_v1');
      if (savedPosRaw) {
        const savedPos = JSON.parse(savedPosRaw) as { left?: number; top?: number };
        if (Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)) {
          this.miniEl.style.right = 'auto';
          this.miniEl.style.bottom = 'auto';
          this.miniEl.style.left = `${savedPos.left}px`;
          this.miniEl.style.top = `${savedPos.top}px`;
        }
      }
    } catch { /* ignore */ }

    const meta = this.player.getMiniMeta();
    if (titleEl) titleEl.textContent = meta.courseName;
    if (subEl) subEl.textContent = meta.lectureTitle;
    if (progEl) progEl.style.width = `${meta.progressPct}%`;
    if (playBtn) playBtn.innerHTML = meta.playing ? icons.pause(15) : icons.play(15);

    this.miniVisible = true;
    this.miniEl.classList.remove('hidden');
    this.miniEl.classList.remove('ft-mini-enter');
    void this.miniEl.offsetWidth;
    this.miniEl.classList.add('ft-mini-enter');
    this.clampMiniPlayerBounds();
    if (isAndroidPlatform()) {
      this.setMiniControlsVisible(true, true);
    }

    this.player.attachMiniStage(slot, (pct, playing) => {
      if (progEl) progEl.style.width = `${pct}%`;
      if (playBtn) playBtn.innerHTML = playing ? icons.pause(15) : icons.play(15);
    });
  }

  private expandFromMiniPlayer(): void {
    if (!this.player) return;
    this.setMiniControlsVisible(false, false);
    this.stopMiniCanvasMirrorFn?.(true);
    this.player.closeNativeFloatingPip?.();
    this.miniVisible = false;
    this.miniEl.classList.add('hidden');
    this.player.detachMiniStage();
    this.screen = 'player';
    this.showPlayerLayer();
  }

  private dismissMiniPlayer(pauseAudio: boolean): void {
    this.setMiniControlsVisible(false, false);
    this.stopMiniCanvasMirrorFn?.(true);
    this.player?.closeNativeFloatingPip?.();
    if (!this.miniVisible) return;
    this.miniVisible = false;
    this.miniEl.classList.add('hidden');
    if (this.player) {
      this.player.detachMiniStage();
      if (pauseAudio) {
        this.player.pauseForBackground();
      }
    }
  }

  private destroyPlayer(): void {
    // A new course replaces the old player. Clear the floating mini-player on
    // every desktop platform so an old PiP cannot survive into new history.
    this.dismissMiniPlayer(false);
    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
    this.activeCourId = '';
    this.playerLayer.innerHTML = '';
    this.showHomeLayer();
  }

  private getMergedHistory(): WatchProgressEntry[] {
    const map = new Map<string, WatchProgressEntry>();
    for (const item of this.serverHistory) {
      map.set(item.courId, item);
    }
    for (const item of Object.values(this.prefs.watchProgress)) {
      const prev = map.get(item.courId);
      if (!prev || item.updatedAt >= prev.updatedAt) {
        map.set(item.courId, item);
      }
    }
    if (this.isDemo && map.size === 0) {
      for (const c of this.courses.filter((x) => x.lastProgressSec > 0)) {
        map.set(c.lastCourId, {
          courId: c.lastCourId,
          teclId: c.teclId,
          courseName: c.subjName,
          lectureTitle: c.lastLectureTitle,
          teacherName: c.teacNames,
          positionSec: c.lastProgressSec,
          durationSec: c.lastDurationSec || 3300,
          completed: c.lastDurationSec > 0 && c.lastProgressSec / c.lastDurationSec > 0.94,
          updatedAt: Date.now() - Math.floor(Math.random() * 86400_000),
        });
      }
    }
    return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_WATCH_HISTORY);
  }

  private async refreshAllNotes(): Promise<void> {
    if (this.isDemo || !this.user) return;
    const session = this.sessionSeq;
    const request = ++this.notesRequest;
    const rawNotes = await loadAllNotes();
    if (session !== this.sessionSeq || this.isDemo || request !== this.notesRequest) return;
    this.allNotes = rawNotes.map((n) => {
      if (n.courseName) return n;
      const hist = this.prefs.watchProgress[n.courId] || this.serverHistory.find((h) => h.courId === n.courId);
      const fav = this.prefs.favoriteLectures.find((f) => f.courId === n.courId);
      const off = this.offlineRecords.find((o) => o.courId === n.courId);
      return {
        ...n,
        courseName: hist?.courseName || fav?.courseName || off?.courseName || '未分类课程',
        teclId: n.teclId || hist?.teclId || fav?.teclId || off?.teclId,
        teacherName: n.teacherName || hist?.teacherName || fav?.teacherName || off?.teacherName,
      };
    });
    if (this.screen === 'home' && this.nav === 'notes') {
      const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
      if (homeSlot) this.refreshHomeMainOnly(homeSlot);
    }
  }

  // A damaged local note file must not make the video unavailable. Writes
  // remain protected by the native store's strict read-before-write check.
  private async readPlayerNotes(courId: string, seq: number): Promise<LectureNote[]> {
    const report = (err: unknown) => {
      if (seq !== this.openSeq) return;
      const reason = err instanceof Error ? err.message : '请检查本地文件';
      this.toast(`笔记读取失败，${reason}`, 'warn', {
        label: '重试',
        onClick: () => {
          if (seq !== this.openSeq) return;
          void loadNotes(courId).then(notes => {
            if (seq === this.openSeq && this.activeCourId === courId) this.player?.setNotes(notes);
          }).catch(report);
        },
      });
    };
    return loadNotes(courId).catch(err => {
      report(err);
      return [];
    });
  }

  private recordKnowledge(
    course: CourseItem,
    lec: Pick<LectureItem, 'courId' | 'title' | 'courBeginTime' | 'hasAi'>,
    transcript: Awaited<ReturnType<typeof fetchTranscriptDataResult>>,
    summary: Awaited<ReturnType<typeof fetchAiSummaryResult>>
  ): void {
    const hasContent = transcript.data.paragraphs.length > 0 || summary.data.length > 0;
    const status: LectureIndexStatus = transcript.ok && summary.ok
      ? (hasContent ? 'indexed' : 'empty')
      : (transcript.ok || summary.ok ? 'partial' : 'failed');
    upsertLectureInIndex(this.knowledgeIndex, {
      teclId: course.teclId,
      courseName: course.subjName,
      teacherName: course.teacNames,
      courId: lec.courId,
      lectureTitle: lec.title,
      courBeginTime: lec.courBeginTime,
      hasAi: lec.hasAi || hasContent,
      status,
      error: transcript.error || summary.error,
      sourcesChecked: true,
    }, transcript.data.paragraphs, summary.data);
  }

  // Playback and batch indexing can write the same course. Serialize those
  // snapshots and mark only the unsaved revisions of the affected lectures.
  private async persistIndex(courseId: string, ids: string[]): Promise<void> {
    const revision = this.indexRevision;
    const snapshot = this.knowledgeIndex[courseId];
    if (!snapshot) return;
    const pending = (this.indexWrites.get(courseId) ?? Promise.resolve()).then(async () => {
      if (revision !== this.indexRevision) return;
      const ok = await saveCourseSearchIndex(courseId, snapshot);
      if (ok || revision !== this.indexRevision) return;
      for (const id of ids) {
        const lec = this.knowledgeIndex[courseId]?.lectures[id];
        if (lec && lec === snapshot.lectures[id]) {
          lec.status = 'save_failed';
          lec.error = '本地保存索引失败';
        }
      }
    });
    this.indexWrites.set(courseId, pending);
    try {
      await pending;
    } finally {
      if (this.indexWrites.get(courseId) === pending) this.indexWrites.delete(courseId);
    }
  }

  private async loadPlayerKnowledge(
    course: CourseItem, detail: Awaited<ReturnType<typeof getVodDetail>>, seq: number
  ): Promise<void> {
    const revision = this.indexRevision;
    const { courId } = detail;
    // Display each result as soon as it arrives, commit the combined status once.
    const [tr, sum] = await Promise.all([
      fetchTranscriptDataResult(courId).then(result => {
        if (seq === this.openSeq) this.player?.setTranscriptData(result.data.paragraphs, result.data.cues);
        return result;
      }),
      fetchAiSummaryResult(courId).then(result => {
        if (seq === this.openSeq) this.player?.setSummary(result.data);
        return result;
      }),
    ]);
    if (seq !== this.openSeq || revision !== this.indexRevision || this.isDemo) return;
    if (tr.authRequired || sum.authRequired) {
      this.toast('登录已过期，请重新登录后更新索引', 'warn', {
        label: '重新登录', onClick: () => postNative({ type: 'openLogin' }),
      });
      return;
    }
    this.recordKnowledge(course, {
      courId, title: detail.title, courBeginTime: detail.beginTime, hasAi: detail.hasAiTranscript,
    }, tr, sum);
    await this.persistIndex(course.teclId, [courId]);
    if (seq !== this.openSeq || revision !== this.indexRevision) return;
    this.player?.updateCourseKnowledgeIndex(this.knowledgeIndex[course.teclId]);
  }

  private async openCourse(
    course: CourseItem,
    preferredCourId?: string,
    offlineLocalUrl?: string,
    offlineSecondaryUrl?: string,
    initialSeekSec?: number
  ): Promise<void> {
    // 0ms Instant Resume when re-entering the EXACT same video!
    const targetCandidate = preferredCourId || course.lastCourId || course.latestCourId;
    if (
      this.player &&
      !this.player.isTransitioning() &&
      this.activeCourId &&
      targetCandidate &&
      this.activeCourId === targetCandidate &&
      !offlineLocalUrl
    ) {
      this.screen = 'player';
      if (this.miniVisible) {
        this.expandFromMiniPlayer();
      } else {
        this.showPlayerLayer();
        this.player.resumeFromBackground();
      }
      if (typeof initialSeekSec === 'number' && Number.isFinite(initialSeekSec)) {
        this.player.seekExternal(initialSeekSec);
      }
      this.player.updateBookmarkState(
        this.prefs.favoriteLectures.some((f) => f.courId === this.activeCourId),
        this.prefs.favoriteLectures.find((f) => f.courId === this.activeCourId)?.remark || ''
      );
      return;
    }

    this.destroyPlayer();
    const seq = ++this.openSeq;
    this.screen = 'player';
    this.showPlayerLayer();
    const loadingStartedAt = performance.now();
    this.playerLayer.innerHTML = renderPlayerLoadingShell({
      courseName: course.subjName,
      sidebarOpen: this.prefs.sidebarOpen,
      isFullscreen: this.isFullscreen,
    });
    this.playerLayer.querySelector('#pLoadingBackBtn')?.addEventListener('click', () => {
      if (seq !== this.openSeq) return;
      this.openSeq++;
      this.screen = 'home';
      this.showHomeLayer();
      this.render();
    });
    this.playerLayer.querySelector('#pLoadingSidebarToggle')?.addEventListener('click', () => {
      if (seq !== this.openSeq) return;
      this.prefs.sidebarOpen = !this.prefs.sidebarOpen;
      this.playerLayer.querySelector('.ft-player-sidebar')?.classList.toggle('hidden', !this.prefs.sidebarOpen);
      void saveSharedPrefs({ sidebarOpen: this.prefs.sidebarOpen });
    });

    try {
      if (this.isDemo) {
        const lectures = getDemoLectures(course);
        const lecture = lectures.find((l) => l.courId === preferredCourId) ?? lectures[0];
        const detail = getDemoVodDetail(course, lecture);
        this.mountPlayer(course, lectures, detail, DEMO_TRANSCRIPT, DEMO_TRANSCRIPT, DEMO_HEATMAP, DEMO_NOTES, DEMO_SUMMARY, DEMO_COURSEWARE, offlineLocalUrl, offlineSecondaryUrl, initialSeekSec, undefined, loadingStartedAt);
        return;
      }

      // Local-first offline playback: if target lecture has a completed local cache, start player
      // IMMEDIATELY from local metadata & local files — ZERO dependency on remote `getVodDetail`! (P1-03)
      const matchedOfflineRec = this.offlineRecords.find(
        (r) =>
          r.status === 'done' &&
          Boolean(r.localUrl) &&
          ((preferredCourId && r.courId === preferredCourId) ||
            (offlineLocalUrl && r.localUrl === offlineLocalUrl))
      );
      if (matchedOfflineRec) {
        const localDetail = buildLocalVodDetailFromOffline(matchedOfflineRec);
        const localLectures = buildOfflineLecturesForCourse(matchedOfflineRec.teclId || course.teclId, this.offlineRecords);
        const notes = await this.readPlayerNotes(matchedOfflineRec.courId, seq);
        if (seq !== this.openSeq) return;
        const cachedIdx = this.knowledgeIndex[course.teclId]?.lectures?.[matchedOfflineRec.courId];
        const localTr = (cachedIdx?.transcript ?? []).map((t) => ({
          bgMs: t.timeSec * 1000,
          edMs: t.timeSec * 1000 + 3000,
          timeSec: t.timeSec,
          text: t.text,
        }));
        const localSum = (cachedIdx?.summary ?? []).map((s) => ({
          title: s.title,
          content: s.content,
          timeSec: s.timeSec,
        }));
        this.mountPlayer(
          course,
          localLectures.length > 0 ? localLectures : [],
          localDetail,
          localTr,
          localTr,
          [],
          notes,
          localSum,
          [],
          matchedOfflineRec.localUrl,
          matchedOfflineRec.secondaryLocalUrl,
          initialSeekSec,
          {
            lecturesLoading: !this.isOfflineMode,
            transcriptLoading: false,
            summaryLoading: false,
            coursewareLoading: false,
          },
          loadingStartedAt
        );
        // Optional remote enhancements only when online (never block or fail local playback!)
        if (!this.isOfflineMode) {
          void getLectures(course.teclId)
            .then((list) => {
              if (seq === this.openSeq && list.length > 0) this.player?.setLectures(list);
            })
            .catch(() => { /* keep local offline lecture list */ });
          void getTranscriptData(matchedOfflineRec.courId)
            .then((trData) => {
              if (seq === this.openSeq && trData.paragraphs.length > 0) {
                this.player?.setTranscriptData(trData.paragraphs, trData.cues);
              }
            })
            .catch(() => { /* keep optional */ });
          void getAiSummary(matchedOfflineRec.courId)
            .then((sum) => {
              if (seq === this.openSeq && sum.length > 0) this.player?.setSummary(sum);
            })
            .catch(() => { /* keep optional */ });
          void getHeatmap(matchedOfflineRec.courId)
            .then((hm) => { if (seq === this.openSeq && hm.length > 0) this.player?.setHeatmap(hm); })
            .catch(() => { /* keep optional */ });
          void getCourseware(matchedOfflineRec.courId)
            .then((cw) => { if (seq === this.openSeq && cw.length > 0) this.player?.setCourseware(cw); })
            .catch(() => { /* keep optional */ });
        }
        return;
      }

      if (this.isOfflineMode) {
        this.toast('当前为离线模式，仅可播放已缓存课次', 'warn');
        this.screen = 'home';
        this.showHomeLayer();
        this.render();
        return;
      }

      // Fast path: resolve targetCourId without waiting for full lecture list
      const localLastId =
        course.lastCourId && this.prefs.watchProgress[course.lastCourId] ? course.lastCourId : '';
      let targetCourId = preferredCourId || localLastId;
      if (!targetCourId) {
        targetCourId = (await getLastPlayCourId(course.teclId)) || course.latestCourId || '';
        if (seq !== this.openSeq) return;
      }
      let prefetchedLectures: LectureItem[] | null = null;
      if (!targetCourId) {
        prefetchedLectures = await getLectures(course.teclId);
        targetCourId = prefetchedLectures[0]?.courId || '';
      }
      if (seq !== this.openSeq) return;
      if (!targetCourId) {
        this.toast('该课程暂时没有回放录像', 'warn');
        this.screen = 'home';
        this.showHomeLayer();
        this.render();
        return;
      }

      // Progressive mounting: fetch ONLY critical video metadata + local notes first!
      const [detail, notes] = await Promise.all([
        getVodDetail(targetCourId, course.teacNames),
        this.readPlayerNotes(targetCourId, seq),
      ]);
      if (seq !== this.openSeq) return;

      this.mountPlayer(
        course,
        prefetchedLectures ?? [],
        detail,
        [],
        [],
        [],
        notes,
        [],
        [],
        offlineLocalUrl,
        offlineSecondaryUrl,
        initialSeekSec,
        {
          lecturesLoading: !prefetchedLectures,
          transcriptLoading: true,
          summaryLoading: true,
          coursewareLoading: true,
        },
        loadingStartedAt
      );

      // Stream all secondary data asynchronously in parallel (never blocks video startup!)
      void this.loadPlayerKnowledge(course, detail, seq);
      if (!prefetchedLectures) {
        void getLectures(course.teclId)
          .then((list) => {
            if (seq === this.openSeq) this.player?.setLectures(list);
          })
          .catch(() => {
            if (seq === this.openSeq) this.player?.setLectures([]);
          });
      }
      void getHeatmap(targetCourId)
        .then((hm) => {
          if (seq === this.openSeq) this.player?.setHeatmap(hm);
        })
        .catch(() => { /* ignore */ });
      void getCourseware(targetCourId)
        .then((cw) => {
          if (seq === this.openSeq) this.player?.setCourseware(cw);
        })
        .catch(() => {
          if (seq === this.openSeq) this.player?.setCourseware([]);
        });

      this.keepAliveTimer = window.setInterval(() => {
        void sendKeepAlive(targetCourId);
      }, 60_000);
    } catch (err) {
      if (seq !== this.openSeq) return;
      this.showHomeLayer();
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err);
      } else {
        this.toast('加载课程回放失败，请稍后重试', 'error');
        this.screen = 'home';
        this.render();
      }
    }
  }

  private async switchLectureInPlace(
    course: CourseItem,
    lec: LectureItem,
    initialSeekSec?: number
  ): Promise<void> {
    if (!this.player) {
      await this.openCourse(course, lec.courId, undefined, undefined, initialSeekSec);
      return;
    }
    const seq = ++this.openSeq;
    const offRec = this.offlineRecords.find((r) => r.courId === lec.courId && r.status === 'done');
    this.player.beginLectureTransition(lec);

    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }

    try {
      if (this.isDemo) {
        const detail = getDemoVodDetail(course, lec);
        const existingFav = this.prefs.favoriteLectures.find((f) => f.courId === detail.courId);
        this.activeCourId = detail.courId;
        this.player.applySwitchedLecture({
          detail,
          notes: DEMO_NOTES,
          isBookmarked: Boolean(existingFav),
          lectureRemark: existingFav?.remark || '',
          offlineLocalUrl: offRec?.localUrl,
          offlineSecondaryUrl: offRec?.secondaryLocalUrl,
          initialSeekSec,
        });
        this.player.setTranscriptData(DEMO_TRANSCRIPT, DEMO_TRANSCRIPT);
        this.player.setHeatmap(DEMO_HEATMAP);
        this.player.setSummary(DEMO_SUMMARY);
        this.player.setCourseware(DEMO_COURSEWARE);
        return;
      }

      // Local-first switching for cached lectures (works completely offline without getVodDetail!)
      if (offRec) {
        const localDetail = buildLocalVodDetailFromOffline(offRec);
        const notes = await this.readPlayerNotes(offRec.courId, seq);
        if (seq !== this.openSeq || !this.player) return;
        const existingFav = this.prefs.favoriteLectures.find((f) => f.courId === localDetail.courId);
        this.activeCourId = localDetail.courId;
        this.player.applySwitchedLecture({
          detail: localDetail,
          notes,
          isBookmarked: Boolean(existingFav),
          lectureRemark: existingFav?.remark || '',
          offlineLocalUrl: offRec.localUrl,
          offlineSecondaryUrl: offRec.secondaryLocalUrl,
          initialSeekSec,
        });
        const cachedIdx = this.knowledgeIndex[course.teclId]?.lectures?.[localDetail.courId];
        const localTr = (cachedIdx?.transcript ?? []).map((t) => ({
          bgMs: t.timeSec * 1000,
          edMs: t.timeSec * 1000 + 3000,
          timeSec: t.timeSec,
          text: t.text,
        }));
        const localSum = (cachedIdx?.summary ?? []).map((s) => ({
          title: s.title,
          content: s.content,
          timeSec: s.timeSec,
        }));
        this.player.setTranscriptData(localTr, localTr);
        this.player.setSummary(localSum);
        this.player.setCourseware([]);
        if (!this.isOfflineMode) {
          void getTranscriptData(localDetail.courId)
            .then((tr) => { if (seq === this.openSeq && tr.paragraphs.length > 0) this.player?.setTranscriptData(tr.paragraphs, tr.cues); })
            .catch(() => { /* optional */ });
          void getHeatmap(localDetail.courId)
            .then((hm) => { if (seq === this.openSeq && hm.length > 0) this.player?.setHeatmap(hm); })
            .catch(() => { /* optional */ });
          void getAiSummary(localDetail.courId)
            .then((sum) => { if (seq === this.openSeq && sum.length > 0) this.player?.setSummary(sum); })
            .catch(() => { /* optional */ });
          void getCourseware(localDetail.courId)
            .then((cw) => { if (seq === this.openSeq && cw.length > 0) this.player?.setCourseware(cw); })
            .catch(() => { /* optional */ });
        }
        return;
      }

      if (this.isOfflineMode) {
        this.player.failLectureTransition('当前处于离线模式，该课次尚未缓存到本地');
        this.toast('当前为离线模式，该课次尚未缓存到本地', 'warn');
        return;
      }

      const [detail, notes] = await Promise.all([
        getVodDetail(lec.courId, course.teacNames),
        this.readPlayerNotes(lec.courId, seq),
      ]);
      if (seq !== this.openSeq || !this.player) return;

      const existingFav = this.prefs.favoriteLectures.find((f) => f.courId === detail.courId);
      this.activeCourId = detail.courId;
      this.player.applySwitchedLecture({
        detail,
        notes,
        isBookmarked: Boolean(existingFav),
        lectureRemark: existingFav?.remark || '',
        initialSeekSec,
      });

      void this.loadPlayerKnowledge(course, detail, seq);
      void getHeatmap(detail.courId)
        .then((hm) => { if (seq === this.openSeq) this.player?.setHeatmap(hm); })
        .catch(() => { /* ignore */ });
      void getCourseware(detail.courId)
        .then((cw) => { if (seq === this.openSeq) this.player?.setCourseware(cw); })
        .catch(() => { if (seq === this.openSeq) this.player?.setCourseware([]); });

      this.keepAliveTimer = window.setInterval(() => {
        void sendKeepAlive(detail.courId);
      }, 60_000);
    } catch (err) {
      if (seq !== this.openSeq) return;
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err);
      } else {
        const msg = err instanceof Error ? err.message : '切换课次失败，请稍后重试';
        this.player?.failLectureTransition(msg);
        this.toast('切换课次失败，请稍后重试', 'error');
      }
    }
  }

  private mountPlayer(
    course: CourseItem,
    lectures: LectureItem[],
    detail: Awaited<ReturnType<typeof getVodDetail>>,
    transcript: Awaited<ReturnType<typeof getTranscriptData>>['paragraphs'],
    subtitleCues: Awaited<ReturnType<typeof getTranscriptData>>['cues'],
    heatmap: Awaited<ReturnType<typeof getHeatmap>>,
    notes: Awaited<ReturnType<typeof loadNotes>>,
    summary: Awaited<ReturnType<typeof getAiSummary>>,
    courseware: Awaited<ReturnType<typeof getCourseware>>,
    offlineLocalUrl?: string,
    offlineSecondaryUrl?: string,
    initialSeekSec?: number,
    loadingFlags?: {
      lecturesLoading?: boolean;
      transcriptLoading?: boolean;
      summaryLoading?: boolean;
      coursewareLoading?: boolean;
    },
    loadingStartedAt?: number
  ): void {
    const session = this.sessionSeq;
    const owner = this.user?.id;
    const isCurrent = () => session === this.sessionSeq && owner === this.user?.id;
    const requireOwner = () => {
      if (!owner || !isCurrent()) throw new Error('账号已切换，请重新打开课程');
    };
    const existingFav = this.prefs.favoriteLectures.find((f) => f.courId === detail.courId);
    this.activeCourId = detail.courId;
    document.title = `${detail.subjName || course.subjName} · ${detail.title} - 补天云课堂`;
    this.player = new PlayerController({
      container: this.playerLayer,
      course,
      lectures,
      detail,
      transcript,
      subtitleCues,
      heatmap,
      notes,
      summary,
      courseware,
      isLectureBookmarked: Boolean(existingFav),
      lectureRemark: existingFav?.remark || '',
      isDemo: this.isDemo,
      resolvedTheme: themeController.getResolved(),
      initialLayout: this.prefs.layoutMode,
      initialVideoFit: this.prefs.videoFit,
      initialEnhanceLevel: this.prefs.enhanceLevel,
      initialAudioEnhance: this.prefs.audioEnhance,
      initialVideoPreload: this.prefs.videoPreload !== false,
      initialSpeed: this.prefs.defaultSpeed,
      initialSubtitles: this.prefs.subtitleEnabled,
      initialSidebarOpen: this.prefs.sidebarOpen,
      initialFullscreen: this.isFullscreen,
      loadingStartedAt,
      initialSeekSec,
      lecturesLoading: loadingFlags?.lecturesLoading,
      transcriptLoading: loadingFlags?.transcriptLoading,
      summaryLoading: loadingFlags?.summaryLoading,
      coursewareLoading: loadingFlags?.coursewareLoading,
      progressMap: this.prefs.watchProgress,
      offlineLocalUrl,
      offlineSecondaryUrl,
      cachedCourIds: new Set(this.offlineRecords.filter((r) => r.status === 'done').map((r) => r.courId)),
      courseKnowledgeIndex: this.knowledgeIndex[course.teclId],
      onBack: () => {
        // If user returns home while a lecture switch is still loading or failed, cancel cleanly
        // instead of popping up a blank mini-player! (P1-06)
        if (this.player?.isTransitioning()) {
          this.openSeq++;
          this.destroyPlayer();
          this.screen = 'home';
          this.render();
          return;
        }
        // Keep playback running inside Bilibili-style floating mini-player on Home!
        this.screen = 'home';
        this.render();
        this.showMiniPlayer();
      },
      onSwitchLecture: (lec, seekSec) => {
        if (!isCurrent()) return;
        void this.switchLectureInPlace(course, lec, seekSec);
      },
      onEnsureCourseKnowledgeIndex: async (forceNotify = false) => {
        await this.buildKnowledgeIndexForCourses(
          [course],
          (courseIdx, text) => {
            if (isCurrent() && this.player && this.activeCourId) {
              this.player.updateCourseKnowledgeIndex(courseIdx, text);
            }
          },
          !forceNotify
        );
      },
      onToggleBookmarkLecture: (positionSec, durationSec) => {
        const courId = this.activeCourId || detail.courId;
        const meta = this.player?.getMiniMeta();
        const cur = this.prefs.favoriteLectures.find((f) => f.courId === courId);
        if (!cur) {
          const entry: FavoriteLectureEntry = {
            courId,
            teclId: course.teclId,
            courseName: meta?.courseName || detail.subjName || course.subjName,
            lectureTitle: meta?.lectureTitle || detail.title,
            teacherName: detail.teacherName || course.teacNames,
            remark: '',
            positionSec,
            durationSec,
            savedAt: Date.now(),
          };
          this.prefs.favoriteLectures.unshift(entry);
          this.persistPrefs();
          this.player?.updateBookmarkState(true, '');
          this.toast('已收藏本节', 'ok', {
            label: '添加备注',
            onClick: () => {
              const target = this.prefs.favoriteLectures.find((f) => f.courId === courId);
              if (!target) return;
              this.openRemarkModal(
                '编辑本节收藏备注',
                '例如：期末重点、推导卡点、例题时间点...',
                target.remark,
                (remark) => {
                  target.remark = remark;
                  this.persistPrefs();
                  if (this.activeCourId === courId) this.player?.updateBookmarkState(true, remark);
                  this.toast(remark ? '已保存本节备注' : '备注已清空');
                }
              );
            },
          });
        } else {
          const removed = { ...cur };
          this.prefs.favoriteLectures = this.prefs.favoriteLectures.filter((f) => f.courId !== courId);
          this.persistPrefs();
          this.player?.updateBookmarkState(false, '');
          this.toast('已取消收藏', 'ok', {
            label: '撤销',
            onClick: () => {
              if (!this.prefs.favoriteLectures.some((f) => f.courId === removed.courId)) {
                this.prefs.favoriteLectures.unshift(removed);
                this.persistPrefs();
              }
              if (this.activeCourId === removed.courId) {
                this.player?.updateBookmarkState(true, removed.remark);
              }
              this.toast('已恢复收藏');
            },
          });
        }
      },
      onEditBookmarkRemark: () => {
        const courId = this.activeCourId || detail.courId;
        const cur = this.prefs.favoriteLectures.find((f) => f.courId === courId);
        if (!cur) return;
        this.openRemarkModal(
          '编辑本节收藏备注',
          '输入你的复习提示或重点备注...',
          cur.remark,
          (remark) => {
            cur.remark = remark;
            this.persistPrefs();
            if (this.activeCourId === courId) this.player?.updateBookmarkState(true, remark);
            this.toast(remark ? '备注已更新' : '备注已清空');
          }
        );
      },
      onSaveProgress: (entry) => { if (isCurrent()) this.saveProgress(entry); },
      onLayoutChange: (mode) => {
        this.prefs.layoutMode = mode;
        this.persistPrefs();
      },
      onVideoFitChange: (fit) => {
        this.prefs.videoFit = fit;
        this.persistPrefs();
      },
      onEnhanceChange: (level) => {
        this.prefs.enhanceLevel = level;
        this.persistPrefs();
      },
      onAudioEnhanceChange: (enabled) => {
        this.prefs.audioEnhance = enabled;
        this.persistPrefs();
      },
      onSpeedChange: (speed) => {
        this.prefs.defaultSpeed = speed;
        this.persistPrefs();
      },
      onSubtitleToggle: (enabled) => {
        this.prefs.subtitleEnabled = enabled;
        this.persistPrefs();
      },
      onSidebarToggle: (open) => {
        this.prefs.sidebarOpen = open;
        this.persistPrefs();
      },
      onCreateNote: async ({ courId, ...payload }) => {
        requireOwner();
        if (this.isDemo) {
          const demoNote: LectureNote = {
            id: `demo-note-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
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
          this.allNotes.unshift(demoNote);
          return demoNote;
        }
        const note = await createNote(courId, payload, owner);
        requireOwner();
        void this.refreshAllNotes();
        return note;
      },
      onUpdateNote: async (noteId, text, courId) => {
        requireOwner();
        if (!this.isDemo) await updateNote(courId, noteId, text, owner);
        requireOwner();
        const existing = this.allNotes.find(n => n.id === noteId && n.courId === courId);
        if (existing) existing.text = text;
      },
      onDeleteNote: async (noteId, courId) => {
        requireOwner();
        if (!this.isDemo) await deleteNote(courId, noteId, owner);
        requireOwner();
        this.allNotes = this.allNotes.filter(n => n.id !== noteId || n.courId !== courId);
      },
      onExportPdf: async (filename, notes) => {
        const meta = this.player?.getMiniMeta();
        const saved = await exportNotesPdfFile({
          filename,
          courseName: meta?.courseName || detail.subjName || course.subjName,
          lectureTitle: meta?.lectureTitle || detail.title,
          teacherName: detail.teacherName || course.teacNames,
          notes,
        });
        if (saved) this.toast('已导出 PDF 笔记（图文一体）');
        else this.toast('PDF 导出失败或已取消', 'warn');
      },
      onExportMarkdown: async (filename, content, imageNames) => {
        const res = await exportMarkdownFile(filename, content, imageNames);
        if (res.saved) {
          this.toast(
            imageNames.length > 0
              ? `已导出 Markdown 笔记（含 ${res.imagesCopied ?? imageNames.length} 张截图）`
              : '已导出 Markdown 笔记'
          );
        } else if (!res.cancelled) {
          this.toast(res.error || 'Markdown 导出失败', 'error');
        }
      },
      onToastAction: (msg, tone, action) => this.toast(msg, tone, action),
      onExportSubtitles: async (filename, content) => {
        if (!content.trim()) {
          this.toast('暂无可导出的字幕内容', 'warn');
          return;
        }
        const saved = await exportTextFile(filename, content, '导出字幕文件');
        if (saved) this.toast('字幕文件已导出');
      },
      onDownloadPdf: async (file) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.toast('演示模式：登录后即可下载真实课件');
          return;
        }
        try {
          const ok = await downloadPdfFile(file.url, file.name);
          if (!isCurrent()) return;
          this.toast(ok ? '课件已保存' : '已取消保存课件', ok ? 'ok' : 'warn');
        } catch (err) {
          if (!isCurrent()) return;
          this.toast(err instanceof Error ? err.message : '课件下载失败', 'error');
        }
      },
      onBatchOfflineDownload: async (lectures, { viewMode, quality }) => {
        if (!isCurrent() || !owner) return;
        if (this.isDemo) {
          this.toast(`演示模式：已模拟将 ${lectures.length} 节课加入下载队列`);
          return;
        }
        const existingActiveOrDone = new Set(
          this.offlineRecords
            .filter((r) => r.status === 'done' || r.status === 'downloading')
            .map((r) => r.courId)
        );
        const pending = lectures.filter((l) => !existingActiveOrDone.has(l.courId));
        if (!pending.length) {
          this.toast('所选课次均已缓存或正在下载中', 'warn');
          return;
        }

        let queued = 0;
        let failed = 0;
        let firstError: string | null = null;
        const concurrency = 3;
        let idx = 0;
        const worker = async () => {
          while (isCurrent() && idx < pending.length) {
            const lec = pending[idx++];
            try {
              const d = await getVodDetail(lec.courId, course.teacNames);
              if (!isCurrent()) return;
              const urls = this.pickOfflineStreamUrls(d, viewMode);
              if (!urls?.primaryUrl) {
                failed++;
                if (!firstError) firstError = '未找到可用的视频地址';
                continue;
              }
              const effectiveView: OfflineViewMode = urls.effectiveView;
              const rec = await startOfflineDownload({
                courId: d.courId,
                teclId: course.teclId,
                courseName: d.subjName || course.subjName,
                lectureTitle: d.title || lec.title,
                teacherName: d.teacherName || course.teacNames,
                primaryUrl: urls.primaryUrl,
                secondaryUrl: urls.secondaryUrl,
                teacherAudioUrl: urls.teacherAudioUrl,
                courBeginTime: lec.courBeginTime,
                durationSec: lec.durationSec || d.durationSec,
                viewMode: effectiveView,
                quality,
              }, owner);
              if (!isCurrent()) return;
              if (rec) {
                this.offlineRecords = [rec, ...this.offlineRecords.filter((r) => r.courId !== rec.courId)];
                queued++;
              } else {
                failed++;
                if (!firstError) firstError = '创建下载任务失败';
              }
            } catch (err) {
              failed++;
              if (!firstError && err instanceof Error && err.message) {
                firstError = err.message;
              }
            }
          }
        };

        this.toast(`正在加入 ${pending.length} 节下载队列...`, 'ok');
        await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
        if (!isCurrent()) return;
        const skipped = lectures.length - pending.length;
        const errSuffix = firstError ? `（${firstError}）` : '';
        const msg =
          queued > 0
            ? `已加入 ${queued} 节下载队列${skipped > 0 ? `（跳过 ${skipped} 节）` : ''}${failed > 0 ? `，${failed} 节失败${errSuffix}` : ''}`
            : `未能加入下载队列（${failed} 节失败${errSuffix}）`;
        this.toast(msg, queued > 0 ? 'ok' : 'error', queued > 0 ? {
          label: '查看离线进度 →',
          onClick: () => {
            this.nav = 'offline';
            this.screen = 'home';
            this.render();
            this.showMiniPlayer();
          },
        } : undefined);
      },
      onBatchExportSubtitles: async (lectures, format) => {
        const sorted = [...lectures].sort((a, b) =>
          (a.courBeginTime || '').localeCompare(b.courBeginTime || '')
        );
        const ext = format === 'srt' ? 'srt' : 'txt';
        const usedNames = new Set<string>();
        const files: Array<{ filename: string; content: string }> = [];
        let doneCount = 0;

        this.toast(`正在获取字幕 0/${sorted.length}...`, 'ok');
        const concurrency = 4;
        let idx = 0;
        const results: Array<{ lec: LectureItem; content: string } | null> = new Array(sorted.length).fill(null);
        const worker = async () => {
          while (isCurrent() && idx < sorted.length) {
            const cur = idx++;
            const lec = sorted[cur];
            try {
              const tr = this.isDemo
                ? { paragraphs: DEMO_TRANSCRIPT, cues: DEMO_TRANSCRIPT }
                : await getTranscriptData(lec.courId);
              const src = format === 'srt' ? (tr.cues.length > 0 ? tr.cues : tr.paragraphs) : tr.paragraphs;
              const content =
                format === 'srt'
                  ? formatTranscriptAsSrt(src)
                  : formatTranscriptForCopy(src, format === 'txt-time');
              if (content.trim()) {
                results[cur] = { lec, content };
              }
            } catch {
              // Skip failed lecture silently
            }
            if (!isCurrent()) return;
            doneCount++;
            if (doneCount < sorted.length && doneCount % 2 === 0) {
              this.toast(`正在获取字幕 ${doneCount}/${sorted.length}...`, 'ok');
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, sorted.length) }, () => worker()));

        if (!isCurrent()) return;
        results.forEach((item, i) => {
          if (!item) return;
          const prefix = String(i + 1).padStart(2, '0');
          const clean = safeFilename(item.lec.title);
          let filename = `${prefix}_${clean}.${ext}`;
          let dup = 2;
          while (usedNames.has(filename)) {
            filename = `${prefix}_${clean}_${dup++}.${ext}`;
          }
          usedNames.add(filename);
          files.push({ filename, content: item.content });
        });

        if (!files.length) {
          this.toast('所选课次暂无可导出的 AI 字幕', 'warn');
          return;
        }
        const savedCount = await exportTextBatchFiles({
          folderName: `${safeFilename(course.subjName)}_字幕`,
          title: '选择字幕导出文件夹',
          files,
        });
        if (savedCount > 0) {
          this.toast(`已导出 ${savedCount} 个字幕文件`);
        } else {
          this.toast('已取消批量导出字幕', 'warn');
        }
      },
      onToast: (msg, tone) => this.toast(msg, tone),
      onToggleFullscreen: () => postNative({ type: 'toggleFullscreen' }),
    });
  }

  private buildHomeProps() {
    const session = this.sessionSeq;
    const isCurrent = () => session === this.sessionSeq;
    return {
      nav: this.nav,
      terms: this.terms,
      selectedTermId: this.selectedTermId,
      courses: this.courses,
      history: this.getMergedHistory(),
      favorites: new Set(this.prefs.favorites),
      favoriteLectures: this.prefs.favoriteLectures,
      favGroupMode: this.favGroupMode,
      favCourseFilter: this.favCourseFilter,
      allNotes: this.allNotes,
      notesGroupMode: this.notesGroupMode,
      notesCourseFilter: this.notesCourseFilter,
      courseRemarks: this.prefs.courseRemarks,
      offlineRecords: this.offlineRecords,
      searchQuery: this.searchQuery,
      knowledgeIndex: this.knowledgeIndex,
      indexingState: this.indexingState,
      resolvedTheme: themeController.getResolved(),
      isDemo: this.isDemo,
      isOfflineMode: this.isOfflineMode,
      legacyData: this.legacyData,
      loading: this.homeLoading,
      onClaimLegacyData: async () => {
        if (!isCurrent() || this.importing || this.isDemo || !this.user) return;
        this.importing = true;
        const syncLocalAfterClaim = async () => {
          const [prefsRes, offlineRes, indexRes] = await Promise.allSettled([
            loadPrefs(),
            getOfflineRecords(),
            loadSearchIndex(),
          ]);
          if (!isCurrent()) return;
          if (prefsRes.status === 'fulfilled') this.prefs = prefsRes.value;
          if (offlineRes.status === 'fulfilled') this.offlineRecords = offlineRes.value;
          if (indexRes.status === 'fulfilled') this.knowledgeIndex = indexRes.value;
          await this.refreshAllNotes().catch(() => {});
        };
        try {
          const res = await claimLegacyData();
          if (!isCurrent()) return;
          await syncLocalAfterClaim();
          if (!isCurrent()) return;
          this.legacyData = res.legacyData ?? null;
          this.render();
          if (res.failedItems?.length) {
            this.toast(`部分数据未导入，请补导（${res.failedItems[0]}）`, 'warn');
          } else if (res.claimed) {
            this.toast(`旧版数据已导入并备份至 ${res.backupDir || 'backup 目录'}`);
          } else {
            this.toast('没有待导入的旧版数据', 'warn');
          }
        } catch (err) {
          if (!isCurrent()) return;
          const shouldSync = !(
            err instanceof LocalStorageError &&
            (err.errorCode === 'account_mismatch' || err.errorCode === 'no_active_account')
          );
          const state = await getNativeAccountState();
          if (!isCurrent()) return;
          if (state) this.legacyData = state.legacyData;
          if (shouldSync) {
            await syncLocalAfterClaim();
            if (!isCurrent()) return;
          }
          this.render();
          this.toast(err instanceof Error ? err.message : '导入旧版数据失败', 'error');
        } finally {
          if (isCurrent()) this.importing = false;
        }
      },
      onDismissLegacyData: () => {
        if (!isCurrent() || this.importing) return;
        void dismissLegacyData().then((ok) => {
          if (!isCurrent()) return;
          if (ok) {
            this.legacyData = null;
            this.render();
            this.toast('已暂不导入旧版数据，原文件已保留');
          }
        });
      },
      onSelectTerm: (termId: string) => {
        this.selectedTermId = termId;
        this.updateHomeTermSelection();
        void this.loadCoursesForTerm(termId);
      },
      onFavGroupModeChange: (mode: 'course' | 'time') => {
        this.favGroupMode = mode;
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      },
      onFavCourseFilterChange: (courseName: string) => {
        this.favCourseFilter = courseName;
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      },
      onSearchChange: (q: string) => {
        this.searchQuery = q;
      },
      onToggleFavorite: (teclId: string) => void this.toggleFavorite(teclId),
      onEditCourseRemark: (course: CourseItem) => {
        this.openRemarkModal(
          `课程备注 · ${course.subjName}`,
          '添加学习备注（如考试时间、重点章节、作业要求）...',
          this.prefs.courseRemarks[course.teclId] || '',
          (remark) => {
            if (remark) this.prefs.courseRemarks[course.teclId] = remark;
            else delete this.prefs.courseRemarks[course.teclId];
            this.persistPrefs();
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast(remark ? '已保存课程备注' : '已清除课程备注');
          }
        );
      },
      onOpenCourse: (course: CourseItem, courId?: string) => void this.openCourse(course, courId),
      onOpenFavoriteLecture: (fav: FavoriteLectureEntry) => {
        const matchedCourse: CourseItem =
          this.courses.find((c) => c.teclId === fav.teclId) ?? {
            teclId: fav.teclId,
            latestCourId: fav.courId,
            subjName: fav.courseName,
            teacNames: fav.teacherName,
            clroName: '',
            acteId: this.selectedTermId,
            courTimes: 1,
            courPlayCount: 0,
            hasAiTranscript: false,
            hasPptSlice: false,
            coverSeed: 0,
            updateTime: '',
            watchedLectures: 0,
            lastProgressSec: fav.positionSec,
            lastDurationSec: fav.durationSec,
            lastLectureTitle: fav.lectureTitle,
            lastCourId: fav.courId,
          };
        void this.openCourse(matchedCourse, fav.courId);
      },
      onEditFavoriteLectureRemark: (fav: FavoriteLectureEntry) => {
        this.openRemarkModal(
          `编辑课次备注 · ${fav.courseName}`,
          '输入复习提示或重点备注...',
          fav.remark,
          (remark) => {
            const target = this.prefs.favoriteLectures.find((f) => f.courId === fav.courId);
            if (target) target.remark = remark;
            this.persistPrefs();
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已更新备注');
          }
        );
      },
      onRemoveFavoriteLecture: (courId: string) => {
        this.prefs.favoriteLectures = this.prefs.favoriteLectures.filter((f) => f.courId !== courId);
        this.persistPrefs();
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
        this.toast('已取消收藏该课次');
      },
      onOpenHistoryEntry: (entry: WatchProgressEntry) => {
        const matchedCourse: CourseItem =
          this.courses.find((c) => c.teclId === entry.teclId) ?? {
            teclId: entry.teclId,
            latestCourId: entry.courId,
            subjName: entry.courseName,
            teacNames: entry.teacherName,
            clroName: '',
            acteId: this.selectedTermId,
            courTimes: 1,
            courPlayCount: 0,
            hasAiTranscript: false,
            hasPptSlice: false,
            coverSeed: 0,
            updateTime: '',
            watchedLectures: 0,
            lastProgressSec: entry.positionSec,
            lastDurationSec: entry.durationSec,
            lastLectureTitle: entry.lectureTitle,
            lastCourId: entry.courId,
          };
        void this.openCourse(matchedCourse, entry.courId);
      },
      onDeleteHistoryEntry: (courId: string) => {
        delete this.prefs.watchProgress[courId];
        this.serverHistory = this.serverHistory.filter((h) => h.courId !== courId);
        this.persistPrefs();
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
        this.toast('已移除此条观看记录');
      },
      onOpenOffline: (rec: OfflineRecord) => {
        const matchedCourse: CourseItem =
          this.courses.find((c) => c.teclId === rec.teclId) ?? {
            teclId: rec.teclId,
            latestCourId: rec.courId,
            subjName: rec.courseName,
            teacNames: rec.teacherName,
            clroName: '',
            acteId: this.selectedTermId,
            courTimes: 1,
            courPlayCount: 0,
            hasAiTranscript: false,
            hasPptSlice: false,
            coverSeed: 0,
            updateTime: '',
            watchedLectures: 0,
            lastProgressSec: 0,
            lastDurationSec: 0,
            lastLectureTitle: rec.lectureTitle,
            lastCourId: rec.courId,
          };
        void this.openCourse(matchedCourse, rec.courId, rec.localUrl, rec.secondaryLocalUrl);
      },
      onOpenOfflineFolder: (fileName?: string) => {
        if (!isCurrent()) return;
        void openOfflineFolder(fileName).then((ok) => {
          if (!isCurrent()) return;
          if (!ok) this.toast('无法打开缓存文件夹', 'warn');
        });
      },
      onNotesGroupModeChange: (mode: 'course' | 'time') => {
        this.notesGroupMode = mode;
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      },
      onNotesCourseFilterChange: (courseName: string) => {
        this.notesCourseFilter = courseName;
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      },
      onUpdateGlobalNote: (courId: string, noteId: string, text: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          const target = this.allNotes.find((n) => n.id === noteId && n.courId === courId);
          if (target) target.text = text;
          return;
        }
        void updateNote(courId, noteId, text).catch((err) => {
          if (!isCurrent()) return;
          this.toast(err instanceof Error ? err.message : '保存笔记修改失败', 'error');
        });
      },
      onDeleteGlobalNote: (courId: string, noteId: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.allNotes = this.allNotes.filter((n) => n.id !== noteId || n.courId !== courId);
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已移除此条演示笔记');
          return;
        }
        void deleteNote(courId, noteId)
          .then(() => {
            if (!isCurrent()) return;
            this.allNotes = this.allNotes.filter((n) => n.id !== noteId || n.courId !== courId);
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已删除该条笔记');
          })
          .catch((err) => {
            if (!isCurrent()) return;
            this.toast(err instanceof Error ? err.message : '删除笔记失败', 'error');
          });
      },
      onJumpToNote: (note: LectureNote) => {
        const matchedCourse: CourseItem =
          this.courses.find((c) => c.teclId && c.teclId === note.teclId) ??
          this.courses.find((c) => note.courseName && c.subjName === note.courseName) ?? {
            teclId: note.teclId || '',
            latestCourId: note.courId,
            subjName: note.courseName || '课程回放',
            teacNames: note.teacherName || '',
            clroName: '',
            acteId: this.selectedTermId,
            courTimes: 1,
            courPlayCount: 0,
            hasAiTranscript: false,
            hasPptSlice: false,
            coverSeed: 0,
            updateTime: '',
            watchedLectures: 0,
            lastProgressSec: note.timeSec,
            lastDurationSec: 0,
            lastLectureTitle: note.slideTitle || '',
            lastCourId: note.courId,
          };
        const offRec = this.offlineRecords.find((r) => r.courId === note.courId && r.status === 'done');
        void this.openCourse(matchedCourse, note.courId, offRec?.localUrl, offRec?.secondaryLocalUrl, note.timeSec);
      },
      onExportCourseNotesPdf: (courseName: string, notes: LectureNote[]) => {
        const teacherName = notes.find((n) => n.teacherName)?.teacherName || '';
        const fname = `${safeFilename(courseName)}_笔记汇总.pdf`;
        void exportNotesPdfFile({
          filename: fname,
          courseName,
          lectureTitle: '笔记汇总',
          teacherName,
          notes,
        }).then((saved) => {
          if (!isCurrent()) return;
          if (saved) this.toast(`已导出《${courseName}》PDF 笔记`);
        });
      },
      onExportCourseNotesMarkdown: (courseName: string, notes: LectureNote[]) => {
        const teacherName = notes.find((n) => n.teacherName)?.teacherName || '';
        const md = buildMarkdownExport(courseName, '笔记汇总', teacherName, notes);
        const imageNames = notes
          .map((n) => n.imageName)
          .filter((name): name is string => typeof name === 'string' && name.length > 0);
        const fname = `${safeFilename(courseName)}_笔记汇总.md`;
        void exportMarkdownFile(fname, md, imageNames).then((res) => {
          if (!isCurrent()) return;
          if (res.saved) {
            this.toast(
              imageNames.length > 0
                ? `已导出《${courseName}》Markdown 笔记（含 ${res.imagesCopied ?? imageNames.length} 张截图）`
                : `已导出《${courseName}》Markdown 笔记`
            );
          } else if (!res.cancelled) {
            this.toast(res.error || 'Markdown 导出失败', 'error');
          }
        });
      },
      onBuildAllKnowledgeIndex: () => {
        void this.buildAllTermsKnowledgeIndex();
      },
      onJumpToKnowledgeHit: (hit: KnowledgeMatchHit) => {
        const matchedCourse: CourseItem =
          this.courses.find((c) => c.teclId === hit.teclId) ?? {
            teclId: hit.teclId,
            latestCourId: hit.courId,
            subjName: hit.courseName,
            teacNames: hit.teacherName,
            clroName: '',
            acteId: this.selectedTermId,
            courTimes: 1,
            courPlayCount: 0,
            hasAiTranscript: true,
            hasPptSlice: false,
            coverSeed: 0,
            updateTime: '',
            watchedLectures: 0,
            lastProgressSec: hit.timeSec,
            lastDurationSec: 0,
            lastLectureTitle: hit.lectureTitle,
            lastCourId: hit.courId,
          };
        const offRec = this.offlineRecords.find((r) => r.courId === hit.courId && r.status === 'done');
        void this.openCourse(
          matchedCourse,
          hit.courId,
          offRec?.localUrl,
          offRec?.secondaryLocalUrl,
          hit.timeSec
        );
      },
      onPauseOffline: (courId: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? { ...r, status: 'paused', stage: '已暂停', speedBytesPerSec: 0 } : r));
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已暂停');
          return;
        }
        void pauseOfflineDownload(courId)
          .then((rec) => {
            if (!isCurrent()) return;
            if (rec) {
              this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? rec : r));
              const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
              if (homeSlot) this.refreshHomeMainOnly(homeSlot);
              this.toast('已暂停下载');
            }
          })
          .catch((err) => {
            if (!isCurrent()) return;
            this.toast(err instanceof Error ? err.message : '暂停下载失败', 'error');
          });
      },
      onResumeOffline: (courId: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? { ...r, status: 'downloading', stage: '下载中' } : r));
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已继续');
          return;
        }
        if (this.offlineResumeInFlight.has(courId)) return;
        this.offlineResumeInFlight.add(courId);
        const rec = this.offlineRecords.find((r) => r.courId === courId);
        void (async () => {
          const fresh = await this.resolveFreshOfflineUrls(rec, isCurrent);
          if (fresh === 'auth_expired' || !isCurrent()) return;
          const updated = await resumeOfflineDownload(courId, fresh);
          if (!isCurrent()) return;
          if (updated) {
            this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? updated : r));
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已继续下载');
          }
        })()
          .catch((err) => {
            if (!isCurrent()) return;
            this.toast(err instanceof Error ? err.message : '继续下载失败', 'error');
          })
          .finally(() => {
            this.offlineResumeInFlight.delete(courId);
          });
      },
      onRetryOffline: (courId: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.toast('演示模式：已模拟重试下载');
          return;
        }
        if (this.offlineResumeInFlight.has(courId)) return;
        this.offlineResumeInFlight.add(courId);
        const rec = this.offlineRecords.find((r) => r.courId === courId);
        const hasPartial = Boolean(rec && rec.receivedBytes > 0);
        void (async () => {
          const fresh = await this.resolveFreshOfflineUrls(rec, isCurrent);
          if (fresh === 'auth_expired' || !isCurrent()) return;
          const updated = await retryOfflineDownload(courId, fresh);
          if (!isCurrent()) return;
          if (updated) {
            this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? updated : r));
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast(hasPartial ? '已从断点继续下载' : '已重新开始下载');
          }
        })()
          .catch((err) => {
            if (!isCurrent()) return;
            this.toast(err instanceof Error ? err.message : '无法直接重试，请从课次目录重新下载', 'warn');
          })
          .finally(() => {
            this.offlineResumeInFlight.delete(courId);
          });
      },
      onDeleteOffline: (courId: string) => {
        if (!isCurrent()) return;
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.filter((r) => r.courId !== courId);
          this.render();
          this.toast('演示模式：已移除演示缓存');
          return;
        }
        void removeOfflineRecord(courId).then(() => {
          if (!isCurrent()) return;
          this.offlineRecords = this.offlineRecords.filter((r) => r.courId !== courId);
          this.render();
          this.toast('已删除本地缓存');
        }).catch(() => {
          if (isCurrent()) this.toast('删除本地缓存失败，请重试', 'error');
        });
      },
      onOpenLogin: () => postNative({ type: 'openLogin' }),
    };
  }

  private pickOfflineStreamUrls(
    detail: VodDetail,
    requestedView: OfflineViewMode
  ): (OfflineResumeUrls & { effectiveView: OfflineViewMode }) | null {
    const pptStream = detail.streams.find((s) => s.role === 'ppt');
    const teacherStream = detail.streams.find((s) => s.role === 'teacher');
    const isSingle = detail.streams.length <= 1;
    const effectiveView: OfflineViewMode = isSingle
      ? (pptStream ? 'ppt' : 'teacher')
      : requestedView;
    const primaryUrl =
      effectiveView === 'teacher'
        ? (teacherStream?.rawUrl || pptStream?.rawUrl || detail.streams[0]?.rawUrl || '')
        : (pptStream?.rawUrl || teacherStream?.rawUrl || detail.streams[0]?.rawUrl || '');
    if (!primaryUrl) return null;
    return {
      effectiveView,
      primaryUrl,
      secondaryUrl: effectiveView === 'dual' ? teacherStream?.rawUrl : undefined,
      teacherAudioUrl: effectiveView === 'ppt' ? teacherStream?.rawUrl : undefined,
    };
  }

  private async resolveFreshOfflineUrls(
    rec: OfflineRecord | undefined,
    isCurrent: () => boolean
  ): Promise<OfflineResumeUrls | undefined | 'auth_expired'> {
    if (!rec) return undefined;
    try {
      const detail = await getVodDetail(rec.courId, rec.teacherName);
      if (!isCurrent()) return undefined;
      const picked = this.pickOfflineStreamUrls(detail, rec.viewMode || 'ppt');
      if (!picked) return undefined;
      return {
        primaryUrl: picked.primaryUrl,
        secondaryUrl: picked.secondaryUrl,
        teacherAudioUrl: picked.teacherAudioUrl,
      };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        if (isCurrent()) {
          this.toast('登录已失效，正在打开登录窗口，重新登录后即可断点续传', 'warn');
          postNative({ type: 'openLogin' });
        }
        return 'auth_expired';
      }
      return undefined;
    }
  }

  private seedDemoKnowledgeIndex(): void {
    for (const course of DEMO_COURSES) {
      const lectures = getDemoLectures(course);
      for (const lec of lectures.slice(0, 4)) {
        upsertLectureInIndex(
          this.knowledgeIndex,
          {
            teclId: course.teclId,
            courseName: course.subjName,
            teacherName: course.teacNames,
            courId: lec.courId,
            lectureTitle: lec.title,
            courBeginTime: lec.courBeginTime,
            hasAi: true,
          },
          DEMO_TRANSCRIPT,
          DEMO_SUMMARY
        );
      }
    }
  }

  private rememberCourses(list: CourseItem[]): void {
    for (const c of list) {
      if (c && c.teclId) {
        this.knownCourses.set(c.teclId, c);
      }
    }
  }

  private getAllKnownCourses(): CourseItem[] {
    if (this.knownCourses.size > 0) {
      return [...this.knownCourses.values()];
    }
    return this.courses;
  }

  private ensureAllTermsCatalogForSettings(): void {
    if (this.isDemo || this.isOfflineMode || this.allTermsCatalogLoaded || this.allTermsCatalogLoading) return;
    const realTerms = this.terms.filter((t) => t.id && t.id !== 'ALL');
    if (realTerms.length <= 1) {
      if (this.courses.length > 0) {
        this.rememberCourses(this.courses);
        this.allTermsCatalogLoaded = true;
      }
      return;
    }
    this.allTermsCatalogLoading = true;
    const session = this.sessionSeq;
    void getAllTermsCourseListDetailed(realTerms, this.prefs.watchProgress)
      .then((res) => {
        if (session !== this.sessionSeq) return;
        this.rememberCourses(res.courses);
        if (res.failedTerms.length === 0) {
          this.allTermsCatalogLoaded = true;
        }
        if (this.screen === 'home' && this.nav === 'settings') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) {
            const updated = updateSettingsIndexingUI(
              homeSlot,
              computeIndexStats(this.getAllKnownCourses(), this.knowledgeIndex),
              this.indexingState
            );
            if (!updated) renderSettingsView(homeSlot, this.buildSettingsProps());
          }
        }
      })
      .catch(() => {
        // Silent background catalog hydration for settings stats
      })
      .finally(() => {
        if (session === this.sessionSeq) {
          this.allTermsCatalogLoading = false;
        }
      });
  }

  private async buildAllTermsKnowledgeIndex(): Promise<void> {
    if (this.isDemo) {
      await this.buildKnowledgeIndexForCourses(DEMO_COURSES);
      return;
    }
    if (this.isOfflineMode) {
      this.toast('离线模式下无法更新云端知识点索引', 'warn');
      return;
    }
    const session = this.sessionSeq;
    try {
      const realTerms = this.terms.filter((t) => t.id && t.id !== 'ALL');
      const result = realTerms.length
        ? await getAllTermsCourseListDetailed(realTerms, this.prefs.watchProgress)
        : { courses: this.courses, failedTerms: [] };
      if (session !== this.sessionSeq) return;
      this.rememberCourses(result.courses);
      if (result.failedTerms.length === 0) {
        this.allTermsCatalogLoaded = true;
      }
      const missed = result.failedTerms.map(({term}) => term.label || term.id);
      await this.buildKnowledgeIndexForCourses(result.courses, undefined, false, missed);
    } catch (err) {
      if (session !== this.sessionSeq) return;
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err);
      } else {
        this.toast('获取全部学期课程失败，将仅扫描当前列表', 'warn');
        await this.buildKnowledgeIndexForCourses(this.courses);
      }
    }
  }

  private async buildKnowledgeIndexForCourses(
    targetCourses: CourseItem[],
    onCourseProgress?: (courseIdx: CourseKnowledgeIndex | undefined, progressText: string) => void,
    silentIfUpToDate = false,
    missedTerms: string[] = []
  ): Promise<void> {
    if (this.indexingState.running) {
      this.toast('正在建立索引，请稍候…', 'warn');
      return;
    }
    if (this.isDemo) {
      this.seedDemoKnowledgeIndex();
      onCourseProgress?.(targetCourses[0] ? this.knowledgeIndex[targetCourses[0].teclId] : undefined, '');
      this.toast('演示模式：已完成知识点索引');
      if (this.screen === 'home') {
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (homeSlot) this.refreshHomeMainOnly(homeSlot);
      }
      return;
    }
    if (this.isOfflineMode) {
      onCourseProgress?.(undefined, '');
      if (!silentIfUpToDate) this.toast('当前为离线模式，无法建立或更新云端索引', 'warn');
      return;
    }

    const session = this.sessionSeq;
    const seq = ++this.indexSeq;
    const missed = missedTerms.length ? `未覆盖学期 ${missedTerms.join('、')}，请重试` : '';
    const isSingleCourse = targetCourses.length === 1;
    logDiag('info', 'knowledge-index', `index_started courses=${targetCourses.length} missedTerms=${missedTerms.length}`);
    const notifyHome = () => {
      if (session !== this.sessionSeq) return;
      if (this.screen === 'home') {
        const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
        if (!homeSlot) return;
        if (this.nav === 'courses') {
          if (this.searchQuery.trim().length >= 2) {
            this.refreshHomeMainOnly(homeSlot, false);
          }
        } else if (this.nav === 'settings') {
          const updated = updateSettingsIndexingUI(
            homeSlot,
            computeIndexStats(this.getAllKnownCourses(), this.knowledgeIndex),
            this.indexingState
          );
          if (!updated) {
            renderSettingsView(homeSlot, this.buildSettingsProps());
          }
        }
      }
    };

    const jobs: Array<{ course: CourseItem; lec: LectureItem }> = [];
    const skippedIdsByCourse = new Map<string, string[]>();
    this.indexingState = { running: true, done: 0, total: Math.max(1, targetCourses.length), currentCourseName: '准备课次列表' };
    notifyHome();
    onCourseProgress?.(undefined, '正在读取课次列表…');

    let listFetchFailedCourses = 0;
    try {
      for (const course of targetCourses) {
        if (session !== this.sessionSeq || seq !== this.indexSeq) return;
        let lectures: LectureItem[];
        try {
          lectures = await getLectures(course.teclId);
        } catch (err) {
          if (err instanceof AuthRequiredError) {
            throw err;
          }
          listFetchFailedCourses++;
          continue;
        }
        if (session !== this.sessionSeq || seq !== this.indexSeq) return;
        const existingMap = this.knowledgeIndex[course.teclId]?.lectures ?? {};
        const hasAiLectures = lectures.some(l => l.hasAi);
        const pending = lectures.filter(l => {
          const previous = existingMap[l.courId];
          if (!l.hasAi && hasAiLectures && !previous) {
            upsertLectureInIndex(this.knowledgeIndex, {
              teclId: course.teclId,
              courseName: course.subjName,
              teacherName: course.teacNames,
              courId: l.courId,
              lectureTitle: l.title,
              courBeginTime: l.courBeginTime,
              hasAi: false,
              status: 'empty',
              sourcesChecked: true,
            }, [], []);
            const ids = skippedIdsByCourse.get(course.teclId) ?? [];
            ids.push(l.courId);
            skippedIdsByCourse.set(course.teclId, ids);
            return false;
          }
          if (!isLectureIndexComplete(previous)) return true;
          // Old playback marked one-sided results as complete. Recheck those once.
          return !previous.sourcesChecked && (!previous.transcript?.length || !previous.summary?.length);
        });
        for (const lec of pending) {
          jobs.push({ course, lec });
        }
      }

      if (session !== this.sessionSeq || seq !== this.indexSeq) return;
      for (const [courseId, ids] of skippedIdsByCourse) {
        await this.persistIndex(courseId, ids);
      }
      const skippedCount = [...skippedIdsByCourse.values()].reduce((sum, ids) => sum + ids.length, 0);
      if (skippedCount > 0) {
        logDiag('info', 'knowledge-index', `index_skipped_non_ai count=${skippedCount}`);
      }
      if (jobs.length === 0) {
        logDiag('info', 'knowledge-index', `index_finished jobs=0 skipped=${skippedCount} listFetchFailed=${listFetchFailedCourses}`);
        this.indexingState = { running: false, done: 0, total: 0 };
        const onlyIdx = isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined;
        onCourseProgress?.(onlyIdx, '');
        notifyHome();
        if (missed) {
          this.toast(missed, 'warn');
        } else if (listFetchFailedCourses > 0) {
          this.toast(`有 ${listFetchFailedCourses} 门课程课次列表读取失败，请稍后重试`, 'warn');
        } else if (!silentIfUpToDate) {
          this.toast('全部课次均已索引完成');
        }
        return;
      }

      this.indexingState = { running: true, done: 0, total: jobs.length, currentCourseName: jobs[0].course.subjName };
      logDiag('info', 'knowledge-index', `index_jobs_ready total=${jobs.length} listFetchFailed=${listFetchFailedCourses}`);
      notifyHome();
      onCourseProgress?.(isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined, `正在建立索引 0/${jobs.length}…`);

      const dirty = new Map<string, string[]>();
      let cursor = 0;
      let done = 0;
      let authExpired = false;
      const concurrency = 4;

      const flushDirty = async () => {
        const batch = [...dirty];
        dirty.clear();
        for (const [courseId, ids] of batch) {
          if (session !== this.sessionSeq || seq !== this.indexSeq) return;
          await this.persistIndex(courseId, ids);
        }
      };

      const worker = async () => {
        while (cursor < jobs.length) {
          if (session !== this.sessionSeq || seq !== this.indexSeq || authExpired) return;
          const job = jobs[cursor++];
          const [trRes, sumRes] = await Promise.all([
            fetchTranscriptDataResult(job.lec.courId),
            fetchAiSummaryResult(job.lec.courId),
          ]);
          if (session !== this.sessionSeq || seq !== this.indexSeq) return;
          if (trRes.authRequired || sumRes.authRequired) {
            authExpired = true;
            return;
          }

          if (authExpired) return;
          this.recordKnowledge(job.course, job.lec, trRes, sumRes);
          const id = job.course.teclId;
          const ids = dirty.get(id) ?? [];
          ids.push(job.lec.courId);
          dirty.set(id, ids);
          done++;
          this.indexingState = {
            running: true,
            done,
            total: jobs.length,
            currentCourseName: job.course.subjName,
          };
          if (done % 4 === 0 || done === jobs.length) {
            logDiag('info', 'knowledge-index', `index_progress done=${done} total=${jobs.length} course=${job.course.teclId}`);
          }
          if (done % 4 === 0 || done === jobs.length) {
            await flushDirty();
            if (session !== this.sessionSeq || seq !== this.indexSeq) return;
            notifyHome();
            onCourseProgress?.(
              isSingleCourse ? this.knowledgeIndex[id] : undefined,
              done < jobs.length ? `正在建立索引 ${done}/${jobs.length}…` : ''
            );
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
      if (session !== this.sessionSeq || seq !== this.indexSeq) return;
      await flushDirty();
      if (session !== this.sessionSeq || seq !== this.indexSeq) return;

      this.indexingState = { running: false, done: 0, total: 0 };
      const finalSingleIdx = isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined;
      onCourseProgress?.(finalSingleIdx, '');
      notifyHome();

      if (authExpired) {
        logDiag('warn', 'knowledge-index', `index_stopped auth_expired done=${done} total=${jobs.length}`);
        this.showLoginError(new AuthRequiredError('登录已过期，请重新登录后继续建立索引'));
        return;
      }

      const counts = { indexed: 0, empty: 0, partial: 0, failed: 0, save_failed: 0 };
      for (const {course, lec} of jobs) {
        const status = this.knowledgeIndex[course.teclId]?.lectures[lec.courId]?.status;
        if (status) counts[status]++;
      }
      const { indexed: indexedCount, empty: emptyCount, partial: partialCount,
        failed: failedCount, save_failed: saveFailedCount } = counts;
      const parts: string[] = [];
      if (missed) parts.push(missed);
      if (indexedCount > 0) parts.push(`成功 ${indexedCount} 节`);
      if (emptyCount > 0) parts.push(`无内容 ${emptyCount} 节`);
      if (partialCount > 0) parts.push(`部分成功 ${partialCount} 节`);
      if (failedCount > 0) parts.push(`失败 ${failedCount} 节（可重试）`);
      if (listFetchFailedCourses > 0) parts.push(`${listFetchFailedCourses} 门课读取失败`);
      if (saveFailedCount > 0) parts.push(`本地保存失败 ${saveFailedCount} 节（可重试）`);
      const tone = missed || failedCount > 0 || saveFailedCount > 0 || partialCount > 0 || listFetchFailedCourses > 0 ? 'warn' : 'ok';
      this.toast(`索引更新完成：${parts.join('，') || '无新增'}`, tone);
      logDiag(tone === 'warn' ? 'warn' : 'info', 'knowledge-index', `index_finished indexed=${indexedCount} empty=${emptyCount} partial=${partialCount} failed=${failedCount} saveFailed=${saveFailedCount}`);
    } catch (err) {
      if (session !== this.sessionSeq || seq !== this.indexSeq) return;
      this.indexingState = { running: false, done: 0, total: 0 };
      onCourseProgress?.(isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined, '');
      notifyHome();
      if (err instanceof AuthRequiredError) {
        this.showLoginError(err);
      } else {
        logDiag('error', 'knowledge-index', `index_failed ${err instanceof Error ? err.message : String(err)}`);
        this.toast('建立索引时遇到网络波动，已完成部分已保存', 'warn');
      }
    }
  }

  private refreshHomeMainOnly(homeSlot: HTMLElement, animateCards = false): void {
    const props = this.buildHomeProps();
    (homeSlot as HTMLElement & { __ftHomeProps?: typeof props }).__ftHomeProps = props;
    updateHomeMain(homeSlot, props, animateCards);
  }

  private updateHomeHeaderForNav(homeSlot: HTMLElement, nav: NavSection): boolean {
    const header = homeSlot.querySelector<HTMLElement>('.ft-home-header');
    if (!header || header.classList.contains('ft-settings-header')) return false;
    const searchWrap = header.querySelector<HTMLElement>('.ft-home-search');
    const termWrap = header.querySelector<HTMLElement>('#homeTermWrap');
    const showSearch = nav !== 'offline';
    const showTermSelector = true;
    if ((showSearch && !searchWrap) || (showTermSelector && !termWrap)) return false;

    const sectionTitle = nav === 'courses'
      ? '我的课程'
      : nav === 'history'
        ? '观看历史'
        : nav === 'favorites'
          ? '我的收藏'
          : nav === 'notes'
            ? '我的笔记'
            : '离线缓存';
    const placeholder = nav === 'history'
      ? '搜索观看历史...'
      : nav === 'favorites'
        ? '搜索收藏的课次、备注...'
        : nav === 'notes'
          ? '搜索笔记内容、课程或节次...'
          : '搜索课程、老师或知识点（如：一致收敛）...';

    header.querySelector('h1')?.replaceChildren(document.createTextNode(sectionTitle));
    header.classList.toggle('ft-home-header-offline', !showSearch);
    searchWrap?.classList.toggle('hidden', !showSearch);
    termWrap?.classList.toggle('hidden', !showTermSelector);
    const searchInput = header.querySelector<HTMLInputElement>('#homeSearchInput');
    if (searchInput) {
      searchInput.value = '';
      searchInput.placeholder = placeholder;
    }
    const termBtn = header.querySelector<HTMLButtonElement>('#homeTermBtn');
    if (termBtn?.getAttribute('aria-expanded') === 'true') termBtn.click();
    return true;
  }

  /** Keep the term control mounted while a course request refreshes the feed. */
  private updateHomeTermSelection(): void {
    const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
    const label = homeSlot?.querySelector<HTMLElement>('#homeTermLabel');
    const menu = homeSlot?.querySelector<HTMLElement>('#homeTermMenu');
    const activeTerm = this.terms.find((term) => term.id === this.selectedTermId);
    if (label) label.textContent = activeTerm?.label ?? '全部学期';
    if (!menu) return;
    menu.querySelectorAll<HTMLButtonElement>('[data-term-opt]').forEach((option) => {
      const selected = option.dataset.termOpt === this.selectedTermId;
      option.setAttribute('aria-selected', String(selected));
      option.classList.toggle('bg-secondary-container', selected);
      option.classList.toggle('text-primary', selected);
      option.classList.toggle('font-medium', selected);
      option.classList.toggle('text-fg-muted', !selected);
      option.classList.toggle('hover:text-fg', !selected);
      option.classList.toggle('hover:bg-surface-highest', !selected);
      const check = option.querySelector<HTMLElement>('[data-term-check]');
      if (check) check.innerHTML = selected ? icons.check(13) : '';
    });
  }

  private refreshHomeContentOnly(animateCards = false): void {
    if (this.screen !== 'home' || this.nav === 'settings') {
      this.render();
      return;
    }
    const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
    if (!homeSlot) {
      this.render();
      return;
    }
    this.refreshHomeMainOnly(homeSlot, animateCards);
  }

  /**
   * Switch the home section in place. Rebuilding the outer app shell on every
   * rail tap caused a visible flash and reset scroll and input state on
   * Android. The rail and content slots are independent, so only those two
   * slots need to be updated for navigation.
   */
  private handleNavSelect(nav: NavSection): void {
    if (this.screen !== 'home') return;
    // A rail tap on the already active section is still a meaningful escape
    // action on touch devices. Close a detached term popover instead of
    // leaving the semester control in its pressed or hover-looking state.
    if (nav === this.nav) {
      const termBtn = this.homeLayer.querySelector<HTMLButtonElement>('#homeTermBtn');
      if (termBtn?.getAttribute('aria-expanded') === 'true') termBtn.click();
      const activeElement = document.activeElement as HTMLElement | null;
      if (activeElement?.matches('#homeSearchInput')) activeElement.blur();
      return;
    }
    const previousNav = this.nav;
    this.nav = nav;
    this.searchQuery = '';
    if (nav === 'notes') void this.refreshAllNotes();

    const railSlot = this.homeLayer.querySelector<HTMLElement>('#railSlot');
    const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
    if (!railSlot || !homeSlot) {
      this.render();
      return;
    }

    this.renderRailSlot(railSlot);
    if (nav === 'settings') {
      renderSettingsView(homeSlot, this.buildSettingsProps());
    } else if (previousNav !== 'settings' && this.updateHomeHeaderForNav(homeSlot, nav)) {
      this.refreshHomeMainOnly(homeSlot, false);
    } else {
      renderHomeView(homeSlot, this.buildHomeProps(), false);
    }
  }

  private renderRailSlot(railSlot: HTMLElement): void {
    const activeDownloads = this.offlineRecords.filter((r) => r.status === 'downloading').length;
    renderRail(railSlot, {
      activeNav: this.nav,
      themeMode: themeController.getMode(),
      resolvedTheme: themeController.getResolved(),
      user: this.user,
      isDemo: this.isDemo,
      activeDownloads,
      onSelectNav: (nav) => this.handleNavSelect(nav),
      onSetTheme: (mode) => this.setTheme(mode),
      onOpenSettings: () => this.openSettingsView(),
      onOpenAccount: () => {
        if (this.isDemo) {
          postNative({ type: 'openLogin' });
        } else {
          this.showAccountDialog();
        }
      },
    });
  }

  private render(): void {
    this.showHomeLayer();
    document.title = '补天云课堂';

    if (this.screen === 'loading') {
      this.homeLayer.innerHTML = `<div class="relative h-full w-full flex flex-col items-center justify-center bg-bg text-fg-muted text-[13px] gap-3">
        <div class="absolute top-0 inset-x-0 h-10 flex items-center justify-end win-drag">${renderWinControlsHtml(false)}</div>
        <div class="w-6 h-6 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
        <span>正在连接补天云课堂...</span>
      </div>`;
      return;
    }

    if (this.screen === 'login') {
      const doneOfflineCount = this.offlineRecords.filter((r) => r.status === 'done').length;
      const lastAcct = this.accountState?.lastActiveAccount;
      renderLoginGate(
        this.homeLayer,
        themeController.getMode(),
        themeController.getResolved(),
        {
          onOpenLogin: () => postNative({ type: 'openLogin' }),
          onEnterDemo: DEMO_ENABLED ? () => void this.enterDemoMode(false) : undefined,
          onEnterOffline:
            lastAcct?.id && doneOfflineCount > 0
              ? () => void this.enterOfflineModeForLastAccount()
              : undefined,
          onSetTheme: (mode) => this.setTheme(mode),
        },
        {
          offlineCount: lastAcct?.id ? doneOfflineCount : 0,
          offlineAccountName: lastAcct?.userName,
          networkOffline: this.networkOfflineOnBoot,
        }
      );
      return;
    }

    if (this.screen === 'home') {
      const prevSettingsScrollTop =
        this.nav === 'settings'
          ? (this.homeLayer.querySelector<HTMLElement>('.ft-settings-main')?.scrollTop ?? 0)
          : 0;
      this.homeLayer.innerHTML = `<div class="ft-home-shell h-full w-full flex bg-bg overflow-hidden">
        <div id="railSlot" class="h-full shrink-0"></div>
        <div id="homeSlot" class="flex-1 min-w-0 h-full overflow-hidden"></div>
      </div>`;

      const railSlot = this.homeLayer.querySelector<HTMLElement>('#railSlot')!;
      const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot')!;
      this.renderRailSlot(railSlot);

      if (this.nav === 'settings') {
        renderSettingsView(homeSlot, this.buildSettingsProps());
        const nextScrollEl = homeSlot.querySelector<HTMLElement>('.ft-settings-main');
        if (nextScrollEl && prevSettingsScrollTop > 0) {
          nextScrollEl.scrollTop = prevSettingsScrollTop;
        }
      } else {
        renderHomeView(homeSlot, this.buildHomeProps());
      }
    }
  }

  private handleAndroidBack(): boolean {
    const modals = document.querySelectorAll('.ft-modal-backdrop:not(.hidden)');
    if (modals.length > 0) {
      const topModal = modals[modals.length - 1] as HTMLElement;
      if (topModal.id === 'pModal' || topModal.id === 'pCourseSearchModal') {
        if (this.player?.closeActiveModal?.()) return true;
        topModal.classList.add('hidden');
        return true;
      }
      topModal.remove();
      return true;
    }
    if (this.screen === 'player') {
      if (this.isFullscreen) {
        postNative({ type: 'toggleFullscreen' });
        return true;
      }
      if (this.player?.isTransitioning()) {
        this.openSeq++;
        this.destroyPlayer();
        this.screen = 'home';
        this.render();
        return true;
      }
      this.screen = 'home';
      this.render();
      this.showMiniPlayer();
      return true;
    }
    if (this.screen === 'home' && this.nav !== 'courses') {
      this.nav = 'courses';
      this.searchQuery = '';
      this.render();
      return true;
    }
    return false;
  }

  private openSettingsView(): void {
    if (this.screen === 'loading' || this.screen === 'login') return;
    // Settings is a full-page task on Android. Keep the floating player out of
    // the way so cards and controls remain reachable in portrait.
    if (isAndroidPlatform()) this.dismissMiniPlayer(false);
    if (this.screen === 'player') {
      if (isAndroidPlatform()) {
        this.player?.pauseForBackground();
      }
      this.screen = 'home';
      this.nav = 'settings';
      this.render();
      if (!isAndroidPlatform()) this.showMiniPlayer();
      return;
    }
    if (this.screen === 'home') {
      this.handleNavSelect('settings');
    }
  }

  private maybeShowFirstRunOnboarding(): void {
    if (this.isDemo || this.prefs.onboardingCompleted || this.onboardingShownThisSession) return;
    this.onboardingShownThisSession = true;
    window.setTimeout(() => {
      if (this.screen !== 'home' || this.prefs.onboardingCompleted) return;
      this.openOnboarding();
    }, 320);
  }

  private openOnboarding(): void {
    const stats = computeIndexStats(this.courses, this.knowledgeIndex, undefined, { scopeToCourses: true });
    openOnboardingModal({
      indexedLectures: stats.indexedLectures,
      totalLectures: stats.totalLectures,
      indexingRunning: this.indexingState.running,
      isDemo: this.isDemo,
      onStartIndexing: () => {
        void this.buildKnowledgeIndexForCourses(this.courses);
      },
      onComplete: () => {
        if (!this.prefs.onboardingCompleted) {
          this.prefs.onboardingCompleted = true;
          void saveSharedPrefs({ onboardingCompleted: true });
        }
      },
    });
  }

  private ensureOfflineCacheDirLoaded(): void {
    if (this.isDemo || !this.user || this.offlineCacheDirLoaded || this.offlineCacheDirLoading) return;
    const session = this.sessionSeq;
    this.offlineCacheDirLoading = true;
    void getOfflineCacheDir()
      .then((info) => {
        if (session !== this.sessionSeq) return;
        this.offlineCacheDir = info;
        this.offlineCacheDirLoaded = true;
        if (this.screen === 'home' && this.nav === 'settings') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
        }
      })
      .catch(() => {
        // Keep fallback copy silently
      })
      .finally(() => {
        if (session === this.sessionSeq) {
          this.offlineCacheDirLoading = false;
        }
      });
  }

  private triggerCheckUpdate(): void {
    if (!isNativeHost()) {
      this.toast('桌面客户端中支持自动检查更新', 'warn');
      return;
    }
    this.updateState = { ...this.updateState, status: 'checking', currentVersion: this.updateState.currentVersion || APP_VERSION, message: undefined };
    const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
    if (this.screen === 'home' && this.nav === 'settings' && homeSlot) {
      updateSettingsUpdateUI(homeSlot, this.updateState, () => this.triggerDownloadUpdate());
    }
    postNative({ type: 'checkUpdate' });
  }

  private triggerDownloadUpdate(): void {
    if (!isNativeHost()) return;
    this.updateState = { ...this.updateState, status: 'downloading', message: undefined };
    const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
    if (this.screen === 'home' && this.nav === 'settings' && homeSlot) {
      updateSettingsUpdateUI(homeSlot, this.updateState, () => this.triggerDownloadUpdate());
    }
    postNative({ type: 'downloadUpdate' });
  }

  private buildSettingsProps(): SettingsViewProps {
    const session = this.sessionSeq;
    this.ensureAllTermsCatalogForSettings();
    this.ensureOfflineCacheDirLoaded();
    const doneOffline = this.offlineRecords.filter((r) => r.status === 'done');
    const offlineBytes = doneOffline.reduce((acc, r) => acc + (r.totalBytes || r.receivedBytes || 0), 0);
    return {
      prefs: this.prefs,
      resolvedTheme: themeController.getResolved(),
      user: this.user,
      isDemo: this.isDemo,
      indexStats: computeIndexStats(this.getAllKnownCourses(), this.knowledgeIndex),
      indexingState: this.indexingState,
      offlineCount: doneOffline.length,
      offlineBytes,
      notesCount: this.allNotes.length,
      offlineCacheDir: this.offlineCacheDir,
      updateState: this.updateState,
      onCheckUpdate: () => this.triggerCheckUpdate(),
      onDownloadUpdate: () => this.triggerDownloadUpdate(),
      onSetTheme: (mode) => {
        this.setTheme(mode);
        if (this.screen === 'home' && this.nav === 'settings') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
        }
      },
      onUpdatePrefs: (patch) => {
        if (session !== this.sessionSeq) return;
        this.prefs = { ...this.prefs, ...patch };
        this.persistPrefs();
        if (patch.videoPreload !== undefined) {
          this.player?.setVideoPreload(patch.videoPreload !== false);
        }
        if (this.screen === 'home' && this.nav === 'settings') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
        }
        this.toast('设置已保存');
      },
      onBuildAllKnowledgeIndex: () => {
        void this.buildAllTermsKnowledgeIndex();
      },
      onClearKnowledgeIndex: () => {
        if (session !== this.sessionSeq) return;
        if (this.isDemo) {
          this.knowledgeIndex = {};
          this.toast('演示模式：已清空演示索引（未影响真实数据）');
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot && this.nav === 'settings') {
            renderSettingsView(homeSlot, this.buildSettingsProps());
          }
          return;
        }
        this.indexSeq++;
        this.indexRevision++;
        this.indexingState = { running: false, done: 0, total: 0 };
        void Promise.all(this.indexWrites.values()).then(() =>
          session === this.sessionSeq && clearSearchIndex()
        ).then((ok) => {
          if (session !== this.sessionSeq) return;
          if (ok) {
            this.knowledgeIndex = {};
            this.toast('已清空本地知识点索引');
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot && this.nav === 'settings') {
              renderSettingsView(homeSlot, this.buildSettingsProps());
            }
          } else {
            this.toast('清空索引失败，请重试', 'error');
          }
        });
      },
      onOpenOfflineFolder: () => {
        void openOfflineFolder().then((ok) => {
          if (!ok) this.toast('无法打开缓存文件夹', 'warn');
        });
      },
      onNavigateOffline: () => {
        this.handleNavSelect('offline');
      },
      onPickOfflineCacheDir: () => {
        if (this.isDemo) {
          this.toast('演示模式：登录后即可自定义缓存目录', 'warn');
          return;
        }
        void pickOfflineCacheDir()
          .then((info) => {
            if (session !== this.sessionSeq) return;
            if (info.cancelled) return;
            this.offlineCacheDir = info;
            this.offlineCacheDirLoaded = true;
            if (this.screen === 'home' && this.nav === 'settings') {
              const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
              if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
            }
            this.toast('已更新离线视频缓存目录');
          })
          .catch((err) => {
            if (session !== this.sessionSeq) return;
            logDiag('error', 'cache-dir', err instanceof Error ? err.message : 'pick failed');
            this.toast(err instanceof Error ? err.message : '更改缓存目录失败', 'error');
          });
      },
      onResetOfflineCacheDir: () => {
        if (this.isDemo) return;
        void resetOfflineCacheDir()
          .then((info) => {
            if (session !== this.sessionSeq) return;
            this.offlineCacheDir = info;
            this.offlineCacheDirLoaded = true;
            if (this.screen === 'home' && this.nav === 'settings') {
              const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
              if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
            }
            this.toast('已恢复默认缓存目录');
          })
          .catch((err) => {
            if (session !== this.sessionSeq) return;
            logDiag('error', 'cache-dir', err instanceof Error ? err.message : 'reset failed');
            this.toast(err instanceof Error ? err.message : '恢复默认目录失败', 'error');
          });
      },
      onExportDiagnostics: () => {
        void exportDiagnosticLogs({
          theme: themeController.getMode(),
          screen: `${this.screen}:${this.nav}`,
          isDemo: this.isDemo,
          offlineCount: doneOffline.length,
        })
          .then((res) => {
            if (res.cancelled) return;
            this.toast(res.saved ? '已导出脱敏诊断日志' : '导出诊断日志失败', res.saved ? 'ok' : 'warn');
          })
          .catch((err) => {
            this.toast(err instanceof Error ? err.message : '导出诊断日志失败', 'error');
          });
      },
      onOpenOnboarding: () => this.openOnboarding(),
      onRelogin: () => postNative({ type: 'openLogin' }),
      onLogout: () => {
        this.performLogout();
      },
      onNotify: (msg) => this.toast(msg),
    };
  }

  private showAccountDialog(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'fixed inset-0 z-50 ft-modal-backdrop flex items-center justify-center p-6';
    backdrop.innerHTML = `
      <div class="w-full max-w-[340px] rounded-2xl bg-surface-container border border-hairline shadow-2xl p-5 space-y-4 ft-modal-panel">
        <div class="space-y-1">
          <div class="text-[15px] font-semibold text-fg">${escapeHtml(this.user?.userName ?? '已登录')}</div>
          <div class="text-[12px] text-fg-muted">${escapeHtml(this.user?.orgaName ?? '南京航空航天大学')} · 会话有效</div>
        </div>
        <div class="space-y-2 pt-1">
          ${isAndroidPlatform() ? '<button id="accSettings" type="button" class="ft-press w-full py-2 rounded-full bg-surface-high text-fg text-[13px] font-medium hover:opacity-90">打开设置</button>' : ''}
          <button id="accRelogin" type="button" class="ft-press w-full py-2 rounded-full bg-surface-high text-fg text-[13px] font-medium hover:opacity-90">重新登录</button>
          <button id="accLogout" type="button" class="ft-press w-full py-2 rounded-full bg-surface-high text-danger text-[13px] font-medium hover:opacity-90">退出登录</button>
          <button id="accClose" type="button" class="w-full py-1.5 text-[12px] text-fg-muted hover:text-fg">关闭</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    backdrop.querySelector('#accClose')?.addEventListener('click', () => backdrop.remove());
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.remove();
    });
    backdrop.querySelector('#accSettings')?.addEventListener('click', () => {
      backdrop.remove();
      this.openSettingsView();
    });
    backdrop.querySelector('#accRelogin')?.addEventListener('click', () => {
      backdrop.remove();
      postNative({ type: 'openLogin' });
    });
    backdrop.querySelector('#accLogout')?.addEventListener('click', () => {
      backdrop.remove();
      this.performLogout();
    });
  }
}

const appRoot = typeof document !== 'undefined' && document.getElementById('app');
if (appRoot) {
  new FeitianApp(appRoot);
}
