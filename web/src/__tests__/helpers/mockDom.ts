// Lightweight DOM & HTMLVideoElement harness for driving real PlayerController & FeitianApp under Vitest Node.

type Listener = (ev: unknown) => void;

class MockClassList {
  private set = new Set<string>();
  constructor(private el: MockElement) {}
  syncFromAttr(val: string) {
    this.set = new Set(val.split(/\s+/).filter(Boolean));
  }
  toString() {
    return [...this.set].join(' ');
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
    this.el.attrs.set('class', this.toString());
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
    this.el.attrs.set('class', this.toString());
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(token) : force;
    if (next) this.set.add(token);
    else this.set.delete(token);
    this.el.attrs.set('class', this.toString());
    return next;
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

export class MockElement {
  public tagName: string;
  public attrs = new Map<string, string>();
  public children: MockElement[] = [];
  public parentElement: MockElement | null = null;
  public style: Record<string, string> = {};
  public dataset: Record<string, string> = {};
  public classList: MockClassList;
  public textContent = '';
  public value = '';
  public disabled = false;
  public offsetWidth = 100;
  public scrollTop = 0;
  public scrollHeight = 0;
  public clientHeight = 400;
  public clientWidth = 800;
  private _innerHTML = '';
  private listeners = new Map<string, Array<{ fn: Listener; once: boolean }>>();

  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.classList = new MockClassList(this);
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    this.attrs.set('id', v);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
    this.classList.syncFromAttr(v);
  }

  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(html: string) {
    this._innerHTML = html;
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.textContent = '';
    if (!html) return;
    parseHtmlInto(html, this);
  }

  setAttribute(k: string, v: string) {
    const key = k.toLowerCase();
    this.attrs.set(key, v);
    if (key === 'class') this.classList.syncFromAttr(v);
    if (key === 'value') this.value = v;
    if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k.toLowerCase()) ?? null;
  }

  removeAttribute(k: string) {
    this.attrs.delete(k.toLowerCase());
  }

  appendChild(child: MockElement): MockElement {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
  }

  addEventListener(type: string, fn: Listener, opts?: { once?: boolean } | boolean) {
    const once = typeof opts === 'object' && Boolean(opts?.once);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((item) => item.fn !== fn));
  }

  dispatchEvent(ev: { type: string; target?: unknown; stopPropagation?: () => void; preventDefault?: () => void }) {
    const list = [...(this.listeners.get(ev.type) ?? [])];
    const eventObj = {
      target: this,
      stopPropagation: () => {},
      preventDefault: () => {},
      ...ev,
    };
    for (const item of list) {
      if (item.once) this.removeEventListener(ev.type, item.fn);
      item.fn(eventObj);
    }
  }

  click() {
    this.dispatchEvent({ type: 'click' });
  }

  focus() {}
  blur() {
    this.dispatchEvent({ type: 'blur' });
  }
  setSelectionRange(_a: number, _b: number) {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 };
  }
  closest(sel: string): MockElement | null {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    let cur: MockElement | null = this;
    while (cur) {
      if (parts.some((p) => matchesSimpleSelector(cur!, p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector<T = MockElement>(sel: string): T | null {
    return (this.querySelectorAll<T>(sel)[0] ?? null);
  }

  querySelectorAll<T = MockElement>(sel: string): T[] {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    const out: MockElement[] = [];
    const seen = new Set<MockElement>();
    const walk = (node: MockElement) => {
      for (const ch of node.children) {
        if (parts.some((p) => matchesSelector(ch, p)) && !seen.has(ch)) {
          seen.add(ch);
          out.push(ch);
        }
        walk(ch);
      }
    };
    walk(this);
    return out as unknown as T[];
  }
}

export class MockVideoElement extends MockElement {
  public src = '';
  public currentTime = 0;
  public duration = 500;
  public paused = true;
  public muted = false;
  public volume = 1;
  public playbackRate = 1;
  public defaultPlaybackRate = 1;
  public preservesPitch = true;
  public playsInline = true;
  public preload = 'auto';
  public crossOrigin = '';
  public readyState = 4;
  public videoWidth = 1280;
  public videoHeight = 720;
  public error: { code: number; message?: string } | null = null;
  public playCalls = 0;
  public pauseCalls = 0;
  public onPlayImpl: ((v: MockVideoElement) => Promise<void>) | null = null;

  constructor() {
    super('video');
  }

  load() {}

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.onPlayImpl) {
      return this.onPlayImpl(this);
    }
    this.paused = false;
    this.dispatchEvent({ type: 'playing' });
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
    if (!this.paused) {
      this.paused = true;
      this.dispatchEvent({ type: 'pause' });
    }
  }
}

const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse']);

function parseAttrs(raw: string, el: MockElement) {
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    el.setAttribute(key, decodeBasicEntities(val));
  }
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHtmlInto(html: string, root: MockElement) {
  const stack: MockElement[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = tag === 'video' ? new MockVideoElement() : new MockElement(tag);
      parseAttrs(m[3] || '', el);
      stack[stack.length - 1].appendChild(el);
      if (!m[4] && !VOID_TAGS.has(tag)) {
        stack.push(el);
      }
    } else if (m[5]) {
      const top = stack[stack.length - 1];
      const txt = decodeBasicEntities(m[5]);
      top.textContent += txt;
      if (top.tagName === 'TEXTAREA') {
        top.value += txt;
      }
    }
  }
}

function matchesSimpleSelector(el: MockElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  let rest = s;
  const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], '');
  }
  const classMatches = rest.match(/\.[a-zA-Z0-9_-]+/g) ?? [];
  for (const cm of classMatches) {
    if (!el.classList.contains(cm.slice(1))) return false;
    rest = rest.replace(cm, '');
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(rest)) !== null) {
    const k = am[1].toLowerCase();
    if (!el.attrs.has(k)) return false;
    const expected = am[2] ?? am[3] ?? am[4];
    if (expected !== undefined && el.attrs.get(k) !== expected.replace(/\\(.)/g, '$1')) return false;
  }
  return true;
}

