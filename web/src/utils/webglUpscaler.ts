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

// Pass 1: 16-tap Catmull-Rom Bicubic upsampling directly into Retina output resolution.
// Eliminates bilinear muddiness when scaling 720p/1080p classroom streams or cropped regions onto Mac Retina displays.
const FRAG_UPSCALE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_texSize;
uniform vec4 u_crop; // (x, y, w, h)

float cubicWeight(float x) {
  float ax = abs(x);
  if (ax <= 1.0) {
    return (1.5 * ax - 2.5) * ax * ax + 1.0;
  } else if (ax < 2.0) {
    return ((-0.5 * ax + 2.5) * ax - 4.0) * ax + 2.0;
  }
  return 0.0;
}

void main() {
  vec2 uv = vec2(
    u_crop.x + v_uv.x * u_crop.z,
    u_crop.y + v_uv.y * u_crop.w
  );
  vec2 uvMin = u_crop.xy;
  vec2 uvMax = u_crop.xy + u_crop.zw;

  vec2 texPos = uv * u_texSize - 0.5;
  vec2 base = floor(texPos);
  vec2 frac = texPos - base;
  vec2 inv = 1.0 / max(u_texSize, vec2(1.0));

  vec3 sum = vec3(0.0);
  float wSum = 0.0;

  for (int j = -1; j <= 2; j++) {
    float wy = cubicWeight(float(j) - frac.y);
    for (int i = -1; i <= 2; i++) {
      float wx = cubicWeight(float(i) - frac.x);
      float w = wx * wy;
      vec2 sampleUv = clamp((base + vec2(float(i), float(j)) + 0.5) * inv, uvMin, uvMax);
      sum += texture(u_tex, sampleUv).rgb * w;
      wSum += w;
    }
  }
  vec3 res = wSum > 0.0 ? sum / wSum : texture(u_tex, clamp(uv, uvMin, uvMax)).rgb;
  outColor = vec4(clamp(res, 0.0, 1.0), 1.0);
}`;

// Pass 2: AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) + Blackboard Dehaze at FULL Retina resolution.
const FRAG_RCAS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_outSize;
uniform int u_mode;        // 0 = passthrough, 1 = text super-res RCAS, 2 = blackboard dehaze + cored luma RCAS
uniform float u_sharpness; // 0..1

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  // Pass 1 FBO stores image upright, so flip V only? No, FBO uses same quad UVs as video;
  // Pass 2 reads FBO directly with standard flipped-Y correction on output quad.
  vec2 uv = v_uv;
  vec3 e = texture(u_tex, uv).rgb;
  if (u_mode == 0 || u_sharpness <= 0.001) {
    outColor = vec4(e, 1.0);
    return;
  }

  vec2 inv = 1.0 / max(u_outSize, vec2(1.0));
  vec3 b = texture(u_tex, clamp(uv + vec2(0.0, -inv.y), 0.0, 1.0)).rgb;
  vec3 d = texture(u_tex, clamp(uv + vec2(-inv.x, 0.0), 0.0, 1.0)).rgb;
  vec3 f = texture(u_tex, clamp(uv + vec2( inv.x, 0.0), 0.0, 1.0)).rgb;
  vec3 h = texture(u_tex, clamp(uv + vec2(0.0,  inv.y), 0.0, 1.0)).rgb;

  if (u_mode == 2) {
    // Blackboard dehaze: gentle shadow/highlight contrast stretch + noise-cored luminance RCAS
    float yE = luma(e);
    float yAvg = 0.25 * (luma(b) + luma(d) + luma(f) + luma(h));
    float detail = yE - yAvg;
    float absD = abs(detail);
    // Ignore tiny compression noise (<0.012), cleanly sharpen real chalk strokes
    float gate = smoothstep(0.012, 0.045, absD);
    float yNew = clamp(yE + clamp(detail * gate * 1.15, -0.14, 0.20), 0.0, 1.0);
    // Subtle dehaze curve that lifts washed-out chalk on green/dark boards without crushing blacks
    yNew = clamp(pow(max(yNew, 0.0001), 0.94), 0.0, 1.0);
    yNew = clamp((yNew - 0.44) * 1.08 + 0.44, 0.0, 1.0);
    vec3 res = yE > 0.001 ? e * (yNew / yE) : vec3(yNew);
    outColor = vec4(clamp(res, 0.0, 1.0), 1.0);
    return;
  }

  // Mode 1: AMD FidelityFX RCAS with strict anti-ringing clamp
  float yB = luma(b);
  float yD = luma(d);
  float yE = luma(e);
  float yF = luma(f);
  float yH = luma(h);

  float mn = min(min(min(yB, yD), min(yF, yH)), yE);
  float mx = max(max(max(yB, yD), max(yF, yH)), yE);

  float hitMin = mn / max(4.0 * mx, 0.0001);
  float hitMax = (1.0 - mx) / max(4.0 * mn - 4.0, -0.0001);
  float lobe = max(-hitMin, hitMax);
  float strength = mix(0.0, -0.19, u_sharpness); // RCAS safe negative lobe
  float w = clamp(lobe, strength, 0.0);

  vec3 res = ((b + d + f + h) * w + e) / (4.0 * w + 1.0);
  // Subtle crispness lift for projector PPT slides
  res = (res - 0.5) * 1.04 + 0.5;
  outColor = vec4(clamp(res, 0.0, 1.0), 1.0);
}`;

