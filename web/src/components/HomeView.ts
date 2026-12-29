import type {
  CourseItem,
  HomeFilterChip,
  NavSection,
  OfflineRecord,
  ResolvedTheme,
  TermInfo,
} from '../types/api.ts';
import { escapeHtml, formatBytes, formatTime } from '../utils/format.ts';
import { renderCourseCover } from './covers.ts';
import { icons } from './icons.ts';

export interface HomeViewProps {
  nav: NavSection;
  terms: TermInfo[];
  selectedTermId: string;
  courses: CourseItem[];
  favorites: Set<string>;
  offlineRecords: OfflineRecord[];
  filterChip: HomeFilterChip;
  searchQuery: string;
  resolvedTheme: ResolvedTheme;
  isDemo: boolean;
  loading: boolean;
  onSelectTerm: (termId: string) => void;
  onFilterChange: (chip: HomeFilterChip) => void;
  onSearchChange: (q: string) => void;
  onToggleFavorite: (teclId: string) => void;
  onOpenCourse: (course: CourseItem, courId?: string) => void;
  onOpenOffline: (record: OfflineRecord) => void;
  onDeleteOffline: (courId: string) => void;
  onOpenLogin: () => void;
}

export function renderHomeView(container: HTMLElement, props: HomeViewProps): void {
  const offlineDoneSet = new Set(
    props.offlineRecords.filter((r) => r.status === 'done').map((r) => r.teclId)
  );

  // Filter courses
  const q = props.searchQuery.trim().toLowerCase();
  let filtered = [...props.courses];

  if (props.nav === 'favorites' || props.filterChip === 'fav') {
    filtered = filtered.filter((c) => props.favorites.has(c.teclId));
  } else if (props.filterChip === 'recent') {
    filtered = filtered.filter((c) => c.watchedLectures > 0 || c.lastProgressSec > 0);
  } else if (props.filterChip === 'ai') {
    filtered = filtered.filter((c) => c.hasAiTranscript);
  } else if (props.filterChip === 'offline') {
    filtered = filtered.filter((c) => offlineDoneSet.has(c.teclId));
  }

  if (q) {
    filtered = filtered.filter(
      (c) =>
        c.subjName.toLowerCase().includes(q) ||
        c.teacNames.toLowerCase().includes(q) ||
        c.clroName.toLowerCase().includes(q)
    );
  }

  // Pin favorites to top
  filtered.sort((a, b) => Number(props.favorites.has(b.teclId)) - Number(props.favorites.has(a.teclId)));

  // Pick resume banner course
  const resumeCourse =
    [...props.courses].sort((a, b) => (b.lastProgressSec > 0 ? 1 : 0) - (a.lastProgressSec > 0 ? 1 : 0))[0] ??
    null;

  const chips: Array<{ id: HomeFilterChip; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'recent', label: '最近观看' },
    { id: 'fav', label: '已收藏' },
    { id: 'ai', label: 'AI 字幕' },
    { id: 'offline', label: '离线已存' },
  ];

  const isOfflineTab = props.nav === 'offline';

  container.innerHTML = `
    <div class="flex-1 min-w-0 h-full flex flex-col bg-bg overflow-hidden">
      <!-- Top Search & Semester Bar (56px, draggable title area) -->
      <header class="h-[60px] shrink-0 px-6 flex items-center justify-between gap-4 mac-drag">
        <div class="hidden lg:flex items-center gap-2 min-w-[140px]">
          ${
            props.isDemo
              ? `<button id="homeDemoLoginBtn" type="button" class="mac-no-drag inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium bg-surface-container text-primary hover:bg-surface-high transition-colors">
                  <span>演示模式</span>
                  <span class="opacity-70">· 登录</span>
                </button>`
              : `<span class="text-[13px] font-medium text-fg-muted">${
                  props.nav === 'continue'
                    ? '继续学习'
                    : props.nav === 'favorites'
                      ? '我的收藏'
                      : props.nav === 'offline'
                        ? '离线缓存'
                        : '全部课程'
                }</span>`
          }
        </div>

        <!-- Centered Search Pill -->
        <div class="mac-no-drag relative flex-1 max-w-[440px]">
          <span class="absolute left-3.5 top-1/2 -translate-y-1/2 text-fg-subtle pointer-events-none">${icons.search(16)}</span>
          <input
            id="homeSearchInput"
            type="text"
            value="${escapeHtml(props.searchQuery)}"
            placeholder="搜索课程、老师或教室..."
            class="w-full h-9 pl-10 pr-4 rounded-full bg-surface-container text-[13px] text-fg placeholder:text-fg-subtle border border-transparent focus:border-outline-variant focus:bg-surface-high transition-colors"
          />
        </div>

        <!-- Term Selector Pill -->
        <div class="mac-no-drag relative shrink-0">
          <div class="inline-flex items-center gap-2 h-9 px-3.5 rounded-full bg-surface-container hover:bg-surface-high transition-colors text-[12px] font-medium text-fg">
            ${icons.calendar(14)}
            <select id="homeTermSelect" aria-label="选择学期" class="bg-transparent text-fg outline-none cursor-pointer pr-1">
              ${props.terms
                .map(
                  (t) =>
                    `<option value="${escapeHtml(t.id)}" ${t.id === props.selectedTermId ? 'selected' : ''}>${escapeHtml(t.label)}</option>`
                )
                .join('')}
            </select>
          </div>
        </div>
      </header>

      <!-- Scrollable Main Content -->
      <main class="flex-1 min-h-0 overflow-y-auto ft-scroll px-6 pb-6 space-y-5">
        ${
          isOfflineTab
            ? renderOfflineSection(props.offlineRecords)
            : `
          <!-- Filter Chips Row -->
          <div class="flex items-center gap-2 overflow-x-auto pb-0.5">
            ${chips
              .map((ch) => {
                const active = props.filterChip === ch.id && props.nav !== 'favorites';
                const forcedFav = props.nav === 'favorites' && ch.id === 'fav';
                const isOn = active || forcedFav;
                return `
                  <button
                    type="button"
                    data-chip="${ch.id}"
                    class="px-3.5 py-1.5 rounded-full text-[12px] font-medium whitespace-nowrap transition-colors ${
                      isOn
                        ? 'bg-fg text-bg'
                        : 'bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high'
                    }"
                  >${ch.label}</button>
                `;
              })
              .join('')}
          </div>

          ${
            resumeCourse && props.nav === 'continue' && !q
              ? renderResumeBanner(resumeCourse, props.resolvedTheme)
              : ''
          }

          <!-- Course Grid -->
          ${
            props.loading
              ? renderSkeletonGrid()
              : filtered.length === 0
                ? `<div class="py-16 text-center rounded-2xl bg-surface-container text-[13px] text-fg-muted">
                    ${q ? `未找到包含「${escapeHtml(q)}」的课程` : '暂无符合条件的课程'}
                  </div>`
                : `
                  <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-5 gap-y-6">
                    ${filtered
                      .map((course) => renderCard(course, props.favorites.has(course.teclId), offlineDoneSet.has(course.teclId), props.resolvedTheme))
                      .join('')}
                  </section>
                `
          }
        `
        }
      </main>
    </div>
  `;

  // Wire events
  const searchInput = container.querySelector<HTMLInputElement>('#homeSearchInput');
  searchInput?.addEventListener('input', (e) => {
    const val = (e.target as HTMLInputElement).value;
    props.onSearchChange(val);
    // Re-focus carefully after render in parent
  });

  container.querySelector<HTMLSelectElement>('#homeTermSelect')?.addEventListener('change', (e) => {
    props.onSelectTerm((e.target as HTMLSelectElement).value);
  });

  container.querySelector('#homeDemoLoginBtn')?.addEventListener('click', props.onOpenLogin);

  container.querySelectorAll<HTMLButtonElement>('[data-chip]').forEach((btn) => {
    btn.addEventListener('click', () => props.onFilterChange(btn.dataset.chip as HomeFilterChip));
  });

  container.querySelector('#resumePlayBtn')?.addEventListener('click', () => {
    if (resumeCourse) props.onOpenCourse(resumeCourse, resumeCourse.lastCourId || resumeCourse.latestCourId);
  });

  container.querySelectorAll<HTMLElement>('[data-course-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-fav-btn]')) return;
      const teclId = card.dataset.courseId;
      const found = props.courses.find((c) => c.teclId === teclId);
      if (found) props.onOpenCourse(found);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-fav-btn]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      props.onToggleFavorite(btn.dataset.favBtn || '');
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-offline-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = props.offlineRecords.find((r) => r.courId === btn.dataset.offlinePlay);
      if (rec) props.onOpenOffline(rec);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-offline-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      props.onDeleteOffline(btn.dataset.offlineDel || '');
    });
  });
}

