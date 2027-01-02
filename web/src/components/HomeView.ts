import type {
  CourseItem,
  FavoriteLectureEntry,
  LectureNote,
  LegacyDataSummary,
  NavSection,
  OfflineRecord,
  ResolvedTheme,
  TermInfo,
  WatchProgressEntry,
} from '../types/api.ts';
import { escapeHtml, formatBytes, formatCompactHours, formatSpeedBytes, formatTime } from '../utils/format.ts';
import {
  computeIndexStats,
  highlightKnowledgeText,
  searchKnowledgeIndex,
  type CourseKnowledgeIndex,
  type KnowledgeIndexingState,
  type KnowledgeMatchHit,
} from '../services/knowledgeSearch.ts';
import { decorateLocalMediaUrl } from '../services/api.ts';
import { isAndroidPlatform, isWindowsPlatform, renderWinControlsHtml } from '../services/theme.ts';
import { renderCourseCover } from './covers.ts';
import { icons } from './icons.ts';

export interface HomeViewProps {
  nav: NavSection;
  terms: TermInfo[];
  selectedTermId: string;
  courses: CourseItem[];
  history: WatchProgressEntry[];
  favorites: Set<string>;
  favoriteLectures: FavoriteLectureEntry[];
  favGroupMode: 'course' | 'time';
  favCourseFilter: string;
  allNotes: LectureNote[];
  notesGroupMode: 'course' | 'time';
  notesCourseFilter: string;
  courseRemarks: Record<string, string>;
  offlineRecords: OfflineRecord[];
  searchQuery: string;
  knowledgeIndex: Record<string, CourseKnowledgeIndex>;
  indexingState: KnowledgeIndexingState;
  resolvedTheme: ResolvedTheme;
  isDemo: boolean;
  isOfflineMode?: boolean;
  legacyData?: LegacyDataSummary | null;
  loading: boolean;
  onSelectTerm: (termId: string) => void;
  onSearchChange: (q: string) => void;
  onToggleFavorite: (teclId: string) => void;
  onEditCourseRemark: (course: CourseItem) => void;
  onOpenCourse: (course: CourseItem, courId?: string) => void;
  onOpenFavoriteLecture: (fav: FavoriteLectureEntry) => void;
  onEditFavoriteLectureRemark: (fav: FavoriteLectureEntry) => void;
  onRemoveFavoriteLecture: (courId: string) => void;
  onFavGroupModeChange: (mode: 'course' | 'time') => void;
  onFavCourseFilterChange: (courseName: string) => void;
  onOpenHistoryEntry: (entry: WatchProgressEntry) => void;
  onDeleteHistoryEntry: (courId: string) => void;
  onOpenOffline: (record: OfflineRecord) => void;
  onOpenOfflineFolder: (fileName?: string) => void;
  onPauseOffline: (courId: string) => void;
  onResumeOffline: (courId: string) => void;
  onRetryOffline: (courId: string) => void;
  onDeleteOffline: (courId: string) => void;
  onNotesGroupModeChange: (mode: 'course' | 'time') => void;
  onNotesCourseFilterChange: (courseName: string) => void;
  onUpdateGlobalNote: (courId: string, noteId: string, text: string) => void;
  onDeleteGlobalNote: (courId: string, noteId: string) => void;
  onJumpToNote: (note: LectureNote) => void;
  onExportCourseNotesPdf: (courseName: string, notes: LectureNote[]) => void;
  onExportCourseNotesMarkdown: (courseName: string, notes: LectureNote[]) => void;
  onClaimLegacyData?: () => void;
  onDismissLegacyData?: () => void;
  onBuildAllKnowledgeIndex: () => void;
  onJumpToKnowledgeHit: (hit: KnowledgeMatchHit) => void;
  onOpenLogin: () => void;
}

let activeTermAbort: AbortController | null = null;
type HomePropsContainer = HTMLElement & { __ftHomeProps?: HomeViewProps };

/**
 * Renders HomeView with a dedicated 28px macOS titlebar drag strip ABOVE the
 * interactive header bar so NSTitlebarContainerView never intercepts search clicks!
 */
