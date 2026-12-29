import type { ResolvedTheme } from '../types/api.ts';

interface Palette {
  bg1: string;
  bg2: string;
  stroke: string;
  strokeSoft: string;
  node: string;
  glow: string;
}

const DARK_PALETTES: Palette[] = [
  { bg1: '#1d2747', bg2: '#14192a', stroke: '#9db1f0', strokeSoft: 'rgba(157,177,240,0.3)', node: '#dde5ff', glow: 'rgba(130,154,230,0.16)' },
  { bg1: '#14333d', bg2: '#101f26', stroke: '#7ec4cf', strokeSoft: 'rgba(126,196,207,0.28)', node: '#d7f3f7', glow: 'rgba(94,185,201,0.14)' },
  { bg1: '#2a1f42', bg2: '#171326', stroke: '#c6a8e8', strokeSoft: 'rgba(198,168,232,0.28)', node: '#f1e7fd', glow: 'rgba(176,140,224,0.14)' },
  { bg1: '#142f26', bg2: '#101d19', stroke: '#86c8ad', strokeSoft: 'rgba(134,200,173,0.28)', node: '#dcf5ea', glow: 'rgba(104,188,155,0.14)' },
  { bg1: '#31261b', bg2: '#1c1611', stroke: '#d2b48c', strokeSoft: 'rgba(210,180,140,0.26)', node: '#f3e5d0', glow: 'rgba(210,170,120,0.12)' },
  { bg1: '#1c2438', bg2: '#121622', stroke: '#9eb6db', strokeSoft: 'rgba(158,182,219,0.28)', node: '#e0ebfb', glow: 'rgba(130,165,220,0.14)' },
];

const LIGHT_PALETTES: Palette[] = [
  { bg1: '#e6ecfa', bg2: '#d9e2f6', stroke: '#4d5d8e', strokeSoft: 'rgba(77,93,142,0.32)', node: '#313f6e', glow: 'rgba(81,93,140,0.10)' },
  { bg1: '#deeff0', bg2: '#d2e8ea', stroke: '#3f7680', strokeSoft: 'rgba(63,118,128,0.30)', node: '#25525a', glow: 'rgba(63,118,128,0.09)' },
  { bg1: '#ece6f5', bg2: '#e2daf0', stroke: '#6c568c', strokeSoft: 'rgba(108,86,140,0.30)', node: '#493664', glow: 'rgba(108,86,140,0.09)' },
  { bg1: '#deeee6', bg2: '#d2e6dc', stroke: '#3c715e', strokeSoft: 'rgba(60,113,94,0.30)', node: '#234c3d', glow: 'rgba(60,113,94,0.09)' },
  { bg1: '#f0e7dc', bg2: '#e6dbce', stroke: '#826a52', strokeSoft: 'rgba(130,106,82,0.30)', node: '#574432', glow: 'rgba(130,106,82,0.09)' },
  { bg1: '#e4eaf3', bg2: '#d7dfec', stroke: '#4c5f7d', strokeSoft: 'rgba(76,95,125,0.32)', node: '#2d3b52', glow: 'rgba(76,95,125,0.09)' },
];

/**
 * Generates deterministic, minimal academic geometric SVG covers inspired by UI 2.0.
 * Zero duplicated course title text inside covers!
 */
