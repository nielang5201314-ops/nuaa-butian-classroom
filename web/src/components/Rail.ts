import type { NavSection, ResolvedTheme, ThemeMode, UserInfo } from '../types/api.ts';
import { modKeyLabel } from '../services/theme.ts';
import { escapeHtml } from '../utils/format.ts';
import { icons } from './icons.ts';

export interface RailProps {
  activeNav: NavSection;
  themeMode: ThemeMode;
  resolvedTheme: ResolvedTheme;
  user: UserInfo | null;
  isDemo: boolean;
  activeDownloads?: number;
  onSelectNav: (nav: NavSection) => void;
  onSetTheme: (mode: ThemeMode) => void;
  onOpenSettings: () => void;
  onOpenAccount: () => void;
}

export function renderRail(container: HTMLElement, props: RailProps): void {
  const navItems: Array<{ id: NavSection; label: string; icon: string }> = [
    { id: 'courses', label: '我的课程', icon: icons.grid(20) },
    { id: 'history', label: '观看历史', icon: icons.clock(20) },
    { id: 'favorites', label: '我的收藏', icon: icons.star(20, props.activeNav === 'favorites') },
    { id: 'notes', label: '我的笔记', icon: icons.fileText(20) },
    { id: 'offline', label: '离线缓存', icon: icons.download(20) },
  ];

  const isDark = props.resolvedTheme === 'dark';
  const initials = props.user?.userName?.slice(0, 1) || (props.isDemo ? '演' : '我');

  container.innerHTML = `
    <aside class="ft-rail-aside ft-rail-floating ft-glass-surface w-[76px] shrink-0 h-full flex flex-col items-center justify-between pt-5 pb-4 select-none">
      <!-- Top Brand + Nav -->
      <div class="ft-rail-top flex flex-col items-center gap-5 w-full">
        <div class="ft-rail-brand flex flex-col items-center gap-1 text-primary mac-drag win-drag w-full py-1" title="补天云课堂">
          ${icons.brand(34)}
          <span class="text-[12px] font-medium text-fg-muted">补天</span>
        </div>

        <nav class="ft-rail-nav flex flex-col items-center gap-2 w-full px-1.5" aria-label="主导航">
          ${navItems
            .map((item) => {
              const active = item.id === props.activeNav;
              return `
                <button
                  type="button"
                  data-nav="${item.id}"
                  aria-current="${active ? 'page' : 'false'}"
                  class="ft-nav-item ft-press relative w-full py-2.5 rounded-[18px] flex flex-col items-center justify-center gap-1 transition-colors ${
                    active
                      ? 'ft-nav-item-active bg-primary-container text-primary-container-fg'
                      : 'text-fg-muted hover:text-fg hover:bg-surface-high'
                  }"
                >
                  ${item.icon}
                  ${
                    item.id === 'offline' && (props.activeDownloads ?? 0) > 0
                      ? `<span class="absolute top-1.5 right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-primary text-primary-fg text-[11px] font-semibold flex items-center justify-center tabular-nums">${props.activeDownloads}</span>`
                      : ''
                  }
                  <span class="text-[12px] leading-none font-medium">${item.label}</span>
                </button>
              `;
            })
            .join('')}
        </nav>
      </div>

      <!-- Bottom Pinned Controls -->
      <div class="ft-rail-footer flex flex-col items-center gap-2 w-full px-1.5">
        <button
          id="railSettingsBtn"
          type="button"
          title="设置 (${modKeyLabel(',')})"
          aria-current="${props.activeNav === 'settings' ? 'page' : 'false'}"
          class="ft-nav-item ft-press w-full py-1.5 rounded-[18px] flex flex-col items-center gap-1 transition-colors ${
            props.activeNav === 'settings'
              ? 'ft-nav-item-active bg-primary-container text-primary-container-fg'
              : 'text-fg-muted hover:text-fg hover:bg-surface-high'
          }"
        >
          ${icons.settings(17)}
          <span class="text-[11px] leading-none">设置</span>
        </button>

        <button
          id="railDarkLightBtn"
          type="button"
          title="${isDark ? '当前为暗夜模式，点击切换浅色' : '当前为浅色模式，点击切换暗夜'}"
          class="ft-press w-full py-1.5 rounded-[18px] flex flex-col items-center gap-1 text-fg-muted hover:text-fg hover:bg-surface-high transition-colors"
        >
          ${isDark ? icons.moon(17) : icons.sun(17)}
          <span class="text-[11px] leading-none">${isDark ? '暗夜' : '浅色'}</span>
        </button>

        <button
          id="railAccountBtn"
          type="button"
          title="${escapeHtml(props.isDemo ? '当前为演示模式，点击登录学校账号' : `${props.user?.userName ?? ''} · 点击管理登录`)}"
          class="mt-0.5 w-9 h-9 rounded-full flex items-center justify-center text-[12px] font-semibold transition-all ${
            props.isDemo
              ? 'bg-surface-highest text-fg-muted hover:bg-primary hover:text-primary-fg'
              : 'bg-primary-container text-primary-container-fg hover:opacity-90'
          }"
        ></button>
      </div>
    </aside>
  `;

  container.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => props.onSelectNav(btn.dataset.nav as NavSection));
  });
  container.querySelector('#railSettingsBtn')?.addEventListener('click', props.onOpenSettings);
  container.querySelector('#railDarkLightBtn')?.addEventListener('click', () => {
    props.onSetTheme(isDark ? 'light' : 'dark');
  });
  const acctBtn = container.querySelector<HTMLButtonElement>('#railAccountBtn');
  if (acctBtn) {
    acctBtn.textContent = initials;
    acctBtn.addEventListener('click', props.onOpenAccount);
  }
}