export function renderHomeView(container: HTMLElement, props: HomeViewProps, animateCards = true): void {
  const propsContainer = container as HomePropsContainer;
  propsContainer.__ftHomeProps = props;
  activeTermAbort?.abort();
  activeTermAbort = new AbortController();
  const { signal } = activeTermAbort;

  const sectionTitle =
    props.nav === 'courses'
      ? '我的课程'
      : props.nav === 'history'
        ? '观看历史'
        : props.nav === 'favorites'
          ? '我的收藏'
          : props.nav === 'notes'
            ? '我的笔记'
            : '离线缓存';

  const showTermSelector = true;
  const showSearch = props.nav !== 'offline';
  const activeTerm = props.terms.find((t) => t.id === props.selectedTermId) ?? props.terms[0];
  const activeTermLabel = activeTerm?.label ?? '全部学期';

  container.innerHTML = `
    <div class="ft-app-shell flex-1 min-w-0 h-full flex flex-col bg-bg overflow-hidden">
      <!-- Dedicated 28px macOS window drag strip (keeps controls below completely clickable!) -->
      <div class="ft-mac-drag-strip h-[26px] shrink-0 mac-drag"></div>

      <!-- Interactive Top Bar (A1 single-row frameless header on Windows) -->
      <header class="ft-home-header ft-home-header-grid ft-floating-toolbar ${showSearch ? '' : 'ft-home-header-offline'} ft-glass-toolbar ${isWindowsPlatform() ? 'h-[48px] pl-6 pr-0' : 'h-[52px] px-6'} shrink-0 flex items-center justify-between gap-4 relative z-20 win-drag">
        <div class="ft-home-header-leading flex items-center gap-2.5 shrink-0">
          <h1 class="text-[16px] font-semibold text-fg whitespace-nowrap">${sectionTitle}</h1>
          ${
            props.isDemo
              ? `<button id="homeDemoLoginBtn" type="button" class="mac-no-drag win-no-drag inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[12px] font-medium bg-surface-container text-primary hover:bg-surface-high transition-colors whitespace-nowrap">
                  演示 · 登录
                </button>`
              : props.isOfflineMode
                ? `<button id="homeDemoLoginBtn" type="button" class="mac-no-drag win-no-drag inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[12px] font-medium bg-surface-container text-warning hover:bg-surface-high transition-colors whitespace-nowrap">
                    离线模式 · 重连校园网
                  </button>`
                : ''
          }
        </div>

        ${
          showSearch
            ? `
          <div class="ft-home-search ft-glass-capsule mac-no-drag win-no-drag relative flex-1 max-w-[440px] h-10 rounded-full">
            <span class="absolute left-3.5 top-1/2 -translate-y-1/2 text-fg-subtle pointer-events-none">${icons.search(16)}</span>
            <input
              id="homeSearchInput"
              type="text"
              value="${escapeHtml(props.searchQuery)}"
              placeholder="${props.nav === 'history' ? '搜索观看历史...' : props.nav === 'favorites' ? '搜索收藏的课次、备注...' : props.nav === 'notes' ? '搜索笔记内容、课程或节次...' : '搜索课程、老师或知识点（如：一致收敛）...'}"
              class="ft-field ft-glass-control w-full h-full pl-10 pr-4 rounded-full text-[13px] text-fg placeholder:text-fg-subtle focus:bg-transparent"
            />
          </div>`
            : `<div class="ft-home-spacer flex-1" aria-hidden="true"></div>`
        }

        <div class="ft-home-header-trailing flex items-center gap-2 shrink-0 h-full">
        ${
          showTermSelector
            ? `
          <div class="mac-no-drag win-no-drag relative shrink-0" id="homeTermWrap">
            <button
              id="homeTermBtn"
              type="button"
              aria-haspopup="listbox"
              aria-expanded="false"
              class="ft-glass-control ft-glass-capsule inline-flex items-center justify-center gap-2 h-10 min-w-[180px] px-3.5 rounded-full hover:bg-surface-high transition-colors text-[12px] font-medium text-fg whitespace-nowrap"
            >
              ${icons.calendar(14)}
              <span id="homeTermLabel">${escapeHtml(activeTermLabel)}</span>
              ${icons.chevronDown(13)}
            </button>
            <div
              id="homeTermMenu"
              role="listbox"
              class="hidden ft-popover absolute right-0 top-11 min-w-[200px] max-h-[320px] overflow-y-auto ft-scroll rounded-2xl border border-hairline shadow-xl p-1.5 z-50 space-y-0.5"
            >
              ${props.terms
                .map((t) => {
                  const selected = t.id === props.selectedTermId;
                  return `<button
                    type="button"
                    role="option"
                    aria-selected="${selected}"
                    data-term-opt="${escapeHtml(t.id)}"
                    class="w-full px-3 py-2 rounded-xl text-left text-[12px] flex items-center justify-between gap-3 transition-colors whitespace-nowrap ${
                      selected
                        ? 'bg-secondary-container text-primary font-medium'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-highest'
                    }"
                  >
                    <span data-term-label>${escapeHtml(t.label)}</span>
                    ${selected ? `<span data-term-check>${icons.check(13)}</span>` : '<span data-term-check aria-hidden="true"></span>'}
                  </button>`;
                })
                .join('')}
            </div>
          </div>`
            : isWindowsPlatform() ? '' : `<div class="min-w-[100px]"></div>`
        }
        ${renderWinControlsHtml(showTermSelector)}
        </div>
      </header>

      <!-- Scrollable Main Content (updated independently without touching search input!) -->
      <main id="homeMain" class="flex-1 min-h-0 overflow-y-auto ft-scroll px-6 pb-6 pt-2 space-y-5"></main>
    </div>
  `;

  // Wire persistent header events
  const headerEl = container.querySelector<HTMLElement>('.ft-home-header');
  const searchWrap = container.querySelector<HTMLElement>('.ft-home-search');
  const searchInput = container.querySelector<HTMLInputElement>('#homeSearchInput');
  let isComposing = false;
  if (searchWrap && searchInput) {
    searchWrap.addEventListener('click', (e) => {
      if (e.target !== searchInput) {
        searchInput.focus();
      }
    });
  }
  if (headerEl && searchWrap && searchInput) {
    headerEl.addEventListener('click', (e) => {
      if (e.target === headerEl && !searchWrap.classList.contains('hidden')) {
        searchInput.focus();
      }
    });
  }
  if (searchInput) {
    searchInput.addEventListener('compositionstart', () => {
      isComposing = true;
    });
    searchInput.addEventListener('compositionend', () => {
      isComposing = false;
      const currentProps = propsContainer.__ftHomeProps ?? props;
      currentProps.onSearchChange(searchInput.value);
      updateHomeMain(container, { ...currentProps, searchQuery: searchInput.value }, false);
    });
    searchInput.addEventListener('input', () => {
      if (isComposing) return;
      const currentProps = propsContainer.__ftHomeProps ?? props;
      currentProps.onSearchChange(searchInput.value);
      updateHomeMain(container, { ...currentProps, searchQuery: searchInput.value }, false);
    });
  }

  // Custom UI 2.0 term popover dropdown
  const termBtn = container.querySelector<HTMLButtonElement>('#homeTermBtn');
  const termMenu = container.querySelector<HTMLElement>('#homeTermMenu');
  if (termBtn && termMenu) {
    const termMenuParent = termMenu.parentElement;
    const termMenuAnchor = termMenu.nextSibling;
    let termMenuDetached = false;
    const restoreMenuParent = () => {
      if (!termMenuDetached || !termMenuParent) return;
      termMenuParent.insertBefore(termMenu, termMenuAnchor && termMenuAnchor.parentNode === termMenuParent ? termMenuAnchor : null);
      termMenuDetached = false;
      termMenu.style.removeProperty('position');
      termMenu.style.removeProperty('top');
      termMenu.style.removeProperty('right');
      termMenu.style.removeProperty('left');
      termMenu.style.removeProperty('min-width');
      termMenu.style.removeProperty('z-index');
    };
    const closeMenu = () => {
      termMenu.classList.add('hidden');
      termBtn.setAttribute('aria-expanded', 'false');
      restoreMenuParent();
    };
    termBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = termMenu.classList.contains('hidden');
      if (!willOpen) {
        closeMenu();
        return;
      }
      const rect = termBtn.getBoundingClientRect();
      document.body.appendChild(termMenu);
      termMenuDetached = true;
      termMenu.classList.remove('hidden');
      termMenu.style.position = 'fixed';
      termMenu.style.left = 'auto';
      termMenu.style.right = `${Math.max(12, window.innerWidth - rect.right)}px`;
      termMenu.style.minWidth = `${Math.max(rect.width, 200)}px`;
      termMenu.style.zIndex = '9999';
      const menuHeight = termMenu.getBoundingClientRect().height;
      termMenu.style.top = `${Math.min(rect.bottom + 8, Math.max(12, window.innerHeight - menuHeight - 12))}px`;
      termBtn.setAttribute('aria-expanded', 'true');
    });
    termMenu.querySelectorAll<HTMLButtonElement>('[data-term-opt]').forEach((opt) => {
      opt.addEventListener('click', () => {
        const nextId = opt.dataset.termOpt || '';
        closeMenu();
        const currentProps = propsContainer.__ftHomeProps ?? props;
        if (nextId && nextId !== currentProps.selectedTermId) {
          currentProps.onSelectTerm(nextId);
        }
      });
    });
    document.addEventListener('click', closeMenu, { signal });
    signal.addEventListener('abort', closeMenu, { once: true });
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') closeMenu();
      },
      { signal }
    );
  }

  container.querySelector('#homeDemoLoginBtn')?.addEventListener('click', props.onOpenLogin);

  const mainEl = container.querySelector<HTMLElement>('#homeMain');
  const scrollHeaderEl = container.querySelector<HTMLElement>('.ft-home-header');
  if (mainEl && scrollHeaderEl) {
    const syncHeaderScroll = () => {
      const scrolled = mainEl.scrollTop > 6;
      scrollHeaderEl.classList.toggle('is-scrolled', scrolled);
      mainEl.classList.toggle('ft-scroll-edge-top', scrolled);
    };
    syncHeaderScroll();
    mainEl.addEventListener('scroll', syncHeaderScroll, { passive: true, signal });
  }

  updateHomeMain(container, props, animateCards);
}

