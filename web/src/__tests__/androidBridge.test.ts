import { describe, expect, it, vi } from 'vitest';

describe('Android native bridge', () => {
  it('detects AndroidNative, reports isNativeHost, and serializes JSON messages', async () => {
    const postMessage = vi.fn();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const classes = new Set<string>();

    (globalThis as { document?: unknown }).document = {
      documentElement: {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(c)) { classes.delete(c); return false; }
              classes.add(c); return true;
            }
            if (force) classes.add(c); else classes.delete(c);
            return force;
          },
        },
      },
    };
    (globalThis as { window?: unknown }).window = {
      AndroidNative: { postMessage },
    };

    try {
      vi.resetModules();
      const theme = await import('../services/theme.ts');
      expect(theme.isAndroidPlatform()).toBe(true);
      expect(theme.isNativeHost()).toBe(true);
      expect(classes.has('platform-android')).toBe(true);

      theme.postNative({ type: 'openLogin' });
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: 'openLogin' }));
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('syncs Android safe-area CSS custom properties from native bridge and live hook', async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDoc = (globalThis as { document?: unknown }).document;
    const classes = new Set<string>();
    const vars = new Map<string, string>();

    (globalThis as { document?: unknown }).document = {
      documentElement: {
        style: {
          setProperty: (k: string, v: string) => { vars.set(k, v); },
        },
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
          toggle: (c: string, force?: boolean) => {
            if (force === undefined) {
              if (classes.has(c)) { classes.delete(c); return false; }
              classes.add(c); return true;
            }
            if (force) classes.add(c); else classes.delete(c);
            return force;
          },
        },
      },
    };
    const winObj: Record<string, unknown> = {
      AndroidNative: {
        postMessage: vi.fn(),
        getSafeAreaInsetsJson: () => JSON.stringify({ top: 32, right: 0, bottom: 24, left: 0 }),
      },
    };
    (globalThis as { window?: unknown }).window = winObj;

    try {
      vi.resetModules();
      await import('../services/theme.ts');
      expect(vars.get('--ft-safe-top')).toBe('32px');
      expect(vars.get('--ft-safe-right')).toBe('0px');
      expect(vars.get('--ft-safe-bottom')).toBe('24px');
      expect(vars.get('--ft-safe-left')).toBe('0px');

      const apply = winObj.__feitianApplySafeArea as (t: number, r: number, b: number, l: number) => void;
      expect(typeof apply).toBe('function');
      apply(-5, Number.NaN, 18.6, 12);
      expect(vars.get('--ft-safe-top')).toBe('0px');
      expect(vars.get('--ft-safe-right')).toBe('0px');
      expect(vars.get('--ft-safe-bottom')).toBe('19px');
      expect(vars.get('--ft-safe-left')).toBe('12px');
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
