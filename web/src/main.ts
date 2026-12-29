import './styles/tokens.css';
import type {
  AppPrefs,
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
  exportMarkdownFile,
  exportNotesPdfFile,
  exportTextBatchFiles,
  exportTextFile,
  fetchAiSummaryResult,
  fetchTranscriptDataResult,
  getAiSummary,
  getAllTermsCourseList,
  getCourseList,
  getCourseware,
  getCurrentUser,
  getHeatmap,
  getLastPlayCourId,
  getLectures,
  getNativeAccountState,
  getOfflineRecords,
  getRecentWatchRecords,
  getTerms,
  getTranscriptData,
  getVodDetail,
  loadAllNotes,
  loadNotes,
  loadPrefs,
  loadSearchIndex,
  NetworkUnavailableError,
  openOfflineFolder,
  pauseOfflineDownload,
  removeOfflineRecord,
  resumeOfflineDownload,
  retryOfflineDownload,
  saveCourseSearchIndex,
  savePrefs,
  saveSharedPrefs,
  sendKeepAlive,
  setNativeAccount,
  startOfflineDownload,
  updateNote,
} from './services/api.ts';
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
import { installWinTitlebarHandlers, postNative, renderWinControlsHtml, themeController, themeModeLabel } from './services/theme.ts';
import { renderLoginGate } from './components/LoginGate.ts';
import { renderRail } from './components/Rail.ts';
import { renderHomeView, updateHomeMain } from './components/HomeView.ts';
import { renderSettingsView, updateSettingsIndexingUI, type SettingsViewProps } from './components/SettingsView.ts';
import { openOnboardingModal } from './components/OnboardingModal.ts';
import { PlayerController, renderPlayerLoadingShell } from './components/PlayerView.ts';

type Screen = 'loading' | 'login' | 'home' | 'player';