export function renderCourseCover(seed: number, theme: ResolvedTheme): string {
  const variant = Math.abs(seed) % 6;
  const p = (theme === 'dark' ? DARK_PALETTES : LIGHT_PALETTES)[variant];
  const gid = `ftg_${variant}_${theme}_${Math.abs(seed) % 97}`;

  let art = '';
  switch (variant) {
    case 0: // Neural graph
      art = `
        <circle cx="290" cy="100" r="88" fill="${p.glow}"/>
        <g stroke="${p.strokeSoft}" stroke-width="1.4">
          <line x1="72" y1="62" x2="178" y2="42"/><line x1="72" y1="62" x2="178" y2="112"/><line x1="72" y1="62" x2="178" y2="182"/>
          <line x1="72" y1="162" x2="178" y2="42"/><line x1="72" y1="162" x2="178" y2="112"/><line x1="72" y1="162" x2="178" y2="182"/>
          <line x1="178" y1="42" x2="296" y2="86"/><line x1="178" y1="112" x2="296" y2="86"/><line x1="178" y1="112" x2="296" y2="148"/>
          <line x1="178" y1="182" x2="296" y2="148"/>
        </g>
        <g fill="${p.node}">
          <circle cx="72" cy="62" r="5.5"/><circle cx="72" cy="162" r="5.5"/>
          <circle cx="178" cy="42" r="5.5"/><circle cx="178" cy="112" r="6"/><circle cx="178" cy="182" r="5.5"/>
          <circle cx="296" cy="86" r="7"/><circle cx="296" cy="148" r="6" opacity="0.72"/>
        </g>
      `;
      break;
    case 1: // Airfoil streamlines
      art = `
        <g fill="none" stroke="${p.strokeSoft}" stroke-width="1.6">
          <path d="M18 58 C 110 56, 155 44, 210 46 C 265 48, 315 56, 382 54"/>
          <path d="M18 86 C 110 86, 150 66, 204 68 C 260 70, 310 86, 382 86"/>
          <path d="M18 142 C 110 142, 150 156, 204 154 C 260 152, 310 140, 382 140"/>
          <path d="M18 170 C 110 168, 155 178, 210 176 C 265 174, 315 166, 382 168"/>
        </g>
        <path d="M126 114 C 156 96, 212 96, 276 114 C 212 126, 156 126, 126 114 Z" fill="${p.glow}" stroke="${p.stroke}" stroke-width="2"/>
      `;
      break;
    case 2: // Control step response curve
      art = `
        <line x1="48" y1="176" x2="352" y2="176" stroke="${p.strokeSoft}" stroke-width="1.2"/>
        <line x1="48" y1="88" x2="352" y2="88" stroke="${p.strokeSoft}" stroke-width="1.2" stroke-dasharray="5 5"/>
        <path d="M52 174 C 78 172, 86 38, 134 38 C 166 38, 178 106, 212 104 C 238 102, 248 88, 344 88" fill="none" stroke="${p.stroke}" stroke-width="2.4" stroke-linecap="round"/>
        <circle cx="134" cy="38" r="5" fill="${p.node}"/>
        <circle cx="212" cy="104" r="4" fill="${p.node}" opacity="0.72"/>
      `;
      break;
    case 3: // 3D polyhedron mesh
      art = `
        <polygon points="110,164 166,58 296,76 312,152 214,186" fill="${p.glow}" stroke="${p.strokeSoft}" stroke-width="1.6"/>
        <line x1="166" y1="58" x2="218" y2="122" stroke="${p.stroke}" stroke-width="1.6"/>
        <line x1="218" y1="122" x2="312" y2="152" stroke="${p.stroke}" stroke-width="1.6"/>
        <line x1="218" y1="122" x2="110" y2="164" stroke="${p.strokeSoft}" stroke-width="1.4"/>
        <line x1="218" y1="122" x2="214" y2="186" stroke="${p.strokeSoft}" stroke-width="1.4"/>
        <circle cx="166" cy="58" r="4.5" fill="${p.node}"/>
        <circle cx="218" cy="122" r="5" fill="${p.node}"/>
        <circle cx="312" cy="152" r="3.8" fill="${p.node}" opacity="0.7"/>
      `;
      break;
    case 4: // Processor / architecture grid
      art = `
        <g stroke="${p.strokeSoft}" stroke-width="1.8">
          <line x1="92" y1="84" x2="144" y2="84"/><line x1="92" y1="112" x2="144" y2="112"/><line x1="92" y1="140" x2="144" y2="140"/>
          <line x1="256" y1="84" x2="308" y2="84"/><line x1="256" y1="112" x2="308" y2="112"/><line x1="256" y1="140" x2="308" y2="140"/>
        </g>
        <rect x="144" y="64" width="112" height="96" rx="14" fill="${p.glow}" stroke="${p.stroke}" stroke-width="2"/>
        <rect x="172" y="88" width="56" height="48" rx="8" fill="${p.strokeSoft}"/>
      `;
      break;
    default: // Dual harmonic sine waves
      art = `
        <line x1="40" y1="112" x2="360" y2="112" stroke="${p.strokeSoft}" stroke-width="1"/>
        <path d="M40 112 C 74 44, 108 44, 142 112 C 176 180, 210 180, 244 112 C 278 44, 312 44, 346 112" fill="none" stroke="${p.stroke}" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M40 112 C 74 146, 108 146, 142 112 C 176 78, 210 78, 244 112 C 278 146, 312 146, 346 112" fill="none" stroke="${p.strokeSoft}" stroke-width="1.8" stroke-linecap="round"/>
      `;
      break;
  }

  return `<svg viewBox="0 0 400 225" class="w-full h-full block" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p.bg1}"/>
        <stop offset="100%" stop-color="${p.bg2}"/>
      </linearGradient>
    </defs>
    <rect width="400" height="225" fill="url(#${gid})"/>
    ${art}
  </svg>`;
}