export function updateHomeMain(container: HTMLElement, props: HomeViewProps, animateCards = true): void {
  // Keep header callbacks aligned with the latest app state when only the
  // course feed is refreshed during search or term loading.
  (container as HomePropsContainer).__ftHomeProps = props;
  const mainEl = container.querySelector<HTMLElement>('#homeMain');
  if (!mainEl) return;
  const prevProps = (container as HomePropsContainer).__ftHomeProps;
  const sameNav = prevProps?.nav === props.nav;
  const prevScrollTop = sameNav ? mainEl.scrollTop : 0;

  const offlineDoneCourses = new Map<string, Set<string>>();
  for (const r of props.offlineRecords) {
    if (r.status !== 'done' || !r.teclId) continue;
    let set = offlineDoneCourses.get(r.teclId);
    if (!set) {
      set = new Set<string>();
      offlineDoneCourses.set(r.teclId, set);
    }
    set.add(r.courId || r.fileName);
  }
  const offlineDoneCountByCourse = new Map<string, number>();
  for (const [teclId, set] of offlineDoneCourses.entries()) {
    offlineDoneCountByCourse.set(teclId, set.size);
  }

  const q = props.searchQuery.trim().toLowerCase();
  let filtered = [...props.courses];

  if (props.nav === 'favorites') {
    filtered = filtered.filter((c) => props.favorites.has(c.teclId));
  }

  if (q) {
    filtered = filtered.filter((c) => {
      const remark = (props.courseRemarks[c.teclId] || '').toLowerCase();
      return (
        c.subjName.toLowerCase().includes(q) ||
        c.teacNames.toLowerCase().includes(q) ||
        c.clroName.toLowerCase().includes(q) ||
        remark.includes(q)
      );
    });
  }

  filtered.sort((a, b) => Number(props.favorites.has(b.teclId)) - Number(props.favorites.has(a.teclId)));

  const latestHistory = props.history[0] ?? null;
  const resumeCourse =
    (latestHistory && props.courses.find((c) => c.teclId === latestHistory.teclId)) ??
    [...props.courses].find((c) => c.lastProgressSec > 0) ??
    props.courses[0] ??
    null;

  const knowledgeHits =
    props.nav === 'courses' && q.length >= 2
      ? searchKnowledgeIndex(props.knowledgeIndex, props.searchQuery, {
          maxPerLecture: 3,
          maxTotal: 60,
        })
      : [];

  const legacyBanner =
    !props.isDemo && props.legacyData?.hasUnclaimed
      ? `<div class="rounded-2xl bg-surface-container border border-hairline px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0 space-y-0.5">
            <div class="text-[13px] font-semibold text-fg">${props.legacyData.canSupplement ? '检测到可补导的旧版本数据' : '检测到旧版本本地学习数据'}</div>
            <div class="text-[12px] text-fg-muted">
              ${
                props.legacyData.canSupplement
                  ? '上次导入可能存在遗漏或部分失败，仅当前原认领账号可安全合并补导（自动去重，不覆盖新数据）。'
                  : `包含 ${props.legacyData.notesCount} 份笔记、${props.legacyData.offlineCount} 条缓存记录、${props.legacyData.searchIndexCount} 份索引${props.legacyData.hasLearningPrefs ? '及收藏/观看进度' : ''}。导入前会自动创建完整备份，确认后归属到当前账号。`
              }
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${props.legacyData.canSupplement ? '' : '<button type="button" data-legacy-dismiss class="ft-press px-3 py-1.5 rounded-full text-[12px] text-fg-muted hover:text-fg hover:bg-surface-high">暂不导入</button>'}
            <button type="button" data-legacy-claim class="ft-press px-3.5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">${props.legacyData.canSupplement ? '补导遗漏数据' : '导入到当前账号'}</button>
          </div>
        </div>`
      : '';

  const termLoadingPlaceholder =
    props.loading && props.selectedTermId && props.selectedTermId !== 'ALL'
      ? `<div class="min-h-[220px] flex flex-col items-center justify-center px-6 py-10 text-center rounded-2xl bg-surface-container space-y-2 text-[13px] text-fg-muted">正在加载所选学期课程…</div>`
      : null;

  mainEl.innerHTML =
    legacyBanner +
    (props.nav === 'offline'
      ? termLoadingPlaceholder ?? renderOfflineSection(props.offlineRecords, props.courses, props.selectedTermId)
      : props.nav === 'notes'
        ? termLoadingPlaceholder ?? renderNotesSection(props)
        : props.nav === 'history'
        ? termLoadingPlaceholder ?? renderHistorySection(props.history, props.courses, props.searchQuery, props.resolvedTheme, props.selectedTermId)
        : props.nav === 'favorites'
          ? termLoadingPlaceholder ?? renderFavoritesSection(props, filtered, offlineDoneCountByCourse)
          : `
            ${
              resumeCourse && !q
                ? renderResumeBanner(resumeCourse, latestHistory, props.resolvedTheme)
                : ''
            }
            ${
              q.length >= 2
                ? renderKnowledgeSearchSection(props, knowledgeHits)
                : ''
            }
            ${
              props.loading
                ? renderSkeletonGrid()
                : filtered.length === 0
                  ? knowledgeHits.length > 0
                    ? ''
                    : `<div class="py-16 text-center rounded-2xl bg-surface-container text-[13px] text-fg-muted">
                        ${q ? `未找到包含「${escapeHtml(q)}」的课程` : '当前学期暂无课程回放。'}
                      </div>`
                  : `
                    ${
                      q.length >= 2
                        ? `<div class="text-[12px] font-medium text-fg-subtle pt-1">匹配课程（${filtered.length}）</div>`
                        : ''
                    }
                    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-x-5 gap-y-6">
                      ${filtered
                        .map((course, idx) =>
                          renderCard(
                            course,
                            props.favorites.has(course.teclId),
                            offlineDoneCountByCourse.get(course.teclId) ?? 0,
                            props.courseRemarks[course.teclId] || '',
                            props.resolvedTheme,
                            idx,
                            animateCards
                          )
                        )
                        .join('')}
                    </section>
                  `
            }
          `);
  if (sameNav && prevScrollTop > 0) {
    mainEl.scrollTop = prevScrollTop;
  }
  const scrollHeaderEl = container.querySelector<HTMLElement>('.ft-home-header');
  if (scrollHeaderEl) {
    const scrolled = mainEl.scrollTop > 6;
    scrollHeaderEl.classList.toggle('is-scrolled', scrolled);
    mainEl.classList.toggle('ft-scroll-edge-top', scrolled);
  }

  // Wire legacy data migration banner
  mainEl.querySelector('[data-legacy-claim]')?.addEventListener('click', () => {
    props.onClaimLegacyData?.();
  });
  mainEl.querySelector('[data-legacy-dismiss]')?.addEventListener('click', () => {
    props.onDismissLegacyData?.();
  });

  // Wire dynamic main events
  mainEl.querySelectorAll<HTMLButtonElement>('[data-build-knowledge]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onBuildAllKnowledgeIndex();
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-khit-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.khitIdx);
      const hit = knowledgeHits[idx];
      if (hit) props.onJumpToKnowledgeHit(hit);
    });
  });

  mainEl.querySelector('#resumePlayBtn')?.addEventListener('click', () => {
    if (latestHistory && resumeCourse && latestHistory.teclId === resumeCourse.teclId) {
      props.onOpenCourse(resumeCourse, latestHistory.courId);
    } else if (resumeCourse) {
      props.onOpenCourse(resumeCourse, resumeCourse.lastCourId || resumeCourse.latestCourId);
    }
  });

  mainEl.querySelectorAll<HTMLElement>('[data-course-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-fav-btn],[data-remark-btn]')) return;
      const found = props.courses.find((c) => c.teclId === card.dataset.courseId);
      if (found) props.onOpenCourse(found);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-fav-btn]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      props.onToggleFavorite(btn.dataset.favBtn || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-remark-btn]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const found = props.courses.find((c) => c.teclId === btn.dataset.remarkBtn);
      if (found) props.onEditCourseRemark(found);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-favlec-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = props.favoriteLectures.find((x) => x.courId === btn.dataset.favlecPlay);
      if (f) props.onOpenFavoriteLecture(f);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-favlec-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = props.favoriteLectures.find((x) => x.courId === btn.dataset.favlecEdit);
      if (f) props.onEditFavoriteLectureRemark(f);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-favlec-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onRemoveFavoriteLecture(btn.dataset.favlecDel || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-fav-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.favMode === 'time' ? 'time' : 'course';
      if (mode !== props.favGroupMode) props.onFavGroupModeChange(mode);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-fav-course-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextCourse = btn.dataset.favCourseFilter || 'ALL';
      props.onFavCourseFilterChange(nextCourse);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-history-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const entry = props.history.find((h) => h.courId === btn.dataset.historyPlay);
      if (entry) props.onOpenHistoryEntry(entry);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-history-del]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      props.onDeleteHistoryEntry(btn.dataset.historyDel || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = props.offlineRecords.find((r) => r.courId === btn.dataset.offlinePlay);
      if (rec) props.onOpenOffline(rec);
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-pause]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onPauseOffline(btn.dataset.offlinePause || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-resume]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onResumeOffline(btn.dataset.offlineResume || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-retry]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onRetryOffline(btn.dataset.offlineRetry || '');
    });
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-open-dir]').forEach((btn) => {
    btn.addEventListener('click', () => props.onOpenOfflineFolder());
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-reveal]').forEach((btn) => {
    btn.addEventListener('click', () => props.onOpenOfflineFolder(btn.dataset.offlineReveal || undefined));
  });

  mainEl.querySelectorAll<HTMLButtonElement>('[data-offline-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onDeleteOffline(btn.dataset.offlineDel || '');
    });
  });

  // Global Notes hub wiring
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.notesMode === 'time' ? 'time' : 'course';
      if (m !== props.notesGroupMode) props.onNotesGroupModeChange(m);
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-course-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onNotesCourseFilterChange(btn.dataset.notesCourseFilter || 'ALL');
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.notesJump || '';
      const found = props.allNotes.find((n) => n.id === id);
      if (found) props.onJumpToNote(found);
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.notesDel || '';
      const courId = btn.dataset.courId || '';
      if (id && courId) props.onDeleteGlobalNote(courId, id);
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-export-toggle]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = btn.parentElement?.querySelector<HTMLElement>('[data-notes-export-menu]');
      mainEl.querySelectorAll<HTMLElement>('[data-notes-export-menu]').forEach((m) => {
        if (m !== menu) m.classList.add('hidden');
      });
      menu?.classList.toggle('hidden');
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-export-pdf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.closest<HTMLElement>('[data-notes-export-menu]')?.classList.add('hidden');
      const courseName = btn.dataset.notesExportPdf || '课堂笔记';
      const subset = props.allNotes.filter((n) => (n.courseName || '未分类课程') === courseName);
      if (subset.length) props.onExportCourseNotesPdf(courseName, subset);
    });
  });
  mainEl.querySelectorAll<HTMLButtonElement>('[data-notes-export-md]').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.closest<HTMLElement>('[data-notes-export-menu]')?.classList.add('hidden');
      const courseName = btn.dataset.notesExportMd || '课堂笔记';
      const subset = props.allNotes.filter((n) => (n.courseName || '未分类课程') === courseName);
      if (subset.length) props.onExportCourseNotesMarkdown(courseName, subset);
    });
  });
  mainEl.addEventListener('click', () => {
    mainEl.querySelectorAll<HTMLElement>('[data-notes-export-menu]').forEach((m) => m.classList.add('hidden'));
  });
  mainEl.querySelectorAll<HTMLImageElement>('[data-notes-preview-img]').forEach((img) => {
    img.addEventListener('click', () => {
      const src = img.dataset.notesPreviewImg || img.src;
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[110] ft-modal-backdrop flex items-center justify-center p-8 cursor-zoom-out';
      overlay.innerHTML = `<img src="${escapeHtml(src)}" alt="截图预览" class="max-w-full max-h-full rounded-2xl shadow-2xl border border-hairline ft-modal-panel" />`;
      overlay.addEventListener('click', () => overlay.remove());
      document.body.appendChild(overlay);
    });
  });
  const noteTimers = new Map<string, number>();
  mainEl.querySelectorAll<HTMLTextAreaElement>('[data-global-note-edit]').forEach((ta) => {
    const id = ta.dataset.globalNoteEdit || '';
    const courId = ta.dataset.courId || '';
    const timerKey = `${courId}:${id}`;
    ta.addEventListener('input', () => {
      const local = props.allNotes.find((n) => n.id === id && n.courId === courId);
      if (local) local.text = ta.value;
      const prev = noteTimers.get(timerKey);
      if (prev !== undefined) window.clearTimeout(prev);
      noteTimers.set(
        timerKey,
        window.setTimeout(() => {
          noteTimers.delete(timerKey);
          props.onUpdateGlobalNote(courId, id, ta.value);
        }, 450)
      );
    });
    ta.addEventListener('blur', () => {
      const prev = noteTimers.get(timerKey);
      if (prev !== undefined) {
        window.clearTimeout(prev);
        noteTimers.delete(timerKey);
        props.onUpdateGlobalNote(courId, id, ta.value);
      }
    });
  });
}

