/**
 * Aurelia Chess — Procedural Web Audio Sound Engine
 * Zero external audio files required. Synthesizes rich physical-modeled
 * acoustics for walnut wood, marble stone, and minimal studio click sets.
 */

(function (global) {
  'use strict';

  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.enabled = localStorage.getItem('aurelia_sound') !== 'off';
      this.volume = Number(localStorage.getItem('aurelia_volume') || 0.72);
      this.preset = localStorage.getItem('aurelia_sound_preset') || 'walnut';
      this.noiseBuf = null;
    }

    ensureContext() {
      if (!this.enabled) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
        // Pre-generate 0.5s white noise buffer for transient wood impacts
        const sampleRate = this.ctx.sampleRate;
        const length = Math.floor(sampleRate * 0.5);
        this.noiseBuf = this.ctx.createBuffer(1, length, sampleRate);
        const data = this.noiseBuf.getChannelData(0);
        for (let i = 0; i < length; i++) {
          data[i] = Math.random() * 2 - 1;
        }
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    setEnabled(val) {
      this.enabled = Boolean(val);
      localStorage.setItem('aurelia_sound', this.enabled ? 'on' : 'off');
    }

    setVolume(val) {
      this.volume = Math.max(0, Math.min(1, Number(val)));
      localStorage.setItem('aurelia_volume', String(this.volume));
    }

    setPreset(name) {
      this.preset = ['walnut', 'marble', 'minimal'].includes(name) ? name : 'walnut';
      localStorage.setItem('aurelia_sound_preset', this.preset);
    }

    getProfile() {
      if (this.preset === 'marble') {
        return { baseFreq: 420, resQ: 11, noiseFreq: 2600, bodyDecay: 0.085, clickGain: 0.36 };
      }
      if (this.preset === 'minimal') {
        return { baseFreq: 520, resQ: 4, noiseFreq: 1800, bodyDecay: 0.04, clickGain: 0.16 };
      }
      // Classic Walnut — warm mahogany knock
      return { baseFreq: 225, resQ: 7.5, noiseFreq: 1450, bodyDecay: 0.095, clickGain: 0.34 };
    }

    playWoodHit(timeOffset = 0, intensity = 1, pitchMult = 1) {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime + timeOffset;
      const prof = this.getProfile();
      const jitter = 0.94 + Math.random() * 0.12;
      const gainScale = this.volume * intensity;

      // 1. Hollow body thud (sine pitch drop)
      const osc = ctx.createOscillator();
      const oscGain = ctx.createGain();
      osc.type = 'triangle';
      const f0 = prof.baseFreq * pitchMult * jitter;
      osc.frequency.setValueAtTime(f0 * 1.45, t);
      osc.frequency.exponentialRampToValueAtTime(f0 * 0.62, t + prof.bodyDecay);

      oscGain.gain.setValueAtTime(0.001, t);
      oscGain.gain.linearRampToValueAtTime(0.48 * gainScale, t + 0.004);
      oscGain.gain.exponentialRampToValueAtTime(0.001, t + prof.bodyDecay + 0.02);

      osc.connect(oscGain);
      oscGain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + prof.bodyDecay + 0.05);

      // 2. Crisp surface contact transient (bandpass noise burst)
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(prof.noiseFreq * pitchMult * jitter, t);
      bp.Q.setValueAtTime(prof.resQ * 0.45, t);

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.001, t);
      nGain.gain.linearRampToValueAtTime(prof.clickGain * gainScale, t + 0.002);
      nGain.gain.exponentialRampToValueAtTime(0.001, t + 0.032);

      src.connect(bp);
      bp.connect(nGain);
      nGain.connect(ctx.destination);
      src.start(t);
      src.stop(t + 0.05);
    }

    playMove() {
      this.playWoodHit(0, 0.85, 1.0);
    }

    playCapture() {
      this.playWoodHit(0, 1.0, 0.82);
      this.playWoodHit(0.048, 0.62, 1.28);
      // Subtle resonant crisp snap
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(640, t);
      osc.frequency.exponentialRampToValueAtTime(190, t + 0.065);
      g.gain.setValueAtTime(0.14 * this.volume, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.075);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.09);
    }

    playCastle() {
      this.playWoodHit(0, 0.88, 0.92);
      this.playWoodHit(0.125, 0.94, 1.12);
    }

    playCheck() {
      this.playWoodHit(0, 0.9, 1.05);
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime + 0.02;
      // Warm brass bell alert overtone
      [587.33, 880].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = i === 0 ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, t);
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime((i === 0 ? 0.14 : 0.07) * this.volume, t + 0.008);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.46);
      });
    }

    playPromotion() {
      this.playWoodHit(0, 0.85, 1.12);
      const ctx = this.ensureContext();
      if (!ctx) return;
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((freq, idx) => {
        const t = ctx.currentTime + 0.04 + idx * 0.065;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t);
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(0.13 * this.volume, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.6);
      });
    }

    playCheckmate() {
      this.playWoodHit(0, 1.0, 0.72);
      const ctx = this.ensureContext();
      if (!ctx) return;
      // Stately grand salon chord (D major add9 swell)
      const chord = [146.83, 220.0, 293.66, 369.99, 440.0, 659.25];
      chord.forEach((freq, i) => {
        const t = ctx.currentTime + 0.08 + i * 0.05;
        const osc = ctx.createOscillator();
        const lp = ctx.createBiquadFilter();
        const g = ctx.createGain();
        osc.type = i < 2 ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, t);
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(1400, t);
        lp.frequency.exponentialRampToValueAtTime(420, t + 2.2);

        const peak = (i < 2 ? 0.14 : 0.09) * this.volume;
        g.gain.setValueAtTime(0.001, t);
        g.gain.linearRampToValueAtTime(peak, t + 0.09);
        g.gain.exponentialRampToValueAtTime(0.001, t + 2.4);

        osc.connect(lp);
        lp.connect(g);
        g.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 2.5);
      });
    }

    playDraw() {
      this.playWoodHit(0, 0.7, 0.9);
      this.playWoodHit(0.16, 0.7, 0.9);
    }

    playSelect() {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(480, t);
      osc.frequency.exponentialRampToValueAtTime(280, t + 0.025);
      g.gain.setValueAtTime(0.045 * this.volume, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.04);
    }

    playIllegal() {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(150, t);
      osc.frequency.linearRampToValueAtTime(98, t + 0.12);
      g.gain.setValueAtTime(0.16 * this.volume, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.16);
    }

    playTick() {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(1250, t);
      g.gain.setValueAtTime(0.03 * this.volume, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.015);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.02);
    }

    playForMove(move) {
      if (!move) return;
      if (move.san && move.san.includes('#')) {
        this.playCheckmate();
      } else if (move.promotion) {
        this.playPromotion();
      } else if (move.inCheck || (move.san && move.san.includes('+'))) {
        this.playCheck();
      } else if (move.flags && (move.flags.includes('k') || move.flags.includes('q'))) {
        this.playCastle();
      } else if (move.captured) {
        this.playCapture();
      } else {
        this.playMove();
      }
    }
  }

  global.AureliaSound = new SoundEngine();
})(window);
