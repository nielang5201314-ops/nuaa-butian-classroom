import { isAndroidPlatform, modKeyLabel } from '../services/theme.ts';
import { icons } from './icons.ts';

export interface OnboardingModalOptions {
  indexedLectures: number;
  totalLectures: number;
  indexingRunning: boolean;
  isDemo: boolean;
  onStartIndexing: () => void;
  onComplete: () => void;
}

export function openOnboardingModal(opts: OnboardingModalOptions): void {
  document.getElementById('ftOnboardingModal')?.remove();

  let step = 0;
  let startedIndexingHere = opts.indexingRunning;
  const totalSteps = 3;
  const isAndroid = isAndroidPlatform();

  const backdrop = document.createElement('div');
  backdrop.id = 'ftOnboardingModal';
  backdrop.className = 'fixed inset-0 z-[95] ft-modal-backdrop flex items-center justify-center p-6';

  const closeAndFinish = () => {
    backdrop.remove();
    opts.onComplete();
  };

  const render = () => {
    const alreadyIndexed = opts.indexedLectures > 0 && opts.indexedLectures >= opts.totalLectures && opts.totalLectures > 0;
    let bodyHtml = '';

    if (step === 0) {
      bodyHtml = `
        <div class="space-y-4">
          <div class="w-16 h-16 rounded-2xl bg-surface-low border border-hairline flex items-center justify-center shadow-sm">
            ${icons.brand(44)}
          </div>
          <div class="space-y-1.5">
            <h2 class="text-[19px] font-semibold text-fg">欢迎使用补天云课堂</h2>
            <p class="text-[13px] text-fg-muted leading-relaxed">
              想直接搜某个知识点（例如「拉普拉斯变换」「一致收敛」）是在哪节课讲的吗？只需建立一次<strong>本地索引</strong>，之后在首页搜索框或播放页顶部「<strong>搜知识点</strong>」${isAndroid ? '按钮' : `(<code>${modKeyLabel('K')}</code>)`} 都能秒速定位到具体课次和时间点。
            </p>
          </div>
          <div class="rounded-2xl bg-surface-low border border-hairline p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="space-y-0.5 text-[12px]">
              <div class="font-medium text-fg">本地知识点索引</div>
              <div class="text-fg-muted tabular-nums">
                ${
                  startedIndexingHere
                    ? '已在后台开始建立索引，你可以继续浏览引导或直接开始使用。'
                    : alreadyIndexed
                      ? `已索引 ${opts.indexedLectures}/${opts.totalLectures} 节课，可直接搜索！`
                      : `当前已索引 ${opts.indexedLectures}/${opts.totalLectures} 节 · ${isAndroid ? '仅保存在此设备上' : '仅保存在你的电脑上'}`
                }
              </div>
            </div>
            <button id="obStartIdxBtn" type="button" ${startedIndexingHere || alreadyIndexed ? 'disabled' : ''} class="ft-press inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-full text-[12px] font-semibold whitespace-nowrap ${
              startedIndexingHere || alreadyIndexed
                ? 'bg-surface-high text-success cursor-default'
                : 'bg-primary text-primary-fg hover:opacity-90'
            }">
              ${startedIndexingHere || alreadyIndexed ? icons.check(14) : icons.sparkles(13)}
              <span>${startedIndexingHere ? '后台建立中' : alreadyIndexed ? '已完成索引' : '立即在后台建立索引'}</span>
            </button>
          </div>
        </div>
      `;
    } else if (step === 1) {
      const features = isAndroid
        ? [
            { icon: icons.crop(18), title: '点按工具栏自由缩放', desc: '在播放页顶部点按缩放工具，框选黑板或公式放大观看。' },
            { icon: icons.camera(18), title: '点按截图保存笔记', desc: '点按截图按钮保存当前画面（PPT 或黑板），支持导出 PDF。' },
            { icon: icons.waveform(18), title: '超分 & 人声增强', desc: '在播放控制栏点按音频工具，提升板书清晰度并柔和增强人声。' },
            { icon: icons.pip(18), title: '小窗悬浮播放', desc: '返回首页查找课程或整理笔记时，视频自动缩到右下角继续播。' },
          ]
        : [
            { icon: icons.crop(18), title: '自由缩放 (Z)', desc: '一键框选黑板或公式放大观看，按 Esc 或 Z 立即还原。' },
            { icon: icons.camera(18), title: '一键截图笔记 (S)', desc: '截取当前画面（PPT 或黑板）自动存为带图笔记，支持导出 PDF。' },
            { icon: icons.waveform(18), title: '超分 & 人声增强', desc: '提升板书文字清晰度并柔和增强老师人声，久听不刺耳。' },
            { icon: icons.pip(18), title: '小窗悬浮播放', desc: '返回首页查找课程或整理笔记时，视频自动缩到右下角继续播。' },
          ];
      bodyHtml = `
        <div class="space-y-4">
          <div class="space-y-1">
            <h2 class="text-[19px] font-semibold text-fg">专为课堂回放打造的利器</h2>
            <p class="text-[13px] text-fg-muted">所有常用画面与学习工具已收进播放页顶部工具栏。</p>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            ${features
              .map(
                (f) => `
              <div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-1.5">
                <div class="w-8 h-8 rounded-xl bg-secondary-container text-primary flex items-center justify-center">${f.icon}</div>
                <div class="text-[13px] font-semibold text-fg">${f.title}</div>
                <div class="text-[12px] text-fg-muted leading-relaxed">${f.desc}</div>
              </div>`
              )
              .join('')}
          </div>
        </div>
      `;
    } else {
      const keys = isAndroid
        ? [
            ['点按播放区', '显示/隐藏控制栏'],
            ['左右拖动进度条', '定位播放时间'],
            ['倍速按钮', '调整播放速度'],
            ['截图按钮', '保存当前画面'],
            ['缩放按钮', '放大板书或公式'],
            ['搜索按钮', '搜知识点'],
            ['画面按钮', '切换画面'],
            ['全屏按钮', '全屏沉浸观看'],
            ['笔记按钮', '记录学习笔记'],
          ]
        : [
            ['Space', '播放/暂停'],
            ['← / →', '快退/快进 5s'],
            ['[ / ]', '调倍速'],
            ['S', '截图笔记'],
            ['Z', '自由缩放'],
            [modKeyLabel('K'), '搜知识点'],
            ['Tab', '换主副屏'],
            ['F', '全屏'],
            [modKeyLabel(','), '设置'],
          ];
      bodyHtml = `
        <div class="space-y-4">
          <div class="space-y-1">
            <h2 class="text-[19px] font-semibold text-fg">${isAndroid ? '平板操作 & 离线缓存' : '快捷键 & 离线缓存'}</h2>
            <p class="text-[13px] text-fg-muted">${isAndroid ? '播放页里的按钮都可以直接点按，常用功能在这里快速找到。' : '顺手记下这几个高频按键，复习效率翻倍。'}</p>
          </div>
          <div class="grid grid-cols-3 gap-2">
            ${keys
              .map(
                ([k, label]) => `
              <div class="rounded-xl bg-surface-low border border-hairline px-2.5 py-2 text-center space-y-1">
                ${
                  isAndroid
                    ? `<span class="inline-block px-2 py-0.5 rounded bg-surface-container border border-hairline text-[11px] font-semibold text-primary">${k}</span>`
                    : `<kbd class="inline-block px-2 py-0.5 rounded bg-surface-container border border-hairline text-[11px] font-mono font-semibold text-primary">${k}</kbd>`
                }
                <div class="text-[11px] text-fg-muted">${label}</div>
              </div>`
              )
              .join('')}
          </div>
          <div class="rounded-2xl bg-surface-low border border-hairline p-3.5 text-[12px] text-fg-muted leading-relaxed flex items-start gap-2.5">
            <span class="text-primary shrink-0 mt-0.5">${icons.download(15)}</span>
            <span>${
              isAndroid
                ? '在播放页的「<strong class="text-fg">课次目录</strong>」中点按「<strong class="text-fg">下载</strong>」，可多选课次缓存视频或导出字幕文件（.srt / .txt）。之后可从底部导航的「<strong class="text-fg">设置</strong>」重新打开本引导。'
                : '在播放页右侧「<strong class="text-fg">课次目录 → 下载</strong>」中，可多选课次批量离线缓存视频或批量导出字幕文件（.srt / .txt）。后续随时可在左下角「<strong class="text-fg">设置</strong>」重新打开本引导。'
            }</span>
          </div>
        </div>
      `;
    }

    backdrop.innerHTML = `
      <div class="w-full max-w-[540px] rounded-3xl bg-surface-container border border-hairline shadow-2xl p-6 space-y-6 ft-modal-panel">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-1.5" aria-label="步骤进度">
            ${Array.from({ length: totalSteps }, (_, i) =>
              `<span class="h-1.5 rounded-full transition-all ${
                i === step ? 'w-6 bg-primary' : 'w-1.5 bg-surface-highest'
              }"></span>`
            ).join('')}
          </div>
          <button id="obSkipBtn" type="button" class="text-[12px] text-fg-muted hover:text-fg transition-colors">跳过引导</button>
        </div>

        ${bodyHtml}

        <div class="flex items-center justify-between gap-3 pt-1">
          ${
            step > 0
              ? `<button id="obPrevBtn" type="button" class="ft-press px-4 py-2 rounded-full bg-surface-low border border-hairline text-[13px] font-medium text-fg-muted hover:text-fg hover:bg-surface-high">上一步</button>`
              : '<span></span>'
          }
          <button id="obNextBtn" type="button" class="ft-press px-5 py-2 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90">
            ${step < totalSteps - 1 ? '下一步' : '开始使用补天云课堂'}
          </button>
        </div>
      </div>
    `;

    backdrop.querySelector('#obSkipBtn')?.addEventListener('click', closeAndFinish);
    backdrop.querySelector('#obPrevBtn')?.addEventListener('click', () => {
      if (step > 0) {
        step -= 1;
        render();
      }
    });
    backdrop.querySelector('#obNextBtn')?.addEventListener('click', () => {
      if (step < totalSteps - 1) {
        step += 1;
        render();
      } else {
        closeAndFinish();
      }
    });
    backdrop.querySelector('#obStartIdxBtn')?.addEventListener('click', () => {
      if (startedIndexingHere || alreadyIndexed) return;
      startedIndexingHere = true;
      opts.onStartIndexing();
      render();
    });
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeAndFinish();
  });

  render();
  document.body.appendChild(backdrop);
}
