import { icons } from './icons.ts';
import type { ResolvedTheme, ThemeMode } from '../types/api.ts';

export interface LoginGateCallbacks {
  onOpenLogin: () => void;
  onEnterDemo: () => void;
  onSetTheme: (mode: ThemeMode) => void;
}

export function renderLoginGate(
  container: HTMLElement,
  themeMode: ThemeMode,
  resolvedTheme: ResolvedTheme,
  cb: LoginGateCallbacks
): void {
  const isDark = resolvedTheme === 'dark';
  const isSystem = themeMode === 'system';

  container.innerHTML = `
    <div class="h-full w-full flex flex-col bg-bg text-fg ft-fade-in">
      <!-- Minimal macOS title drag bar -->
      <header class="h-12 shrink-0 flex items-center justify-end gap-1.5 px-4 mac-drag">
        <button id="loginDarkLightBtn" type="button" class="mac-no-drag ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
          ${isDark ? icons.moon(14) : icons.sun(14)}
          <span>${isDark ? '暗夜' : '浅色'}</span>
        </button>
        <button id="loginSystemBtn" type="button" class="mac-no-drag ft-press inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
          isSystem
            ? 'bg-secondary-container text-primary'
            : 'text-fg-muted hover:text-fg hover:bg-surface-high'
        }">
          ${icons.monitor(14)}
          <span>跟随系统</span>
        </button>
      </header>

      <!-- Centered minimalist cardless welcome -->
      <main class="flex-1 flex flex-col items-center justify-center px-6 pb-12">
        <div class="w-full max-w-[420px] text-center space-y-6">
          <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-surface-container text-primary shadow-sm mx-auto">
            ${icons.brand(38)}
          </div>

          <div class="space-y-2">
            <h1 class="text-[26px] font-semibold tracking-tight text-fg font-display">云翼课堂</h1>
            <p class="text-[13px] leading-relaxed text-fg-muted">
              为南航课程回放重新设计的 Mac 桌面播放器<br/>
              清晰双屏课件 · AI 字幕搜索 · 截图笔记 · 深浅色跟随系统
            </p>
          </div>

          <div class="pt-2 space-y-3">
            <button id="openLoginBtn" type="button" class="ft-press w-full h-11 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90 flex items-center justify-center gap-2 shadow-sm">
              ${icons.shield(16)}
              <span>南航统一身份认证登录</span>
            </button>

            <button id="enterDemoBtn" type="button" class="ft-press w-full h-10 rounded-full bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high text-[13px] font-medium transition-colors">
              先进入演示模式体验界面
            </button>
          </div>

          <p class="text-xs text-fg-subtle pt-3 leading-relaxed">
            登录仅在学校官方统一身份认证窗口内完成，<br/>
            本软件不读取、不保存你的学号与密码。
          </p>
        </div>
      </main>
    </div>
  `;

  container.querySelector('#openLoginBtn')?.addEventListener('click', cb.onOpenLogin);
  container.querySelector('#enterDemoBtn')?.addEventListener('click', cb.onEnterDemo);
  container.querySelector('#loginDarkLightBtn')?.addEventListener('click', () => {
    cb.onSetTheme(isDark ? 'light' : 'dark');
  });
  container.querySelector('#loginSystemBtn')?.addEventListener('click', () => {
    cb.onSetTheme(isSystem ? resolvedTheme : 'system');
  });
}
