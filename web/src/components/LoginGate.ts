import { icons } from './icons.ts';
import type { ThemeMode } from '../types/api.ts';
import { themeModeLabel } from '../services/theme.ts';

export interface LoginGateCallbacks {
  onOpenLogin: () => void;
  onEnterDemo: () => void;
  onCycleTheme: () => void;
}

export function renderLoginGate(
  container: HTMLElement,
  themeMode: ThemeMode,
  cb: LoginGateCallbacks
): void {
  const themeIcon = themeMode === 'system' ? icons.monitor(15) : themeMode === 'dark' ? icons.moon(15) : icons.sun(15);

  container.innerHTML = `
    <div class="h-full w-full flex flex-col bg-bg text-fg ft-fade-in">
      <!-- Minimal macOS title drag bar -->
      <header class="h-12 shrink-0 flex items-center justify-end px-4 mac-drag">
        <button id="loginThemeBtn" type="button" class="mac-no-drag inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-fg-muted hover:text-fg hover:bg-surface-high transition-colors">
          ${themeIcon}
          <span>${themeModeLabel(themeMode)}</span>
        </button>
      </header>

      <!-- Centered minimalist cardless welcome -->
      <main class="flex-1 flex flex-col items-center justify-center px-6 pb-12">
        <div class="w-full max-w-[420px] text-center space-y-6">
          <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-surface-container text-primary shadow-sm mx-auto">
            ${icons.brand(38)}
          </div>

          <div class="space-y-2">
            <h1 class="text-[26px] font-semibold tracking-tight text-fg font-display">飞天云课堂</h1>
            <p class="text-[13px] leading-relaxed text-fg-muted">
              为南航课程回放重新设计的 Mac 桌面播放器<br/>
              清晰双屏课件 · AI 字幕搜索 · 截 PPT 笔记 · 深浅色跟随系统
            </p>
          </div>

          <div class="pt-2 space-y-3">
            <button id="openLoginBtn" type="button" class="w-full h-11 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90 active:scale-[0.99] transition-all flex items-center justify-center gap-2 shadow-sm">
              ${icons.shield(16)}
              <span>统一身份认证登录（支持 i 南航扫码）</span>
            </button>

            <button id="enterDemoBtn" type="button" class="w-full h-10 rounded-full bg-surface-container text-fg-muted hover:text-fg hover:bg-surface-high text-[13px] font-medium transition-colors">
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
  container.querySelector('#loginThemeBtn')?.addEventListener('click', cb.onCycleTheme);
}
