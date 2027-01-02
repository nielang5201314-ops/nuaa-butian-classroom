import type {
  AppPrefs,
  AppUpdateState,
  EnhanceLevel,
  PlayerLayoutMode,
  ResolvedTheme,
  ThemeMode,
  UserInfo,
  VideoFitMode,
} from '../types/api.ts';
import type { IndexStats, KnowledgeIndexingState } from '../services/knowledgeSearch.ts';
import type { OfflineCacheDirInfo } from '../services/api.ts';
import { escapeHtml, formatBytes } from '../utils/format.ts';
import {
  AUTHOR_GITHUB_URL,
  COMMUNITY_QQ_GROUP,
  copyTextNative,
  isAndroidPlatform,
  isWindowsPlatform,
  modKeyLabel,
  openExternalUrl,
  renderWinControlsHtml,
} from '../services/theme.ts';
import { icons } from './icons.ts';
import { APP_VERSION } from '../version.ts';

export interface SettingsViewProps {
  prefs: AppPrefs;
  resolvedTheme: ResolvedTheme;
  user: UserInfo | null;
  isDemo: boolean;
  indexStats: IndexStats;
  indexingState: KnowledgeIndexingState;
  offlineCount: number;
  offlineBytes: number;
  notesCount: number;
  offlineCacheDir?: OfflineCacheDirInfo | null;
  updateState?: AppUpdateState;
  onSetTheme: (mode: ThemeMode) => void;
  onUpdatePrefs: (patch: Partial<AppPrefs>) => void;
  onBuildAllKnowledgeIndex: () => void;
  onClearKnowledgeIndex: () => void;
  onOpenOfflineFolder: () => void;
  onNavigateOffline: () => void;
  onPickOfflineCacheDir?: () => void;
  onResetOfflineCacheDir?: () => void;
  onExportDiagnostics?: () => void;
  onCheckUpdate?: () => void;
  onDownloadUpdate?: () => void;
  onOpenOnboarding: () => void;
  onRelogin: () => void;
  onLogout: () => void;
  onNotify?: (message: string) => void;
}

const RELEASES_URL = `${AUTHOR_GITHUB_URL}/releases`;

function formatDisplayVersion(ver: string): string {
  const trimmed = ver.trim();
  if (!trimmed) return `v${APP_VERSION}`;
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`;
}

function renderUpdateStatusHtml(state: AppUpdateState): string {
  if (state.status === 'checking') {
    return `<div class="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-surface-low border border-hairline text-[12px] text-fg-muted">
      <span class="inline-flex ft-spin text-primary">${icons.refresh(13)}</span>
      <span>正在检查 Gitee 最新版本…</span>
    </div>`;
  }
  if (state.status === 'up_to_date') {
    return `<div class="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-surface-low border border-hairline text-[12px] text-success">
      ${icons.checkCircle(14)}
      <span>当前版本 ${escapeHtml(formatDisplayVersion(state.currentVersion))} 已是最新版本</span>
    </div>`;
  }
  if (state.status === 'available') {
    const nextVer = formatDisplayVersion(state.latestVersion || '');
    return `<div class="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-secondary-container/70 border border-primary/25 text-[12px]">
      <div class="min-w-0 space-y-0.5">
        <div class="font-semibold text-primary">发现新版本 ${escapeHtml(nextVer)}</div>
        ${state.releaseNotes ? `<div class="text-fg-muted leading-relaxed whitespace-pre-wrap break-words">${escapeHtml(state.releaseNotes)}</div>` : '<div class="text-fg-muted">点击右侧按钮即可自动下载并校验安装包</div>'}
      </div>
      <button id="setDownloadUpdateBtn" type="button" class="ft-press px-3.5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90 whitespace-nowrap">下载并安装</button>
    </div>`;
  }
  if (state.status === 'downloading') {
    const nextVer = state.latestVersion ? ` ${escapeHtml(formatDisplayVersion(state.latestVersion))}` : '';
    return `<div class="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-surface-low border border-hairline text-[12px] text-primary">
      <span class="inline-flex ft-spin">${icons.refresh(13)}</span>
      <span>正在后台下载并校验${nextVer} 更新包（SHA-256）…</span>
    </div>`;
  }
  if (state.status === 'downloaded') {
    return `<div class="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-surface-low border border-hairline text-[12px] text-success">
      ${icons.checkCircle(14)}
      <span>新版本安装包已下载，请按系统提示完成安装</span>
    </div>`;
  }
  if (state.status === 'error') {
    return `<div class="px-3.5 py-2 rounded-xl bg-surface-low border border-danger/25 text-[12px] text-danger">
      更新异常：${escapeHtml(state.message || '网络不可用，请稍后重试')}
    </div>`;
  }
  return '';
}

export function updateSettingsUpdateUI(
  container: HTMLElement,
  state: AppUpdateState,
  onDownloadUpdate?: () => void
): boolean {
  const btn = container.querySelector<HTMLButtonElement>('#setCheckUpdateBtn');
  const icon = container.querySelector<HTMLElement>('#setCheckUpdateIcon');
  const label = container.querySelector<HTMLElement>('#setCheckUpdateLabel');
  const slot = container.querySelector<HTMLElement>('#setUpdateStatusSlot');
  if (!btn || !slot) return false;

  const busy = state.status === 'checking' || state.status === 'downloading';
  btn.disabled = busy;
  icon?.classList.toggle('ft-spin', busy);
  if (label) {
    label.textContent =
      state.status === 'checking'
        ? '检查中…'
        : state.status === 'downloading'
          ? '下载中…'
          : '检查更新';
  }
  const html = renderUpdateStatusHtml(state);
  slot.innerHTML = html;
  slot.classList.toggle('hidden', !html);
  slot.querySelector('#setDownloadUpdateBtn')?.addEventListener('click', () => {
    onDownloadUpdate?.();
  });
  return true;
}

const SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

function pillBtn(active: boolean, dataAttr: string, label: string): string {
  return `<button type="button" aria-pressed="${active}" ${dataAttr} class="ft-settings-pill ft-press px-3 py-1.5 rounded-full text-[12px] font-medium transition-colors whitespace-nowrap ${
    active
      ? 'bg-primary text-primary-fg border border-primary font-semibold shadow-sm'
      : 'bg-surface-low text-fg-muted hover:text-fg hover:bg-surface-high border border-hairline'
  }">${escapeHtml(label)}</button>`;
}

