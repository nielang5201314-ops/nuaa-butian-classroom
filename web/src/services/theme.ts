import type { ResolvedTheme, ThemeMode } from '../types/api.ts';
import { resolveTheme } from '../utils/sync.ts';

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        native?: {
          postMessage: (msg: Record<string, unknown>) => void;
        };
      };
    };
    chrome?: {
      webview?: {
        postMessage: (msg: unknown) => void;
      };
    };
    AndroidNative?: {
      postMessage: (msg: string) => void;
      getLocalAuthToken?: () => string;
      getSafeAreaInsetsJson?: () => string;
    };
    __feitianAuthUpdated?: () => void;
    __feitianNativeEvent?: (event: { type: string; payload?: unknown }) => void;
    __feitianHandleBack?: () => boolean;
    __feitianSubtitleFileSelected?: (text: string, fileName: string) => void;
    __feitianApplySafeArea?: (top: number, right: number, bottom: number, left: number) => void;
  }
}

export function isAndroidPlatform(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.AndroidNative?.postMessage) return true;
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('platform-android')) {
    return true;
  }
  if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) {
    return true;
  }
  return false;
}

export function isWindowsPlatform(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.chrome?.webview) return true;
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('platform-win')) {
    return true;
  }
  if (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)) {
    return true;
  }
  return false;
}

export function modKeyLabel(key: string): string {
  return isWindowsPlatform() ? `Ctrl+${key}` : `⌘${key}`;
}

export function applyAndroidSafeAreaInsets(top: number, right: number, bottom: number, left: number): void {
  if (typeof document === 'undefined') return;
  const style = document.documentElement?.style;
  if (!style?.setProperty) return;
  const clampPx = (v: number): string => {
    const n = Number(v);
    if (!Number.isFinite(n)) return '0px';
    return `${Math.max(0, Math.round(n))}px`;
  };
  style.setProperty('--ft-safe-top', clampPx(top));
  style.setProperty('--ft-safe-right', clampPx(right));
  style.setProperty('--ft-safe-bottom', clampPx(bottom));
  style.setProperty('--ft-safe-left', clampPx(left));
}

export function syncAndroidSafeAreaFromNative(): void {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.AndroidNative?.getSafeAreaInsetsJson?.();
    if (!raw) return;
    const parsed = JSON.parse(raw) as { top?: number; right?: number; bottom?: number; left?: number };
    applyAndroidSafeAreaInsets(
      parsed.top ?? 0,
      parsed.right ?? 0,
      parsed.bottom ?? 0,
      parsed.left ?? 0
    );
  } catch {
    // Ignore malformed native inset payload
  }
}

if (typeof document !== 'undefined') {
  document.documentElement.classList.toggle('platform-win', isWindowsPlatform());
  const android = isAndroidPlatform();
  document.documentElement.classList.toggle('platform-android', android);
  if (android && typeof window !== 'undefined') {
    window.__feitianApplySafeArea = applyAndroidSafeAreaInsets;
    syncAndroidSafeAreaFromNative();
  }
}

export function isNativeHost(): boolean {
  return Boolean(
    window.webkit?.messageHandlers?.native?.postMessage ||
      window.chrome?.webview?.postMessage ||
      window.AndroidNative?.postMessage
  );
}

export const COMMUNITY_QQ_GROUP = '1129661057';
export const AUTHOR_GITHUB_URL = 'https://github.com/nielang5201314-ops/nuaa-butian-classroom';

export function postNative(payload: Record<string, unknown>): void {
  try {
    if (window.webkit?.messageHandlers?.native?.postMessage) {
      window.webkit.messageHandlers.native.postMessage(payload);
    } else if (window.chrome?.webview?.postMessage) {
      window.chrome.webview.postMessage(payload);
    } else if (window.AndroidNative?.postMessage) {
      window.AndroidNative.postMessage(JSON.stringify(payload));
    }
  } catch {
    // Ignore when running inside a standard browser
  }
}

export function copyTextNative(text: string): void {
  if (isNativeHost()) {
    postNative({ type: 'copyText', text });
    return;
  }
  try {
    void navigator.clipboard?.writeText(text)?.catch(() => {});
  } catch {
    // Ignore clipboard unavailability in non-secure/test contexts
  }
}

export function openExternalUrl(url: string): void {
  if (!url.startsWith('https://')) return;
  if (isNativeHost()) {
    postNative({ type: 'openExternal', url });
    return;
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    // Ignore popup blocks or missing window.open
  }
}

