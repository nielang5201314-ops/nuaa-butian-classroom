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

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAndFinish();
    }
  };
  const closeAndFinish = () => {
    document.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    opts.onComplete();
  };

  const renderIndexCard = (alreadyIndexed: boolean): string => `
    <div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-2.5">
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-[12px] font-medium text-fg">本地知识点索引</div>
          <div class="text-[11px] text-fg-muted mt-0.5 tabular-nums">
            ${
              startedIndexingHere
                ? isAndroid
                  ? '正在此设备后台建立，完成后可搜索知识点。'
                  : '已在后台开始建立索引，你可以继续浏览引导或直接开始使用。'
                : alreadyIndexed
                  ? `已索引 ${opts.indexedLectures}/${opts.totalLectures} 节课，可直接搜索。`
                  : isAndroid
                    ? `建立一次后，可从首页或播放页搜索知识点。当前 ${opts.indexedLectures}/${opts.totalLectures} 节`
                    : `当前已索引 ${opts.indexedLectures}/${opts.totalLectures} 节 · 仅保存在你的电脑上`
            }
          </div>
        </div>
        <button id="obStartIdxBtn" type="button" ${startedIndexingHere || alreadyIndexed ? 'disabled' : ''} class="ft-press inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-full text-[12px] font-semibold whitespace-nowrap ${
          startedIndexingHere || alreadyIndexed ? 'bg-surface-high text-success cursor-default' : 'bg-primary text-primary-fg hover:opacity-90'
        }">
          ${startedIndexingHere || alreadyIndexed ? icons.check(14) : icons.sparkles(13)}
          <span>${startedIndexingHere ? (isAndroid ? '建立中' : '后台建立中') : alreadyIndexed ? '已完成' : isAndroid ? '建立索引' : '立即在后台建立索引'}</span>
        </button>
      </div>
      <div class="text-[11px] text-fg-subtle">${isAndroid ? '索引只保存在此设备，不会上传课程笔记。' : '索引只保存在本机，用于快速定位知识点所在课次。'}</div>
    </div>
  `;

  const render = () => {
    const alreadyIndexed = opts.indexedLectures > 0 && opts.indexedLectures >= opts.totalLectures && opts.totalLectures > 0;
    let bodyHtml = '';

    if (step === 0) {
      if (isAndroid) {
        bodyHtml = `
          <div class="space-y-4">
            <div class="flex items-start gap-3">
              <div class="w-14 h-14 rounded-2xl bg-surface-low border border-hairline flex items-center justify-center shadow-sm shrink-0">${icons.brand(38)}</div>
              <div class="space-y-1">
                <h2 class="text-[19px] font-semibold text-fg">先点开一门课</h2>
                <p class="text-[13px] text-fg-muted leading-relaxed">课程、历史、收藏、笔记和离线缓存都放在底部导航。点按课程卡片进入播放页，系统返回手势可以回到上一层。</p>
              </div>
            </div>
            <div class="grid grid-cols-3 gap-2">
              ${[
                [icons.grid(17), '点按课程卡片', '进入课程播放页'],
                [icons.play(17), '选择课次', '从课次目录开始播放'],
                [icons.arrowLeft(17), '系统返回', '回到课程列表'],
              ]
                .map(([icon, title, desc]) => `<div class="rounded-xl bg-surface-low border border-hairline px-2.5 py-3 space-y-1.5"><div class="w-8 h-8 rounded-xl bg-secondary-container text-primary flex items-center justify-center">${icon}</div><div class="text-[12px] font-semibold text-fg leading-tight">${title}</div><div class="text-[11px] text-fg-muted leading-relaxed">${desc}</div></div>`)
                .join('')}
            </div>
            ${renderIndexCard(alreadyIndexed)}
          </div>
        `;
      } else {
        bodyHtml = `
          <div class="space-y-4">
            <div class="w-16 h-16 rounded-2xl bg-surface-low border border-hairline flex items-center justify-center shadow-sm">${icons.brand(44)}</div>
            <div class="space-y-1.5">
              <h2 class="text-[19px] font-semibold text-fg">欢迎使用补天云课堂</h2>
              <p class="text-[13px] text-fg-muted leading-relaxed">想直接搜某个知识点（例如「拉普拉斯变换」「一致收敛」）是在哪节课讲的吗？只需建立一次<strong>本地索引</strong>，之后在首页搜索框或播放页顶部「<strong>搜知识点</strong>」(<code>${modKeyLabel('K')}</code>) 都能秒速定位到具体课次和时间点。</p>
            </div>
            ${renderIndexCard(alreadyIndexed)}
          </div>
        `;
      }
    } else if (step === 1) {
      if (isAndroid) {
        const features: Array<[string, string, string]> = [
          [icons.play(18), '播放和定位', '双击播放区播放或暂停，拖动进度条跳到需要复习的时间。'],
          [icons.crop(18), '看清板书', '点按缩放工具，再拖动画面框选 PPT 或黑板区域。'],
          [icons.sun(18), '滑动调节', '左侧上下滑动调亮度，右侧上下滑动调音量。'],
          [icons.camera(18), '截图做笔记', '点按截图按钮保存当前画面，笔记会出现在底部导航的「我的笔记」。'],
          [icons.panelRight(18), '切换课次', '打开「课次目录」点按另一节课，也可以在这里下载视频或字幕。'],
        ];
        bodyHtml = `
          <div class="space-y-4">
            <div class="space-y-1"><h2 class="text-[19px] font-semibold text-fg">播放页的操作都在手边</h2><p class="text-[13px] text-fg-muted leading-relaxed">工具栏负责学习功能，视频下方负责播放控制。课次目录、字幕和笔记在学习面板中切换。</p></div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${features.map(([icon, title, desc]) => `<div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-1.5"><div class="w-8 h-8 rounded-xl bg-secondary-container text-primary flex items-center justify-center">${icon}</div><div class="text-[13px] font-semibold text-fg">${title}</div><div class="text-[12px] text-fg-muted leading-relaxed">${desc}</div></div>`).join('')}</div>
            <div class="rounded-2xl bg-surface-low border border-hairline px-3.5 py-3 text-[12px] text-fg-muted leading-relaxed flex items-start gap-2.5"><span class="text-primary shrink-0 mt-0.5">${icons.search(15)}</span><span>窄屏上的工具栏可以左右滑动。看不到某个按钮时，先向左或向右滑动工具栏。</span></div>
          </div>
        `;
      } else {
        const features = [
          { icon: icons.crop(18), title: '自由缩放 (Z)', desc: '一键框选黑板或公式放大观看，按 Esc 或 Z 立即还原。' },
          { icon: icons.camera(18), title: '一键截图笔记 (S)', desc: '截取当前画面（PPT 或黑板）自动存为带图笔记，支持导出 PDF。' },
          { icon: icons.waveform(18), title: '超分 & 人声增强', desc: '提升板书文字清晰度并柔和增强老师人声，久听不刺耳。' },
          { icon: icons.pip(18), title: '小窗悬浮播放', desc: '返回首页查找课程或整理笔记时，视频自动缩到右下角继续播。' },
        ];
        bodyHtml = `<div class="space-y-4"><div class="space-y-1"><h2 class="text-[19px] font-semibold text-fg">专为课堂回放打造的利器</h2><p class="text-[13px] text-fg-muted">所有常用画面与学习工具已收进播放页顶部工具栏。</p></div><div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${features.map((f) => `<div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-1.5"><div class="w-8 h-8 rounded-xl bg-secondary-container text-primary flex items-center justify-center">${f.icon}</div><div class="text-[13px] font-semibold text-fg">${f.title}</div><div class="text-[12px] text-fg-muted leading-relaxed">${f.desc}</div></div>`).join('')}</div></div>`;
      }
    } else if (isAndroid) {
      bodyHtml = `
        <div class="space-y-4">
          <div class="space-y-1"><h2 class="text-[19px] font-semibold text-fg">缓存下来，随时接着学</h2><p class="text-[13px] text-fg-muted leading-relaxed">把常看的课次下载到此设备，网络不稳定时也能从「离线缓存」继续播放。</p></div>
          <div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-3"><div class="flex items-center gap-2 text-[13px] font-semibold text-fg">${icons.download(16)}<span>下载课次</span></div><div class="grid grid-cols-3 gap-2 text-center">${[['1', '打开课次目录'], ['2', '点按下载'], ['3', '前往离线缓存']].map(([n, label]) => `<div class="rounded-xl bg-surface-container border border-hairline px-2 py-2.5"><div class="mx-auto w-6 h-6 rounded-full bg-primary text-primary-fg text-[11px] font-semibold flex items-center justify-center">${n}</div><div class="text-[11px] text-fg-muted mt-1.5 leading-relaxed">${label}</div></div>`).join('')}</div><div class="text-[11px] text-fg-subtle leading-relaxed">下载时可以选择 PPT、教师画面或双路视频，以及视频清晰度。字幕可以单独下载。</div></div>
          <div class="grid grid-cols-2 gap-3"><div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-1.5"><div class="text-[13px] font-semibold text-fg">系统返回</div><div class="text-[12px] text-fg-muted leading-relaxed">从播放页返回课程列表。进入全屏后返回会先退出全屏。</div></div><div class="rounded-2xl bg-surface-low border border-hairline p-3.5 space-y-1.5"><div class="text-[13px] font-semibold text-fg">全屏观看</div><div class="text-[12px] text-fg-muted leading-relaxed">点按全屏按钮进入沉浸式观看，旋转平板后会继续播放。</div></div></div>
          <div class="rounded-2xl bg-secondary-container/60 border border-primary/15 px-3.5 py-3 text-[12px] text-fg-muted leading-relaxed">以后可在「设置」中重新打开本引导。常用入口都在底部导航，账号菜单里也能进入设置。</div>
        </div>
      `;
    } else {
      const keys = [
        ['Space', '播放/暂停'], ['← / →', '快退/快进 5s'], ['[ / ]', '调倍速'], ['S', '截图笔记'], ['Z', '自由缩放'], [modKeyLabel('K'), '搜知识点'], ['Tab', '换主副屏'], ['F', '全屏'], [modKeyLabel(','), '设置'],
      ];
      bodyHtml = `<div class="space-y-4"><div class="space-y-1"><h2 class="text-[19px] font-semibold text-fg">快捷键 & 离线缓存</h2><p class="text-[13px] text-fg-muted">顺手记下这几个高频按键，复习效率翻倍。</p></div><div class="grid grid-cols-3 gap-2">${keys.map(([k, label]) => `<div class="rounded-xl bg-surface-low border border-hairline px-2.5 py-2 text-center space-y-1"><kbd class="inline-block px-2 py-0.5 rounded bg-surface-container border border-hairline text-[11px] font-mono font-semibold text-primary">${k}</kbd><div class="text-[11px] text-fg-muted">${label}</div></div>`).join('')}</div><div class="rounded-2xl bg-surface-low border border-hairline p-3.5 text-[12px] text-fg-muted leading-relaxed flex items-start gap-2.5"><span class="text-primary shrink-0 mt-0.5">${icons.download(15)}</span><span>在播放页右侧「<strong class="text-fg">课次目录 → 下载</strong>」中，可多选课次批量离线缓存视频或批量导出字幕文件（.srt / .txt）。后续随时可在左下角「<strong class="text-fg">设置</strong>」重新打开本引导。</span></div></div>`;
    }

    backdrop.innerHTML = `
      <div class="w-full max-w-[540px] max-h-[calc(100vh-32px)] overflow-y-auto rounded-3xl bg-surface-container border border-hairline shadow-2xl p-6 space-y-6 ft-modal-panel">
        <div class="flex items-center justify-between gap-3"><div class="flex items-center gap-1.5" aria-label="步骤进度">${Array.from({ length: totalSteps }, (_, i) => `<span class="h-1.5 rounded-full transition-all ${i === step ? 'w-6 bg-primary' : 'w-1.5 bg-surface-highest'}"></span>`).join('')}</div><button id="obSkipBtn" type="button" class="text-[12px] text-fg-muted hover:text-fg transition-colors">跳过引导</button></div>
        ${bodyHtml}
        <div class="flex items-center justify-between gap-3 pt-1">${step > 0 ? '<button id="obPrevBtn" type="button" class="ft-press px-4 py-2 rounded-full bg-surface-low border border-hairline text-[13px] font-medium text-fg-muted hover:text-fg hover:bg-surface-high">上一步</button>' : '<span></span>'}<button id="obNextBtn" type="button" class="ft-press px-5 py-2 rounded-full bg-primary text-primary-fg text-[13px] font-semibold hover:opacity-90">${step < totalSteps - 1 ? '下一步' : '开始使用补天云课堂'}</button></div>
      </div>
    `;

    backdrop.querySelector('#obSkipBtn')?.addEventListener('click', closeAndFinish);
    backdrop.querySelector('#obPrevBtn')?.addEventListener('click', () => { if (step > 0) { step -= 1; render(); } });
    backdrop.querySelector('#obNextBtn')?.addEventListener('click', () => { if (step < totalSteps - 1) { step += 1; render(); } else closeAndFinish(); });
    backdrop.querySelector('#obStartIdxBtn')?.addEventListener('click', () => { if (startedIndexingHere || alreadyIndexed) return; startedIndexingHere = true; opts.onStartIndexing(); render(); });
  };

  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeAndFinish(); });
  document.addEventListener('keydown', onKeyDown);
  render();
  document.body.appendChild(backdrop);
}
