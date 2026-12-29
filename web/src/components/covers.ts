import type { ResolvedTheme } from '../types/api.ts';
import { escapeHtml } from '../utils/format.ts';

interface Palette {
  bg1: string;
  bg2: string;
  stroke: string;
  strokeSoft: string;
  node: string;
  glow: string;
  title: string;
  sub: string;
}

const DARK_PALETTES: Palette[] = [
  { bg1: '#1a2238', bg2: '#121521', stroke: '#8ea4e8', strokeSoft: 'rgba(142,164,232,0.22)', node: '#c9d5fa', glow: 'rgba(130,154,230,0.12)', title: '#eef1fb', sub: '#9aa4c4' },
  { bg1: '#132a32', bg2: '#0f1a20', stroke: '#72b8c4', strokeSoft: 'rgba(114,184,196,0.22)', node: '#c8ecf2', glow: 'rgba(94,185,201,0.12)', title: '#eaf6f8', sub: '#8fb4bc' },
  { bg1: '#241b36', bg2: '#151220', stroke: '#b89ce0', strokeSoft: 'rgba(184,156,224,0.22)', node: '#e4d8f8', glow: 'rgba(176,140,224,0.11)', title: '#f2ecf9', sub: '#ab9cc0' },
  { bg1: '#142922', bg2: '#0f1a16', stroke: '#78be9e', strokeSoft: 'rgba(120,190,158,0.22)', node: '#cdeee0', glow: 'rgba(104,188,155,0.11)', title: '#eaf5f0', sub: '#8fb3a2' },
  { bg1: '#2b2219', bg2: '#181410', stroke: '#c7a67d', strokeSoft: 'rgba(199,166,125,0.22)', node: '#ecd8be', glow: 'rgba(210,170,120,0.10)', title: '#f5efe7', sub: '#b4a18a' },
  { bg1: '#1b2230', bg2: '#12151e', stroke: '#92aad0', strokeSoft: 'rgba(146,170,208,0.22)', node: '#d2dff5', glow: 'rgba(130,165,220,0.11)', title: '#edf1f8', sub: '#97a4bc' },
];

const LIGHT_PALETTES: Palette[] = [
  { bg1: '#edf1fb', bg2: '#e1e8f7', stroke: '#4d5d8e', strokeSoft: 'rgba(77,93,142,0.18)', node: '#3a4978', glow: 'rgba(81,93,140,0.08)', title: '#1e253b', sub: '#5a6484' },
  { bg1: '#e6f3f4', bg2: '#d8eaec', stroke: '#3a727c', strokeSoft: 'rgba(58,114,124,0.18)', node: '#2a5a63', glow: 'rgba(63,118,128,0.08)', title: '#182f34', sub: '#4d6f76' },
  { bg1: '#f1ecf8', bg2: '#e7e0f2', stroke: '#6c568c', strokeSoft: 'rgba(108,86,140,0.18)', node: '#503d6e', glow: 'rgba(108,86,140,0.08)', title: '#281f38', sub: '#695c80' },
  { bg1: '#e7f2ec', bg2: '#daeae2', stroke: '#3b705c', strokeSoft: 'rgba(59,112,92,0.18)', node: '#295444', glow: 'rgba(60,113,94,0.08)', title: '#192d25', sub: '#4f6d61' },
  { bg1: '#f4eee6', bg2: '#ebe2d7', stroke: '#826a52', strokeSoft: 'rgba(130,106,82,0.18)', node: '#5f4b37', glow: 'rgba(130,106,82,0.08)', title: '#30261d', sub: '#71604e' },
  { bg1: '#eaeff6', bg2: '#dee5f0', stroke: '#4c5f7d', strokeSoft: 'rgba(76,95,125,0.18)', node: '#364660', glow: 'rgba(76,95,125,0.08)', title: '#1f2836', sub: '#58677f' },
];

function wrapCoverTitle(title: string, maxPerLine = 9): string[] {
  const clean = (title || '').trim();
  if (!clean) return ['课程回放'];
  if (clean.length <= maxPerLine) return [clean];
  // Split nicely around half
  if (clean.length <= maxPerLine * 2) {
    const mid = Math.ceil(clean.length / 2);
    // Avoid splitting right before closing bracket/number awkwardly
    return [clean.slice(0, mid), clean.slice(mid)];
  }
  return [clean.slice(0, maxPerLine), `${clean.slice(maxPerLine, maxPerLine * 2 - 1)}…`];
}

