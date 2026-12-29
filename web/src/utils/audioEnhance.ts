/**
 * Warm, audible, non-harsh Vocal Enhancement DSP Chain via Web Audio API.
 * Designed specifically for university lecture recordings:
 *   - High-pass 110 Hz: removes AC hum & desk thumps
 *   - Peaking +4.0 dB @ 2.0 kHz: boosts teacher vocal clarity
 *   - Peaking -3.5 dB @ 5.8 kHz: cuts piercing sibilance/harshness
 *   - Low-pass 9.5 kHz: removes metallic mic hiss
 *   - Soft compressor + 2.05× (+6.2 dB) makeup gain: lifts quiet voice audibly
 *   - Brickwall safety limiter: prevents clipping on sudden loud bursts
 *   - Dedicated masterGain node: guarantees instantaneous 0ms mute/unmute!
 */

export class VocalEnhancer {
  private ctx: AudioContext | null = null;
  private sources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();
  private inputNode: GainNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private masterGain: GainNode | null = null;
  private enabled = false;
  private muted = false;
  private paused = false;

  public attach(video: HTMLVideoElement): void {
    try {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const input = ctx.createGain();
        const dry = ctx.createGain();
        const wet = ctx.createGain();
        const master = ctx.createGain();
        master.gain.value = (this.muted || this.paused) ? 0 : 1;

        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 110;
        hp.Q.value = 0.7;

        const clarity = ctx.createBiquadFilter();
        clarity.type = 'peaking';
        clarity.frequency.value = 2000;
        clarity.Q.value = 0.9;
        clarity.gain.value = 4.0;

        const deHarsh = ctx.createBiquadFilter();
        deHarsh.type = 'peaking';
        deHarsh.frequency.value = 5800;
        deHarsh.Q.value = 1.3;
        deHarsh.gain.value = -3.5;

        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = 9500;
        lp.Q.value = 0.7;

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -28;
        comp.knee.value = 20;
        comp.ratio.value = 3.5;
        comp.attack.value = 0.006;
        comp.release.value = 0.18;

        const makeup = ctx.createGain();
        makeup.gain.value = 2.05;

        // Safety brickwall limiter so sudden claps / coughs never clip
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -2;
        limiter.knee.value = 4;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.08;

        // Dry & wet paths converge into masterGain for instant 0ms mute/unmute
        input.connect(dry);
        dry.connect(master);

        input.connect(hp);
        hp.connect(clarity);
        clarity.connect(deHarsh);
        deHarsh.connect(lp);
        lp.connect(comp);
        comp.connect(makeup);
        makeup.connect(limiter);
        limiter.connect(wet);
        wet.connect(master);

        master.connect(ctx.destination);

        this.ctx = ctx;
        this.inputNode = input;
        this.dryGain = dry;
        this.wetGain = wet;
        this.masterGain = master;
        this.applyGains();
      }

      if (!this.sources.has(video) && this.ctx && this.inputNode) {
        const src = this.ctx.createMediaElementSource(video);
        src.connect(this.inputNode);
        this.sources.set(video, src);
      }
      this.resumeIfNeeded();
    } catch {
      // Gracefully skip if browser/webview disallows attaching multiple times
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.resumeIfNeeded();
    this.applyGains();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.updateMasterGain();
  }

  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused) {
      this.resumeIfNeeded();
    }
    this.updateMasterGain();
  }

  private updateMasterGain(): void {
    if (!this.masterGain || !this.ctx) return;
    const silent = this.muted || this.paused;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    if (silent) {
      if (this.ctx.state === 'running') {
        this.masterGain.gain.setValueAtTime(0, now);
      } else {
        this.masterGain.gain.value = 0;
      }
    } else {
      if (this.ctx.state === 'running') {
        this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
        this.masterGain.gain.linearRampToValueAtTime(1, now + 0.005);
      } else {
        this.masterGain.gain.value = 1;
      }
    }
  }

  public resumeIfNeeded(): void {
    if (this.ctx && this.ctx.state !== 'running') {
      this.ctx.resume().catch(() => { /* ignore */ });
    }
  }

  public destroy(): void {
    if (this.ctx) {
      this.ctx.close().catch(() => { /* ignore */ });
      this.ctx = null;
      this.masterGain = null;
    }
  }

  private applyGains(): void {
    if (!this.dryGain || !this.wetGain || !this.ctx) return;
    const dryTarget = this.enabled ? 0 : 1;
    const wetTarget = this.enabled ? 1 : 0;
    if (this.ctx.state === 'running') {
      const now = this.ctx.currentTime;
      this.dryGain.gain.setTargetAtTime(dryTarget, now, 0.025);
      this.wetGain.gain.setTargetAtTime(wetTarget, now, 0.025);
    } else {
      this.dryGain.gain.value = dryTarget;
      this.wetGain.gain.value = wetTarget;
    }
  }
}