function toggleRow(id: string, title: string, desc: string, checked: boolean): string {
  return `
    <div class="flex items-center justify-between gap-4 py-2.5">
      <div class="min-w-0">
        <div class="text-[13px] font-medium text-fg">${escapeHtml(title)}</div>
        <div class="text-[12px] text-fg-muted">${escapeHtml(desc)}</div>
      </div>
      <button
        id="${id}"
        type="button"
        role="switch"
        aria-checked="${checked}"
        class="relative w-10 h-6 rounded-full transition-colors shrink-0 ${checked ? 'bg-primary border border-transparent' : 'bg-surface-highest border border-hairline'}"
      >
        <span class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0'
        }"></span>
      </button>
    </div>
  `;
}

export function updateSettingsIndexingUI(
  container: HTMLElement,
  indexStats: IndexStats,
  indexingState: KnowledgeIndexingState
): boolean {
  const badge = container.querySelector<HTMLElement>('#setIdxStatsBadge');
  const wrap = container.querySelector<HTMLElement>('#setIdxProgressWrap');
  const label = container.querySelector<HTMLElement>('#setIdxProgressLabel');
  const pctEl = container.querySelector<HTMLElement>('#setIdxProgressPct');
  const bar = container.querySelector<HTMLElement>('#setIdxProgressBar');
  const buildBtn = container.querySelector<HTMLButtonElement>('#setBuildIdxBtn');
  const buildIcon = container.querySelector<HTMLElement>('#setBuildIdxIcon');
  const buildLabel = container.querySelector<HTMLElement>('#setBuildIdxLabel');
  const clearBtn = container.querySelector<HTMLButtonElement>('#setClearIdxBtn');
  if (!badge || !wrap || !label || !pctEl || !bar || !buildBtn || !buildLabel || !clearBtn) {
    return false;
  }

  const retryCount = indexStats.failedLectures + indexStats.partialLectures;
  badge.textContent = `全学期已索引 ${indexStats.indexedLectures} / ${indexStats.totalLectures} 节 · ${indexStats.indexedCourses} / ${indexStats.totalCourses} 门课${retryCount > 0 ? ` · ${retryCount} 节待重试` : ''}`;
  const pct =
    indexingState.running && indexingState.total > 0
      ? Math.min(100, Math.round((indexingState.done / indexingState.total) * 100))
      : 0;
  wrap.classList.toggle('hidden', !indexingState.running);
  if (indexingState.running) {
    label.textContent = `正在索引 ${indexingState.done} / ${indexingState.total}${indexingState.currentCourseName ? ` · ${indexingState.currentCourseName}` : ''}`;
    pctEl.textContent = `${pct}%`;
    bar.style.width = `${pct}%`;
  }
  buildBtn.disabled = indexingState.running;
  buildIcon?.classList.toggle('ft-spin', indexingState.running);
  buildLabel.textContent = indexingState.running
    ? '正在更新索引…'
    : indexStats.indexedLectures > 0
      ? '更新全部课程索引'
      : '建立全部课程索引';
  clearBtn.disabled = indexingState.running || indexStats.indexedLectures === 0;
  return true;
}

