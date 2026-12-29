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
    __feitianAuthUpdated?: () => void;
    __feitianNativeEvent?: (event: { type: string; payload?: unknown }) => void;
  }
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

if (typeof document !== 'undefined') {
  document.documentElement.classList.toggle('platform-win', isWindowsPlatform());
}

export function isNativeHost(): boolean {
  return Boolean(
    window.webkit?.messageHandlers?.native?.postMessage || window.chrome?.webview?.postMessage
  );
}

export function postNative(payload: Record<string, unknown>): void {
  try {
    if (window.webkit?.messageHandlers?.native?.postMessage) {
      window.webkit.messageHandlers.native.postMessage(payload);
    } else if (window.chrome?.webview?.postMessage) {
      window.chrome.webview.postMessage(payload);
    }
  } catch {
    // Ignore when running inside a standard browser
  }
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