/**
 * Vector lecture PPT frame used only in Demo mode.
 */
export function renderDemoPptFrame(slideTitle = '4.3 反向传播计算图与梯度消失现象', theme: ResolvedTheme = 'dark'): string {
  const isDark = theme === 'dark';
  const bg = isDark ? '#14161e' : '#f7f8fc';
  const card = isDark ? '#1d202c' : '#eef1f8';
  const border = isDark ? 'rgba(189,197,238,0.14)' : 'rgba(81,93,140,0.16)';
  const fg = isDark ? '#e8eaf5' : '#252836';
  const muted = isDark ? '#9ea3b8' : '#5e6478';
  const accent = isDark ? '#bdc5ee' : '#4d5d8e';
  const curve = isDark ? '#ef6c7c' : '#a8364b';

  return `<svg viewBox="0 0 960 540" class="w-full h-full block" preserveAspectRatio="xMidYMid meet">
    <rect width="960" height="540" fill="${bg}"/>
    <text x="56" y="72" font-size="28" font-weight="600" fill="${fg}">${slideTitle}</text>
    <text x="56" y="102" font-size="15" fill="${muted}">第四章 · 深度前馈网络优化与数值稳定性</text>
    <line x1="56" y1="122" x2="904" y2="122" stroke="${border}" stroke-width="1.5"/>

    <!-- Left Card -->
    <rect x="56" y="148" width="404" height="260" rx="16" fill="${card}" stroke="${border}" stroke-width="1.2"/>
    <text x="84" y="184" font-size="16" font-weight="600" fill="${fg}">链式法则反向传播计算图</text>

    <g transform="translate(86, 224)">
      <rect x="0" y="0" width="66" height="50" rx="10" fill="${bg}" stroke="${accent}" stroke-width="1.5"/>
      <text x="33" y="31" font-size="16" text-anchor="middle" fill="${fg}">x₁</text>
      <line x1="66" y1="25" x2="92" y2="25" stroke="${muted}" stroke-width="1.8"/>

      <rect x="92" y="0" width="76" height="50" rx="10" fill="${bg}" stroke="${accent}" stroke-width="1.5"/>
      <text x="130" y="31" font-size="15" text-anchor="middle" fill="${fg}">σ(z₁)</text>
      <line x1="168" y1="25" x2="194" y2="25" stroke="${muted}" stroke-width="1.8"/>

      <rect x="194" y="0" width="76" height="50" rx="10" fill="${bg}" stroke="${accent}" stroke-width="1.5"/>
      <text x="232" y="31" font-size="15" text-anchor="middle" fill="${fg}">σ(z₂)</text>
      <line x1="270" y1="25" x2="294" y2="25" stroke="${muted}" stroke-width="1.8"/>

      <rect x="294" y="0" width="60" height="50" rx="10" fill="${accent}"/>
      <text x="324" y="31" font-size="14" font-weight="600" text-anchor="middle" fill="${isDark ? '#1c2138' : '#ffffff'}">Loss</text>

      <path d="M130 56 C 110 82, 54 82, 33 56" fill="none" stroke="${accent}" stroke-width="1.5" stroke-dasharray="5 4"/>
      <path d="M232 56 C 210 82, 152 82, 130 56" fill="none" stroke="${accent}" stroke-width="1.5" stroke-dasharray="5 4"/>
      <path d="M324 56 C 304 82, 252 82, 232 56" fill="none" stroke="${accent}" stroke-width="1.5" stroke-dasharray="5 4"/>
    </g>

    <rect x="84" y="320" width="348" height="62" rx="10" fill="${bg}" stroke="${border}" stroke-width="1"/>
    <text x="102" y="344" font-size="12" fill="${muted}">深层权重梯度连乘表达式</text>
    <text x="102" y="369" font-size="16" font-weight="500" fill="${fg}">∂L / ∂W₁ = (∂L / ∂aₙ) · ∏ σ'(zᵢ) · Wᵢ</text>

    <!-- Right Card -->
    <rect x="484" y="148" width="420" height="260" rx="16" fill="${card}" stroke="${border}" stroke-width="1.2"/>
    <text x="512" y="184" font-size="16" font-weight="600" fill="${fg}">Sigmoid 导数上限与层数衰减曲线</text>

    <g transform="translate(534, 212)">
      <line x1="0" y1="0" x2="0" y2="146" stroke="${muted}" stroke-width="1.3"/>
      <line x1="0" y1="146" x2="328" y2="146" stroke="${muted}" stroke-width="1.3"/>
      <line x1="0" y1="104" x2="328" y2="104" stroke="${border}" stroke-width="1.3" stroke-dasharray="5 5"/>
      <text x="-10" y="10" font-size="12" text-anchor="end" fill="${muted}">1.0</text>
      <text x="-10" y="108" font-size="12" text-anchor="end" fill="${muted}">0.25</text>

      <path d="M2 12 C 42 78, 86 116, 164 134 C 228 144, 286 144, 326 145" fill="none" stroke="${curve}" stroke-width="3" stroke-linecap="round"/>
      <circle cx="2" cy="12" r="5" fill="${curve}"/>
      <circle cx="78" cy="104" r="5" fill="${curve}"/>
      <text x="92" y="92" font-size="13" font-weight="600" fill="${curve}">σ'(z)max = 0.25</text>
      <text x="176" y="128" font-size="12" fill="${muted}">L=10 时梯度 &lt; 10⁻⁶</text>

      <text x="20" y="168" font-size="12" text-anchor="middle" fill="${muted}">浅层 (L=1)</text>
      <text x="164" y="168" font-size="12" text-anchor="middle" fill="${muted}">中层 (L=5)</text>
      <text x="304" y="168" font-size="12" text-anchor="middle" fill="${muted}">深层 (L=10)</text>
    </g>

    <!-- Bottom Conclusion -->
    <rect x="56" y="430" width="848" height="66" rx="14" fill="${card}" stroke="${border}" stroke-width="1.2"/>
    <text x="84" y="459" font-size="14" font-weight="600" fill="${fg}">核心结论：当每层导数 σ'(z) ≤ 0.25 时，误差反向传播经过多层连乘呈指数级衰减</text>
    <text x="84" y="481" font-size="13" fill="${muted}">导致浅层参数几乎无法更新（可通过 ReLU 激活函数、归一化层或残差连接缓解）</text>
  </svg>`;
}

