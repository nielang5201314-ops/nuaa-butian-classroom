import { APP_VERSION } from '../version.ts';

export type DiagLevel = 'info' | 'warn' | 'error';

interface DiagEntry {
  ts: string;
  level: DiagLevel;
  category: string;
  message: string;
}

const MAX_BUFFER_ENTRIES = 300;
const MAX_MESSAGE_CHARS = 1000;
const buffer: DiagEntry[] = [];
let globalHandlersInstalled = false;

function readLocalToken(): string {
  if (typeof window === 'undefined') return '';
  const tok = (window as unknown as { __feitianLocalToken?: unknown }).__feitianLocalToken;
  if (typeof tok === 'string' && tok.trim()) return tok.trim();
  try {
    const nativeToken = window.AndroidNative?.getLocalAuthToken?.();
    return typeof nativeToken === 'string' ? nativeToken.trim() : '';
  } catch {
    return '';
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts account identifiers, auth tokens, cookies, headers, and local OS
 * usernames from diagnostic strings before storing or exporting them.
 */
export function redactDiagnosticText(raw: string, extraSecrets: string[] = []): string {
  let text = String(raw ?? '');

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 2) {
      text = text.replace(new RegExp(escapeRegExp(secret), 'g'), '<redacted>');
    }
  }

  // Mask HTTP headers containing tokens, cookies, or account bindings
  text = text.replace(
    /\b(authorization|cookie|set-cookie|x-feitian-token|x-feitian-account|x-feitian-session)\s*:\s*[^\r\n]+/gi,
    '$1: <redacted>'
  );

  // Mask URL query/form credentials
  text = text.replace(
    /\b(token|session|account|ticket|jsessionid|password|passwd)=([^&\s"'\r\n]+)/gi,
    '$1=<redacted>'
  );

  // Mask JSON identity fields
  text = text.replace(
    /"(userId|userName|orgaName|studentId|学号)"\s*:\s*"[^"]*"/gi,
    '"$1":"<redacted>"'
  );

  // Mask local OS user home directories (macOS & Windows)
  text = text.replace(/\/Users\/[^/\s"'\r\n]+\//gi, '/Users/<user>/');
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"'\r\n]+\\/gi, 'C:\\Users\\<user>\\');

  return text;
}

function forwardToNative(entry: DiagEntry): void {
  if (typeof fetch !== 'function') return;
  const tok = readLocalToken();
  if (!tok) return;
  try {
    void fetch('/local/diagnostics/log', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Feitian-Token': tok,
      },
      body: JSON.stringify({
        level: entry.level.toUpperCase(),
        category: entry.category,
        message: entry.message,
      }),
    }).catch(() => {});
  } catch {
    // Best-effort forwarding; never disrupt app flow
  }
}

export function logDiag(
  level: DiagLevel,
  category: string,
  message: string,
  extraSecrets?: string[]
): void {
  const cleanCat = String(category || 'web').replace(/[\r\n]+/g, ' ').slice(0, 32);
  let cleanMsg = redactDiagnosticText(message, extraSecrets).replace(/[\r\n]+/g, ' ').trim();
  if (cleanMsg.length > MAX_MESSAGE_CHARS) {
    cleanMsg = `${cleanMsg.slice(0, MAX_MESSAGE_CHARS)}…`;
  }
  const entry: DiagEntry = {
    ts: new Date().toISOString(),
    level,
    category: cleanCat,
    message: cleanMsg,
  };
  buffer.push(entry);
  if (buffer.length > MAX_BUFFER_ENTRIES) {
    buffer.splice(0, buffer.length - MAX_BUFFER_ENTRIES);
  }
  if (level === 'warn' || level === 'error') {
    forwardToNative(entry);
  }
}

export function installGlobalErrorCapture(): void {
  if (globalHandlersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  globalHandlersInstalled = true;

  window.addEventListener('error', (ev) => {
    const msg = ev?.message || 'Unhandled window error';
    const stack = ev?.error instanceof Error && ev.error.stack ? ` | ${ev.error.stack.split('\n').slice(0, 3).join(' ')}` : '';
    logDiag('error', 'uncaught', `${msg}${stack}`);
  });

  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev?.reason;
    const msg = reason instanceof Error
      ? `${reason.name}: ${reason.message}`
      : typeof reason === 'string'
        ? reason
        : 'Unhandled promise rejection';
    logDiag('error', 'promise', msg);
  });
}

export function buildClientDiagnosticsPayload(extraMeta?: {
  theme?: string;
  screen?: string;
  isDemo?: boolean;
  offlineCount?: number;
}): { clientSummary: string; clientLogs: string } {
  const lines: string[] = [`前端版本: ${APP_VERSION}`];
  if (typeof navigator !== 'undefined') {
    if (navigator.platform) lines.push(`平台标识: ${navigator.platform}`);
    if (navigator.userAgent) lines.push(`UA: ${redactDiagnosticText(navigator.userAgent)}`);
  }
  if (typeof window !== 'undefined') {
    lines.push(`窗口尺寸: ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio || 1}x`);
  }
  if (extraMeta?.theme) lines.push(`外观模式: ${extraMeta.theme}`);
  if (extraMeta?.screen) lines.push(`当前视图: ${extraMeta.screen}`);
  if (typeof extraMeta?.isDemo === 'boolean') lines.push(`演示模式: ${extraMeta.isDemo ? '是' : '否'}`);
  if (typeof extraMeta?.offlineCount === 'number') lines.push(`已缓存课次: ${extraMeta.offlineCount}`);

  const logs = buffer
    .map((e) => `[${e.ts}] [${e.level.toUpperCase()}] [${e.category}] ${e.message}`)
    .join('\n');

  return {
    clientSummary: lines.join('\n'),
    clientLogs: logs,
  };
}

export function clearClientDiagnosticLogs(): void {
  buffer.length = 0;
}