export function renderSettingsView(container: HTMLElement, props: SettingsViewProps): void {
  const prevScrollTop = container.querySelector<HTMLElement>('.ft-settings-main')?.scrollTop ?? 0;
  const { prefs, indexStats, indexingState } = props;
  const pct =
    indexingState.running && indexingState.total > 0
      ? Math.min(100, Math.round((indexingState.done / indexingState.total) * 100))
      : 0;
  const isAndroid = isAndroidPlatform();
  const shortcuts: Array<[string, string]> = isAndroid
    ? [
        ['双击播放区', '播放或暂停视频'],
        ['拖动进度条', '定位到课程时间点'],
        ['倍速按钮', '降低或提高播放速度'],
        ['截图按钮', '保存当前画面为笔记'],
        ['缩放按钮', '放大板书或公式'],
        ['上下滑动播放区', '左侧调亮度，右侧调音量'],
        ['搜索按钮', '搜索整门课知识点'],
        ['画面按钮', '切换画面'],
        ['全屏按钮', '全屏沉浸观看'],
        ['笔记按钮', '打开或新建笔记'],
      ]
    : [
        ['Space', '播放 / 暂停'],
        ['← / →', '快退 / 快进 5 秒'],
        ['[ / ]', '降低 / 提高倍速'],
        ['S', '截图保存为带图笔记'],
        ['Z', '自由缩放 / 还原画面'],
        ['Esc', '退出缩放或关闭弹窗'],
        ['Tab', '多机位主副屏互换'],
        ['F', '切换全屏模式'],
        [modKeyLabel('K'), '搜索整门课知识点'],
        [modKeyLabel(','), '打开设置'],
      ];

  container.innerHTML = `
    <div class="ft-settings-view ft-app-shell flex-1 min-w-0 h-full flex flex-col bg-bg overflow-hidden">
      <div class="ft-mac-drag-strip h-[26px] shrink-0 mac-drag"></div>

      <header class="ft-settings-header ft-floating-toolbar ft-glass-toolbar ${isWindowsPlatform() ? 'h-[48px] pl-6 pr-0' : 'h-[52px] px-6'} shrink-0 flex items-center justify-between gap-4 win-drag">
        <div class="flex items-center gap-2.5">
          <h1 class="text-[16px] font-semibold text-fg">设置</h1>
          <span class="px-2 py-0.5 rounded-full text-[11px] bg-surface-container text-fg-subtle">补天云课堂 ${APP_VERSION}</span>
        </div>
        ${renderWinControlsHtml(false)}
      </header>

      <main class="ft-settings-main flex-1 min-h-0 overflow-y-auto ft-scroll px-6 pb-10 pt-1">
        <div class="ft-settings-content max-w-[780px] mx-auto space-y-4">
          <!-- 1. 外观与主题 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-3.5">
            <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${props.resolvedTheme === 'dark' ? icons.moon(16) : icons.sun(16)}
              <span>外观与主题</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div class="text-[13px] font-medium text-fg">界面配色模式</div>
                <div class="text-[12px] text-fg-muted">支持跟随系统外观自动切换</div>
              </div>
              <div class="inline-flex items-center gap-1 p-1 rounded-full bg-surface-low border border-hairline">
                ${(
                  [
                    ['system', '跟随系统'],
                    ['light', '极简浅色'],
                    ['dark', '深邃暗夜'],
                  ] as Array<[ThemeMode, string]>
                )
                  .map(([m, label]) =>
                    `<button type="button" aria-pressed="${prefs.theme === m}" data-set-theme="${m}" class="ft-settings-pill ft-press px-3 py-1 rounded-full text-[12px] font-medium transition-colors whitespace-nowrap ${
                      prefs.theme === m ? 'bg-primary text-primary-fg border border-primary font-semibold shadow-sm' : 'text-fg-muted hover:text-fg border border-transparent'
                    }">${label}</button>`
                  )
                  .join('')}
              </div>
            </div>
          </section>

          <!-- 2. 默认播放偏好 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-4">
            <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${icons.playCircle(16)}
              <span>默认播放偏好</span>
            </div>

            <div class="space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <span class="text-[13px] text-fg">默认倍速</span>
                <div class="flex flex-wrap items-center gap-1.5">
                  ${SPEED_OPTIONS.map((s) =>
                    pillBtn(Math.abs(prefs.defaultSpeed - s) < 0.01, `data-set-speed="${s}"`, `${s.toFixed(s % 1 === 0 ? 1 : s === 1.5 ? 1 : 2)}x`)
                  ).join('')}
                </div>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <span class="text-[13px] text-fg">默认画面布局</span>
                <div class="flex items-center gap-1.5">
                  ${(
                    [
                      ['pip', '画中画'],
                      ['split', '分屏'],
                      ['single', '单屏'],
                    ] as Array<[PlayerLayoutMode, string]>
                  )
                    .map(([m, lbl]) => pillBtn(prefs.layoutMode === m, `data-set-layout="${m}"`, lbl))
                    .join('')}
                </div>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <span class="text-[13px] text-fg">默认画面比例</span>
                <div class="flex items-center gap-1.5">
                  ${(
                    [
                      ['contain', '适应'],
                      ['cover', '去黑边'],
                      ['fill', '拉伸'],
                    ] as Array<[VideoFitMode, string]>
                  )
                    .map(([m, lbl]) => pillBtn(prefs.videoFit === m, `data-set-fit="${m}"`, lbl))
                    .join('')}
                </div>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <span class="text-[13px] text-fg">默认画面超分</span>
                <div class="flex items-center gap-1.5">
                  ${(
                    [
                      ['off', '关闭'],
                      ['text', '清晰超分'],
                      ['strong', '板书增强'],
                    ] as Array<[EnhanceLevel, string]>
                  )
                    .map(([lv, lbl]) => pillBtn(prefs.enhanceLevel === lv, `data-set-enhance="${lv}"`, lbl))
                    .join('')}
                </div>
              </div>
            </div>

            <div class="border-t border-hairline pt-2 divide-y divide-black/5 dark:divide-white/5">
              ${toggleRow('setToggleSub', '默认开启 AI 字幕', '打开课程回放时自动在画面下方显示同步字幕', prefs.subtitleEnabled)}
              ${toggleRow('setToggleAudioEnh', '默认开启人声增强', '柔和提升老师讲课人声，减少刺耳背景底噪', prefs.audioEnhance)}
              ${toggleRow('setTogglePreload', '默认开启边播边预加载', '播放课程时在后台提前缓冲后续视频内容，拖动进度条更流畅', prefs.videoPreload !== false)}
              ${toggleRow(
                'setToggleSidebar',
                isAndroid ? '默认展开学习面板' : '默认展开右侧学习面板',
                isAndroid ? '进入播放页时自动展开课次目录、字幕与笔记栏' : '进入播放页时自动展开课次目录、字幕与笔记栏',
                prefs.sidebarOpen
              )}
            </div>
          </section>

          <!-- 3. 知识点搜索索引 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-3.5">
            <div class="flex items-center justify-between gap-3 flex-wrap">
              <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
                ${icons.sparkles(16)}
                <span>知识点搜索索引</span>
              </div>
              <span id="setIdxStatsBadge" class="px-2.5 py-0.5 rounded-full text-[12px] bg-surface-high text-fg-muted tabular-nums">
                全学期已索引 ${indexStats.indexedLectures} / ${indexStats.totalLectures} 节 · ${indexStats.indexedCourses} / ${indexStats.totalCourses} 门课${indexStats.failedLectures + indexStats.partialLectures > 0 ? ` · ${indexStats.failedLectures + indexStats.partialLectures} 节待重试` : ''}
              </span>
            </div>
            <p class="text-[12px] text-fg-muted leading-relaxed">
              ${isAndroid ? '索引仅保存在此设备，用于首页和播放页快速检索知识点所在的课次与时间点。平时播放课程时也会自动增量收录。' : '索引仅保存在本机，用于首页和播放页快速检索知识点所在的课次与时间点。平时播放课程时也会自动增量收录。'}
            </p>
            <div id="setIdxProgressWrap" class="space-y-2 ${indexingState.running ? '' : 'hidden'}">
              <div class="flex items-center justify-between text-[12px] text-primary tabular-nums">
                <span id="setIdxProgressLabel">正在索引 ${indexingState.done} / ${indexingState.total}${indexingState.currentCourseName ? ` · ${escapeHtml(indexingState.currentCourseName)}` : ''}</span>
                <span id="setIdxProgressPct">${pct}%</span>
              </div>
              <div class="h-[4px] rounded-full overflow-hidden bg-surface-highest"><div id="setIdxProgressBar" class="h-full bg-primary transition-all duration-200" style="width:${pct}%;"></div></div>
            </div>
            <div class="flex flex-wrap items-center gap-2.5">
              <button id="setBuildIdxBtn" type="button" ${indexingState.running ? 'disabled' : ''} class="ft-press inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90 disabled:opacity-75 disabled:cursor-not-allowed">
                <span id="setBuildIdxIcon" class="inline-flex items-center justify-center shrink-0 ${indexingState.running ? 'ft-spin' : ''}">${icons.refresh(13)}</span>
                <span id="setBuildIdxLabel">${indexingState.running ? '正在更新索引…' : indexStats.indexedLectures > 0 ? '更新全部课程索引' : '建立全部课程索引'}</span>
              </button>
              <button id="setClearIdxBtn" type="button" ${indexingState.running || indexStats.indexedLectures === 0 ? 'disabled' : ''} class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-low border border-hairline text-danger text-[12px] font-medium hover:bg-surface-high disabled:opacity-40 disabled:cursor-not-allowed">
                ${icons.trash(13)}
                <span>清空本地索引</span>
              </button>
            </div>
          </section>

          <!-- 4. 本地存储与离线缓存 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-3.5">
            <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${icons.folder(16)}
              <span>本地存储与离线缓存</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[12px]">
              <div class="rounded-xl bg-surface-low border border-hairline px-3.5 py-2.5">
                <div class="text-fg-subtle">已缓存课次</div>
                <div class="text-[16px] font-semibold text-fg tabular-nums mt-0.5">${props.offlineCount} 节</div>
              </div>
              <div class="rounded-xl bg-surface-low border border-hairline px-3.5 py-2.5">
                <div class="text-fg-subtle">缓存占用空间</div>
                <div class="text-[16px] font-semibold text-fg tabular-nums mt-0.5">${formatBytes(props.offlineBytes)}</div>
              </div>
              <div class="rounded-xl bg-surface-low border border-hairline px-3.5 py-2.5">
                <div class="text-fg-subtle">本地课堂笔记</div>
                <div class="text-[16px] font-semibold text-fg tabular-nums mt-0.5">${props.notesCount} 条</div>
              </div>
            </div>
            <div class="rounded-xl bg-surface-low border border-hairline px-3.5 py-2.5 space-y-1">
              <div class="flex items-center justify-between gap-2 text-[12px]">
                <span class="text-fg-subtle">当前缓存目录</span>
                <span class="px-2 py-0.5 rounded-full text-[11px] font-medium ${props.offlineCacheDir?.isCustom && !isAndroid ? 'bg-secondary-container text-primary' : 'bg-surface-high text-fg-muted'}">${isAndroid ? '应用管理' : props.offlineCacheDir?.isCustom ? '自定义' : '默认'}</span>
              </div>
              <div class="text-[12px] ${isAndroid ? 'text-fg' : 'font-mono'} text-fg truncate select-text" title="${escapeHtml(isAndroid ? '由 Android 应用管理' : props.offlineCacheDir?.effectiveDir ?? (props.isDemo ? '演示模式（登录后可自定义缓存目录）' : '应用默认数据目录'))}">
                ${escapeHtml(isAndroid ? '由 Android 应用管理' : props.offlineCacheDir?.effectiveDir ?? (props.isDemo ? '演示模式（登录后可自定义缓存目录）' : '应用默认数据目录'))}
              </div>
              <div class="text-[11px] text-fg-subtle">${isAndroid ? '视频保存在应用专属设备存储中，系统会在卸载应用时清理这些文件。' : '新下载的视频将保存到该目录的账号专属子文件夹；更改目录后，原有已缓存视频仍可正常播放。'}</div>
            </div>
            <div class="flex flex-wrap items-center gap-2.5">
              ${!isAndroid ? `<button id="setPickCacheDirBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-primary text-primary-fg text-[12px] font-semibold hover:opacity-90">
                ${icons.folder(13)}
                <span>更改缓存目录</span>
              </button>` : ''}
              ${
                !isAndroid && props.offlineCacheDir?.isCustom
                  ? `<button id="setResetCacheDirBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-low border border-hairline text-fg-muted hover:text-fg text-[12px] font-medium hover:bg-surface-high">恢复默认目录</button>`
                  : ''
              }
              ${!isAndroid ? `<button id="setOpenFolderBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-low border border-hairline text-fg text-[12px] font-medium hover:bg-surface-high">
                ${icons.folder(13)}
                <span>打开缓存文件夹</span>
              </button>` : ''}
              <button id="setGoOfflineBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-low border border-hairline text-fg-muted hover:text-fg text-[12px] font-medium hover:bg-surface-high">
                ${icons.download(13)}
                <span>前往离线缓存</span>
              </button>
            </div>
          </section>

          <!-- 5. 诊断日志与问题反馈 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-3.5">
            <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${icons.shield(16)}
              <span>诊断日志与问题反馈</span>
            </div>
            <p class="text-[12px] text-fg-muted leading-relaxed">
              遇到报错或播放异常时，可导出日志发到交流群协助排查。日志会自动剔除学号、用户名、Cookie、Token 与本机路径用户名，也不会包含笔记正文或截图内容。
            </p>
            <div class="flex flex-wrap items-center gap-2.5">
              <button id="setExportDiagBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-low border border-hairline text-fg text-[12px] font-medium hover:bg-surface-high">
                ${icons.download(13)}
                <span>导出诊断日志</span>
              </button>
            </div>
          </section>

          <!-- 6. 快捷键一览 -->
          <section class="rounded-2xl bg-surface-container border border-hairline p-5 space-y-3.5">
            <div class="flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${isAndroid ? icons.panelRight(16) : icons.keyboard(16)}
              <span>${isAndroid ? '平板操作一览' : '快捷键一览'}</span>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 text-[12px]">
              ${shortcuts
                .map(
                  ([key, desc]) => `
                <div class="flex items-center justify-between gap-2 py-1 border-b border-black/5 dark:border-white/5">
                  <span class="text-fg-muted">${escapeHtml(desc)}</span>
                  ${
                    isAndroid
                      ? `<span class="px-2 py-0.5 rounded-md bg-surface-low border border-hairline text-fg text-[11px] font-medium whitespace-nowrap">${escapeHtml(key)}</span>`
                      : `<kbd class="px-2 py-0.5 rounded-md bg-surface-low border border-hairline text-fg font-mono text-[11px] font-medium whitespace-nowrap">${escapeHtml(key)}</kbd>`
                  }
                </div>`
                )
                .join('')}
            </div>
          </section>

          <!-- 7. 关于（CC Switch 简洁风格） -->
          <section class="rounded-2xl bg-surface-container border border-hairline overflow-hidden">
            <div class="px-5 pt-4 pb-2 flex items-center gap-2 text-[14px] font-semibold text-fg">
              ${icons.info(16)}
              <span>关于</span>
            </div>

            <div class="px-5 py-4 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-3.5 min-w-0">
                  <div class="w-11 h-11 rounded-2xl bg-surface-low border border-hairline flex items-center justify-center shrink-0">
                    ${icons.brand(34)}
                  </div>
                  <div class="min-w-0">
                    <div class="text-[15px] font-semibold text-fg leading-snug">补天云课堂</div>
                    <div class="text-[12px] text-fg-muted tabular-nums">版本 ${escapeHtml(formatDisplayVersion(props.updateState?.currentVersion || APP_VERSION))}</div>
                  </div>
                </div>
                <button
                  id="setCheckUpdateBtn"
                  type="button"
                  ${props.updateState?.status === 'checking' || props.updateState?.status === 'downloading' ? 'disabled' : ''}
                  class="ft-press inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-surface-low border border-hairline text-[12px] font-medium text-fg hover:bg-surface-high disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  <span id="setCheckUpdateIcon" class="inline-flex items-center justify-center ${props.updateState?.status === 'checking' || props.updateState?.status === 'downloading' ? 'ft-spin' : ''}">${icons.refresh(13)}</span>
                  <span id="setCheckUpdateLabel">${props.updateState?.status === 'checking' ? '检查中…' : props.updateState?.status === 'downloading' ? '下载中…' : '检查更新'}</span>
                </button>
              </div>
              <div id="setUpdateStatusSlot" class="${props.updateState && props.updateState.status !== 'idle' ? '' : 'hidden'}">${props.updateState ? renderUpdateStatusHtml(props.updateState) : ''}</div>
            </div>

            <div class="px-5 py-3 border-t border-hairline flex items-center justify-between gap-4">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-[13px] font-medium text-fg">启动时自动检查更新</span>
                <span class="inline-flex items-center justify-center w-4 h-4 rounded-full border border-hairline text-[10px] text-fg-subtle cursor-help" title="开启后每次启动应用会自动检查 Gitee 是否有新版本，并从 Gitee 下载安装包（国内网络直连）">?</span>
              </div>
              <button
                id="setToggleAutoUpdate"
                type="button"
                role="switch"
                aria-checked="${prefs.autoCheckUpdate !== false}"
                class="relative w-10 h-6 rounded-full transition-colors shrink-0 ${prefs.autoCheckUpdate !== false ? 'bg-primary border border-transparent' : 'bg-surface-highest border border-hairline'}"
              >
                <span class="absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                  prefs.autoCheckUpdate !== false ? 'translate-x-4' : 'translate-x-0'
                }"></span>
              </button>
            </div>

            <div class="px-5 py-3.5 border-t border-hairline flex flex-wrap items-center gap-2">
              <button id="setOpenGithubBtn" type="button" title="nielang5201314-ops/nuaa-butian-classroom" class="ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-low border border-hairline text-[12px] font-medium text-fg hover:bg-surface-high transition-colors">
                ${icons.externalLink(13)}
                <span>GitHub</span>
              </button>
              <button id="setOpenReleasesBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-low border border-hairline text-[12px] font-medium text-fg hover:bg-surface-high transition-colors">
                ${icons.fileText(13)}
                <span>更新日志</span>
              </button>
              <button id="setOnboardingBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-low border border-hairline text-[12px] font-medium text-fg hover:bg-surface-high transition-colors">
                ${icons.sparkles(13)}
                <span>使用教程</span>
              </button>
              <button id="setCopyQqBtn" type="button" class="ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface-low border border-hairline text-[12px] font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
                ${icons.copy(12)}
                <span>QQ 群 <span class="font-mono text-fg">${COMMUNITY_QQ_GROUP}</span></span>
              </button>
            </div>

            <div class="px-5 py-3 border-t border-hairline flex flex-wrap items-center justify-between gap-2.5">
              <div class="text-[12px] text-fg-muted min-w-0 truncate">
                ${
                  props.isDemo
                    ? '当前处于演示模式，登录学校统一身份认证后可同步真实课程'
                    : `${escapeHtml(props.user?.userName ?? '同学')} · ${escapeHtml(props.user?.orgaName ?? '南京航空航天大学')}`
                }
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button id="setReloginBtn" type="button" class="ft-press px-3 py-1 rounded-full bg-surface-low border border-hairline text-primary text-[12px] font-medium hover:bg-surface-high">${props.isDemo ? '登录账号' : '重新登录'}</button>
                ${
                  props.isDemo
                    ? ''
                    : `<button id="setLogoutBtn" type="button" class="ft-press px-3 py-1 rounded-full bg-surface-low border border-hairline text-danger text-[12px] font-medium hover:bg-surface-high">退出登录</button>`
                }
              </div>
            </div>
          </section>
        </div>
      </main>
    </div>
  `;

  const nextScrollEl = container.querySelector<HTMLElement>('.ft-settings-main');
  const settingsHeaderEl = container.querySelector<HTMLElement>('.ft-settings-header');
  if (nextScrollEl && prevScrollTop > 0) {
    nextScrollEl.scrollTop = prevScrollTop;
  }
  if (nextScrollEl && settingsHeaderEl) {
    const syncHeaderScroll = () => {
      const scrolled = nextScrollEl.scrollTop > 6;
      settingsHeaderEl.classList.toggle('is-scrolled', scrolled);
      nextScrollEl.classList.toggle('ft-scroll-edge-top', scrolled);
    };
    syncHeaderScroll();
    nextScrollEl.addEventListener('scroll', syncHeaderScroll, { passive: true });
  }

  container.querySelectorAll<HTMLButtonElement>('[data-set-theme]').forEach((btn) => {
    btn.addEventListener('click', () => props.onSetTheme(btn.dataset.setTheme as ThemeMode));
  });
  container.querySelectorAll<HTMLButtonElement>('[data-set-speed]').forEach((btn) => {
    btn.addEventListener('click', () => props.onUpdatePrefs({ defaultSpeed: Number(btn.dataset.setSpeed) }));
  });
  container.querySelectorAll<HTMLButtonElement>('[data-set-layout]').forEach((btn) => {
    btn.addEventListener('click', () => props.onUpdatePrefs({ layoutMode: btn.dataset.setLayout as PlayerLayoutMode }));
  });
  container.querySelectorAll<HTMLButtonElement>('[data-set-fit]').forEach((btn) => {
    btn.addEventListener('click', () => props.onUpdatePrefs({ videoFit: btn.dataset.setFit as VideoFitMode }));
  });
  container.querySelectorAll<HTMLButtonElement>('[data-set-enhance]').forEach((btn) => {
    btn.addEventListener('click', () => props.onUpdatePrefs({ enhanceLevel: btn.dataset.setEnhance as EnhanceLevel }));
  });

  container.querySelector('#setToggleSub')?.addEventListener('click', () => {
    props.onUpdatePrefs({ subtitleEnabled: !prefs.subtitleEnabled });
  });
  container.querySelector('#setToggleAudioEnh')?.addEventListener('click', () => {
    props.onUpdatePrefs({ audioEnhance: !prefs.audioEnhance });
  });
  container.querySelector('#setTogglePreload')?.addEventListener('click', () => {
    props.onUpdatePrefs({ videoPreload: !(prefs.videoPreload !== false) });
  });
  container.querySelector('#setToggleAutoUpdate')?.addEventListener('click', () => {
    props.onUpdatePrefs({ autoCheckUpdate: !(prefs.autoCheckUpdate !== false) });
  });
  container.querySelector('#setCheckUpdateBtn')?.addEventListener('click', () => {
    props.onCheckUpdate?.();
  });
  container.querySelector('#setDownloadUpdateBtn')?.addEventListener('click', () => {
    props.onDownloadUpdate?.();
  });
  container.querySelector('#setOpenReleasesBtn')?.addEventListener('click', () => {
    openExternalUrl(RELEASES_URL);
  });
  container.querySelector('#setToggleSidebar')?.addEventListener('click', () => {
    props.onUpdatePrefs({ sidebarOpen: !prefs.sidebarOpen });
  });

  container.querySelector('#setBuildIdxBtn')?.addEventListener('click', props.onBuildAllKnowledgeIndex);
  container.querySelector('#setClearIdxBtn')?.addEventListener('click', props.onClearKnowledgeIndex);
  container.querySelector('#setOpenFolderBtn')?.addEventListener('click', props.onOpenOfflineFolder);
  container.querySelector('#setGoOfflineBtn')?.addEventListener('click', props.onNavigateOffline);
  container.querySelector('#setPickCacheDirBtn')?.addEventListener('click', () => props.onPickOfflineCacheDir?.());
  container.querySelector('#setResetCacheDirBtn')?.addEventListener('click', () => props.onResetOfflineCacheDir?.());
  container.querySelector('#setExportDiagBtn')?.addEventListener('click', () => props.onExportDiagnostics?.());
  container.querySelector('#setOnboardingBtn')?.addEventListener('click', props.onOpenOnboarding);
  container.querySelector('#setReloginBtn')?.addEventListener('click', props.onRelogin);
  container.querySelector('#setLogoutBtn')?.addEventListener('click', props.onLogout);
  container.querySelector('#setCopyQqBtn')?.addEventListener('click', () => {
    copyTextNative(COMMUNITY_QQ_GROUP);
    props.onNotify?.(`QQ群号 ${COMMUNITY_QQ_GROUP} 已复制，可直接粘贴到 QQ`);
  });
  container.querySelector('#setOpenGithubBtn')?.addEventListener('click', () => {
    openExternalUrl(AUTHOR_GITHUB_URL);
  });
}