export function renderDemoCameraFrame(role: 'teacher' | 'room', teacherName = '李野', roomName = 'D1203'): string {
  if (role === 'room') {
    return `<svg viewBox="0 0 640 360" class="w-full h-full block" preserveAspectRatio="xMidYMid slice">
      <rect width="640" height="360" fill="#181b22"/>
      <rect x="44" y="34" width="552" height="148" rx="6" fill="#232833"/>
      <rect x="74" y="52" width="212" height="110" rx="4" fill="#2c3548"/>
      <rect x="314" y="52" width="252" height="110" rx="4" fill="#1d352a"/>
      <g fill="#2b303c">
        <rect x="64" y="218" width="512" height="16" rx="4"/>
        <rect x="44" y="260" width="552" height="20" rx="4"/>
        <rect x="24" y="308" width="592" height="24" rx="4"/>
      </g>
      <rect x="14" y="14" width="128" height="24" rx="6" fill="rgba(0,0,0,0.55)"/>
      <text x="24" y="30" font-size="12" fill="#e5e4f0">${roomName} · 教室全景</text>
    </svg>`;
  }
  return `<svg viewBox="0 0 640 360" class="w-full h-full block" preserveAspectRatio="xMidYMid slice">
    <rect width="640" height="360" fill="#21242d"/>
    <circle cx="320" cy="144" r="46" fill="#464b59"/>
    <path d="M216 332c8-78 52-116 104-116s96 38 104 116" fill="#3a3f4d"/>
    <rect x="16" y="314" width="144" height="28" rx="7" fill="rgba(13,14,18,0.72)"/>
    <text x="28" y="332" font-size="12" fill="#e5e4f0">老师 · ${teacherName}</text>
  </svg>`;
}
