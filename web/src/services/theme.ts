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
    __feitianAuthUpdated?: () => void;
    __feitianNativeEvent?: (event: { type: string; payload?: unknown }) => void;
  }
}

export function isNativeHost(): boolean {
  return Boolean(window.webkit?.messageHandlers?.native?.postMessage);
}

export function postNative(payload: Record<string, unknown>): void {
  try {
    window.webkit?.messageHandlers?.native?.postMessage(payload);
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