/**
 * Generates refined, theme-linked editorial academic covers WITH crisp course typography.
 * Dynamically adapts colors for Dark & Light modes — replacing the website's harsh purple planet covers.
 */
export function renderCourseCover(
  seed: number,
  theme: ResolvedTheme,
  title = '',
  subtitle = '',
  compact = false
): string {
  const variant = Math.abs(seed) % 6;
  const p = (theme === 'dark' ? DARK_PALETTES : LIGHT_PALETTES)[variant];
  const gid = `ftg_${variant}_${theme}_${Math.abs(seed) % 97}_${compact ? 's' : 'l'}`;

  // Place subtle vector motif toward the right side so typography on the left breathes cleanly
  let art = '';
  switch (variant) {
    case 0: // Neural graph
      art = `
        <g transform="translate(150, 0)" opacity="0.88">
          <circle cx="155" cy="95" r="78" fill="${p.glow}"/>
          <g stroke="${p.strokeSoft}" stroke-width="1.3">
            <line x1="65" y1="62" x2="145" y2="42"/><line x1="65" y1="62" x2="145" y2="112"/><line x1="65" y1="62" x2="145" y2="180"/>
            <line x1="65" y1="158" x2="145" y2="42"/><line x1="65" y1="158" x2="145" y2="112"/><line x1="65" y1="158" x2="145" y2="180"/>
            <line x1="145" y1="42" x2="225" y2="86"/><line x1="145" y1="112" x2="225" y2="86"/><line x1="145" y1="112" x2="225" y2="148"/>
          </g>
          <g fill="${p.node}">
            <circle cx="65" cy="62" r="4"/><circle cx="65" cy="158" r="4"/>
            <circle cx="145" cy="42" r="4"/><circle cx="145" cy="112" r="4.8"/><circle cx="145" cy="180" r="4"/>
            <circle cx="225" cy="86" r="5.5"/><circle cx="225" cy="148" r="4.5" opacity="0.65"/>
          </g>
        </g>
      `;
      break;
    case 1: // Airfoil streamlines
      art = `
        <g transform="translate(90, 6)" opacity="0.85">
          <g fill="none" stroke="${p.strokeSoft}" stroke-width="1.4">
            <path d="M20 56 C 110 54, 155 42, 210 44 C 265 46, 290 54, 330 52"/>
            <path d="M20 84 C 110 84, 150 64, 204 66 C 260 68, 290 84, 330 84"/>
            <path d="M20 140 C 110 140, 150 154, 204 152 C 260 150, 290 138, 330 138"/>
            <path d="M20 168 C 110 166, 155 176, 210 174 C 265 172, 290 164, 330 166"/>
          </g>
          <path d="M134 112 C 162 94, 212 94, 270 112 C 212 124, 162 124, 134 112 Z" fill="${p.glow}" stroke="${p.stroke}" stroke-width="1.6"/>
        </g>
      `;
      break;
    case 2: // Control step response curve
      art = `
        <g transform="translate(110, 8)" opacity="0.85">
          <line x1="30" y1="168" x2="290" y2="168" stroke="${p.strokeSoft}" stroke-width="1.1"/>
          <line x1="30" y1="88" x2="290" y2="88" stroke="${p.strokeSoft}" stroke-width="1.1" stroke-dasharray="4 4"/>
          <path d="M36 166 C 62 164, 70 42, 114 42 C 142 42, 154 104, 184 102 C 208 100, 218 88, 286 88" fill="none" stroke="${p.stroke}" stroke-width="2" stroke-linecap="round"/>
          <circle cx="114" cy="42" r="4.2" fill="${p.node}"/>
          <circle cx="184" cy="102" r="3.4" fill="${p.node}" opacity="0.72"/>
        </g>
      `;
      break;
    case 3: // 3D polyhedron mesh
      art = `
        <g transform="translate(145, 0)" opacity="0.85">
          <polygon points="65,156 112,56 226,72 240,146 154,178" fill="${p.glow}" stroke="${p.strokeSoft}" stroke-width="1.4"/>
          <line x1="112" y1="56" x2="158" y2="118" stroke="${p.stroke}" stroke-width="1.4"/>
          <line x1="158" y1="118" x2="240" y2="146" stroke="${p.stroke}" stroke-width="1.4"/>
          <line x1="158" y1="118" x2="65" y2="156" stroke="${p.strokeSoft}" stroke-width="1.2"/>
          <circle cx="112" cy="56" r="3.8" fill="${p.node}"/>
          <circle cx="158" cy="118" r="4.2" fill="${p.node}"/>
        </g>
      `;
      break;
    case 4: // Processor / architecture grid
      art = `
        <g transform="translate(160, 0)" opacity="0.82">
          <g stroke="${p.strokeSoft}" stroke-width="1.6">
            <line x1="56" y1="84" x2="104" y2="84"/><line x1="56" y1="112" x2="104" y2="112"/><line x1="56" y1="140" x2="104" y2="140"/>
            <line x1="202" y1="84" x2="250" y2="84"/><line x1="202" y1="112" x2="250" y2="112"/><line x1="202" y1="140" x2="250" y2="140"/>
          </g>
          <rect x="104" y="66" width="98" height="92" rx="14" fill="${p.glow}" stroke="${p.stroke}" stroke-width="1.6"/>
          <rect x="128" y="88" width="50" height="48" rx="8" fill="${p.strokeSoft}"/>
        </g>
      `;
      break;
    default: // Dual harmonic sine waves
      art = `
        <g transform="translate(80, 0)" opacity="0.82">
          <line x1="30" y1="116" x2="320" y2="116" stroke="${p.strokeSoft}" stroke-width="1"/>
          <path d="M30 116 C 64 48, 98 48, 132 116 C 166 184, 200 184, 234 116 C 268 48, 302 48, 336 116" fill="none" stroke="${p.stroke}" stroke-width="2" stroke-linecap="round"/>
          <path d="M30 116 C 64 148, 98 148, 132 116 C 166 84, 200 84, 234 116 C 268 148, 302 148, 336 116" fill="none" stroke="${p.strokeSoft}" stroke-width="1.5" stroke-linecap="round"/>
        </g>
      `;
      break;
  }

  let textLayer = '';
  if (title && !compact) {
    const lines = wrapCoverTitle(title, 9);
    const fontSize = lines.length > 1 ? 26 : 30;
    const baseY = lines.length > 1 ? 94 : 108;
    textLayer = `
      <rect x="0" y="0" width="400" height="225" fill="url(#${gid}_fade)"/>
      <g font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Hiragino Sans GB', sans-serif">
        <line x1="28" y1="${baseY - 38}" x2="54" y2="${baseY - 38}" stroke="${p.stroke}" stroke-width="2.6" stroke-linecap="round"/>
        ${lines
          .map(
            (ln, i) =>
              `<text x="28" y="${baseY + i * (fontSize + 10)}" font-size="${fontSize}" font-weight="600" fill="${p.title}" letter-spacing="-0.4">${escapeHtml(ln)}</text>`
          )
          .join('')}
        ${
          subtitle
            ? `<text x="28" y="${baseY + lines.length * (fontSize + 10) + 4}" font-size="14" font-weight="500" fill="${p.sub}">${escapeHtml(subtitle)}</text>`
            : ''
        }
      </g>
    `;
  } else if (title && compact) {
    const shortTitle = title.length > 7 ? `${title.slice(0, 6)}…` : title;
    textLayer = `
      <rect x="0" y="0" width="400" height="225" fill="url(#${gid}_fade)"/>
      <text x="28" y="124" font-size="34" font-weight="600" fill="${p.title}" font-family="-apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif">${escapeHtml(shortTitle)}</text>
    `;
  }

  return `<svg viewBox="0 0 400 225" class="w-full h-full block" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p.bg1}"/>
        <stop offset="100%" stop-color="${p.bg2}"/>
      </linearGradient>
      <linearGradient id="${gid}_fade" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="${p.bg1}" stop-opacity="0.72"/>
        <stop offset="56%" stop-color="${p.bg1}" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="${p.bg2}" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <rect width="400" height="225" fill="url(#${gid})"/>
    ${art}
    ${textLayer}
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
