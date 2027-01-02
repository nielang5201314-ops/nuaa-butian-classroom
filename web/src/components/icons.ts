/** Crisp inline linear SVG icons (Lucide style, zero emoji) */

const base = (size: number, body: string, cls = '') =>
  `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  brand: (size = 32) => {
    const uid = Math.round(size);
    return `<svg width="${size}" height="${Math.round(size * 0.84)}" viewBox="0 0 64 54" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="btCloud_${uid}" x1="4" y1="48" x2="58" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#1E40AF"/>
          <stop offset="52%" stop-color="#0284C7"/>
          <stop offset="100%" stop-color="#00B4D8"/>
        </linearGradient>
        <linearGradient id="btGold_${uid}" x1="20" y1="40" x2="40" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#EA7B06"/>
          <stop offset="52%" stop-color="#F59E0B"/>
          <stop offset="100%" stop-color="#FDE047"/>
        </linearGradient>
        <mask id="btCut_${uid}">
          <rect width="64" height="54" fill="#FFFFFF"/>
          <path d="M18 52 C24 46 28 42 32 39" stroke="#000000" stroke-width="4.2" stroke-linecap="round"/>
          <path d="M23.5 22.8 C23.5 20.6 26.0 19.3 27.9 20.4 L40.5 28.0 C42.4 29.1 42.3 31.8 40.3 32.8 L27.3 39.2 C25.4 40.2 23.2 38.8 23.3 36.6 Z" transform="rotate(-8 32 30)" fill="#000000"/>
          <g transform="translate(37.5 16.5) rotate(22)">
            <path d="M0 -4.8 L9.2 0 L0 4.8 L-9.2 0 Z" fill="#000000" stroke="#000000" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M-4.8 1.2 L-4.8 5.0 C-2.4 7.0 2.4 7.0 4.8 5.0 L4.8 1.2 Z" fill="#000000"/>
            <path d="M8.6 0.4 C9.6 2.8 9.6 4.8 9.2 6.8" stroke="#000000" stroke-width="1.4" stroke-linecap="round"/>
            <circle cx="9.2" cy="7.2" r="1.4" fill="#000000"/>
          </g>
        </mask>
      </defs>
      <g mask="url(#btCut_${uid})">
        <circle cx="17" cy="36.5" r="11.5" fill="url(#btCloud_${uid})"/>
        <circle cx="23.5" cy="24.5" r="11" fill="url(#btCloud_${uid})"/>
        <circle cx="37" cy="20" r="14.5" fill="url(#btCloud_${uid})"/>
        <circle cx="49" cy="35.5" r="12.5" fill="url(#btCloud_${uid})"/>
        <rect x="17" y="29" width="32" height="19" fill="url(#btCloud_${uid})"/>
        <rect x="17" y="23" width="29" height="20" fill="url(#btCloud_${uid})"/>
      </g>
      <path d="M25.8 25.0 C25.8 23.6 27.4 22.8 28.6 23.5 L37.8 29.0 C39.0 29.7 38.9 31.5 37.6 32.1 L28.2 36.8 C27.0 37.4 25.6 36.5 25.7 35.1 Z" transform="rotate(-8 32 30)" fill="url(#btGold_${uid})"/>
      <path d="M56.5 3.5 C56.5 8.5 58.2 10.2 63.2 10.2 C58.2 10.2 56.5 11.9 56.5 16.9 C56.5 11.9 54.8 10.2 49.8 10.2 C54.8 10.2 56.5 8.5 56.5 3.5 Z" fill="url(#btGold_${uid})"/>
    </svg>`;
  },
  playCircle: (size = 20) => base(size, '<circle cx="12" cy="12" r="9.5"/><path d="M10 8.8l5.5 3.2-5.5 3.2V8.8z" fill="currentColor" stroke="none"/>'),
  grid: (size = 20) => base(size, '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>'),
  star: (size = 18, filled = false) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2.8 14.9 8.7 21.4 9.6 16.7 14.2 17.8 20.7 12 17.6 6.2 20.7 7.3 14.2 2.6 9.6 9.1 8.7 12 2.8"/></svg>`,
  download: (size = 18) => base(size, '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
  search: (size = 16) => base(size, '<circle cx="11" cy="11" r="7.5"/><path d="M20.5 20.5l-4.2-4.2"/>'),
  calendar: (size = 15) => base(size, '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M16 3v4M8 3v4M3.5 10h17"/>'),
  chevronDown: (size = 14) => base(size, '<polyline points="6 9 12 15 18 9"/>'),
  arrowLeft: (size = 18) => base(size, '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="11 6 5 12 11 18"/>'),
  play: (size = 18) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.5 5.2v13.6L18.8 12 7.5 5.2z"/></svg>`,
  pause: (size = 18) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4.2" height="14" rx="1"/><rect x="13.8" y="5" width="4.2" height="14" rx="1"/></svg>`,
  volumeOn: (size = 18) => base(size, '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.8 5.5a9.2 9.2 0 0 1 0 13"/>'),
  volumeOff: (size = 18) => base(size, '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/>'),
  maximize: (size = 17) => base(size, '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
  minimize: (size = 17) => base(size, '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>'),
  panelRight: (size = 17) => base(size, '<rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="15" y1="4" x2="15" y2="20"/>'),
  camera: (size = 16) => base(size, '<path d="M21 18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3l2-2.5h4L16 7h3a2 2 0 0 1 2 2v9z"/><circle cx="12" cy="13" r="3.5"/>'),
  sparkles: (size = 16) => base(size, '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z"/>'),
  fileText: (size = 16) => base(size, '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 3 14 8 19 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/>'),
  subtitles: (size = 17) => base(size, '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 13h4M13 13h4M7 16h7"/>'),
  swap: (size = 15) => base(size, '<path d="M7 16V4m0 0L3.5 7.5M7 4l3.5 3.5M17 8v12m0 0l3.5-3.5M17 20l-3.5-3.5"/>'),
  minus: (size = 14) => base(size, '<line x1="5" y1="12" x2="19" y2="12"/>'),
  pip: (size = 16) => base(size, '<rect x="3" y="5" width="18" height="14" rx="2.5"/><rect x="12" y="11" width="6.5" height="5" rx="1" fill="currentColor" stroke="none"/>'),
  sun: (size = 17) => base(size, '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: (size = 17) => base(size, '<path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"/>'),
  monitor: (size = 17) => base(size, '<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8 20h8M12 16.5V20"/>'),
  user: (size = 17) => base(size, '<circle cx="12" cy="8.5" r="4"/><path d="M4.5 20c0-3.8 3.4-6.5 7.5-6.5s7.5 2.7 7.5 6.5"/>'),
  logout: (size = 15) => base(size, '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'),
  trash: (size = 14) => base(size, '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'),
  send: (size = 15) => base(size, '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>'),
  close: (size = 16) => base(size, '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
  check: (size = 14) => base(size, '<polyline points="20 6 9 17 4 12"/>'),
  headphones: (size = 15) => base(size, '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>'),
  folder: (size = 16) => base(size, '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>'),
  shield: (size = 16) => base(size, '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/>'),
  refresh: (size = 15) => base(size, '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>'),
  clock: (size = 20) => base(size, '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>'),
  info: (size = 16) => base(size, '<circle cx="12" cy="12" r="9.5"/><line x1="12" y1="16" x2="12" y2="12"/><circle cx="12" cy="8.2" r="0.6" fill="currentColor"/>'),
  checkCircle: (size = 15) => base(size, '<circle cx="12" cy="12" r="9.5"/><polyline points="8.5 12.2 10.8 14.5 15.6 9.5"/>'),
  copy: (size = 14) => base(size, '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  externalLink: (size = 14) => base(size, '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'),
  edit: (size = 14) => base(size, '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  crop: (size = 15) => base(size, '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/>'),
  waveform: (size = 15) => base(size, '<path d="M2 12h3M7 8v8M11 4v16M15 7v10M19 10v4M22 12h0"/>'),
  settings: (size = 18) => base(size, '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  keyboard: (size = 16) => base(size, '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M8 15h8"/>'),
};