function favAccentColor(seedStr: string): string {
  const palette = ['#6366F1', '#0EA5E9', '#10B981', '#F59E0B', '#EC4899', '#8B5CF6'];
  let h = 0;
  for (let i = 0; i < seedStr.length; i++) h = (h * 31 + seedStr.charCodeAt(i)) >>> 0;
  return palette[h % palette.length];
}

function renderFavLectureRow(f: FavoriteLectureEntry, showCourseName: boolean): string {
  const dur = f.durationSec || 3300;
  const pct = Math.min(100, Math.round(((f.positionSec || 0) / dur) * 100));
  return `
    <div class="rounded-xl bg-surface-low hover:bg-surface-high transition-colors px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border border-hairline">
      <div class="min-w-0 space-y-1 flex-1">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-star shrink-0">${icons.star(14, true)}</span>
          ${
            showCourseName
              ? `<span class="text-[13px] font-semibold text-fg truncate">${escapeHtml(f.courseName)}</span>`
              : ''
          }
          <span class="text-[13px] ${showCourseName ? 'px-2 py-0.5 rounded-full text-[12px] bg-surface-highest text-fg-muted' : 'font-medium text-fg'}">${escapeHtml(f.lectureTitle)}</span>
        </div>
        ${
          f.remark
            ? `<div class="text-[12px] text-fg leading-relaxed bg-surface-container px-2.5 py-1.5 rounded-lg">备注：${escapeHtml(f.remark)}</div>`
            : `<div class="text-[12px] text-fg-subtle">暂无备注（点击右侧铅笔图标添加）</div>`
        }
        <div class="text-[12px] text-fg-subtle tabular-nums">
          ${showCourseName && f.teacherName ? `${escapeHtml(f.teacherName)} · ` : ''}${f.positionSec > 0 ? `上次看到 ${formatTime(f.positionSec)} (${pct}%)` : '尚未开始观看'}
        </div>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button type="button" data-favlec-play="${escapeHtml(f.courId)}" class="px-3.5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">播放</button>
        <button type="button" data-favlec-edit="${escapeHtml(f.courId)}" class="p-2 rounded-full text-fg-muted hover:text-fg hover:bg-surface-highest transition-colors" title="编辑备注">${icons.edit(14)}</button>
        <button type="button" data-favlec-del="${escapeHtml(f.courId)}" class="p-2 rounded-full text-fg-muted hover:text-danger hover:bg-surface-highest transition-colors" title="取消收藏">${icons.trash(14)}</button>
      </div>
    </div>
  `;
}

function buildTermMatcher(
  selectedTermId: string,
  courses: CourseItem[]
): ((teclId?: string, courseName?: string) => boolean) | null {
  if (!selectedTermId || selectedTermId === 'ALL') return null;
  const termCourseIds = new Set(courses.map((c) => c.teclId).filter(Boolean));
  const termCourseNames = new Set(courses.map((c) => c.subjName).filter(Boolean));
  return (teclId?: string, courseName?: string) => {
    if (teclId) return termCourseIds.has(teclId);
    if (courseName) return termCourseNames.has(courseName);
    return false;
  };
}

