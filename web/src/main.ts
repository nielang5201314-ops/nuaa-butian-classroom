import './styles/tokens.css';
import type {
  AppPrefs,
  CourseItem,
  LectureItem,
  NavSection,
  OfflineRecord,
  TermInfo,
  UserInfo,
  WatchProgressEntry,
} from './types/api.ts';
import {
  AuthRequiredError,
  createNote,
  DEFAULT_PREFS,
  deleteNote,
  downloadPdfFile,
  exportMarkdownFile,
  getAiSummary,
  getCourseList,
  getCourseware,
  getCurrentUser,
  getHeatmap,
  getLastPlayCourId,
  getLectures,
  getOfflineRecords,
  getRecentWatchRecords,
  getTerms,
  getTranscript,
  getVodDetail,
  loadNotes,
  loadPrefs,
  removeOfflineRecord,
  savePrefs,
  sendKeepAlive,
  startOfflineDownload,
} from './services/api.ts';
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
import { postNative, themeController, themeModeLabel } from './services/theme.ts';
import { renderLoginGate } from './components/LoginGate.ts';
import { renderRail } from './components/Rail.ts';
import { renderHomeView } from './components/HomeView.ts';
import { PlayerController } from './components/PlayerView.ts';

type Screen = 'loading' | 'login' | 'home' | 'player';

class FeitianApp {
  private root: HTMLElement;
  private screen: Screen = 'loading';
  private prefs: AppPrefs = { ...DEFAULT_PREFS };
  private isDemo = false;
  private user: UserInfo | null = null;
  private terms: TermInfo[] = [];
  private selectedTermId = '';
  private courses: CourseItem[] = [];
  private serverHistory: WatchProgressEntry[] = [];
  private offlineRecords: OfflineRecord[] = [];
  private nav: NavSection = 'courses';
  private searchQuery = '';
  private homeLoading = false;
  private player: PlayerController | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: number | null = null;
  private offlinePollTimer: number | null = null;
  private keepAliveTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.setupToast();

    // Sync theme changes across UI & active player
    themeController.onChange((_mode, resolved) => {
      if (this.player) {
        this.player.updateTheme(resolved);
      } else {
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
      }
    };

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
    el.className = 'pointer-events-none fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] opacity-0 transition-opacity duration-200';
    el.innerHTML = `<div class="px-4 py-2 rounded-full text-[12px] font-medium shadow-xl border border-hairline bg-surface-high text-fg flex items-center gap-2">
      <span id="ftToastDot" class="w-2 h-2 rounded-full bg-primary"></span>
      <span id="ftToastText"></span>
    </div>`;
    document.body.appendChild(el);
    this.toastEl = el;
  }

