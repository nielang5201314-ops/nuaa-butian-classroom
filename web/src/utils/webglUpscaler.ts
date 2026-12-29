import type { EnhanceLevel, VideoFitMode } from '../types/api.ts';

export interface CropRect {
  x: number; // 0..1
  y: number; // 0..1
  w: number; // 0..1
  h: number; // 0..1
}

const VERT_SRC = `#version 300 es
in vec2 a_pos;
in vec2 a_uv;
out vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Mode 0: off | Mode 1: AMD FidelityFX CAS (great for PPT text) | Mode 2: Luminance-only cored unsharp mask (chalkboard formulas without noise amplification)
const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform int u_mode;        // 0 = off, 1 = text CAS, 2 = blackboard luma-coring
uniform float u_sharpness;
uniform float u_contrast;
uniform vec4 u_crop;       // (x, y, w, h)

float luma(vec3 rgb) {
  return dot(rgb, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec2 uv = vec2(
    u_crop.x + v_uv.x * u_crop.z,
    u_crop.y + v_uv.y * u_crop.w
  );

  vec3 c = texture(u_tex, uv).rgb;
  if (u_mode == 0 || u_sharpness <= 0.001) {
    outColor = vec4(c, 1.0);
    return;
  }

  vec2 inv = 1.0 / max(u_texSize, vec2(1.0));
  vec2 uvMin = u_crop.xy;
  vec2 uvMax = u_crop.xy + u_crop.zw;
  vec3 n = texture(u_tex, clamp(uv + vec2(0.0, -inv.y), uvMin, uvMax)).rgb;
  vec3 s = texture(u_tex, clamp(uv + vec2(0.0,  inv.y), uvMin, uvMax)).rgb;
  vec3 w = texture(u_tex, clamp(uv + vec2(-inv.x, 0.0), uvMin, uvMax)).rgb;
  vec3 e = texture(u_tex, clamp(uv + vec2( inv.x, 0.0), uvMin, uvMax)).rgb;

  if (u_mode == 2) {
    // Luminance-only edge enhancement with noise coring gate:
    // Flat noisy chalkboard blocks (absD < 0.015) stay untouched; real chalk strokes sharpen crisply without halos or chroma noise.
    float yC = luma(c);
    float yAvg = 0.25 * (luma(n) + luma(s) + luma(w) + luma(e));
    float d = yC - yAvg;
    float absD = abs(d);
    float gain = smoothstep(0.015, 0.055, absD) * 0.85;
    float delta = clamp(d * gain, -0.14, 0.18);
    float yNew = clamp(yC + delta, 0.0, 1.0);
    // Gentle mid-tone lift for faint chalk writing
    yNew = clamp((yNew - 0.48) * 1.05 + 0.48, 0.0, 1.0);
    vec3 res = yC > 0.001 ? c * (yNew / yC) : vec3(yNew);
    outColor = vec4(clamp(res, 0.0, 1.0), 1.0);
    return;
  }

  // Mode 1: AMD FidelityFX CAS-inspired Contrast-Adaptive Sharpening for PPT text
  vec3 mn = min(min(min(n, s), min(w, e)), c);
  vec3 mx = max(max(max(n, s), max(w, e)), c);
  vec3 amp = clamp(min(mn, 2.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0);
  amp = sqrt(amp);

  float peak = -1.0 / mix(8.0, 4.2, u_sharpness);
  vec3 wt = amp * peak;
  vec3 res = ((n + s + w + e) * wt + c) / max(vec3(0.001), 1.0 + 4.0 * wt);

  res = (res - 0.5) * u_contrast + 0.5;
  outColor = vec4(clamp(res, 0.0, 1.0), 1.0);
}`;

/**
 * Real-time GPU video renderer powered by WebGL2.
 * Provides both AMD FidelityFX CAS-style sharpening AND zero-latency arbitrary region crop
 * (used for splitting single-stream classroom recordings into virtual dual-screen views).
 */
export class WebGLVideoRenderer {
  public readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private tex: WebGLTexture | null = null;
  private video: HTMLVideoElement;
  private level: EnhanceLevel = 'off';
  private fit: VideoFitMode = 'contain';
  private crop: CropRect = { x: 0, y: 0, w: 1, h: 1 };
  private active = false;
  private rafId: number | null = null;
  private vfcHandle: number | null = null;
  private destroyed = false;