function renderResumeBanner(course: CourseItem, theme: ResolvedTheme): string {
  const dur = course.lastDurationSec || 3300;
  const pct = Math.min(100, Math.round(((course.lastProgressSec || 0) / dur) * 100));
  const label = course.lastLectureTitle || course.subjName;

  return `
    <section class="rounded-2xl bg-surface-container px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <div class="flex items-center gap-4 min-w-0">
        <div class="w-[152px] aspect-video rounded-xl overflow-hidden shrink-0 relative">
          ${renderCourseCover(course.coverSeed, theme)}
          <div class="absolute bottom-0 left-0 right-0 h-[3px]" style="background: rgba(255,255,255,0.22);">
            <div class="h-full bg-primary" style="width:${pct}%;"></div>
          </div>
        </div>
        <div class="min-w-0 space-y-1.5">
          <div class="flex items-center gap-2 text-[12px]">
            <span class="px-2 py-0.5 rounded-full bg-secondary-container text-primary font-medium">继续观看</span>
            <span class="text-fg-muted tabular-nums">上次看到 ${formatTime(course.lastProgressSec)} / ${formatTime(dur)}</span>
          </div>
          <h2 class="text-[16px] font-semibold text-fg truncate font-display">${escapeHtml(label)}</h2>
          <div class="w-full max-w-[260px] h-[3px] rounded-full overflow-hidden bg-surface-highest">
            <div class="h-full bg-primary rounded-full" style="width:${pct}%;"></div>
          </div>
        </div>
      </div>

      <button
        id="resumePlayBtn"
        type="button"
        class="h-10 px-5 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90 active:scale-[0.98] transition-all inline-flex items-center justify-center gap-1.5 shrink-0"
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
  isOffline: boolean,
  theme: ResolvedTheme
): string {
  const pct = course.courTimes > 0 ? Math.min(100, Math.round((course.watchedLectures / course.courTimes) * 100)) : 0;

  return `
    <article
      data-course-id="${escapeHtml(course.teclId)}"
      class="ft-course-card cursor-pointer group flex flex-col gap-2.5 min-w-0"
    >
      <!-- 16:9 Thumbnail with ultra-thin bottom progress bar & episode badge -->
      <div class="relative w-full aspect-video rounded-2xl overflow-hidden bg-surface-container">
        ${renderCourseCover(course.coverSeed, theme)}

        <!-- Subtle hover play badge -->
        <div class="ft-card-play-badge absolute inset-0 flex items-center justify-center pointer-events-none" style="background: rgba(13,14,18,0.22);">
          <div class="w-11 h-11 rounded-full bg-white/90 text-[#181920] flex items-center justify-center shadow-lg">
            ${icons.play(18)}
          </div>
        </div>

        <!-- Top-right favorite star -->
        <button
          type="button"
          data-fav-btn="${escapeHtml(course.teclId)}"
          title="${isFav ? '取消收藏' : '收藏课程'}"
          class="absolute top-2.5 right-2.5 w-8 h-8 rounded-full flex items-center justify-center backdrop-blur-md transition-colors ${
            isFav ? 'text-star' : 'text-white/80 hover:text-white'
          }"
          style="background: rgba(13, 14, 18, 0.42);"
        >
          ${icons.star(16, isFav)}
        </button>

        <!-- Bottom-right episode badge -->
        <div
          class="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-md text-[12px] font-medium text-white tabular-nums backdrop-blur-sm"
          style="background: rgba(13, 14, 18, 0.62);"
        >
          ${course.watchedLectures}/${course.courTimes} 节
        </div>

        <!-- Ultra-thin watch progress bar along bottom edge -->
        <div class="absolute bottom-0 left-0 right-0 h-[3px]" style="background: rgba(255,255,255,0.18);">
          <div class="h-full" style="width:${pct}%; background:${pct === 100 ? 'var(--success)' : 'var(--primary)'};"></div>
        </div>
      </div>

      <!-- Concise 2-line metadata (no redundant text) -->
      <div class="px-0.5 min-w-0 space-y-0.5">
        <div class="flex items-center gap-2 min-w-0">
          <h3 class="text-[14px] font-semibold text-fg truncate group-hover:text-primary transition-colors">${escapeHtml(course.subjName)}</h3>
          ${isOffline ? `<span class="text-[12px] text-success shrink-0">离线</span>` : ''}
        </div>
        <div class="text-[12px] text-fg-muted truncate tabular-nums">
          ${escapeHtml(course.teacNames || '未标注教师')} · ${course.watchedLectures}/${course.courTimes} 节${course.hasAiTranscript ? ' · AI 字幕' : ''}
        </div>
      </div>
    </article>
  `;
}

function renderOfflineSection(records: OfflineRecord[]): string {
  if (!records.length) {
    return `
      <div class="py-20 text-center rounded-2xl bg-surface-container space-y-2">
        <div class="inline-flex items-center justify-center w-12 h-12 rounded-full bg-surface-high text-fg-muted mx-auto mb-1">
          ${icons.download(22)}
        </div>
        <div class="text-[14px] font-medium text-fg">还没有离线缓存的回放</div>
        <p class="text-[12px] text-fg-muted">在任意课程播放页点击「离线缓存」，即可保存到本地断网观看。</p>
      </div>
    `;
  }

  return `
    <div class="space-y-3">
      <div class="text-[13px] text-fg-muted">共 ${records.length} 节本地缓存视频</div>
      <div class="space-y-2.5">
        ${records
          .map((r) => {
            const pct = Math.round((r.progress || 0) * 100);
            return `
              <div class="rounded-2xl bg-surface-container p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div class="min-w-0 space-y-1">
                  <div class="text-[14px] font-semibold text-fg truncate">${escapeHtml(r.courseName)}</div>
                  <div class="text-[12px] text-fg-muted truncate">${escapeHtml(r.lectureTitle)} · ${escapeHtml(r.teacherName)}</div>
                  <div class="flex items-center gap-2 text-[12px] text-fg-subtle tabular-nums">
                    ${
                      r.status === 'done'
                        ? `<span class="text-success font-medium">已缓存</span><span>${formatBytes(r.totalBytes || r.receivedBytes)}</span>`
                        : r.status === 'error'
                          ? `<span class="text-danger">下载失败：${escapeHtml(r.error || '未知错误')}</span>`
                          : `<span class="text-primary">缓存中 ${pct}%</span><span>${formatBytes(r.receivedBytes)} / ${formatBytes(r.totalBytes)}</span>`
                    }
                  </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  ${
                    r.status === 'done'
                      ? `<button type="button" data-offline-play="${escapeHtml(r.courId)}" class="px-4 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-medium hover:opacity-90">播放</button>`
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
    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-5 gap-y-6">
      ${Array.from({ length: 6 })
        .map(
          () => `
        <div class="space-y-2.5 animate-pulse">
          <div class="w-full aspect-video rounded-2xl bg-surface-container"></div>
          <div class="h-4 w-2/3 rounded bg-surface-container"></div>
          <div class="h-3 w-1/2 rounded bg-surface-container"></div>
        </div>`
        )
        .join('')}
    </section>
  `;
}
