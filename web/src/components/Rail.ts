import type { NavSection, ThemeMode, UserInfo } from '../types/api.ts';
import { icons } from './icons.ts';
import { themeModeLabel } from '../services/theme.ts';

export interface RailProps {
  activeNav: NavSection;
  themeMode: ThemeMode;
  user: UserInfo | null;
  isDemo: boolean;
  activeDownloads?: number;
  onSelectNav: (nav: NavSection) => void;
  onCycleTheme: () => void;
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

  const themeIcon =
    props.themeMode === 'system'
      ? icons.monitor(18)
      : props.themeMode === 'dark'
        ? icons.moon(18)
        : icons.sun(18);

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
      <div class="flex flex-col items-center gap-2.5 w-full px-2">
        <button
          id="railThemeBtn"
          type="button"
          title="切换外观：${themeModeLabel(props.themeMode)}（点击切换）"
          class="w-full py-2 rounded-xl flex flex-col items-center gap-1 text-fg-muted hover:text-fg hover:bg-surface-high transition-colors"
        >
          ${themeIcon}
          <span class="text-[12px] leading-none">${themeModeLabel(props.themeMode).replace('跟随', '')}</span>
        </button>

        <button
          id="railAccountBtn"
          type="button"
          title="${props.isDemo ? '当前为演示模式，点击登录学校账号' : `${props.user?.userName ?? ''} · 点击管理登录`}"
          class="w-9 h-9 rounded-full flex items-center justify-center text-[12px] font-semibold transition-all ${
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
  container.querySelector('#railThemeBtn')?.addEventListener('click', props.onCycleTheme);
  container.querySelector('#railAccountBtn')?.addEventListener('click', props.onOpenAccount);
}