function renderFavoritesSection(
  props: HomeViewProps,
  pinnedCourses: CourseItem[],
  offlineDoneCountByCourse: Map<string, number>
): string {
  const q = props.searchQuery.trim().toLowerCase();
  const filterByTerm = Boolean(props.selectedTermId && props.selectedTermId !== 'ALL');
  const termMatcher = buildTermMatcher(props.selectedTermId, props.courses);
  const baseFavLectures = props.favoriteLectures.filter((f) => {
    if (termMatcher && !termMatcher(f.teclId, f.courseName)) return false;
    if (!q) return true;
    return (
      f.courseName.toLowerCase().includes(q) ||
      f.lectureTitle.toLowerCase().includes(q) ||
      f.teacherName.toLowerCase().includes(q) ||
      (f.remark || '').toLowerCase().includes(q)
    );
  });

  // Collect course counts for quick filter pills
  const courseCounts = new Map<string, number>();
  for (const f of baseFavLectures) {
    const key = f.courseName || '未分类课程';
    courseCounts.set(key, (courseCounts.get(key) ?? 0) + 1);
  }
  const activeFilter =
    props.favCourseFilter !== 'ALL' && courseCounts.has(props.favCourseFilter)
      ? props.favCourseFilter
      : 'ALL';

  const favLectures = baseFavLectures.filter(
    (f) => activeFilter === 'ALL' || (f.courseName || '未分类课程') === activeFilter
  );

  if (!baseFavLectures.length && !pinnedCourses.length) {
    return `
      <div class="min-h-[264px] flex flex-col items-center justify-center px-6 py-10 text-center rounded-2xl bg-surface-container space-y-2">
        <div class="inline-flex items-center justify-center w-12 h-12 rounded-full bg-surface-high text-fg-muted mx-auto mb-1">
          ${icons.star(22, false)}
        </div>
        <div class="text-[14px] font-medium text-fg">${q ? `未找到包含「${escapeHtml(q)}」的收藏` : filterByTerm && props.favoriteLectures.length > 0 ? '当前学期暂无收藏的课次或课程' : '还没有收藏的课次'}</div>
        <p class="text-[12px] text-fg-muted">${filterByTerm && !q && props.favoriteLectures.length > 0 ? '可点击右上角学期筛选切换为「全部学期」查看所有收藏。' : '在播放页点击「收藏」可单独收藏某一节课并写备注；在「我的课程」点星标可置顶整门课。'}</p>
      </div>
    `;
  }

  const groupMode = props.favGroupMode || 'course';
  const courseGroups = new Map<string, FavoriteLectureEntry[]>();
  for (const f of favLectures) {
    const key = f.courseName || '未分类课程';
    const arr = courseGroups.get(key) ?? [];
    arr.push(f);
    courseGroups.set(key, arr);
  }

  return `
    <div class="space-y-6">
      ${
        baseFavLectures.length
          ? `
        <section class="space-y-3.5">
          <!-- Mode toggle & count -->
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="text-[13px] font-semibold text-fg">收藏的课次（${favLectures.length}）</div>
            <div class="inline-flex items-center rounded-full p-0.5 bg-surface-container text-[12px]">
              <button
                type="button"
                data-fav-mode="course"
                class="px-3 py-1 rounded-full font-medium transition-colors ${
                  groupMode === 'course' ? 'text-fg shadow-sm' : 'text-fg-muted hover:text-fg'
                }"
                style="background: ${groupMode === 'course' ? (props.resolvedTheme === 'dark' ? 'var(--surface-highest)' : 'var(--surface-lowest)') : 'transparent'};"
              >按课程分组</button>
              <button
                type="button"
                data-fav-mode="time"
                class="px-3 py-1 rounded-full font-medium transition-colors ${
                  groupMode === 'time' ? 'text-fg shadow-sm' : 'text-fg-muted hover:text-fg'
                }"
                style="background: ${groupMode === 'time' ? (props.resolvedTheme === 'dark' ? 'var(--surface-highest)' : 'var(--surface-lowest)') : 'transparent'};"
              >按收藏时间</button>
            </div>
          </div>

          <!-- Quick course filter pills when >= 2 courses have bookmarks -->
          ${
            courseCounts.size >= 2
              ? `
            <div class="flex items-center gap-2 overflow-x-auto pb-0.5">
              <button
                type="button"
                data-fav-course-filter="ALL"
                class="px-3 py-1 rounded-full text-[12px] font-medium transition-colors whitespace-nowrap ${
                  activeFilter === 'ALL'
                    ? 'bg-secondary-container text-primary'
                    : 'bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high'
                }"
              >全部 (${baseFavLectures.length})</button>
              ${[...courseCounts.entries()]
                .map(
                  ([courseName, count]) => `
                <button
                  type="button"
                  data-fav-course-filter="${escapeHtml(courseName)}"
                  class="px-3 py-1 rounded-full text-[12px] font-medium transition-colors whitespace-nowrap ${
                    activeFilter === courseName
                      ? 'bg-secondary-container text-primary'
                      : 'bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high'
                  }"
                >${escapeHtml(courseName)} (${count})</button>`
                )
                .join('')}
            </div>`
              : ''
          }

          ${
            groupMode === 'course'
              ? `
            <div class="space-y-4">
              ${[...courseGroups.entries()]
                .map(([courseName, items]) => {
                  const sortedItems = [...items].sort((a, b) =>
                    a.lectureTitle.localeCompare(b.lectureTitle, 'zh-CN')
                  );
                  const teacher = sortedItems.find((x) => x.teacherName)?.teacherName || '';
                  const accent = favAccentColor(courseName);
                  return `
                    <div class="rounded-2xl bg-surface-container p-4 space-y-3">
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2.5 min-w-0">
                          <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background: ${accent};"></span>
                          <span class="text-[14px] font-semibold text-fg truncate">${escapeHtml(courseName)}</span>
                          ${teacher ? `<span class="text-[12px] text-fg-muted truncate">${escapeHtml(teacher)}</span>` : ''}
                        </div>
                        <span class="px-2 py-0.5 rounded-full text-[12px] bg-surface-high text-fg-muted tabular-nums shrink-0">${sortedItems.length} 节</span>
                      </div>
                      <div class="space-y-2">
                        ${sortedItems.map((f) => renderFavLectureRow(f, false)).join('')}
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>`
              : `
            <div class="space-y-2.5">
              ${[...favLectures]
                .sort((a, b) => b.savedAt - a.savedAt)
                .map((f) => renderFavLectureRow(f, true))
                .join('')}
            </div>`
          }
        </section>`
          : ''
      }

      ${
        pinnedCourses.length
          ? `
        <section class="space-y-3">
          <div class="text-[13px] font-semibold text-fg">置顶的课程（${pinnedCourses.length}）</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-x-5 gap-y-6">
            ${pinnedCourses
              .map((course) =>
                renderCard(
                  course,
                  true,
                  offlineDoneCountByCourse.get(course.teclId) ?? 0,
                  props.courseRemarks[course.teclId] || '',
                  props.resolvedTheme
                )
              )
              .join('')}
          </div>
        </section>`
          : ''
      }
    </div>
  `;
}

function renderKnowledgeSearchSection(
  props: HomeViewProps,
  hits: KnowledgeMatchHit[]
): string {
  const stats = computeIndexStats(props.courses, props.knowledgeIndex);
  const idxState = props.indexingState;
  const q = props.searchQuery.trim();
  const hasAnyIndex = stats.indexedLectures > 0;
  const pct =
    idxState.running && idxState.total > 0
      ? Math.min(100, Math.round((idxState.done / idxState.total) * 100))
      : 0;

  // Group hits by course while keeping index references into `hits`
  const grouped = new Map<
    string,
    { courseName: string; teacherName: string; items: Array<{ hit: KnowledgeMatchHit; idx: number }> }
  >();
  hits.forEach((hit, idx) => {
    let grp = grouped.get(hit.teclId);
    if (!grp) {
      grp = { courseName: hit.courseName, teacherName: hit.teacherName, items: [] };
      grouped.set(hit.teclId, grp);
    }
    grp.items.push({ hit, idx });
  });

  return `
    <section class="rounded-2xl bg-surface-container border border-hairline p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex items-center gap-2 min-w-0 flex-wrap">
          <span class="text-primary shrink-0">${icons.sparkles(15)}</span>
          <h2 class="text-[14px] font-semibold text-fg">知识点定位</h2>
          ${
            hasAnyIndex
              ? `<span class="px-2 py-0.5 rounded-full text-[12px] bg-secondary-container text-primary font-medium tabular-nums">${hits.length} 处匹配</span>`
              : ''
          }
          <span class="text-[12px] text-fg-subtle tabular-nums">${props.selectedTermId !== 'ALL' ? '全学期已索引' : '已索引'} ${stats.indexedLectures}/${stats.totalLectures} 节${stats.failedLectures + stats.partialLectures > 0 ? ` · <span class="text-warning">${stats.failedLectures + stats.partialLectures} 节待重试</span>` : ''}</span>
        </div>

        ${
          idxState.running
            ? `<div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-high text-[12px] text-primary tabular-nums">
                <span class="inline-flex items-center justify-center shrink-0 ft-spin">${icons.refresh(12)}</span>
                <span>正在索引 ${idxState.done}/${idxState.total}${idxState.currentCourseName ? ` · ${escapeHtml(idxState.currentCourseName)}` : ''}</span>
              </div>`
            : `<button data-build-knowledge type="button" class="ft-press inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-medium bg-surface-high text-primary hover:bg-surface-highest transition-colors whitespace-nowrap">
                ${icons.refresh(12)}
                <span>${hasAnyIndex ? '更新索引' : '建立全部课程索引'}</span>
              </button>`
        }
      </div>

      ${
        idxState.running
          ? `<div class="h-[3px] rounded-full overflow-hidden bg-surface-highest"><div class="h-full bg-primary transition-all duration-200" style="width:${pct}%;"></div></div>`
          : ''
      }

      ${
        !hasAnyIndex
          ? `<div class="rounded-xl bg-surface-low border border-hairline px-4 py-5 text-center space-y-2.5">
              <div class="text-[13px] font-medium text-fg">建立本地索引后，可直接搜索知识点定位到具体哪一节课与时间点</div>
              <p class="text-[12px] text-fg-muted">索引会读取各课次的 AI 总结与 AI 字幕并保存在本地，只需建立一次，后续搜索秒出结果。</p>
              ${
                idxState.running
                  ? ''
                  : `<div class="pt-0.5">
                      <button type="button" data-build-knowledge class="ft-press inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">
                        ${icons.sparkles(13)}
                        <span>建立全部课程索引</span>
                      </button>
                    </div>`
              }
            </div>`
          : hits.length === 0
            ? `<div class="rounded-xl bg-surface-low border border-hairline px-4 py-4 text-[12px] text-fg-muted">
                在已索引的 ${stats.indexedLectures} 节课中未找到「${escapeHtml(q)}」${stats.indexedLectures < stats.totalLectures ? '，可点击右上角「更新索引」扫描其余课次。' : '。'}
              </div>`
            : `<div class="space-y-3">
                ${[...grouped.values()]
                  .map(
                    (grp) => `
                  <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2 px-0.5">
                      <div class="flex items-center gap-2 min-w-0">
                        <span class="w-2 h-2 rounded-full shrink-0" style="background: ${favAccentColor(grp.courseName)};"></span>
                        <span class="text-[13px] font-semibold text-fg truncate">${escapeHtml(grp.courseName)}</span>
                        ${grp.teacherName ? `<span class="text-[12px] text-fg-subtle truncate">${escapeHtml(grp.teacherName)}</span>` : ''}
                      </div>
                      <span class="text-[12px] text-fg-subtle tabular-nums shrink-0">${grp.items.length} 处</span>
                    </div>
                    <div class="space-y-1.5">
                      ${grp.items
                        .map(({ hit, idx }) => {
                          const isSummary = hit.source === 'summary';
                          return `
                          <button type="button" data-khit-idx="${idx}" class="w-full text-left rounded-xl bg-surface-low hover:bg-surface-high border border-hairline px-3.5 py-2.5 transition-colors space-y-1">
                            <div class="flex items-center justify-between gap-2 flex-wrap">
                              <div class="flex items-center gap-2 min-w-0">
                                <span class="px-2 py-0.5 rounded-md bg-secondary-container text-primary text-[11px] font-mono tabular-nums font-semibold shrink-0">${formatTime(hit.timeSec)}</span>
                                <span class="text-[12px] font-medium text-fg truncate">${escapeHtml(hit.lectureTitle)}</span>
                              </div>
                              <span class="px-2 py-0.5 rounded-full text-[11px] shrink-0 ${
                                isSummary
                                  ? 'bg-secondary-container text-primary font-medium'
                                  : 'bg-surface-container text-fg-muted'
                              }">${isSummary ? 'AI 总结' : 'AI 字幕'}</span>
                            </div>
                            <div class="text-[12px] leading-relaxed text-fg-muted">${highlightKnowledgeText(hit.snippet, props.searchQuery)}</div>
                          </button>`;
                        })
                        .join('')}
                    </div>
                  </div>`
                  )
                  .join('')}
              </div>`
      }
    </section>
  `;
}

function renderResumeBanner(
  course: CourseItem,
  latestHistory: WatchProgressEntry | null,
  theme: ResolvedTheme
): string {
  const useHist = latestHistory && latestHistory.teclId === course.teclId;
  const pos = useHist ? latestHistory.positionSec : course.lastProgressSec || 0;
  const dur = (useHist ? latestHistory.durationSec : course.lastDurationSec) || 3300;
  const pct = Math.min(100, Math.round((pos / dur) * 100));
  const lecTitle = useHist ? latestHistory.lectureTitle : course.lastLectureTitle;
  const heading = lecTitle && lecTitle !== course.subjName ? `${course.subjName} · ${lecTitle}` : course.subjName;

  return `
    <section class="ft-content-card rounded-2xl px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div class="flex items-center gap-4 min-w-0">
        <div class="w-[152px] aspect-video rounded-xl overflow-hidden shrink-0 relative bg-surface-high border border-hairline">
          ${renderCourseCover(course.coverSeed, theme, course.subjName, '', true)}
        </div>
        <div class="min-w-0 space-y-1.5">
          <div class="flex items-center gap-2 text-[12px]">
            <span class="px-2 py-0.5 rounded-full bg-secondary-container text-primary font-medium">继续观看</span>
            <span class="text-fg-muted tabular-nums">上次看到 ${formatTime(pos)} / ${formatTime(dur)}</span>
          </div>
          <h2 class="text-[16px] font-semibold text-fg truncate font-display">${escapeHtml(heading)}</h2>
          <div class="w-full max-w-[260px] h-[3px] rounded-full overflow-hidden bg-surface-highest">
            <div class="h-full bg-primary rounded-full" style="width:${pct}%;"></div>
          </div>
        </div>
      </div>

      <button
        id="resumePlayBtn"
        type="button"
        class="ft-press h-10 px-5 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90 inline-flex items-center justify-center gap-1.5 shrink-0"
      >
        ${icons.play(15)}
        <span>继续播放</span>
      </button>
    </section>
  `;
}

function renderCard(
  course: CourseItem,
  isFav: boolean,
  cachedCount: number,
  remark: string,
  theme: ResolvedTheme,
  index = 0,
  animate = true
): string {
  const pct = course.courTimes > 0 ? Math.min(100, Math.round((course.watchedLectures / course.courTimes) * 100)) : 0;
  const durCompact = formatCompactHours(course.totalDurationSec || 0, course.durationEstimated);
  const cachedLabel =
    cachedCount > 0
      ? `<span class="text-success mr-1.5">已缓存 ${course.courTimes > 0 ? `${cachedCount}/${course.courTimes}` : `${cachedCount} 节`}</span>`
      : '';

  return `
    <article
      data-course-id="${escapeHtml(course.teclId)}"
      class="ft-course-card ${animate ? 'ft-card-enter ' : ''}cursor-pointer group flex flex-col gap-2 min-w-0"
      ${animate ? `style="--stagger: ${index};"` : ''}
    >
      <div
        class="relative w-full aspect-video rounded-2xl overflow-hidden bg-surface-container border border-hairline group-hover:shadow-lg transition-shadow duration-150"
      >
        ${renderCourseCover(course.coverSeed, theme, course.subjName, course.teacNames)}

        <div class="ft-card-play-badge absolute bottom-2.5 left-3 pointer-events-none">
          <div class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-primary text-primary-fg text-[12px] font-semibold shadow-md">
            ${icons.play(12)}
            <span>播放</span>
          </div>
        </div>

        <button
          type="button"
          data-fav-btn="${escapeHtml(course.teclId)}"
          title="${isFav ? '取消置顶课程' : '置顶整门课程'}"
          class="absolute top-2.5 right-2.5 w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
            isFav ? 'text-star' : theme === 'dark' ? 'text-white/85 hover:text-white' : 'text-[#252836]/75 hover:text-[#252836]'
          }"
          style="background: ${theme === 'dark' ? 'rgba(18, 20, 28, 0.78)' : 'rgba(255, 255, 255, 0.88)'}; border: 1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(37,40,54,0.08)'};"
        >
          ${icons.star(16, isFav)}
        </button>

        <div
          class="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-md text-[12px] font-medium tabular-nums ${
            theme === 'dark' ? 'text-white' : 'text-[#252836]'
          }"
          style="background: ${theme === 'dark' ? 'rgba(18, 20, 28, 0.78)' : 'rgba(255, 255, 255, 0.88)'}; border: 1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(37,40,54,0.08)'};"
        >
          ${course.watchedLectures}/${course.courTimes} 节${durCompact ? ` · ${durCompact}` : ''}
        </div>

        <div class="absolute bottom-0 left-0 right-0 h-[3px]" style="background: ${theme === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(37,40,54,0.12)'};">
          <div class="h-full" style="width:${pct}%; background:${pct === 100 ? 'var(--success)' : 'var(--primary)'};"></div>
        </div>
      </div>

      <div class="px-1 min-w-0 space-y-1">
        <div class="flex items-center justify-between gap-2 text-[12px] text-fg-muted tabular-nums">
          <span class="truncate">${escapeHtml(course.teacNames || '未标注教师')}${course.clroName ? ` · ${escapeHtml(course.clroName)}` : ''} · ${Math.max(0, course.courPlayCount || 0)}次观看</span>
          <div class="flex items-center gap-1.5 shrink-0">
            <span>${cachedLabel}${pct > 0 ? `已看 ${pct}%` : `共 ${course.courTimes} 节`}</span>
            <button type="button" data-remark-btn="${escapeHtml(course.teclId)}" title="${remark ? '编辑课程备注' : '添加课程备注'}" class="p-1 rounded hover:bg-surface-high text-fg-subtle hover:text-fg transition-colors">
              ${icons.edit(13)}
            </button>
          </div>
        </div>
        ${remark ? `<div class="text-[12px] text-primary truncate bg-surface-container px-2 py-0.5 rounded-lg">备注：${escapeHtml(remark)}</div>` : ''}
      </div>
    </article>
  `;
}

function renderHistorySection(
  history: WatchProgressEntry[],
  courses: CourseItem[],
  searchQuery: string,
  theme: ResolvedTheme,
  selectedTermId = 'ALL'
): string {
  const q = searchQuery.trim().toLowerCase();
  const termMatcher = buildTermMatcher(selectedTermId, courses);
  const termFiltered = termMatcher
    ? history.filter((h) => termMatcher(h.teclId, h.courseName))
    : history;
  const list = q
    ? termFiltered.filter(
        (h) =>
          h.courseName.toLowerCase().includes(q) ||
          h.lectureTitle.toLowerCase().includes(q) ||
          h.teacherName.toLowerCase().includes(q)
      )
    : termFiltered;

  if (!list.length) {
    const emptyByTerm = Boolean(termMatcher) && !q && history.length > 0;
    return `
      <div class="min-h-[264px] flex flex-col items-center justify-center px-6 py-10 text-center rounded-2xl bg-surface-container space-y-2">
        <div class="inline-flex items-center justify-center w-12 h-12 rounded-full bg-surface-high text-fg-muted mx-auto mb-1">
          ${icons.clock(22)}
        </div>
        <div class="text-[14px] font-medium text-fg">${q ? `未找到包含「${escapeHtml(q)}」的记录` : emptyByTerm ? '当前学期暂无观看历史' : '还没有观看历史'}</div>
        <p class="text-[12px] text-fg-muted">${emptyByTerm ? '可点击右上角学期筛选切换为「全部学期」查看所有记录。' : '打开任意课程回放后，会自动记录你的观看进度。'}</p>
      </div>
    `;
  }

  return `
    <div class="space-y-3">
      <div class="text-[12px] text-fg-subtle">共 ${list.length} 条记录（最多保留最近 20 条）</div>
      <div class="space-y-2.5">
        ${list
          .map((item) => {
            const matchedCourse = courses.find((c) => c.teclId === item.teclId);
            const dur = item.durationSec || 3300;
            const pct = Math.min(100, Math.round((item.positionSec / dur) * 100));
            const cover = renderCourseCover(
              matchedCourse?.coverSeed ?? item.teclId.length + item.courseName.length,
              theme,
              item.courseName,
              '',
              true
            );
            const timeLabel = item.updatedAt
              ? new Date(item.updatedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
              : '';
            return `
              <div class="rounded-2xl bg-surface-container hover:bg-surface-high transition-colors p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div class="flex items-center gap-3.5 min-w-0">
                  <div class="w-[128px] aspect-video rounded-xl overflow-hidden shrink-0 relative bg-surface-high border border-hairline">
                    ${cover}
                  </div>
                  <div class="min-w-0 space-y-1">
                    <div class="text-[14px] font-semibold text-fg truncate">${escapeHtml(item.courseName)}</div>
                    <div class="text-[12px] text-fg-muted truncate">${escapeHtml(item.lectureTitle)}${item.teacherName ? ` · ${escapeHtml(item.teacherName)}` : ''}</div>
                    <div class="flex items-center gap-2 text-[12px] text-fg-subtle tabular-nums">
                      <span>${item.completed || pct >= 95 ? '已看完' : `已看到 ${formatTime(item.positionSec)} / ${formatTime(dur)}`}</span>
                      ${timeLabel ? `<span>· ${escapeHtml(timeLabel)}</span>` : ''}
                    </div>
                    <div class="flex items-center gap-2 pt-0.5">
                      <div class="w-full max-w-[220px] h-[4px] rounded-full overflow-hidden bg-surface-highest">
                        <div class="h-full rounded-full" style="width:${pct}%; background:${item.completed || pct >= 95 ? 'var(--success)' : 'var(--primary)'};"></div>
                      </div>
                      <span class="text-[11px] font-medium text-fg-subtle tabular-nums shrink-0">${pct}%</span>
                    </div>
                  </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <button type="button" data-history-play="${escapeHtml(item.courId)}" class="px-4 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">
                    ${item.completed || pct >= 95 ? '再看一遍' : '继续播放'}
                  </button>
                  <button type="button" data-history-del="${escapeHtml(item.courId)}" class="p-2 rounded-full text-fg-muted hover:text-danger hover:bg-surface-highest transition-colors" title="移除此条记录">
                    ${icons.trash(14)}
                  </button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderNotesRow(n: LectureNote, showCourse: boolean): string {
  const createdStr = n.createdAt
    ? new Date(n.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '';
  return `
    <article class="rounded-xl bg-surface-low border border-hairline p-3.5 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0 flex-wrap">
          <button type="button" data-notes-jump="${escapeHtml(n.id)}" class="ft-press px-2.5 py-0.5 rounded-full bg-secondary-container text-primary text-[12px] font-mono tabular-nums font-medium hover:opacity-90" title="跳转到视频对应时间点">
            ${formatTime(n.timeSec)}
          </button>
          ${showCourse ? `<span class="text-[13px] font-semibold text-fg truncate">${escapeHtml(n.courseName || '未分类课程')}</span>` : ''}
          ${n.slideTitle ? `<span class="text-[12px] text-fg-muted truncate">${escapeHtml(n.slideTitle)}</span>` : ''}
          ${createdStr ? `<span class="text-[12px] text-fg-subtle tabular-nums">${escapeHtml(createdStr)}</span>` : ''}
        </div>
        <button type="button" data-notes-del="${escapeHtml(n.id)}" data-cour-id="${escapeHtml(n.courId)}" class="p-1.5 rounded-full text-fg-subtle hover:text-danger hover:bg-surface-high transition-colors shrink-0" title="删除笔记">
          ${icons.trash(14)}
        </button>
      </div>
      <div class="flex flex-col ${n.imageUrl ? 'sm:flex-row' : ''} gap-3 items-start">
        ${
          n.imageUrl
            ? (() => {
                const imgSrc = decorateLocalMediaUrl(n.imageUrl);
                return `<img src="${escapeHtml(imgSrc)}" data-notes-preview-img="${escapeHtml(imgSrc)}" alt="课堂截图" class="w-full sm:w-[220px] aspect-video rounded-lg border border-hairline object-contain bg-black/50 cursor-zoom-in shrink-0 hover:opacity-95 transition-opacity" title="点击查看大图" />`;
              })()
            : ''
        }
        <textarea
          data-global-note-edit="${escapeHtml(n.id)}"
          data-cour-id="${escapeHtml(n.courId)}"
          rows="${n.imageUrl ? 4 : 2}"
          placeholder="输入笔记内容（自动保存）..."
          class="ft-field flex-1 w-full rounded-xl bg-surface-container border border-hairline px-3 py-2 text-[13px] leading-relaxed text-fg placeholder:text-fg-subtle resize-y select-text"
        >${escapeHtml(n.text || '')}</textarea>
      </div>
    </article>
  `;
}

function renderNotesSection(props: HomeViewProps): string {
  const q = props.searchQuery.trim().toLowerCase();
  const termMatcher = buildTermMatcher(props.selectedTermId, props.courses);
  const termFiltered = termMatcher
    ? props.allNotes.filter((n) => termMatcher(n.teclId, n.courseName))
    : props.allNotes;
  const baseList = termFiltered.filter((n) => {
    if (!q) return true;
    return (
      (n.text || '').toLowerCase().includes(q) ||
      (n.courseName || '').toLowerCase().includes(q) ||
      (n.slideTitle || '').toLowerCase().includes(q) ||
      (n.teacherName || '').toLowerCase().includes(q)
    );
  });

  if (!baseList.length) {
    const emptyByTerm = Boolean(termMatcher) && !q && props.allNotes.length > 0;
    return `
      <div class="min-h-[264px] flex flex-col items-center justify-center px-6 py-10 text-center rounded-2xl bg-surface-container space-y-2">
        <div class="inline-flex items-center justify-center w-12 h-12 rounded-full bg-surface-high text-fg-muted mx-auto mb-1">
          ${icons.fileText(22)}
        </div>
        <div class="text-[14px] font-medium text-fg">${q ? `未找到包含「${escapeHtml(q)}」的笔记` : emptyByTerm ? '当前学期暂无课堂笔记' : '还没有保存任何课堂笔记'}</div>
        <p class="text-[12px] text-fg-muted">${emptyByTerm ? '可点击右上角学期筛选切换为「全部学期」查看所有笔记。' : `在播放页点击「截图」或${isAndroidPlatform() ? '在笔记面板' : '在右侧'}记一条笔记，这里会自动汇总全部课程的笔记方便复习整理。`}</p>
      </div>
    `;
  }

  const courseCounts = new Map<string, number>();
  for (const n of baseList) {
    const key = n.courseName || '未分类课程';
    courseCounts.set(key, (courseCounts.get(key) ?? 0) + 1);
  }
  const activeFilter =
    props.notesCourseFilter !== 'ALL' && courseCounts.has(props.notesCourseFilter)
      ? props.notesCourseFilter
      : 'ALL';
  const list = baseList.filter(
    (n) => activeFilter === 'ALL' || (n.courseName || '未分类课程') === activeFilter
  );

  const mode = props.notesGroupMode || 'course';
  const groups = new Map<string, LectureNote[]>();
  for (const n of list) {
    const key = n.courseName || '未分类课程';
    const arr = groups.get(key) ?? [];
    arr.push(n);
    groups.set(key, arr);
  }

  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="text-[13px] font-semibold text-fg">全部笔记汇总（${list.length}）</div>
        <div class="inline-flex items-center rounded-full p-0.5 bg-surface-container text-[12px]">
          <button
            type="button"
            data-notes-mode="course"
            class="px-3 py-1 rounded-full font-medium transition-colors ${mode === 'course' ? 'text-fg shadow-sm' : 'text-fg-muted hover:text-fg'}"
            style="background: ${mode === 'course' ? (props.resolvedTheme === 'dark' ? 'var(--surface-highest)' : 'var(--surface-lowest)') : 'transparent'};"
          >按课程整理</button>
          <button
            type="button"
            data-notes-mode="time"
            class="px-3 py-1 rounded-full font-medium transition-colors ${mode === 'time' ? 'text-fg shadow-sm' : 'text-fg-muted hover:text-fg'}"
            style="background: ${mode === 'time' ? (props.resolvedTheme === 'dark' ? 'var(--surface-highest)' : 'var(--surface-lowest)') : 'transparent'};"
          >按时间顺序</button>
        </div>
      </div>

      ${
        courseCounts.size >= 2
          ? `<div class="flex items-center gap-2 overflow-x-auto pb-0.5">
              <button type="button" data-notes-course-filter="ALL" class="px-3 py-1 rounded-full text-[12px] font-medium whitespace-nowrap ${
                activeFilter === 'ALL' ? 'bg-secondary-container text-primary' : 'bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high'
              }">全部 (${baseList.length})</button>
              ${[...courseCounts.entries()]
                .map(
                  ([name, cnt]) => `<button type="button" data-notes-course-filter="${escapeHtml(name)}" class="px-3 py-1 rounded-full text-[12px] font-medium whitespace-nowrap ${
                    activeFilter === name ? 'bg-secondary-container text-primary' : 'bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high'
                  }">${escapeHtml(name)} (${cnt})</button>`
                )
                .join('')}
            </div>`
          : ''
      }

      ${
        mode === 'course'
          ? `<div class="space-y-4">
              ${[...groups.entries()]
                .map(([courseName, items]) => {
                  const sorted = [...items].sort((a, b) => (a.slideTitle || '').localeCompare(b.slideTitle || 'zh-CN') || a.timeSec - b.timeSec);
                  const teacher = sorted.find((x) => x.teacherName)?.teacherName || '';
                  return `
                    <section class="rounded-2xl bg-surface-container p-4 space-y-3">
                      <div class="flex items-center justify-between gap-2 flex-wrap">
                        <div class="flex items-center gap-2.5 min-w-0">
                          <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background: ${favAccentColor(courseName)};"></span>
                          <span class="text-[14px] font-semibold text-fg truncate">${escapeHtml(courseName)}</span>
                          ${teacher ? `<span class="text-[12px] text-fg-muted">${escapeHtml(teacher)}</span>` : ''}
                          <span class="px-2 py-0.5 rounded-full text-[12px] bg-surface-high text-fg-muted tabular-nums">${sorted.length} 条</span>
                        </div>
                        <div class="relative">
                          <button type="button" data-notes-export-toggle class="ft-press inline-flex items-center gap-1 px-3 py-1 rounded-full text-[12px] font-medium bg-surface-high text-primary hover:bg-surface-highest">
                            ${icons.download(12)}
                            <span>导出笔记</span>
                            ${icons.chevronDown(12)}
                          </button>
                          <div data-notes-export-menu class="hidden ft-popover absolute right-0 top-9 w-[208px] rounded-2xl bg-surface-high border border-hairline shadow-xl p-1.5 z-40 space-y-0.5">
                            <button type="button" data-notes-export-pdf="${escapeHtml(courseName)}" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest text-[12px] text-fg">导出 PDF（图文一体）</button>
                            <button type="button" data-notes-export-md="${escapeHtml(courseName)}" class="w-full px-3 py-2 rounded-xl text-left hover:bg-surface-highest text-[12px] font-medium text-primary">导出 Markdown（含 images/）</button>
                          </div>
                        </div>
                      </div>
                      <div class="space-y-2.5">
                        ${sorted.map((n) => renderNotesRow(n, false)).join('')}
                      </div>
                    </section>
                  `;
                })
                .join('')}
            </div>`
          : `<div class="space-y-2.5">
              ${[...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((n) => renderNotesRow(n, true)).join('')}
            </div>`
      }
    </div>
  `;
}

function renderOfflineSection(
  allRecords: OfflineRecord[],
  courses: CourseItem[] = [],
  selectedTermId = 'ALL'
): string {
  const isAndroid = isAndroidPlatform();
  const termMatcher = buildTermMatcher(selectedTermId, courses);
  const records = termMatcher
    ? allRecords.filter((r) => termMatcher(r.teclId, r.courseName))
    : allRecords;
  const offlineHelp = isAndroid
    ? '在任意课程播放页的「课次目录」中点按「下载」，可选择 PPT、教师画面或双路视频与清晰度。'
    : '在任意课程播放页右侧「课次目录」点击「下载」，可选「仅 PPT / 教师 / 双屏」与清晰度（原画 / 720P / 540P / 480P）。';
  if (!records.length) {
    const emptyByTerm = Boolean(termMatcher) && allRecords.length > 0;
    return `
      <div class="min-h-[264px] flex flex-col items-center justify-center px-6 py-10 text-center rounded-2xl bg-surface-container space-y-2">
        <div class="inline-flex items-center justify-center w-12 h-12 rounded-full bg-surface-high text-fg-muted mx-auto mb-1">
          ${icons.download(22)}
        </div>
        <div class="text-[14px] font-medium text-fg">${emptyByTerm ? '当前学期暂无离线缓存' : '还没有离线缓存的回放'}</div>
        <p class="text-[12px] text-fg-muted">${emptyByTerm ? '可点击右上角学期筛选切换为「全部学期」查看所有已缓存视频。' : offlineHelp}</p>
        ${!isAndroid ? `<div class="pt-1.5">
          <button type="button" data-offline-open-dir class="ft-press inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full text-[12px] font-medium bg-surface-high text-fg hover:bg-surface-highest">
            ${icons.folder(14)}
            <span>打开缓存文件夹</span>
          </button>
        </div>` : ''}
      </div>
    `;
  }

  return `
    <div class="space-y-3">
      <div class="flex items-center justify-between gap-2">
        <div class="text-[12px] text-fg-subtle">共 ${records.length} 节本地缓存视频</div>
        ${!isAndroid ? `<button type="button" data-offline-open-dir class="ft-press inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-medium bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high">
          ${icons.folder(14)}
          <span>打开缓存文件夹</span>
        </button>` : ''}
      </div>
      <div class="space-y-2.5">
        ${records
          .map((r) => {
            const pct = Math.round((r.progress || 0) * 100);
            const stageText = r.stage || (r.status === 'done' ? '已缓存' : '下载中');
            const speedText = r.status === 'downloading' && r.speedBytesPerSec ? formatSpeedBytes(r.speedBytesPerSec) : '';
            return `
              <div class="rounded-2xl bg-surface-container p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div class="min-w-0 space-y-1.5">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-[14px] font-semibold text-fg truncate">${escapeHtml(r.courseName)}</span>
                    ${r.viewLabel ? `<span class="px-2 py-0.5 rounded-full text-[12px] bg-surface-high text-fg-muted">${escapeHtml(r.viewLabel)}</span>` : ''}
                    ${r.qualityLabel ? `<span class="px-2 py-0.5 rounded-full text-[12px] bg-secondary-container text-primary">${escapeHtml(r.qualityLabel)}${r.actualResolution ? ` · ${escapeHtml(r.actualResolution)}` : ''}</span>` : ''}
                  </div>
                  <div class="text-[12px] text-fg-muted truncate">${escapeHtml(r.lectureTitle)}${r.teacherName ? ` · ${escapeHtml(r.teacherName)}` : ''}</div>
                  <div class="flex items-center gap-2.5 flex-wrap text-[12px] text-fg-subtle tabular-nums">
                    ${
                      r.status === 'done'
                        ? `<span class="text-success font-medium">已缓存</span><span>${formatBytes(r.totalBytes || r.receivedBytes)}</span>`
                        : r.status === 'paused'
                          ? `<span class="text-fg-muted font-medium">已暂停 ${pct}%</span>${r.totalBytes > 0 ? `<span>${formatBytes(r.receivedBytes)} / ${formatBytes(r.totalBytes)}</span>` : ''}`
                          : r.status === 'error'
                            ? `<span class="text-danger">失败：${escapeHtml(r.error || '未知错误')}</span>${r.receivedBytes > 0 ? `<span class="text-fg-muted">已缓存 ${pct}%（${r.totalBytes > 0 ? `${formatBytes(r.receivedBytes)} / ${formatBytes(r.totalBytes)}` : formatBytes(r.receivedBytes)} · 支持断点续传）</span>` : ''}`
                            : `<span class="text-primary font-medium">${escapeHtml(stageText)} ${pct}%</span>${speedText ? `<span class="text-fg font-medium">${speedText}</span>` : ''}${r.totalBytes > 0 ? `<span>${formatBytes(r.receivedBytes)} / ${formatBytes(r.totalBytes)}</span>` : ''}`
                    }
                  </div>
                  ${
                    r.status === 'downloading' || r.status === 'paused' || (r.status === 'error' && r.receivedBytes > 0)
                      ? `<div class="w-full max-w-[360px] h-[4px] rounded-full overflow-hidden bg-surface-highest"><div class="h-full transition-all ${r.status === 'paused' ? 'bg-fg-subtle' : r.status === 'error' ? 'bg-amber-400/80' : 'bg-primary'}" style="width:${pct}%;"></div></div>`
                      : ''
                  }
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  ${
                    r.status === 'done'
                      ? `<button type="button" data-offline-play="${escapeHtml(r.courId)}" class="ft-press px-4 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">播放</button>
                         ${!isAndroid ? `<button type="button" data-offline-reveal="${escapeHtml(r.fileName)}" class="p-2 rounded-full text-fg-muted hover:text-fg hover:bg-surface-high transition-colors" title="在访达中显示视频文件">${icons.folder(15)}</button>` : ''}`
                      : r.status === 'downloading' && (!r.stage || r.stage === '下载中')
                        ? `<button type="button" data-offline-pause="${escapeHtml(r.courId)}" class="ft-press inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-surface-high text-fg text-[12px] font-medium hover:bg-surface-highest">${icons.pause(12)}<span>暂停</span></button>`
                        : r.status === 'paused'
                          ? `<button type="button" data-offline-resume="${escapeHtml(r.courId)}" class="ft-press inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">${icons.play(12)}<span>继续</span></button>`
                          : r.status === 'error'
                            ? `<button type="button" data-offline-retry="${escapeHtml(r.courId)}" class="ft-press inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">${icons.refresh(12)}<span>${r.receivedBytes > 0 ? '断点续传' : '重试'}</span></button>`
                            : ''
                  }
                  <button type="button" data-offline-del="${escapeHtml(r.courId)}" class="p-2 rounded-full text-fg-muted hover:text-danger hover:bg-surface-high transition-colors" title="删除缓存">
                    ${icons.trash(15)}
                  </button>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

function renderSkeletonGrid(): string {
  return `
    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-x-5 gap-y-6">
      ${Array.from({ length: 6 })
        .map(
          () => `
        <div class="space-y-2.5 animate-pulse">
          <div class="w-full aspect-video rounded-2xl bg-surface-container"></div>
          <div class="h-3.5 w-1/2 rounded bg-surface-container"></div>
        </div>`
        )
        .join('')}
    </section>
  `;
}