class FeitianApp {
  private root: HTMLElement;
  private screen: Screen = 'loading';
  private prefs: AppPrefs = { ...DEFAULT_PREFS };
  private isDemo = false;
  private isOfflineMode = false;
  private networkOfflineOnBoot = false;
  private accountState: NativeAccountState | null = null;
  private legacyData: LegacyDataSummary | null = null;
  private sessionSeq = 0;
  private termLoadGuard = new LatestRequestGuard();
  private user: UserInfo | null = null;
  private terms: TermInfo[] = [];
  private selectedTermId = '';
  private courses: CourseItem[] = [];
  private serverHistory: WatchProgressEntry[] = [];
  private offlineRecords: OfflineRecord[] = [];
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
    window.__feitianNativeEvent = (ev) => {
      if (ev.type === 'cycleTheme') {
        this.cycleTheme();
      } else if (ev.type === 'setTheme' && ev.payload && typeof ev.payload === 'string') {
        this.setTheme(ev.payload as AppPrefs['theme']);
      } else if (ev.type === 'reload') {
        void this.bootstrapSession();
      } else if (ev.type === 'openSettings') {
        this.openSettingsView();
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

    // URL query shortcut (?demo=1 for fast visual testing)
    const params = new URLSearchParams(window.location.search);
    if (params.get('demo') === '1') {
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
      <span id="ftToastText" class="whitespace-nowrap"></span>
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
        this.toastActionCb = action.onClick;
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
    this.sessionSeq += 1;
    this.openSeq += 1;
    this.indexSeq += 1;
    this.durationHydrateSeq += 1;
    this.termLoadGuard.invalidate();
    if (this.offlinePollTimer !== null) {
      window.clearInterval(this.offlinePollTimer);
      this.offlinePollTimer = null;
    }
    this.destroyPlayer();
    clearSessionCache();

    this.user = null;
    this.isOfflineMode = false;
    this.terms = [];
    this.selectedTermId = '';
    this.courses = [];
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
    void savePrefs(this.prefs);
  }

  private performLogout(): void {
    this.resetAccountState(true);
    this.networkOfflineOnBoot = false;
    void setNativeAccount({ userId: null, persistLastActive: false, clearLastActive: true });
    postNative({ type: 'logout' });
    this.screen = 'login';
    this.render();
  }

  private async initWithDemo(openPlayer: boolean, themeOverride: AppPrefs['theme'] | null): Promise<void> {
    this.prefs = await loadPrefs().catch(() => ({ ...DEFAULT_PREFS }));
    if (themeOverride === 'dark' || themeOverride === 'light' || themeOverride === 'system') {
      this.prefs.theme = themeOverride;
    }
    themeController.setMode(this.prefs.theme, true);
    await this.enterDemoMode(openPlayer);
  }

  private async bootstrapSession(): Promise<void> {
    this.resetAccountState(true);
    const session = this.sessionSeq;
    this.isDemo = false;
    this.networkOfflineOnBoot = false;
    this.screen = 'loading';
    this.render();

    this.prefs = await loadPrefs().catch(() => ({ ...DEFAULT_PREFS }));
    if (session !== this.sessionSeq) return;
    themeController.setMode(this.prefs.theme, true);

    this.accountState = await getNativeAccountState();
    if (session !== this.sessionSeq) return;

    try {
      const user = await getCurrentUser();
      if (session !== this.sessionSeq) return;

      // Bind native storage to this authenticated school user BEFORE loading any learning data
      this.accountState = await setNativeAccount({
        userId: user.id,
        userName: user.userName,
        orgaName: user.orgaName,
        persistLastActive: true,
        clearLastActive: false,
      });
      if (session !== this.sessionSeq) return;

      this.user = user;
      this.isDemo = false;
      this.isOfflineMode = false;
      this.legacyData = this.accountState?.legacyData ?? null;

      // Reload user-isolated prefs now that native activeUserId is set
      this.prefs = await loadPrefs().catch(() => ({ ...DEFAULT_PREFS }));
      if (session !== this.sessionSeq) return;
      const rawCount = Object.keys(this.prefs.watchProgress || {}).length;
      this.prefs.watchProgress = pruneWatchHistory(this.prefs.watchProgress, MAX_WATCH_HISTORY);
      if (Object.keys(this.prefs.watchProgress).length !== rawCount) {
        this.persistPrefs();
      }
      themeController.setMode(this.prefs.theme, true);

      const apiTerms = await getTerms();
      if (session !== this.sessionSeq) return;
      this.terms = this.withAllTerm(apiTerms);
      const current = apiTerms.find((t) => t.currentTerm) ?? apiTerms[0];
      this.selectedTermId = current?.id ?? 'ALL';
      const [offline, srvHist, searchIdx] = await Promise.all([
        getOfflineRecords(),
        getRecentWatchRecords(),
        loadSearchIndex(),
      ]);
      if (session !== this.sessionSeq) return;
      this.offlineRecords = offline;
      this.serverHistory = srvHist;
      this.knowledgeIndex = searchIdx;
      void this.refreshAllNotes();
      this.screen = 'home';
      this.render();
      if (this.selectedTermId) {
        await this.loadCoursesForTerm(this.selectedTermId);
      }
      if (session !== this.sessionSeq) return;
      this.startOfflinePolling();
      this.maybeShowFirstRunOnboarding();
    } catch (err) {
      if (session !== this.sessionSeq) return;
      if (err instanceof AuthRequiredError) {
        this.networkOfflineOnBoot = false;
        this.screen = 'login';
        this.render();
      } else {
        // Campus network unavailable: distinguish from explicit logout! (P1-03)
        this.networkOfflineOnBoot = err instanceof NetworkUnavailableError || true;
        const lastAcct = this.accountState?.lastActiveAccount;
        if (lastAcct?.id) {
          await setNativeAccount({
            userId: lastAcct.id,
            userName: lastAcct.userName,
            orgaName: lastAcct.orgaName,
            persistLastActive: false,
            clearLastActive: false,
          });
          if (session !== this.sessionSeq) return;
          const offline = await getOfflineRecords();
          if (session !== this.sessionSeq) return;
          this.offlineRecords = offline;
          const doneCount = offline.filter((r) => r.status === 'done').length;
          if (doneCount > 0) {
            await this.enterOfflineModeForLastAccount();
            return;
          }
        }
        this.screen = 'login';
        this.render();
      }
    }
  }

  private async enterOfflineModeForLastAccount(): Promise<void> {
    const lastAcct = this.accountState?.lastActiveAccount;
    if (!lastAcct?.id) {
      this.screen = 'login';
      this.render();
      return;
    }
    this.resetAccountState(true);
    const session = this.sessionSeq;
    this.isDemo = false;
    this.isOfflineMode = true;
    await setNativeAccount({
      userId: lastAcct.id,
      userName: lastAcct.userName,
      orgaName: lastAcct.orgaName,
      persistLastActive: false,
      clearLastActive: false,
    });
    if (session !== this.sessionSeq) return;

    this.user = {
      id: lastAcct.id,
      userName: lastAcct.userName || '离线用户',
      orgaName: lastAcct.orgaName || '本地离线模式',
    };
    const [prefs, offline, searchIdx] = await Promise.all([
      loadPrefs().catch(() => ({ ...DEFAULT_PREFS })),
      getOfflineRecords(),
      loadSearchIndex(),
    ]);
    if (session !== this.sessionSeq) return;
    this.prefs = prefs;
    this.offlineRecords = offline;
    this.knowledgeIndex = searchIdx;
    this.nav = 'offline';
    void this.refreshAllNotes();
    this.screen = 'home';
    this.render();
    this.startOfflinePolling();
    this.toast('当前无法连接校园网，已进入离线缓存模式', 'warn');
  }

  private async enterDemoMode(openPlayer = false): Promise<void> {
    this.resetAccountState(true);
    const session = this.sessionSeq;
    // Unbind active real user in native storage (WITHOUT clearing lastActiveAccount!) so demo can NEVER touch real data!
    await setNativeAccount({ userId: null, persistLastActive: false, clearLastActive: false });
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

  private async loadCoursesForTerm(termId: string): Promise<void> {
    if (this.isDemo) {
      this.courses = termId === 'ALL'
        ? DEMO_COURSES.map((c) => ({ ...c }))
        : DEMO_COURSES.filter((c) => c.acteId === termId).map((c) => ({ ...c }));
      this.render();
      return;
    }
    if (this.isOfflineMode) {
      this.homeLoading = false;
      this.render();
      return;
    }
    const token = this.termLoadGuard.next();
    const session = this.sessionSeq;
    this.homeLoading = true;
    this.render();
    try {
      const nextCourses =
        termId === 'ALL'
          ? await getAllTermsCourseList(this.terms, this.prefs.watchProgress)
          : await getCourseList(termId, this.prefs.watchProgress);
      // Stale request guard (P2-05) & account switch guard (P1-01)
      if (session !== this.sessionSeq || !this.termLoadGuard.isLatest(token)) return;
      this.courses = nextCourses;
      void this.hydrateCourseDurations(this.courses);
    } catch (err) {
      if (session !== this.sessionSeq || !this.termLoadGuard.isLatest(token)) return;
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.toast('登录已过期，请重新登录', 'warn');
      } else {
        this.toast('获取课程列表失败，请检查校园网或 VPN', 'error');
      }
    } finally {
      if (session === this.sessionSeq && this.termLoadGuard.isLatest(token)) {
        this.homeLoading = false;
        this.render();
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
      const next = await getOfflineRecords();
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
            onSelectNav: (nav) => {
              this.nav = nav;
              this.searchQuery = '';
              this.render();
            },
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
      onRemove?.();
    });
    backdrop.querySelector('#rmSave')?.addEventListener('click', () => {
      const val = input.value.trim();
      backdrop.remove();
      onSave(val);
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
    el.innerHTML = `
      <div id="ftMiniVideoSlot" class="w-full h-full cursor-pointer bg-black flex items-center justify-center"></div>
      <div class="ft-mini-controls absolute inset-0 flex flex-col justify-between p-2.5 cursor-pointer" style="background: linear-gradient(180deg, rgba(8,9,12,0.58) 0%, rgba(8,9,12,0.08) 45%, rgba(8,9,12,0.68) 100%);">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div id="ftMiniTitle" class="text-[12px] font-semibold text-white truncate"></div>
            <div id="ftMiniSub" class="text-[12px] text-white/75 truncate"></div>
          </div>
          <button id="ftMiniCloseBtn" type="button" class="w-6 h-6 rounded-full flex items-center justify-center text-white/90 hover:text-white shrink-0" style="background: rgba(0,0,0,0.48);" title="关闭小窗并暂停">
            ${icons.close(13)}
          </button>
        </div>
        <div class="flex items-center justify-between gap-2">
          <button id="ftMiniPlayBtn" type="button" class="w-8 h-8 rounded-full flex items-center justify-center text-white hover:opacity-90" style="background: rgba(24,25,32,0.72);" title="播放 / 暂停">
            ${icons.pause(15)}
          </button>
          <span class="px-2.5 py-1 rounded-full text-[12px] font-medium text-white" style="background: rgba(24,25,32,0.72);">点击返回播放页</span>
        </div>
      </div>
      <div class="pointer-events-none absolute bottom-0 left-0 right-0 h-[3px]" style="background: rgba(255,255,255,0.22);">
        <div id="ftMiniProgress" class="h-full bg-primary" style="width: 0%;"></div>
      </div>
    `;

    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      this.expandFromMiniPlayer();
    });
    el.querySelector('#ftMiniPlayBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.player?.togglePlayExternal();
    });
    el.querySelector('#ftMiniCloseBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.dismissMiniPlayer(true);
    });
    return el;
  }

