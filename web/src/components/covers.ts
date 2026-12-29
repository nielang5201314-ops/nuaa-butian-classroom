import type { ResolvedTheme } from '../types/api.ts';
import { escapeHtml } from '../utils/format.ts';

interface MeshPalette {
  bg1: string;
  bg2: string;
  orb1: string;
  orb2: string;
  accent: string;
  pillBg: string;
  title: string;
  sub: string;
  rim: string;
}

const LIGHT_PALETTES: MeshPalette[] = [
  { bg1: '#F3F4FF', bg2: '#E5E8FF', orb1: '#A5B4FC', orb2: '#DDD6FE', accent: '#4338CA', pillBg: 'rgba(67,56,202,0.09)', title: '#1E1B4B', sub: '#4E4A7A', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#EFFAF7', bg2: '#DDF2EC', orb1: '#6EE7B7', orb2: '#BAE6FD', accent: '#0F766E', pillBg: 'rgba(15,118,110,0.09)', title: '#0F2E2B', sub: '#3D6A65', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#FFF5F1', bg2: '#FDE7DE', orb1: '#FDBA74', orb2: '#FBCFE8', accent: '#C2410C', pillBg: 'rgba(194,65,12,0.09)', title: '#3B1D14', sub: '#7C4B3B', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#F0F6FF', bg2: '#DCE9FE', orb1: '#93C5FD', orb2: '#C7D2FE', accent: '#1D4ED8', pillBg: 'rgba(29,78,216,0.09)', title: '#172554', sub: '#44588B', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#FBF3FB', bg2: '#F1E1F5', orb1: '#E9D5FF', orb2: '#F9A8D4', accent: '#9333EA', pillBg: 'rgba(147,51,234,0.09)', title: '#34164B', sub: '#6A4785', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#F3F7F2', bg2: '#E1ECE0', orb1: '#A7F3D0', orb2: '#D9F99D', accent: '#15803D', pillBg: 'rgba(21,128,61,0.09)', title: '#14301E', sub: '#436950', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#FFF8EB', bg2: '#FBECC8', orb1: '#FCD34D', orb2: '#FED7AA', accent: '#B45309', pillBg: 'rgba(180,83,9,0.09)', title: '#3B250A', sub: '#7A572A', rim: 'rgba(255,255,255,0.65)' },
  { bg1: '#F4F5F8', bg2: '#E4E7F0', orb1: '#CBD5E1', orb2: '#C7D2FE', accent: '#475569', pillBg: 'rgba(71,85,105,0.10)', title: '#1E293B', sub: '#4F5D73', rim: 'rgba(255,255,255,0.65)' },
];

const DARK_PALETTES: MeshPalette[] = [
  { bg1: '#181A33', bg2: '#0F1124', orb1: '#4F46E5', orb2: '#7C3AED', accent: '#A5B4FC', pillBg: 'rgba(165,180,252,0.14)', title: '#EEF2FF', sub: '#A5ADD6', rim: 'rgba(255,255,255,0.12)' },
  { bg1: '#0F2526', bg2: '#0A181B', orb1: '#0D9488', orb2: '#0284C7', accent: '#5EEAD4', pillBg: 'rgba(94,234,212,0.13)', title: '#ECFEFF', sub: '#92C7C4', rim: 'rgba(255,255,255,0.11)' },
  { bg1: '#2A1816', bg2: '#1A0F12', orb1: '#EA580C', orb2: '#BE185D', accent: '#FDBA74', pillBg: 'rgba(253,186,116,0.13)', title: '#FFF7ED', sub: '#D3A89A', rim: 'rgba(255,255,255,0.11)' },
  { bg1: '#121E38', bg2: '#0B1326', orb1: '#2563EB', orb2: '#4F46E5', accent: '#93C5FD', pillBg: 'rgba(147,197,253,0.14)', title: '#EFF6FF', sub: '#9BB6E0', rim: 'rgba(255,255,255,0.12)' },
  { bg1: '#261433', bg2: '#150C20', orb1: '#9333EA', orb2: '#DB2777', accent: '#E9D5FF', pillBg: 'rgba(233,213,255,0.14)', title: '#FAF5FF', sub: '#C4A5D9', rim: 'rgba(255,255,255,0.12)' },
  { bg1: '#10261C', bg2: '#0A1913', orb1: '#059669', orb2: '#4D7C0F', accent: '#6EE7B7', pillBg: 'rgba(110,231,183,0.13)', title: '#ECFDF5', sub: '#93C5AD', rim: 'rgba(255,255,255,0.11)' },
  { bg1: '#292011', bg2: '#19130A', orb1: '#D97706', orb2: '#B45309', accent: '#FCD34D', pillBg: 'rgba(252,211,77,0.13)', title: '#FFFBEB', sub: '#D2BC8C', rim: 'rgba(255,255,255,0.11)' },
  { bg1: '#171C28', bg2: '#0E121B', orb1: '#475569', orb2: '#4F46E5', accent: '#CBD5E1', pillBg: 'rgba(203,213,225,0.14)', title: '#F1F5F9', sub: '#9CA8BE', rim: 'rgba(255,255,255,0.12)' },
];

function inferSubjectTag(title: string): string {
  const t = (title || '').trim();
  // Math & Analysis
  if (/复变/.test(t)) return 'COMPLEX ANALYSIS';
  if (/实变|泛函/.test(t)) return 'REAL & FUNCTIONAL';
  if (/微积分|高等数学|数学分析/.test(t)) return 'CALCULUS';
  if (/线性代数|高等代数|矩阵/.test(t)) return 'LINEAR ALGEBRA';
  if (/微分方程/.test(t)) return 'DIFF EQUATIONS';
  if (/数学物理/.test(t)) return 'MATH PHYSICS';
  if (/数值|计算方法/.test(t)) return 'NUMERICAL';
  if (/离散/.test(t)) return 'DISCRETE MATH';
  if (/概率|统计|随机过程/.test(t)) return 'PROBABILITY';
  if (/运筹|优化|凸/.test(t)) return 'OPTIMIZATION';
  if (/拓扑|几何|代数|数论|图论|组合/.test(t)) return 'MATHEMATICS';
  // CS & AI
  if (/深度学习|神经网络|机器学习|人工智能|模式识别|大模型/.test(t)) return 'AI & LEARNING';
  if (/图像处理|计算机视觉|视觉|多媒体/.test(t)) return 'IMAGE VISION';
  if (/数据库|SQL/i.test(t)) return 'DATABASE';
  if (/操作系统|Linux/i.test(t)) return 'OS & SYSTEMS';
  if (/网络|信息安全|密码/.test(t)) return 'NETWORKING';
  if (/编译|汇编|程序设计|C语言|Python|Java|软件工程/i.test(t)) return 'PROGRAMMING';
  if (/数据结构|算法/.test(t)) return 'ALGORITHMS';
  if (/图形学/.test(t)) return 'GRAPHICS';
  if (/微机|组成|体系结构|嵌入式|单片机/.test(t)) return 'ARCHITECTURE';
  if (/大数据|数据挖掘|云计算|分布式/.test(t)) return 'DATA SYSTEMS';
  // EE & Control
  if (/信息论|编码/.test(t)) return 'INFO THEORY';
  if (/信号/.test(t)) return 'SIGNALS';
  if (/通信/.test(t)) return 'COMMUNICATION';
  if (/自动控制|控制/.test(t)) return 'CONTROL';
  if (/电路|模电|数电|电子|电磁|微波|射频|半导体|光电/.test(t)) return 'ELECTRONICS';
  // Aero, Mech, Physics & Chem
  if (/空气动力|流体|飞行|航空|航天|推进|发动机|气动/.test(t)) return 'AEROSPACE';
  if (/力学|振动/.test(t)) return 'MECHANICS';
  if (/机械|工程图学|制图|制造|数控|机器人|机电|自动化/.test(t)) return 'ENGINEERING';
  if (/材料|冶金|高分子|热力学|传热/.test(t)) return 'MATERIALS';
  if (/量子|热统|电动力学|光学|物理/.test(t)) return 'PHYSICS';
  if (/化学|生物/.test(t)) return 'CHEMISTRY';
  // Language, Humanities & General
  if (/英语|翻译|雅思|托福|口语|写作|日语|法语|德语|外语/.test(t)) return 'LANGUAGE';
  if (/马克思|毛泽东|习近平|近代史|纲要|思想道德|法治|形势与政策|思政|政治|中国特色社会主义/.test(t)) return 'POLITICS';
  if (/经济|金融|会计|管理|市场|财务|创业|法学|法律|心理|美学|音乐|艺术|历史|文学|哲学|体育|军事|安全教育/.test(t)) return 'GENERAL ED';
  if (/实验|实习|课程设计|毕业设计|综合设计|实训|实践/.test(t)) return 'LAB & PRACTICE';
  return 'LECTURE';
}

function wrapCoverTitle(title: string, maxPerLine = 9): string[] {
  const clean = (title || '').trim();
  if (!clean) return ['课程回放'];
  if (clean.length <= maxPerLine) return [clean];
  if (clean.length <= maxPerLine * 2) {
    const mid = Math.ceil(clean.length / 2);
    return [clean.slice(0, mid), clean.slice(mid)];
  }
  return [clean.slice(0, maxPerLine), `${clean.slice(maxPerLine, maxPerLine * 2 - 1)}…`];
}

/**
 * Generates clean, luminous editorial mesh-gradient course covers inspired by Apple Books / Notion / Linear.
 * Zero distracting clip-art behind typography; adapts seamlessly to Light & Dark modes.
 */
export function renderCourseCover(
  seed: number,
  theme: ResolvedTheme,
  title = '',
  subtitle = '',
  compact = false
): string {
  const variant = Math.abs(seed) % LIGHT_PALETTES.length;
  const p = (theme === 'dark' ? DARK_PALETTES : LIGHT_PALETTES)[variant];
  const gid = `ftm_${variant}_${theme}_${Math.abs(seed) % 97}_${compact ? 's' : 'l'}`;
  const isDark = theme === 'dark';
  const orbOpacity1 = isDark ? '0.36' : '0.42';
  const orbOpacity2 = isDark ? '0.26' : '0.34';
  const tag = inferSubjectTag(title);

  // Tucked bottom-right soft concentric frosted arcs + crisp corner dot matrix (keeps text area pristine!)
  const decor = compact
    ? ''
    : `
      <g opacity="${isDark ? '0.20' : '0.26'}">
        <circle cx="386" cy="212" r="118" fill="none" stroke="${p.rim}" stroke-width="1.2"/>
        <circle cx="386" cy="212" r="84" fill="none" stroke="${p.rim}" stroke-width="1.1"/>
        <circle cx="386" cy="212" r="50" fill="${p.orb1}" fill-opacity="0.16"/>
      </g>
      <g fill="${p.accent}" opacity="${isDark ? '0.24' : '0.18'}">
        <circle cx="332" cy="36" r="1.4"/><circle cx="348" cy="36" r="1.4"/><circle cx="364" cy="36" r="1.4"/>
        <circle cx="332" cy="52" r="1.4"/><circle cx="348" cy="52" r="1.4"/><circle cx="364" cy="52" r="1.4"/>
      </g>
    `;

  let textLayer = '';
  if (title && !compact) {
    const lines = wrapCoverTitle(title, 9);
    const fontSize = lines.length > 1 ? 26 : 30;
    const baseY = lines.length > 1 ? 104 : 116;
    const tagY = baseY - (lines.length > 1 ? 56 : 58);
    textLayer = `
      <g font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Hiragino Sans GB', sans-serif">
        <rect x="28" y="${tagY}" width="${Math.max(66, Math.round(tag.length * 8.1 + 28))}" height="22" rx="11" fill="${p.pillBg}"/>
        <circle cx="40" cy="${tagY + 11}" r="3" fill="${p.accent}"/>
        <text x="50" y="${tagY + 14.5}" font-size="10" font-weight="700" fill="${p.accent}" letter-spacing="1.2">${escapeHtml(tag)}</text>
        ${lines
          .map(
            (ln, i) =>
              `<text x="28" y="${baseY + i * (fontSize + 9)}" font-size="${fontSize}" font-weight="700" fill="${p.title}" letter-spacing="-0.5">${escapeHtml(ln)}</text>`
          )
          .join('')}
        ${
          subtitle
            ? `<text x="28" y="${baseY + lines.length * (fontSize + 9) + 4}" font-size="13.5" font-weight="500" fill="${p.sub}">${escapeHtml(subtitle)}</text>`
            : ''
        }
      </g>
    `;
  } else if (title && compact) {
    const shortTitle = title.length > 7 ? `${title.slice(0, 6)}…` : title;
    textLayer = `
      <g font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', sans-serif">
        <text x="26" y="126" font-size="34" font-weight="700" fill="${p.title}" letter-spacing="-0.6">${escapeHtml(shortTitle)}</text>
      </g>
    `;
  }

  return `<svg viewBox="0 0 400 225" class="w-full h-full block" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="${gid}_base" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${p.bg1}"/>
        <stop offset="100%" stop-color="${p.bg2}"/>
      </linearGradient>
      <radialGradient id="${gid}_o1" cx="84%" cy="18%" r="62%">
        <stop offset="0%" stop-color="${p.orb1}" stop-opacity="${orbOpacity1}"/>
        <stop offset="100%" stop-color="${p.orb1}" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="${gid}_o2" cx="22%" cy="94%" r="60%">
        <stop offset="0%" stop-color="${p.orb2}" stop-opacity="${orbOpacity2}"/>
        <stop offset="100%" stop-color="${p.orb2}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="400" height="225" fill="url(#${gid}_base)"/>
    <rect width="400" height="225" fill="url(#${gid}_o1)"/>
    <rect width="400" height="225" fill="url(#${gid}_o2)"/>
    ${decor}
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
