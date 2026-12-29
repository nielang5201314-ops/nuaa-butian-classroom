import type { LectureNote, StreamRole, TranscriptLine } from '../types/api.ts';

export const SPEED_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatSpeed(speed: number): string {
  return Number.isInteger(speed) ? `${speed}.0x` : `${speed}x`;
}

export function formatShortDate(raw: string): string {
  if (!raw) return '';
  // "2026-12-29 10:15:00" -> "12-29 10:15"
  const m = raw.match(/(\d{2}-\d{2})\s+(\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return raw.slice(0, 16);
}

export function getTermLabel(acyeCode: string, acteTerm: number): string {
  const suffix = acteTerm === 1 ? '第一学期' : acteTerm === 2 ? '第二学期' : `第${acteTerm}学期`;
  return `${acyeCode} ${suffix}`;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function safeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'feitian_notes';
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Classify NUAA smart classroom camera viewNum / message into semantic roles.
 * Verified against live ft.nuaa.edu.cn API & user playback screenshots:
 *   - viewNum 5 => PPT / computer screen
 *   - viewNum 2 => Teacher / blackboard camera
 *   - viewNum 3 => Classroom panoramic view
 *   - viewNum 1 => Teacher / blackboard fallback
 */
export function classifyStreamRole(
  viewNum: number,
  message?: string,
  index = 0
): { role: StreamRole; label: string } {
  const msg = (message || '').toLowerCase();
  if (msg.includes('ppt') || msg.includes('电脑') || msg.includes('课件') || msg.includes('屏幕') || msg.includes('桌面')) {
    return { role: 'ppt', label: 'PPT' };
  }
  if (msg.includes('教室') || msg.includes('全景') || msg.includes('学生')) {
    return { role: 'room', label: '教室' };
  }
  if (msg.includes('教师') || msg.includes('老师') || msg.includes('主讲') || msg.includes('黑板')) {
    return { role: 'teacher', label: '教师/黑板' };
  }

  // Fallback by verified NUAA recorded viewNum conventions
  if (viewNum === 5) return { role: 'ppt', label: 'PPT' };
  if (viewNum === 2) return { role: 'teacher', label: '教师/黑板' };
  if (viewNum === 3) return { role: 'room', label: '教室' };
  if (viewNum === 1) return { role: 'teacher', label: '教师/黑板' };

  if (index === 0) return { role: 'ppt', label: 'PPT' };
  if (index === 1) return { role: 'teacher', label: '教师/黑板' };
  return { role: 'room', label: '教室' };
}

/**
 * Formats a clean, non-redundant lecture title.
 * Prevents "深度学习与计算物理 · 深度学习与计算物理" when courName repeats subjName.
 */
export function formatLectureTitle(
  courName: string,
  subjName: string,
  courBeginTime: string,
  letiNumber: number,
  clroName: string
): string {
  const cleanCour = (courName || '').trim();
  const cleanSubj = (subjName || '').trim();
  if (cleanCour && cleanCour !== cleanSubj) {
    return cleanCour;
  }
  const parts: string[] = [];
  const shortDate = formatShortDate(courBeginTime);
  if (shortDate) parts.push(shortDate);
  if (letiNumber > 0) parts.push(`第${letiNumber}节`);
  const cleanRoom = (clroName || '').trim();
  if (cleanRoom) parts.push(cleanRoom);
  return parts.length > 0 ? parts.join(' · ') : `第${letiNumber || 1}节`;
}

export function formatTranscriptForCopy(lines: TranscriptLine[], includeTimestamps: boolean): string {
  if (!lines.length) return '';
  if (includeTimestamps) {
    return lines.map((l) => `[${formatTime(l.timeSec)}] ${l.text.trim()}`).join('\n');
  }
  return lines.map((l) => l.text.trim()).join('\n');
}

export function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function buildMarkdownExport(
  courseName: string,
  lectureTitle: string,
  teacherName: string,
  notes: LectureNote[]
): string {
  const sorted = [...notes].sort((a, b) => a.timeSec - b.timeSec);
  const lines: string[] = [
    `# ${courseName}`,
    '',
    `- **节次**：${lectureTitle}`,
    ...(teacherName ? [`- **主讲教师**：${teacherName}`] : []),
    `- **导出时间**：${new Date().toLocaleString('zh-CN')}`,
    `- **笔记条数**：${sorted.length}`,
    '',
    '---',
    '',
  ];

  for (const n of sorted) {
    lines.push(`## ${formatTime(n.timeSec)}${n.slideTitle ? ` · ${n.slideTitle}` : ''}`);
    lines.push('');
    if (n.imageName) {
      lines.push(`> 已关联课堂截图：\`${n.imageName}\``);
      lines.push('');
    }
    lines.push(n.text.trim() || '（无文字内容）');
    lines.push('');
  }

  return lines.join('\n');
}