  private showMiniPlayer(): void {
    if (!this.player) return;
    const slot = this.miniEl.querySelector<HTMLElement>('#ftMiniVideoSlot');
    const titleEl = this.miniEl.querySelector<HTMLElement>('#ftMiniTitle');
    const subEl = this.miniEl.querySelector<HTMLElement>('#ftMiniSub');
    const progEl = this.miniEl.querySelector<HTMLElement>('#ftMiniProgress');
    const playBtn = this.miniEl.querySelector<HTMLButtonElement>('#ftMiniPlayBtn');
    if (!slot) return;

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

    this.player.attachMiniStage(slot, (pct, playing) => {
      if (progEl) progEl.style.width = `${pct}%`;
      if (playBtn) playBtn.innerHTML = playing ? icons.pause(15) : icons.play(15);
    });
  }

  private expandFromMiniPlayer(): void {
    if (!this.player) return;
    this.miniVisible = false;
    this.miniEl.classList.add('hidden');
    this.player.detachMiniStage();
    this.screen = 'player';
    this.showPlayerLayer();
  }

  private dismissMiniPlayer(pauseAudio: boolean): void {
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
    const rawNotes = await loadAllNotes();
    if (session !== this.sessionSeq || this.isDemo) return;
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
        const notes = await loadNotes(matchedOfflineRec.courId).catch(() => []);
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
        loadNotes(targetCourId),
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
      let loadedTr: Awaited<ReturnType<typeof getTranscriptData>> | null = null;
      let loadedSum: Awaited<ReturnType<typeof getAiSummary>> | null = null;
      const syncSearchIdx = () => {
        if (seq !== this.openSeq || this.isDemo) return;
        const tr = loadedTr?.paragraphs ?? [];
        const sum = loadedSum ?? [];
        if (!tr.length && !sum.length) return;
        const updated = upsertLectureInIndex(
          this.knowledgeIndex,
          {
            teclId: course.teclId,
            courseName: detail.subjName || course.subjName,
            teacherName: detail.teacherName || course.teacNames,
            courId: detail.courId,
            lectureTitle: detail.title,
            courBeginTime: detail.beginTime,
            hasAi: true,
          },
          tr,
          sum
        );
        void saveCourseSearchIndex(course.teclId, updated);
        this.player?.updateCourseKnowledgeIndex(updated);
      };

      if (!prefetchedLectures) {
        void getLectures(course.teclId)
          .then((list) => {
            if (seq === this.openSeq) this.player?.setLectures(list);
          })
          .catch(() => {
            if (seq === this.openSeq) this.player?.setLectures([]);
          });
      }
      void getTranscriptData(targetCourId)
        .then((trData) => {
          loadedTr = trData;
          if (seq === this.openSeq) {
            this.player?.setTranscriptData(trData.paragraphs, trData.cues);
            syncSearchIdx();
          }
        })
        .catch(() => {
          if (seq === this.openSeq) this.player?.setTranscriptData([], []);
        });
      void getHeatmap(targetCourId)
        .then((hm) => {
          if (seq === this.openSeq) this.player?.setHeatmap(hm);
        })
        .catch(() => { /* ignore */ });
      void getAiSummary(targetCourId)
        .then((sum) => {
          loadedSum = sum;
          if (seq === this.openSeq) {
            this.player?.setSummary(sum);
            syncSearchIdx();
          }
        })
        .catch(() => {
          if (seq === this.openSeq) this.player?.setSummary([]);
        });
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
        this.screen = 'login';
        this.render();
        this.toast('登录已过期，请重新登录', 'warn');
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
        const notes = await loadNotes(offRec.courId).catch(() => []);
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
        loadNotes(lec.courId),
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

      let loadedTr: Awaited<ReturnType<typeof getTranscriptData>> | null = null;
      let loadedSum: Awaited<ReturnType<typeof getAiSummary>> | null = null;
      const syncSearchIdx = () => {
        if (seq !== this.openSeq || this.isDemo) return;
        const tr = loadedTr?.paragraphs ?? [];
        const sum = loadedSum ?? [];
        if (!tr.length && !sum.length) return;
        const updated = upsertLectureInIndex(
          this.knowledgeIndex,
          {
            teclId: course.teclId,
            courseName: detail.subjName || course.subjName,
            teacherName: detail.teacherName || course.teacNames,
            courId: detail.courId,
            lectureTitle: detail.title,
            courBeginTime: detail.beginTime,
            hasAi: true,
          },
          tr,
          sum
        );
        void saveCourseSearchIndex(course.teclId, updated);
        this.player?.updateCourseKnowledgeIndex(updated);
      };

      void getTranscriptData(detail.courId)
        .then((tr) => {
          loadedTr = tr;
          if (seq === this.openSeq) {
            this.player?.setTranscriptData(tr.paragraphs, tr.cues);
            syncSearchIdx();
          }
        })
        .catch(() => { if (seq === this.openSeq) this.player?.setTranscriptData([], []); });
      void getHeatmap(detail.courId)
        .then((hm) => { if (seq === this.openSeq) this.player?.setHeatmap(hm); })
        .catch(() => { /* ignore */ });
      void getAiSummary(detail.courId)
        .then((sum) => {
          loadedSum = sum;
          if (seq === this.openSeq) {
            this.player?.setSummary(sum);
            syncSearchIdx();
          }
        })
        .catch(() => { if (seq === this.openSeq) this.player?.setSummary([]); });
      void getCourseware(detail.courId)
        .then((cw) => { if (seq === this.openSeq) this.player?.setCourseware(cw); })
        .catch(() => { if (seq === this.openSeq) this.player?.setCourseware([]); });

      this.keepAliveTimer = window.setInterval(() => {
        void sendKeepAlive(detail.courId);
      }, 60_000);
    } catch (err) {
      if (seq !== this.openSeq) return;
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.render();
        this.toast('登录已过期，请重新登录', 'warn');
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
        void this.switchLectureInPlace(course, lec, seekSec);
      },
      onEnsureCourseKnowledgeIndex: async (forceNotify = false) => {
        await this.buildKnowledgeIndexForCourses(
          [course],
          (courseIdx, text) => {
            if (this.player && this.activeCourId) {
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
      onSaveProgress: (entry) => this.saveProgress(entry),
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
      onCreateNote: async (payload) => {
        const courId = this.player?.getLoadedCourId() || this.activeCourId || detail.courId;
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
        const note = await createNote(courId, payload);
        void this.refreshAllNotes();
        return note;
      },
      onUpdateNote: async (noteId, text) => {
        const courId = this.player?.getLoadedCourId() || this.activeCourId || detail.courId;
        if (this.isDemo) {
          const existing = this.allNotes.find((n) => n.id === noteId);
          if (existing) existing.text = text;
          return;
        }
        await updateNote(courId, noteId, text);
        const existing = this.allNotes.find((n) => n.id === noteId);
        if (existing) existing.text = text;
      },
      onDeleteNote: async (noteId) => {
        const courId = this.player?.getLoadedCourId() || this.activeCourId || detail.courId;
        if (this.isDemo) {
          this.allNotes = this.allNotes.filter((n) => n.id !== noteId);
          return;
        }
        await deleteNote(courId, noteId);
        this.allNotes = this.allNotes.filter((n) => n.id !== noteId);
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
        if (this.isDemo) {
          this.toast('演示模式：登录后即可下载真实课件');
          return;
        }
        const ok = await downloadPdfFile(file.url, file.name);
        this.toast(ok ? '课件已保存' : '课件下载失败或已取消', ok ? 'ok' : 'warn');
      },
      onBatchOfflineDownload: async (lectures, { viewMode, quality }) => {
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
        const concurrency = 3;
        let idx = 0;
        const worker = async () => {
          while (idx < pending.length) {
            const lec = pending[idx++];
            try {
              const d = await getVodDetail(lec.courId, course.teacNames);
              const pptStream = d.streams.find((s) => s.role === 'ppt');
              const teacherStream = d.streams.find((s) => s.role === 'teacher');
              const isSingle = d.streams.length <= 1;
              const effectiveView: OfflineViewMode = isSingle
                ? (pptStream ? 'ppt' : 'teacher')
                : viewMode;
              const primaryUrl =
                effectiveView === 'teacher'
                  ? (teacherStream?.rawUrl || pptStream?.rawUrl || d.streams[0]?.rawUrl || '')
                  : (pptStream?.rawUrl || teacherStream?.rawUrl || d.streams[0]?.rawUrl || '');
              if (!primaryUrl) {
                failed++;
                continue;
              }
              const rec = await startOfflineDownload({
                courId: d.courId,
                teclId: course.teclId,
                courseName: d.subjName || course.subjName,
                lectureTitle: d.title || lec.title,
                teacherName: d.teacherName || course.teacNames,
                primaryUrl,
                secondaryUrl: effectiveView === 'dual' ? teacherStream?.rawUrl : undefined,
                teacherAudioUrl: effectiveView === 'ppt' ? teacherStream?.rawUrl : undefined,
                courBeginTime: lec.courBeginTime,
                durationSec: lec.durationSec || d.durationSec,
                viewMode: effectiveView,
                quality,
              });
              if (rec) {
                this.offlineRecords = [rec, ...this.offlineRecords.filter((r) => r.courId !== rec.courId)];
                queued++;
              } else {
                failed++;
              }
            } catch {
              failed++;
            }
          }
        };

        this.toast(`正在加入 ${pending.length} 节下载队列...`, 'ok');
        await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
        const skipped = lectures.length - pending.length;
        const msg =
          queued > 0
            ? `已加入 ${queued} 节下载队列${skipped > 0 ? `（跳过 ${skipped} 节）` : ''}${failed > 0 ? `，${failed} 节失败` : ''}`
            : `未能加入下载队列（${failed} 节失败）`;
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
          while (idx < sorted.length) {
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
            doneCount++;
            if (doneCount < sorted.length && doneCount % 2 === 0) {
              this.toast(`正在获取字幕 ${doneCount}/${sorted.length}...`, 'ok');
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, sorted.length) }, () => worker()));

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
      onClaimLegacyData: () => {
        void claimLegacyData()
          .then(async (res) => {
            if (res.claimed) {
              this.legacyData = res.legacyData ?? null;
              this.prefs = await loadPrefs().catch(() => this.prefs);
              this.offlineRecords = await getOfflineRecords();
              this.knowledgeIndex = await loadSearchIndex();
              await this.refreshAllNotes();
              this.render();
              this.toast(`旧版数据已导入并备份至 ${res.backupDir || 'backup 目录'}`);
            } else {
              this.toast('没有待导入的旧版数据', 'warn');
            }
          })
          .catch((err) => {
            this.toast(err instanceof Error ? err.message : '导入旧版数据失败', 'error');
          });
      },
      onDismissLegacyData: () => {
        void dismissLegacyData().then((ok) => {
          if (ok) {
            this.legacyData = null;
            this.render();
            this.toast('已暂不导入旧版数据，原文件已保留');
          }
        });
      },
      onSelectTerm: (termId: string) => {
        this.selectedTermId = termId;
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
        void openOfflineFolder(fileName).then((ok) => {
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
        if (this.isDemo) {
          const target = this.allNotes.find((n) => n.id === noteId);
          if (target) target.text = text;
          return;
        }
        void updateNote(courId, noteId, text).catch((err) => {
          this.toast(err instanceof Error ? err.message : '保存笔记修改失败', 'error');
        });
      },
      onDeleteGlobalNote: (courId: string, noteId: string) => {
        if (this.isDemo) {
          this.allNotes = this.allNotes.filter((n) => n.id !== noteId);
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已移除此条演示笔记');
          return;
        }
        void deleteNote(courId, noteId)
          .then(() => {
            this.allNotes = this.allNotes.filter((n) => n.id !== noteId);
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已删除该条笔记');
          })
          .catch((err) => {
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
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? { ...r, status: 'paused', stage: '已暂停', speedBytesPerSec: 0 } : r));
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已暂停');
          return;
        }
        void pauseOfflineDownload(courId).then((rec) => {
          if (rec) {
            this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? rec : r));
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已暂停下载');
          }
        });
      },
      onResumeOffline: (courId: string) => {
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? { ...r, status: 'downloading', stage: '下载中' } : r));
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) this.refreshHomeMainOnly(homeSlot);
          this.toast('演示模式：已继续');
          return;
        }
        void resumeOfflineDownload(courId).then((rec) => {
          if (rec) {
            this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? rec : r));
            const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
            if (homeSlot) this.refreshHomeMainOnly(homeSlot);
            this.toast('已继续下载');
          }
        });
      },
      onRetryOffline: (courId: string) => {
        if (this.isDemo) {
          this.toast('演示模式：已模拟重试下载');
          return;
        }
        void retryOfflineDownload(courId)
          .then((rec) => {
            if (rec) {
              this.offlineRecords = this.offlineRecords.map((r) => (r.courId === courId ? rec : r));
              const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
              if (homeSlot) this.refreshHomeMainOnly(homeSlot);
              this.toast('已重新开始下载');
            }
          })
          .catch((err) => {
            this.toast(err instanceof Error ? err.message : '无法直接重试，请从课次目录重新下载', 'warn');
          });
      },
      onDeleteOffline: (courId: string) => {
        if (this.isDemo) {
          this.offlineRecords = this.offlineRecords.filter((r) => r.courId !== courId);
          this.render();
          this.toast('演示模式：已移除演示缓存');
          return;
        }
        void removeOfflineRecord(courId).then(() => {
          this.offlineRecords = this.offlineRecords.filter((r) => r.courId !== courId);
          this.render();
          this.toast('已删除本地缓存');
        });
      },
      onOpenLogin: () => postNative({ type: 'openLogin' }),
    };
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
      const allCourses = realTerms.length > 1
        ? await getAllTermsCourseList(this.terms, this.prefs.watchProgress)
        : this.courses;
      if (session !== this.sessionSeq) return;
      await this.buildKnowledgeIndexForCourses(allCourses.length > 0 ? allCourses : this.courses);
    } catch (err) {
      if (session !== this.sessionSeq) return;
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.render();
        this.toast('登录已过期，请重新登录', 'warn');
      } else {
        this.toast('获取全部学期课程失败，将仅扫描当前列表', 'warn');
        await this.buildKnowledgeIndexForCourses(this.courses);
      }
    }
  }

  private async buildKnowledgeIndexForCourses(
    targetCourses: CourseItem[],
    onCourseProgress?: (courseIdx: CourseKnowledgeIndex | undefined, progressText: string) => void,
    silentIfUpToDate = false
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
    const isSingleCourse = targetCourses.length === 1;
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
            computeIndexStats(this.courses, this.knowledgeIndex),
            this.indexingState
          );
          if (!updated) {
            renderSettingsView(homeSlot, this.buildSettingsProps());
          }
        }
      }
    };

    const jobs: Array<{ course: CourseItem; lec: LectureItem }> = [];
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
        const existingMap = this.knowledgeIndex[course.teclId]?.lectures ?? {};
        const aiLecs = lectures.filter((l) => l.hasAi);
        const pool = aiLecs.length > 0 ? aiLecs : lectures;
        // Include BOTH unindexed lectures AND previously failed/partial/save_failed ones for retry! (P2-04)
        const pending = pool.filter((l) => !isLectureIndexComplete(existingMap[l.courId]));
        for (const lec of pending) {
          jobs.push({ course, lec });
        }
      }

      if (jobs.length === 0) {
        this.indexingState = { running: false, done: 0, total: 0 };
        const onlyIdx = isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined;
        onCourseProgress?.(onlyIdx, '');
        notifyHome();
        if (listFetchFailedCourses > 0) {
          this.toast(`有 ${listFetchFailedCourses} 门课程课次列表读取失败，请稍后重试`, 'warn');
        } else if (!silentIfUpToDate) {
          this.toast('全部课次均已索引完成');
        }
        return;
      }

      this.indexingState = { running: true, done: 0, total: jobs.length, currentCourseName: jobs[0].course.subjName };
      notifyHome();
      onCourseProgress?.(isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined, `正在建立索引 0/${jobs.length}…`);

      const dirtyCourseIds = new Set<string>();
      let cursor = 0;
      let done = 0;
      let indexedCount = 0;
      let emptyCount = 0;
      let partialCount = 0;
      let failedCount = 0;
      let saveFailedCount = 0;
      let authExpired = false;
      const concurrency = 4;

      const flushDirty = async (courseIds: string[]) => {
        for (const cid of courseIds) {
          if (session !== this.sessionSeq || seq !== this.indexSeq) return;
          const idxObj = this.knowledgeIndex[cid];
          if (!idxObj) continue;
          const ok = await saveCourseSearchIndex(cid, idxObj);
          if (!ok) {
            saveFailedCount++;
            // Mark affected lectures save_failed so retry picks them up cleanly
            for (const lec of Object.values(idxObj.lectures)) {
              if (lec.status !== 'failed') {
                lec.status = 'save_failed';
                lec.error = '本地保存索引失败';
              }
            }
          }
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

          const hasContent = trRes.data.paragraphs.length > 0 || sumRes.data.length > 0;
          let lecStatus: 'indexed' | 'empty' | 'partial' | 'failed';
          let lecErr: string | undefined;
          if (trRes.ok && sumRes.ok) {
            if (hasContent) {
              lecStatus = 'indexed';
              indexedCount++;
            } else {
              lecStatus = 'empty';
              emptyCount++;
            }
          } else if (trRes.ok || sumRes.ok) {
            lecStatus = 'partial';
            partialCount++;
            lecErr = trRes.ok ? sumRes.error : trRes.error;
          } else {
            lecStatus = 'failed';
            failedCount++;
            lecErr = trRes.error || sumRes.error || '网络请求失败';
          }

          const updated = upsertLectureInIndex(
            this.knowledgeIndex,
            {
              teclId: job.course.teclId,
              courseName: job.course.subjName,
              teacherName: job.course.teacNames,
              courId: job.lec.courId,
              lectureTitle: job.lec.title,
              courBeginTime: job.lec.courBeginTime,
              hasAi: job.lec.hasAi || hasContent,
              status: lecStatus,
              error: lecErr,
            },
            trRes.data.paragraphs,
            sumRes.data
          );
          dirtyCourseIds.add(job.course.teclId);
          done++;
          this.indexingState = {
            running: true,
            done,
            total: jobs.length,
            currentCourseName: job.course.subjName,
          };
          if (done % 4 === 0 || done === jobs.length) {
            const batch = [...dirtyCourseIds];
            dirtyCourseIds.clear();
            await flushDirty(batch);
            notifyHome();
            onCourseProgress?.(
              isSingleCourse ? updated : undefined,
              done < jobs.length ? `正在建立索引 ${done}/${jobs.length}…` : ''
            );
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
      if (session !== this.sessionSeq || seq !== this.indexSeq) return;
      if (dirtyCourseIds.size > 0) {
        const batch = [...dirtyCourseIds];
        dirtyCourseIds.clear();
        await flushDirty(batch);
      }

      this.indexingState = { running: false, done: 0, total: 0 };
      const finalSingleIdx = isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined;
      onCourseProgress?.(finalSingleIdx, '');
      notifyHome();

      if (authExpired) {
        this.toast('登录已过期，请重新登录后继续建立索引', 'warn');
        this.screen = 'login';
        this.render();
        return;
      }

      const parts: string[] = [];
      if (indexedCount > 0) parts.push(`成功 ${indexedCount} 节`);
      if (emptyCount > 0) parts.push(`无内容 ${emptyCount} 节`);
      if (partialCount > 0) parts.push(`部分成功 ${partialCount} 节`);
      if (failedCount > 0) parts.push(`失败 ${failedCount} 节（可重试）`);
      if (listFetchFailedCourses > 0) parts.push(`${listFetchFailedCourses} 门课读取失败`);
      if (saveFailedCount > 0) parts.push(`本地保存失败 ${saveFailedCount} 门课`);
      const tone = failedCount > 0 || saveFailedCount > 0 || partialCount > 0 || listFetchFailedCourses > 0 ? 'warn' : 'ok';
      this.toast(`索引更新完成：${parts.join('，') || '无新增'}`, tone);
    } catch (err) {
      if (session !== this.sessionSeq || seq !== this.indexSeq) return;
      this.indexingState = { running: false, done: 0, total: 0 };
      onCourseProgress?.(isSingleCourse ? this.knowledgeIndex[targetCourses[0].teclId] : undefined, '');
      notifyHome();
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.render();
        this.toast('登录已过期，请重新登录', 'warn');
      } else {
        this.toast('建立索引时遇到网络波动，已完成部分已保存', 'warn');
      }
    }
  }

  private refreshHomeMainOnly(homeSlot: HTMLElement, animateCards = false): void {
    updateHomeMain(homeSlot, this.buildHomeProps(), animateCards);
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
          onEnterDemo: () => void this.enterDemoMode(false),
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
      this.homeLayer.innerHTML = `<div class="h-full w-full flex bg-bg overflow-hidden">
        <div id="railSlot" class="h-full shrink-0"></div>
        <div id="homeSlot" class="flex-1 min-w-0 h-full overflow-hidden"></div>
      </div>`;

      const railSlot = this.homeLayer.querySelector<HTMLElement>('#railSlot')!;
      const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot')!;
      const activeDownloads = this.offlineRecords.filter((r) => r.status === 'downloading').length;

      renderRail(railSlot, {
        activeNav: this.nav,
        themeMode: themeController.getMode(),
        resolvedTheme: themeController.getResolved(),
        user: this.user,
        isDemo: this.isDemo,
        activeDownloads,
        onSelectNav: (nav) => {
          this.nav = nav;
          this.searchQuery = '';
          if (nav === 'notes') void this.refreshAllNotes();
          this.render();
        },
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

      if (this.nav === 'settings') {
        renderSettingsView(homeSlot, this.buildSettingsProps());
      } else {
        renderHomeView(homeSlot, this.buildHomeProps());
      }
    }
  }

  private openSettingsView(): void {
    if (this.screen === 'loading' || this.screen === 'login') return;
    if (this.screen === 'player') {
      this.screen = 'home';
      this.nav = 'settings';
      this.render();
      this.showMiniPlayer();
      return;
    }
    this.nav = 'settings';
    this.searchQuery = '';
    this.render();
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
    const stats = computeIndexStats(this.courses, this.knowledgeIndex);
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

  private buildSettingsProps(): SettingsViewProps {
    const doneOffline = this.offlineRecords.filter((r) => r.status === 'done');
    const offlineBytes = doneOffline.reduce((acc, r) => acc + (r.totalBytes || r.receivedBytes || 0), 0);
    return {
      prefs: this.prefs,
      resolvedTheme: themeController.getResolved(),
      user: this.user,
      isDemo: this.isDemo,
      indexStats: computeIndexStats(this.courses, this.knowledgeIndex),
      indexingState: this.indexingState,
      offlineCount: doneOffline.length,
      offlineBytes,
      notesCount: this.allNotes.length,
      onSetTheme: (mode) => {
        this.setTheme(mode);
        if (this.screen === 'home' && this.nav === 'settings') {
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot) renderSettingsView(homeSlot, this.buildSettingsProps());
        }
      },
      onUpdatePrefs: (patch) => {
        this.prefs = { ...this.prefs, ...patch };
        this.persistPrefs();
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
        if (this.isDemo) {
          this.knowledgeIndex = {};
          this.toast('演示模式：已清空演示索引（未影响真实数据）');
          const homeSlot = this.homeLayer.querySelector<HTMLElement>('#homeSlot');
          if (homeSlot && this.nav === 'settings') {
            renderSettingsView(homeSlot, this.buildSettingsProps());
          }
          return;
        }
        void clearSearchIndex().then((ok) => {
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
        this.nav = 'offline';
        this.searchQuery = '';
        this.render();
      },
      onOpenOnboarding: () => this.openOnboarding(),
      onRelogin: () => postNative({ type: 'openLogin' }),
      onLogout: () => {
        this.performLogout();
      },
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

const appRoot = document.getElementById('app');
if (appRoot) {
  new FeitianApp(appRoot);
}
