import type { NavSection, ResolvedTheme, ThemeMode, UserInfo } from '../types/api.ts';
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
  onOpenAccount: () => void;
}

export function renderRail(container: HTMLElement, props: RailProps): void {
  const navItems: Array<{ id: NavSection; label: string; icon: string }> = [
    { id: 'courses', label: '我的课程', icon: icons.grid(20) },
    { id: 'history', label: '观看历史', icon: icons.clock(20) },
    { id: 'favorites', label: '收藏', icon: icons.star(20, props.activeNav === 'favorites') },
    { id: 'notes', label: '笔记', icon: icons.fileText(20) },
    { id: 'offline', label: '离线', icon: icons.download(20) },
  ];

  const isDark = props.resolvedTheme === 'dark';
  const isSystem = props.themeMode === 'system';
  const initials = props.user?.userName?.slice(0, 1) || (props.isDemo ? '演' : '我');

  container.innerHTML = `
    <aside class="w-[76px] shrink-0 h-full bg-surface-low border-r border-hairline flex flex-col items-center justify-between pt-10 pb-4 select-none">
      <!-- Top Brand + Nav -->
      <div class="flex flex-col items-center gap-5 w-full">
        <div class="flex flex-col items-center gap-1 text-primary mac-drag w-full py-1" title="云翼课堂">
          ${icons.brand(28)}
          <span class="text-[12px] font-medium text-fg-muted">云翼</span>
        </div>

        <nav class="flex flex-col items-center gap-2 w-full px-1.5" aria-label="主导航">
          ${navItems
            .map((item) => {
              const active = item.id === props.activeNav;
              return `
                <button
                  type="button"
                  data-nav="${item.id}"
                  class="ft-press relative w-full py-2.5 rounded-xl flex flex-col items-center justify-center gap-1 transition-colors ${
                    active
                      ? 'bg-secondary-container text-primary'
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
      <div class="flex flex-col items-center gap-2 w-full px-1.5">
        <button
          id="railDarkLightBtn"
          type="button"
          title="${isDark ? '当前为暗夜模式，点击切换浅色' : '当前为浅色模式，点击切换暗夜'}"
          class="ft-press w-full py-1.5 rounded-xl flex flex-col items-center gap-1 text-fg-muted hover:text-fg hover:bg-surface-high transition-colors"
        >
          ${isDark ? icons.moon(17) : icons.sun(17)}
          <span class="text-[11px] leading-none">${isDark ? '暗夜' : '浅色'}</span>
        </button>

        <button
          id="railSystemBtn"
          type="button"
          title="${isSystem ? '已开启跟随 macOS 系统外观，点击关闭' : '点击开启跟随 macOS 系统外观'}"
          class="ft-press w-full py-1.5 rounded-xl flex flex-col items-center gap-1 transition-colors ${
            isSystem
              ? 'bg-secondary-container text-primary font-medium'
              : 'text-fg-muted hover:text-fg hover:bg-surface-high'
          }"
        >
          ${icons.monitor(15)}
          <span class="text-[11px] leading-none">跟随系统</span>
        </button>

        <button
          id="railAccountBtn"
          type="button"
          title="${props.isDemo ? '当前为演示模式，点击登录学校账号' : `${props.user?.userName ?? ''} · 点击管理登录`}"
          class="mt-0.5 w-9 h-9 rounded-full flex items-center justify-center text-[12px] font-semibold transition-all ${
            props.isDemo
              ? 'bg-surface-highest text-fg-muted hover:bg-primary hover:text-primary-fg'
              : 'bg-primary-container text-primary-container-fg hover:opacity-90'
          }"
        >
          ${initials}
        </button>
      </div>
    </aside>
  `;

  container.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => props.onSelectNav(btn.dataset.nav as NavSection));
  });
  container.querySelector('#railDarkLightBtn')?.addEventListener('click', () => {
    props.onSetTheme(isDark ? 'light' : 'dark');
  });
  container.querySelector('#railSystemBtn')?.addEventListener('click', () => {
    props.onSetTheme(isSystem ? props.resolvedTheme : 'system');
  });
  container.querySelector('#railAccountBtn')?.addEventListener('click', props.onOpenAccount);
}