/**
 * 2-Pass Real-Time Retina GPU Video Upscaler powered by WebGL2:
 *   Pass 1: 16-tap Catmull-Rom Bicubic spatial upscaling directly to Mac Retina display pixels
 *   Pass 2: AMD FidelityFX RCAS (for crisp PPT/text) OR Dehaze + Noise-Cored Luma Sharpening (for chalkboards)
 * Gracefully falls back to single-pass rendering if FBO creation fails.
 */
export class WebGLVideoRenderer {
  public readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private upscaleProg: WebGLProgram | null = null;
  private rcasProg: WebGLProgram | null = null;
  private videoTex: WebGLTexture | null = null;
  private fbo: WebGLFramebuffer | null = null;
  private fboTex: WebGLTexture | null = null;
  private fboW = 0;
  private fboH = 0;
  private quadBuf: WebGLBuffer | null = null;
  private flipQuadBuf: WebGLBuffer | null = null;

  private video: HTMLVideoElement;
  private level: EnhanceLevel = 'off';
  private fit: VideoFitMode = 'contain';
  private crop: CropRect = { x: 0, y: 0, w: 1, h: 1 };
  private active = false;
  private rafId: number | null = null;
  private vfcHandle: number | null = null;
  private destroyed = false;

  private upLocTex: WebGLUniformLocation | null = null;
  private upLocSize: WebGLUniformLocation | null = null;
  private upLocCrop: WebGLUniformLocation | null = null;