  private toast(msg: string, tone: 'ok' | 'warn' | 'error' = 'ok'): void {
    if (!this.toastEl) return;
    const dot = this.toastEl.querySelector<HTMLElement>('#ftToastDot');
    const txt = this.toastEl.querySelector<HTMLElement>('#ftToastText');
    if (dot) {
      dot.style.background =
        tone === 'error' ? 'var(--danger)' : tone === 'warn' ? 'var(--warning)' : 'var(--success)';
    }
    if (txt) txt.textContent = msg;
    this.toastEl.classList.remove('opacity-0');
    this.toastEl.classList.add('opacity-100');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl?.classList.remove('opacity-100');
      this.toastEl?.classList.add('opacity-0');
    }, 2400);
  }

  private async initWithDemo(openPlayer: boolean, themeOverride: AppPrefs['theme'] | null): Promise<void> {
    this.prefs = await loadPrefs();
    if (themeOverride === 'dark' || themeOverride === 'light' || themeOverride === 'system') {
      this.prefs.theme = themeOverride;
    }
    themeController.setMode(this.prefs.theme, true);
    this.enterDemoMode(openPlayer);
  }

  private async bootstrapSession(): Promise<void> {
    this.destroyPlayer();
    this.prefs = await loadPrefs();
    themeController.setMode(this.prefs.theme, true);
    this.screen = 'loading';
    this.render();

    try {
      this.user = await getCurrentUser();
      this.isDemo = false;
      this.terms = await getTerms();
      const current = this.terms.find((t) => t.currentTerm) ?? this.terms[0];
      this.selectedTermId = current?.id ?? '';
      const [offline, srvHist] = await Promise.all([getOfflineRecords(), getRecentWatchRecords()]);
      this.offlineRecords = offline;
      this.serverHistory = srvHist;
      this.screen = 'home';
      this.render();
      if (this.selectedTermId) {
        await this.loadCoursesForTerm(this.selectedTermId);
      }
      this.startOfflinePolling();
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.render();
      } else {
        this.screen = 'login';
        this.render();
      }
    }
  }

  private enterDemoMode(openPlayer = false): void {
    this.isDemo = true;
    this.user = DEMO_USER;
    this.terms = DEMO_TERMS;
    this.selectedTermId = DEMO_TERMS[0].id;
    this.offlineRecords = [...DEMO_OFFLINE];
    if (!this.prefs.favorites.length) {
      this.prefs.favorites = ['demo-dlcp', 'demo-aero'];
    }
    this.courses = DEMO_COURSES.filter((c) => c.acteId === this.selectedTermId);
    this.screen = 'home';
    this.render();
    if (openPlayer && this.courses[0]) {
      void this.openCourse(this.courses[0]);
    }
  }

  private async loadCoursesForTerm(termId: string): Promise<void> {
    if (this.isDemo) {
      this.courses = DEMO_COURSES.filter((c) => c.acteId === termId);
      this.render();
      return;
    }
    this.homeLoading = true;
    this.render();
    try {
      this.courses = await getCourseList(termId, this.prefs.watchProgress);
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.toast('登录已过期，请重新扫码登录', 'warn');
      } else {
        this.toast('获取课程列表失败，请检查校园网或 VPN', 'error');
      }
    } finally {
      this.homeLoading = false;
      this.render();
    }
  }

  private startOfflinePolling(): void {
    if (this.offlinePollTimer !== null) window.clearInterval(this.offlinePollTimer);
    this.offlinePollTimer = window.setInterval(async () => {
      if (this.isDemo) return;
      const prevDownloading = this.offlineRecords.some((r) => r.status === 'downloading');
      if (!prevDownloading && this.nav !== 'offline') return;
      const next = await getOfflineRecords();
      this.offlineRecords = next;
      if (this.screen === 'home' && this.nav === 'offline') {
        this.render();
      }
    }, 2000);
  }

  private setTheme(mode: AppPrefs['theme']): void {
    this.prefs.theme = mode;
    themeController.setMode(mode, true);
    void savePrefs(this.prefs);
    this.toast(`外观已切换为：${themeModeLabel(mode)}`);
  }

  private cycleTheme(): void {
    const next = themeController.cycleMode();
    this.prefs.theme = next;
    void savePrefs(this.prefs);
    this.toast(`外观已切换为：${themeModeLabel(next)}`);
  }

  private async toggleFavorite(teclId: string): Promise<void> {
    const set = new Set(this.prefs.favorites);
    if (set.has(teclId)) {
      set.delete(teclId);
      this.toast('已取消收藏');
    } else {
      set.add(teclId);
      this.toast('已收藏并置顶课程');
    }
    this.prefs.favorites = [...set];
    await savePrefs(this.prefs);
    if (this.player) {
      this.player.updateFavorite(set.has(teclId));
    } else {
      this.render();
    }
  }

  private saveProgress(entry: WatchProgressEntry): void {
    this.prefs.watchProgress[entry.courId] = entry;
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
    void savePrefs(this.prefs);
  }

  private destroyPlayer(): void {
    if (this.keepAliveTimer !== null) {
      window.clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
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
    return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async openCourse(
    course: CourseItem,
    preferredCourId?: string,
    offlineLocalUrl?: string,
    offlineSecondaryUrl?: string
  ): Promise<void> {
    this.destroyPlayer();
    this.screen = 'player';
    this.root.innerHTML = `<div class="h-full w-full flex flex-col items-center justify-center bg-bg text-fg-muted text-[13px] gap-3">
      <div class="w-6 h-6 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
      <span>正在加载《${course.subjName}》...</span>
    </div>`;

    try {
      if (this.isDemo) {
        const lectures = getDemoLectures(course);
        const lecture = lectures.find((l) => l.courId === preferredCourId) ?? lectures[0];
        const detail = getDemoVodDetail(course, lecture);
        this.mountPlayer(course, lectures, detail, DEMO_TRANSCRIPT, DEMO_HEATMAP, DEMO_NOTES, DEMO_SUMMARY, DEMO_COURSEWARE, offlineLocalUrl, offlineSecondaryUrl);
        return;
      }

      const [lectures, lastCourId] = await Promise.all([
        getLectures(course.teclId),
        preferredCourId ? Promise.resolve(preferredCourId) : getLastPlayCourId(course.teclId),
      ]);
      const targetCourId = preferredCourId || lastCourId || course.latestCourId || lectures[0]?.courId;
      if (!targetCourId) {
        this.toast('该课程暂时没有回放录像', 'warn');
        this.screen = 'home';
        this.render();
        return;
      }

      const [detail, transcript, heatmap, notes, summary, courseware] = await Promise.all([
        getVodDetail(targetCourId, course.teacNames),
        getTranscript(targetCourId),
        getHeatmap(targetCourId),
        loadNotes(targetCourId),
        getAiSummary(targetCourId),
        getCourseware(targetCourId),
      ]);

      this.mountPlayer(course, lectures, detail, transcript, heatmap, notes, summary, courseware, offlineLocalUrl, offlineSecondaryUrl);

      this.keepAliveTimer = window.setInterval(() => {
        void sendKeepAlive(targetCourId);
      }, 60_000);
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.screen = 'login';
        this.render();
        this.toast('登录已过期，请重新扫码登录', 'warn');
      } else {
        this.toast('加载课程回放失败，请稍后重试', 'error');
        this.screen = 'home';
        this.render();
      }
    }
  }

  private mountPlayer(
    course: CourseItem,
    lectures: LectureItem[],
    detail: Awaited<ReturnType<typeof getVodDetail>>,
    transcript: Awaited<ReturnType<typeof getTranscript>>,
    heatmap: Awaited<ReturnType<typeof getHeatmap>>,
    notes: Awaited<ReturnType<typeof loadNotes>>,
    summary: Awaited<ReturnType<typeof getAiSummary>>,
    courseware: Awaited<ReturnType<typeof getCourseware>>,
    offlineLocalUrl?: string,
    offlineSecondaryUrl?: string
  ): void {
    this.player = new PlayerController({
      container: this.root,
      course,
      lectures,
      detail,
      transcript,
      heatmap,
      notes,
      summary,
      courseware,
      isFavorite: this.prefs.favorites.includes(course.teclId),
      isDemo: this.isDemo,
      resolvedTheme: themeController.getResolved(),
      initialLayout: this.prefs.layoutMode,
      initialSpeed: this.prefs.defaultSpeed,
      initialSubtitles: this.prefs.subtitleEnabled,
      initialSidebarOpen: this.prefs.sidebarOpen,
      progressMap: this.prefs.watchProgress,
      offlineLocalUrl,
      offlineSecondaryUrl,
      onBack: () => {
        this.destroyPlayer();
        this.screen = 'home';
        this.render();
      },
      onSwitchLecture: (lec) => {
        void this.openCourse(course, lec.courId);
      },
      onToggleFavorite: () => {
        void this.toggleFavorite(course.teclId);
      },
      onSaveProgress: (entry) => this.saveProgress(entry),
      onLayoutChange: (mode) => {
        this.prefs.layoutMode = mode;
        void savePrefs(this.prefs);
      },
      onSpeedChange: (speed) => {
        this.prefs.defaultSpeed = speed;
        void savePrefs(this.prefs);
      },
      onSubtitleToggle: (enabled) => {
        this.prefs.subtitleEnabled = enabled;
        void savePrefs(this.prefs);
      },
      onSidebarToggle: (open) => {
        this.prefs.sidebarOpen = open;
        void savePrefs(this.prefs);
      },
      onCreateNote: async (payload) => {
        return createNote(detail.courId, payload);
      },
      onDeleteNote: async (noteId) => {
        await deleteNote(detail.courId, noteId);
      },
      onExportMarkdown: async (filename, content) => {
        const saved = await exportMarkdownFile(filename, content);
        if (saved) this.toast('笔记已导出为 Markdown');
      },
      onDownloadPdf: async (file) => {
        if (this.isDemo) {
          this.toast('演示模式：登录后即可下载真实课件');
          return;
        }
        const ok = await downloadPdfFile(file.url, file.name);
        this.toast(ok ? '课件已保存' : '课件下载失败或已取消', ok ? 'ok' : 'warn');
      },
      onOfflineDownload: async ({ viewMode, quality }) => {
        if (this.isDemo) {
          this.toast(`演示模式：已模拟创建「${viewMode === 'ppt' ? '仅 PPT' : viewMode === 'teacher' ? '仅教师/黑板' : '双屏'} · ${quality.toUpperCase()}」缓存任务`);
          return;
        }
        const pptStream = detail.streams.find((s) => s.role === 'ppt');
        const teacherStream = detail.streams.find((s) => s.role === 'teacher');
        const primaryUrl =
          viewMode === 'teacher'
            ? (teacherStream?.rawUrl || pptStream?.rawUrl || '')
            : (pptStream?.rawUrl || teacherStream?.rawUrl || detail.streams[0]?.rawUrl || '');
        const secondaryUrl = viewMode === 'dual' ? teacherStream?.rawUrl : undefined;
        const teacherAudioUrl = viewMode === 'ppt' ? teacherStream?.rawUrl : undefined;

        if (!primaryUrl) {
          this.toast('未找到可缓存的视频地址', 'warn');
          return;
        }
        const rec = await startOfflineDownload({
          courId: detail.courId,
          teclId: course.teclId,
          courseName: detail.subjName || course.subjName,
          lectureTitle: detail.title,
          teacherName: detail.teacherName || course.teacNames,
          primaryUrl,
          secondaryUrl,
          teacherAudioUrl,
          viewMode,
          quality,
        });
        if (rec) {
          this.offlineRecords = [rec, ...this.offlineRecords.filter((r) => r.courId !== rec.courId)];
          this.toast('已加入「离线」缓存队列');
        } else {
          this.toast('启动离线下载失败', 'error');
        }
      },
      onToast: (msg, tone) => this.toast(msg, tone),
      onToggleFullscreen: () => postNative({ type: 'toggleFullscreen' }),
    });
  }

  private render(): void {
    if (this.screen === 'loading') {
      this.root.innerHTML = `<div class="h-full w-full flex flex-col items-center justify-center bg-bg text-fg-muted text-[13px] gap-3">
        <div class="w-6 h-6 rounded-full border-2 border-primary border-t-transparent animate-spin"></div>
        <span>正在连接飞天云课堂...</span>
      </div>`;
      return;
    }

    if (this.screen === 'login') {
      renderLoginGate(this.root, themeController.getMode(), {
        onOpenLogin: () => postNative({ type: 'openLogin' }),
        onEnterDemo: () => this.enterDemoMode(false),
        onCycleTheme: () => this.cycleTheme(),
      });
      return;
    }

    if (this.screen === 'home') {
      const focusedSearch = (document.activeElement as HTMLElement)?.id === 'homeSearchInput';
      const selPos = focusedSearch
        ? (document.activeElement as HTMLInputElement).selectionStart ?? this.searchQuery.length
        : 0;

      this.root.innerHTML = `<div class="h-full w-full flex bg-bg overflow-hidden">
        <div id="railSlot" class="h-full shrink-0"></div>
        <div id="homeSlot" class="flex-1 min-w-0 h-full overflow-hidden"></div>
      </div>`;

      const railSlot = this.root.querySelector<HTMLElement>('#railSlot')!;
      const homeSlot = this.root.querySelector<HTMLElement>('#homeSlot')!;

      renderRail(railSlot, {
        activeNav: this.nav,
        themeMode: themeController.getMode(),
        user: this.user,
        isDemo: this.isDemo,
        onSelectNav: (nav) => {
          this.nav = nav;
          this.searchQuery = '';
          this.render();
        },
        onCycleTheme: () => this.cycleTheme(),
        onOpenAccount: () => {
          if (this.isDemo) {
            postNative({ type: 'openLogin' });
          } else {
            this.showAccountDialog();
          }
        },
      });

      renderHomeView(homeSlot, {
        nav: this.nav,
        terms: this.terms,
        selectedTermId: this.selectedTermId,
        courses: this.courses,
        history: this.getMergedHistory(),
        favorites: new Set(this.prefs.favorites),
        offlineRecords: this.offlineRecords,
        searchQuery: this.searchQuery,
        resolvedTheme: themeController.getResolved(),
        isDemo: this.isDemo,
        loading: this.homeLoading,
        onSelectTerm: (termId) => {
          this.selectedTermId = termId;
          void this.loadCoursesForTerm(termId);
        },
        onSearchChange: (q) => {
          this.searchQuery = q;
          this.render();
        },
        onToggleFavorite: (teclId) => void this.toggleFavorite(teclId),
        onOpenCourse: (course, courId) => void this.openCourse(course, courId),
        onOpenHistoryEntry: (entry) => {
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
        onDeleteHistoryEntry: (courId) => {
          delete this.prefs.watchProgress[courId];
          this.serverHistory = this.serverHistory.filter((h) => h.courId !== courId);
          void savePrefs(this.prefs);
          this.render();
          this.toast('已移除此条观看记录');
        },
        onOpenOffline: (rec) => {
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
        onDeleteOffline: (courId) => {
          void removeOfflineRecord(courId).then(() => {
            this.offlineRecords = this.offlineRecords.filter((r) => r.courId !== courId);
            this.render();
            this.toast('已删除本地缓存');
          });
        },
        onOpenLogin: () => postNative({ type: 'openLogin' }),
      });

      if (focusedSearch) {
        const nextInput = this.root.querySelector<HTMLInputElement>('#homeSearchInput');
        nextInput?.focus();
        nextInput?.setSelectionRange(selPos, selPos);
      }
    }
  }

  private showAccountDialog(): void {
    const backdrop = document.createElement('div');
    backdrop.className = 'fixed inset-0 z-50 ft-modal-backdrop flex items-center justify-center p-6';
    backdrop.innerHTML = `
      <div class="w-full max-w-[340px] rounded-2xl bg-surface-container border border-hairline shadow-2xl p-5 space-y-4 ft-fade-in">
        <div class="space-y-1">
          <div class="text-[15px] font-semibold text-fg">${this.user?.userName ?? '已登录'}</div>
          <div class="text-[12px] text-fg-muted">${this.user?.orgaName ?? '南京航空航天大学'} · 会话有效</div>
        </div>
        <div class="space-y-2 pt-1">
          <button id="accRelogin" type="button" class="w-full py-2 rounded-full bg-surface-high text-fg text-[13px] font-medium hover:opacity-90">重新扫码登录</button>
          <button id="accLogout" type="button" class="w-full py-2 rounded-full bg-surface-high text-danger text-[13px] font-medium hover:opacity-90">退出登录</button>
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
      postNative({ type: 'logout' });
      this.user = null;
      this.screen = 'login';
      this.render();
    });
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new FeitianApp(appRoot);
}