export function renderWinControlsHtml(withDivider = true): string {
  if (!isWindowsPlatform()) return '';
  return `<div class="ft-win-controls win-no-drag${withDivider ? ' ft-win-controls-div' : ''}">
    <button type="button" data-win-act="minimize" class="ft-win-btn" title="最小化" aria-label="最小化">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 5h8" stroke="currentColor" stroke-width="1"/></svg>
    </button>
    <button type="button" data-win-act="maximize" class="ft-win-btn" title="最大化 / 还原" aria-label="最大化或还原">
      <svg class="ft-win-icon-max" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" stroke-width="1"/></svg>
      <svg class="ft-win-icon-restore" width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><path d="M3 2.5V1.5h5.5V7h-1" stroke="currentColor" stroke-width="1"/><rect x="1.5" y="3" width="5.5" height="5.5" stroke="currentColor" stroke-width="1"/></svg>
    </button>
    <button type="button" data-win-act="close" class="ft-win-btn ft-win-btn-close" title="关闭" aria-label="关闭">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" stroke-width="1.1"/></svg>
    </button>
  </div>`;
}

let winHandlersInstalled = false;
export function shouldHandleWinTitlebarGesture(isFullscreen: boolean): boolean {
  return !isFullscreen;
}

export function installWinTitlebarHandlers(): void {
  if (winHandlersInstalled || !isWindowsPlatform() || typeof document === 'undefined') return;
  winHandlersInstalled = true;

  document.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-win-act]');
    if (!btn) return;
    const act = btn.dataset.winAct;
    if (act === 'minimize') postNative({ type: 'winMinimize' });
    else if (act === 'maximize') {
      if (document.documentElement.classList.contains('ft-fullscreen')) return;
      postNative({ type: 'winMaximize' });
    } else if (act === 'close') postNative({ type: 'winClose' });
  });

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const isFs = document.documentElement.classList.contains('ft-fullscreen');
    if (!shouldHandleWinTitlebarGesture(isFs)) return;
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('.win-drag')) return;
    if (target.closest('button, input, textarea, select, a, [role="button"], .win-no-drag')) return;

    if (e.detail === 2) {
      e.preventDefault();
      postNative({ type: 'winMaximize' });
      return;
    }
    if (e.detail === 1) {
      const startX = e.clientX;
      const startY = e.clientY;
      const onMove = (me: MouseEvent) => {
        if (document.documentElement.classList.contains('ft-fullscreen')) {
          cleanup();
          return;
        }
        if (Math.hypot(me.clientX - startX, me.clientY - startY) >= 3) {
          cleanup();
          postNative({ type: 'winStartDrag' });
        }
      };
      const cleanup = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', cleanup);
        window.removeEventListener('blur', cleanup);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', cleanup);
      window.addEventListener('blur', cleanup);
    }
  });
}

type ThemeListener = (mode: ThemeMode, resolved: ResolvedTheme) => void;

class ThemeController {
  private mode: ThemeMode = 'system';
  private listeners = new Set<ThemeListener>();
  private mediaQuery: MediaQueryList | null = null;

  constructor() {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      this.mediaQuery.addEventListener('change', () => {
        if (this.mode === 'system') {
          this.apply();
        }
      });
    }
  }

  getMode(): ThemeMode {
    return this.mode;
  }

  getResolved(): ResolvedTheme {
    const prefersDark = this.mediaQuery ? this.mediaQuery.matches : true;
    return resolveTheme(this.mode, prefersDark);
  }

  setMode(mode: ThemeMode, notifyHost = true): void {
    this.mode = mode;
    this.apply();
    if (notifyHost) {
      postNative({ type: 'setAppearance', mode });
    }
  }

  cycleMode(): ThemeMode {
    const order: ThemeMode[] = ['system', 'dark', 'light'];
    const idx = order.indexOf(this.mode);
    const next = order[(idx + 1) % order.length];
    this.setMode(next, true);
    return next;
  }

  onChange(fn: ThemeListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  apply(): void {
    const resolved = this.getResolved();
    const html = document.documentElement;
    html.classList.toggle('dark', resolved === 'dark');
    html.classList.toggle('light', resolved === 'light');
    html.dataset.themeMode = this.mode;
    for (const fn of this.listeners) {
      fn(this.mode, resolved);
    }
  }
}

export const themeController = new ThemeController();

export function themeModeLabel(mode: ThemeMode): string {
  if (mode === 'system') return '跟随系统';
  if (mode === 'dark') return '暗夜';
  return '浅色';
}
