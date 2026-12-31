import {
  AUTHOR_GITHUB_URL,
  COMMUNITY_QQ_GROUP,
  copyTextNative,
  isAndroidPlatform,
  isWindowsPlatform,
  openExternalUrl,
  renderWinControlsHtml,
} from '../services/theme.ts';
import { escapeHtml } from '../utils/format.ts';
import { icons } from './icons.ts';
import type { ResolvedTheme, ThemeMode } from '../types/api.ts';

const DEMO_ENABLED = import.meta.env.DEV || import.meta.env.MODE === 'test';

export interface LoginGateCallbacks {
  onOpenLogin: () => void;
  onEnterDemo?: () => void;
  onEnterOffline?: () => void;
  onSetTheme: (mode: ThemeMode) => void;
}

export interface LoginGateOptions {
  offlineCount?: number;
  offlineAccountName?: string;
  networkOffline?: boolean;
}

export function renderLoginGate(
  container: HTMLElement,
  _themeMode: ThemeMode,
  resolvedTheme: ResolvedTheme,
  cb: LoginGateCallbacks,
  opts?: LoginGateOptions
): void {
  const isDark = resolvedTheme === 'dark';
  const platformLabel = isAndroidPlatform()
    ? '安卓平板播放器'
    : isWindowsPlatform()
      ? 'Windows 桌面播放器'
      : 'Mac 桌面播放器';
  const offlineCount = opts?.offlineCount ?? 0;
  const showOfflineBtn = offlineCount > 0 && Boolean(cb.onEnterOffline);

  container.innerHTML = `
    <div class="h-full w-full flex flex-col bg-bg text-fg ft-fade-in">
      <!-- Minimal title drag bar (with A1 window controls on Windows) -->
      <header class="h-12 shrink-0 flex items-center justify-end gap-1.5 ${isWindowsPlatform() ? 'pl-4 pr-0' : 'px-4'} mac-drag win-drag">
        <button id="loginDarkLightBtn" type="button" class="mac-no-drag win-no-drag ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
          ${isDark ? icons.moon(14) : icons.sun(14)}
          <span>${isDark ? '暗夜' : '浅色'}</span>
        </button>
        ${renderWinControlsHtml(false)}
      </header>

      <!-- Centered minimalist cardless welcome -->
      <main class="flex-1 flex flex-col items-center justify-center px-6 pb-12">
        <div class="w-full max-w-[420px] text-center space-y-6">
          <div class="inline-flex items-center justify-center w-20 h-20 rounded-3xl bg-surface-container shadow-sm mx-auto">
            ${icons.brand(56)}
          </div>

          <div class="space-y-2">
            <h1 class="text-[26px] font-semibold tracking-tight text-fg font-display">补天云课堂</h1>
            <p class="text-[13px] leading-relaxed text-fg-muted">
              为南航课程回放重新设计的 ${platformLabel}<br/>
              清晰双屏课件 · AI 字幕搜索 · 截图笔记 · 深浅色跟随系统
            </p>
            ${
              opts?.networkOffline
                ? `<div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-surface-container text-warning text-[12px] font-medium mt-1">
                    当前无法连接校园网，请检查网络或使用已缓存课程
                  </div>`
                : ''
            }
          </div>

          <div class="pt-2 space-y-3">
            <button id="openLoginBtn" type="button" class="ft-press w-full h-11 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90 flex items-center justify-center gap-2 shadow-sm">
              ${icons.shield(16)}
              <span>南航统一身份认证登录</span>
            </button>

            ${
              showOfflineBtn
                ? `<button id="enterOfflineBtn" type="button" class="ft-press w-full h-10 rounded-full bg-secondary-container text-primary hover:opacity-90 text-[13px] font-semibold flex items-center justify-center gap-2 transition-colors">
                    ${icons.download(15)}
                    <span>离线观看已缓存课程（${offlineCount} 节${opts?.offlineAccountName ? ` · ${escapeHtml(opts.offlineAccountName)}` : ''}）</span>
                  </button>`
                : ''
            }

            ${DEMO_ENABLED && cb.onEnterDemo ? `<button id="enterDemoBtn" type="button" class="ft-press w-full h-10 rounded-full bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high text-[13px] font-medium transition-colors">
              先进入演示模式体验界面
            </button>` : ''}
          </div>

          <p class="text-xs text-fg-subtle pt-3 leading-relaxed">
            登录仅在学校官方统一身份认证窗口内完成，<br/>
            本软件不读取、不保存你的学号与密码。
          </p>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[12px]">
            <button id="loginCopyQqBtn" type="button" class="ft-press inline-flex items-center justify-center gap-1.5 rounded-full bg-surface-low border border-hairline px-3 py-2 text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
              交流群 QQ：${COMMUNITY_QQ_GROUP}
            </button>
            <button id="loginOpenGithubBtn" type="button" class="ft-press inline-flex items-center justify-center gap-1.5 rounded-full bg-surface-low border border-hairline px-3 py-2 text-fg-muted hover:text-primary hover:bg-surface-high transition-colors">
              作者 GitHub ${icons.externalLink(12)}
            </button>
          </div>
        </div>
      </main>
    </div>
  `;

  container.querySelector('#openLoginBtn')?.addEventListener('click', cb.onOpenLogin);
  container.querySelector('#enterOfflineBtn')?.addEventListener('click', () => cb.onEnterOffline?.());
  if (DEMO_ENABLED && cb.onEnterDemo) container.querySelector('#enterDemoBtn')?.addEventListener('click', cb.onEnterDemo);
  container.querySelector('#loginDarkLightBtn')?.addEventListener('click', () => {
    cb.onSetTheme(isDark ? 'light' : 'dark');
  });
  const qqBtn = container.querySelector<HTMLButtonElement>('#loginCopyQqBtn');
  if (qqBtn) {
    let resetTimer: number | null = null;
    qqBtn.addEventListener('click', () => {
      copyTextNative(COMMUNITY_QQ_GROUP);
      qqBtn.textContent = `已复制 QQ 群号：${COMMUNITY_QQ_GROUP}`;
      if (resetTimer !== null) window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        qqBtn.textContent = `交流群 QQ：${COMMUNITY_QQ_GROUP}`;
      }, 1800);
    });
  }
  container.querySelector('#loginOpenGithubBtn')?.addEventListener('click', () => {
    openExternalUrl(AUTHOR_GITHUB_URL);
  });
}