function matchesSelector(el: MockElement, sel: string): boolean {
  const parts = sel.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimpleSelector(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

export interface MockDomEnv {
  document: {
    title: string;
    documentElement: MockElement;
    body: MockElement;
    createElement: (tag: string) => MockElement;
    getElementById: (id: string) => MockElement | null;
    querySelector: (sel: string) => MockElement | null;
    addEventListener: (type: string, fn: Listener) => void;
    removeEventListener: (type: string, fn: Listener) => void;
    dispatchEvent: (ev: { type: string }) => void;
  };
  window: Record<string, unknown>;
  videos: MockVideoElement[];
  storage: Map<string, string>;
  flushAsync: (ticks?: number) => Promise<void>;
  cleanup: () => void;
}

export function installMockDom(opts?: {
  nativeHost?: boolean;
  search?: string;
  onVideoCreated?: (video: MockVideoElement) => void;
}): MockDomEnv {
  const g = globalThis as unknown as Record<string, unknown>;
  // Preserve lazy globals (notably Node's localStorage getter) without opening them.
  const saved = ['window', 'document', 'localStorage', 'CSS', 'requestAnimationFrame', 'HTMLElement', 'HTMLVideoElement']
    .map((name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const);

  const docRoot = new MockElement('html');
  const body = new MockElement('body');
  const app = new MockElement('div');
  app.id = 'app';
  body.appendChild(app);
  docRoot.appendChild(body);

  const videos: MockVideoElement[] = [];
  const docListeners = new Map<string, Listener[]>();
  const winListeners = new Map<string, Listener[]>();
  const storage = new Map<string, string>();
  const nativeMessages: unknown[] = [];

  const mockDocument = {
    title: '',
    documentElement: docRoot,
    body,
    createElement(tag: string) {
      if (tag.toLowerCase() === 'video') {
        const v = new MockVideoElement();
        videos.push(v);
        opts?.onVideoCreated?.(v);
        return v;
      }
      if (tag.toLowerCase() === 'canvas') {
        const c = new MockElement('canvas') as MockElement & {
          width: number;
          height: number;
          getContext: (kind: string) => unknown;
          toDataURL: (mime: string) => string;
        };
        c.width = 0;
        c.height = 0;
        c.getContext = (kind: string) =>
          kind === '2d' ? { drawImage: () => {} } : null;
        c.toDataURL = () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        return c;
      }
      return new MockElement(tag);
    },
    getElementById(id: string) {
      return body.querySelector<MockElement>(`#${id}`);
    },
    querySelector(sel: string) {
      return body.querySelector<MockElement>(sel);
    },
    addEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: Listener) {
      const list = docListeners.get(type);
      if (!list) return;
      docListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent(ev: { type: string }) {
      for (const fn of [...(docListeners.get(ev.type) ?? [])]) fn(ev);
    },
  };

  const mockWindow: Record<string, unknown> = {
    location: { search: opts?.search ?? '', href: `http://127.0.0.1/${opts?.search ?? ''}` },
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' },
    document: mockDocument,
    innerWidth: 1280,
    innerHeight: 800,
    nativeMessages,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    getSelection: () => ({ toString: () => '' }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(type, list.filter((f) => f !== fn));
    },
    dispatchEvent: (ev: { type: string }) => {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
    },
  };
  if (opts?.nativeHost !== false) {
    mockWindow.webkit = {
      messageHandlers: {
        native: { postMessage: (msg: unknown) => nativeMessages.push(msg) },
      },
    };
  }

  const mockStorage: Storage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    },
  };

  g.window = mockWindow;
  g.document = mockDocument;
  Object.defineProperty(g, 'localStorage', { value: mockStorage, writable: true, configurable: true });
  g.CSS = { escape: (s: string) => s.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, '\\$1') };
  g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  g.HTMLElement = MockElement;
  g.HTMLVideoElement = MockVideoElement;

  const flushAsync = async (ticks = 10) => {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  };

  const cleanup = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(g, name, descriptor);
      else delete g[name];
    }
  };

  return { document: mockDocument, window: mockWindow, videos, storage, flushAsync, cleanup };
}
