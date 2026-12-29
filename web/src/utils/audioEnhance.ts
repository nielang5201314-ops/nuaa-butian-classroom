/**
 * Warm, non-harsh Vocal Enhancement DSP Chain via Web Audio API.
 * Designed specifically for university lecture recordings:
 *   - High-pass 100 Hz: removes AC hum & desk thumps
 *   - Peaking +3.5 dB @ 1.8 kHz: lifts teacher vocal clarity
 *   - Peaking -3.0 dB @ 5.5 kHz: cuts piercing sibilance/harshness
 *   - Low-pass 9.5 kHz: removes metallic mic hiss
 *   - Soft compressor + gentle makeup gain: lifts quiet voice smoothly without clipping
 */

export class VocalEnhancer {
  private ctx: AudioContext | null = null;
  private sources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();
  private inputNode: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private enabled = false;

  public attach(video: HTMLVideoElement): void {
    try {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const input = ctx.createGain();
        const dry = ctx.createGain();
        const wet = ctx.createGain();

        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 100;
        hp.Q.value = 0.7;

        const clarity = ctx.createBiquadFilter();
        clarity.type = 'peaking';
        clarity.frequency.value = 1800;
        clarity.Q.value = 1.0;
        clarity.gain.value = 3.5;

        const deHarsh = ctx.createBiquadFilter();
        deHarsh.type = 'peaking';
        deHarsh.frequency.value = 5500;
        deHarsh.Q.value = 1.4;
        deHarsh.gain.value = -3.0;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 9500;
        lp.Q.value = 0.7;

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -24;
        comp.knee.value = 24;
        comp.ratio.value = 4;
        comp.attack.value = 0.008;
        comp.release.value = 0.2;

        const makeup = ctx.createGain();
        makeup.gain.value = 1.18;

        // Dry path
        input.connect(dry);
        dry.connect(ctx.destination);

        // Warm vocal wet path
        input.connect(hp);
        hp.connect(clarity);
        clarity.connect(deHarsh);
        deHarsh.connect(lp);
        lp.connect(comp);
        comp.connect(makeup);
        makeup.connect(wet);
        wet.connect(ctx.destination);

        this.ctx = ctx;
        this.inputNode = input;
        this.dryGain = dry;
        this.wetGain = wet;
        this.applyGains();
      }

      if (!this.sources.has(video) && this.ctx && this.inputNode) {
        const src = this.ctx.createMediaElementSource(video);
        src.connect(this.inputNode);
        this.sources.set(video, src);
      }
    } catch {
      // Gracefully skip if browser/webview disallows attaching multiple times
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => { /* ignore */ });
    }
    this.applyGains();
  }

  public resumeIfNeeded(): void {
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => { /* ignore */ });
    }
  }

  public destroy(): void {
    if (this.ctx) {
      this.ctx.close().catch(() => { /* ignore */ });
      this.ctx = null;
    }
  }

  private applyGains(): void {
    if (!this.dryGain || !this.wetGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.dryGain.gain.setTargetAtTime(this.enabled ? 0 : 1, now, 0.03);
    this.wetGain.gain.setTargetAtTime(this.enabled ? 1 : 0, now, 0.03);
  }
}