  private rcLocTex: WebGLUniformLocation | null = null;
  private rcLocSize: WebGLUniformLocation | null = null;
  private rcLocMode: WebGLUniformLocation | null = null;
  private rcLocSharp: WebGLUniformLocation | null = null;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'w-full h-full block pointer-events-none';
    this.initGL();
  }

  public isSupported(): boolean {
    return this.gl !== null && this.upscaleProg !== null && this.rcasProg !== null;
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
      if (this.videoTex) this.gl.deleteTexture(this.videoTex);
      if (this.fboTex) this.gl.deleteTexture(this.fboTex);
      if (this.fbo) this.gl.deleteFramebuffer(this.fbo);
      if (this.quadBuf) this.gl.deleteBuffer(this.quadBuf);
      if (this.flipQuadBuf) this.gl.deleteBuffer(this.flipQuadBuf);
      if (this.upscaleProg) this.gl.deleteProgram(this.upscaleProg);
      if (this.rcasProg) this.gl.deleteProgram(this.rcasProg);
    }
    this.gl = null;
  }

  private applyFitStyle(): void {
    this.canvas.style.objectFit = this.fit;
  }

  private compileProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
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
    const vs = compile(gl.VERTEX_SHADER, vertSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    if (!prog) return null;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return prog;
  }

  private initGL(): void {
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) return;

    const up = this.compileProgram(gl, VERT_SRC, FRAG_UPSCALE);
    const rc = this.compileProgram(gl, VERT_SRC, FRAG_RCAS);
    if (!up || !rc) return;

    // Video texture upload quad (top-left origin UV)
    const quad = new Float32Array([
      -1, -1, 0, 1,
       1, -1, 1, 1,
      -1,  1, 0, 0,
       1,  1, 1, 0,
    ]);
    const quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

    // FBO texture sample quad (bottom-left origin UV)
    const flipQuad = new Float32Array([
      -1, -1, 0, 0,
       1, -1, 1, 0,
      -1,  1, 0, 1,
       1,  1, 1, 1,
    ]);
    const flipQuadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, flipQuadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, flipQuad, gl.STATIC_DRAW);

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.gl = gl;
    this.upscaleProg = up;
    this.rcasProg = rc;
    this.videoTex = tex;
    this.quadBuf = quadBuf;
    this.flipQuadBuf = flipQuadBuf;
    this.fbo = gl.createFramebuffer();

    this.upLocTex = gl.getUniformLocation(up, 'u_tex');
    this.upLocSize = gl.getUniformLocation(up, 'u_texSize');
    this.upLocCrop = gl.getUniformLocation(up, 'u_crop');

    this.rcLocTex = gl.getUniformLocation(rc, 'u_tex');
    this.rcLocSize = gl.getUniformLocation(rc, 'u_outSize');
    this.rcLocMode = gl.getUniformLocation(rc, 'u_mode');
    this.rcLocSharp = gl.getUniformLocation(rc, 'u_sharpness');
  }

  private ensureFBO(w: number, h: number): boolean {
    const gl = this.gl;
    if (!gl || !this.fbo) return false;
    if (this.fboTex && this.fboW === w && this.fboH === h) return true;

    if (this.fboTex) gl.deleteTexture(this.fboTex);
    const tex = gl.createTexture();
    if (!tex) return false;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (!ok) {
      gl.deleteTexture(tex);
      this.fboTex = null;
      this.fboW = 0;
      this.fboH = 0;
      return false;
    }

    this.fboTex = tex;
    this.fboW = w;
    this.fboH = h;
    return true;
  }

  private bindQuad(prog: WebGLProgram, buf: WebGLBuffer | null): void {
    const gl = this.gl;
    if (!gl || !buf) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    const uvLoc = gl.getAttribLocation(prog, 'a_uv');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);
  }

  private computeRetinaSize(vw: number, vh: number): { w: number; h: number } {
    const cropW = Math.max(1, vw * this.crop.w);
    const cropH = Math.max(1, vh * this.crop.h);
    const aspect = cropW / cropH;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(cropW, this.canvas.clientWidth * dpr);
    const ch = Math.max(cropH, this.canvas.clientHeight * dpr);

    // Match aspect ratio inside display bounds (capped at 2560×1440 for crisp 60fps performance)
    let outW = Math.round(cw);
    let outH = Math.round(outW / aspect);
    if (outH > ch) {
      outH = Math.round(ch);
      outW = Math.round(outH * aspect);
    }
    if (outW > 2560) {
      outW = 2560;
      outH = Math.round(outW / aspect);
    }
    if (outH > 1440) {
      outH = 1440;
      outW = Math.round(outH * aspect);
    }
    return { w: Math.max(2, outW), h: Math.max(2, outH) };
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
    if (!gl || !this.upscaleProg || !this.rcasProg || !this.videoTex) return;
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (vw <= 0 || vh <= 0 || this.video.readyState < 2) return;

    const { w: outW, h: outH } = this.computeRetinaSize(vw, vh);
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.video);
    } catch {
      return;
    }

    const mode = this.level === 'strong' ? 2 : this.level === 'text' ? 1 : 0;
    const useTwoPass = mode !== 0 && this.ensureFBO(outW, outH);

    if (useTwoPass && this.fbo && this.fboTex) {
      // Pass 1: Catmull-Rom Bicubic upscale into FBO at Retina resolution
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.viewport(0, 0, outW, outH);
      gl.useProgram(this.upscaleProg);
      this.bindQuad(this.upscaleProg, this.quadBuf);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.upLocTex, 0);
      gl.uniform2f(this.upLocSize, vw, vh);
      gl.uniform4f(this.upLocCrop, this.crop.x, this.crop.y, this.crop.w, this.crop.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // Pass 2: AMD RCAS / Blackboard Dehaze directly on screen canvas
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, outW, outH);
      gl.useProgram(this.rcasProg);
      this.bindQuad(this.rcasProg, this.flipQuadBuf);
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
      gl.uniform1i(this.rcLocTex, 0);
      gl.uniform2f(this.rcLocSize, outW, outH);
      gl.uniform1i(this.rcLocMode, mode);
      gl.uniform1f(this.rcLocSharp, mode === 1 ? 0.72 : 0.85);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      // Single-pass Bicubic crop/upscale (when sharpening is off or FBO unavailable)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, outW, outH);
      gl.useProgram(this.upscaleProg);
      this.bindQuad(this.upscaleProg, this.quadBuf);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(this.upLocTex, 0);
      gl.uniform2f(this.upLocSize, vw, vh);
      gl.uniform4f(this.upLocCrop, this.crop.x, this.crop.y, this.crop.w, this.crop.h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }
}