  private locTex: WebGLUniformLocation | null = null;
  private locSize: WebGLUniformLocation | null = null;
  private locMode: WebGLUniformLocation | null = null;
  private locSharp: WebGLUniformLocation | null = null;
  private locContrast: WebGLUniformLocation | null = null;
  private locCrop: WebGLUniformLocation | null = null;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'w-full h-full block pointer-events-none';
    this.initGL();
  }

  public isSupported(): boolean {
    return this.gl !== null && this.program !== null;
  }

  public setState(level: EnhanceLevel, fit: VideoFitMode, crop?: CropRect | null): void {
    this.level = level;
    this.fit = fit;
    this.crop = crop ? { ...crop } : { x: 0, y: 0, w: 1, h: 1 };
    this.applyFitStyle();
    const shouldBeActive = this.isSupported() && (this.level !== 'off' || this.hasCrop());
    if (shouldBeActive && !this.active) {
      this.active = true;
      this.scheduleNext();
    } else if (!shouldBeActive && this.active) {
      this.active = false;
      this.cancelScheduled();
    } else if (shouldBeActive) {
      this.renderFrame();
    }
  }

  public hasCrop(): boolean {
    return this.crop.x > 0.005 || this.crop.y > 0.005 || this.crop.w < 0.995 || this.crop.h < 0.995;
  }

  public renderOnce(): void {
    if (this.active && this.isSupported()) {
      this.renderFrame();
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.active = false;
    this.cancelScheduled();
    if (this.gl) {
      if (this.tex) this.gl.deleteTexture(this.tex);
      if (this.program) this.gl.deleteProgram(this.program);
    }
    this.gl = null;
  }

  private applyFitStyle(): void {
    this.canvas.style.objectFit = this.fit;
  }

  private initGL(): void {
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) return;

    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;

    gl.useProgram(prog);

    const quad = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0,
    ]);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    const uvLoc = gl.getAttribLocation(prog, 'a_uv');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.gl = gl;
    this.program = prog;
    this.tex = tex;
    this.locTex = gl.getUniformLocation(prog, 'u_tex');
    this.locSize = gl.getUniformLocation(prog, 'u_texSize');
    this.locMode = gl.getUniformLocation(prog, 'u_mode');
    this.locSharp = gl.getUniformLocation(prog, 'u_sharpness');
    this.locContrast = gl.getUniformLocation(prog, 'u_contrast');
    this.locCrop = gl.getUniformLocation(prog, 'u_crop');
  }

  private scheduleNext(): void {
    if (this.destroyed || !this.active) return;
    const v = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    if (typeof v.requestVideoFrameCallback === 'function') {
      this.vfcHandle = v.requestVideoFrameCallback(() => {
        this.vfcHandle = null;
        this.renderFrame();
        this.scheduleNext();
      });
    } else {
      this.rafId = window.requestAnimationFrame(() => {
        this.rafId = null;
        this.renderFrame();
        this.scheduleNext();
      });
    }
  }

  private cancelScheduled(): void {
    const v = this.video as HTMLVideoElement & {
      cancelVideoFrameCallback?: (id: number) => void;
    };
    if (this.vfcHandle !== null && typeof v.cancelVideoFrameCallback === 'function') {
      v.cancelVideoFrameCallback(this.vfcHandle);
      this.vfcHandle = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private renderFrame(): void {
    const gl = this.gl;
    if (!gl || !this.program || !this.tex) return;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (vw <= 0 || vh <= 0 || this.video.readyState < 2) return;

    const targetW = Math.max(1, Math.round(vw * this.crop.w));
    const targetH = Math.max(1, Math.round(vh * this.crop.h));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    gl.viewport(0, 0, targetW, targetH);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
    } catch {
      return;
    }

    const mode = this.level === 'strong' ? 2 : this.level === 'text' ? 1 : 0;
    const sharpness = this.level === 'strong' ? 0.85 : this.level === 'text' ? 0.65 : 0.0;
    const contrast = this.level === 'text' ? 1.05 : 1.0;

    gl.uniform1i(this.locTex, 0);
    gl.uniform2f(this.locSize, vw, vh);
    gl.uniform1i(this.locMode, mode);
    gl.uniform1f(this.locSharp, sharpness);
    gl.uniform1f(this.locContrast, contrast);
    gl.uniform4f(this.locCrop, this.crop.x, this.crop.y, this.crop.w, this.crop.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
