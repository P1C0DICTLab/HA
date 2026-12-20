// AudioManager.js — 统一音频入口：WAV/MP3 文件、程序化 MIDI 序列与占位音效。
export class AudioManager {
  constructor(settings = {}) {
    this.settings = { master: 0.7, sfx: 0.8, music: 0.5, ...settings };
    this.ctx = null;
    this.manifest = null;
    this.musicEl = null;
    this.musicName = null;
    this._missing = new Set();
  }

  async boot() {
    try {
      const res = await fetch('data/audio/manifest.json', { cache: 'no-cache' });
      if (res.ok) this.manifest = await res.json();
    } catch { this.manifest = null; }
    return this;
  }

  unlock() {
    if (!this.ctx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx?.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  setVolumes(next = {}) {
    Object.assign(this.settings, next);
    if (this.musicEl) this.musicEl.volume = this._volume('music');
    return this.settings;
  }

  _volume(kind) {
    return Math.max(0, Math.min(1, (this.settings.master ?? 0.7) * (this.settings[kind] ?? 0.7)));
  }

  async _file(path, { loop = false, kind = 'sfx' } = {}) {
    if (!path) return null;
    try {
      const head = await fetch(path, { method: 'HEAD', cache: 'no-cache' });
      if (!head.ok || Number(head.headers.get('content-length') || 0) === 0) {
        if (!this._missing.has(path)) {
          this._missing.add(path);
          console.info(`[audio] 占位文件尚未提供：${path}`);
        }
        return null;
      }
    } catch { return null; }
    const audio = new Audio(path);
    audio.loop = loop;
    audio.volume = this._volume(kind);
    try {
      await audio.play();
      return audio;
    } catch {
      if (!this._missing.has(path)) {
        this._missing.add(path);
        console.info(`[audio] 占位文件尚未提供：${path}`);
      }
      return null;
    }
  }

  async playSfx(name) {
    const path = this.manifest?.sfx?.[name];
    if (!path) return null;
    this.unlock();
    return this._file(path, { kind: 'sfx' });
  }

  async playMusic(name) {
    if (!name || this.musicName === name) return this.musicEl;
    this.stopMusic();
    const path = this.manifest?.music?.[name];
    this.musicName = name;
    if (!path) return null;
    this.unlock();
    this.musicEl = await this._file(path, { loop: true, kind: 'music' });
    return this.musicEl;
  }

  stopMusic() {
    if (this.musicEl) {
      try { this.musicEl.pause(); } catch {}
      this.musicEl = null;
    }
    this.musicName = null;
  }

  /**
   * 播放 MIDI 风格的音符序列。
   * notes: [{ t: 拍, freq: Hz, dur: 拍, gain?: 0~1, type?: oscillator }]
   */
  playSequence(notes = [], { bpm = 100, type = 'triangle', gain = 0.12 } = {}) {
    const ctx = this.unlock();
    if (!ctx) return;
    const beat = 60 / Math.max(20, bpm);
    const base = ctx.currentTime + 0.03;
    for (const n of notes) {
      const t = base + (n.t || 0) * beat;
      const dur = Math.max(0.03, (n.dur || 0.5) * beat);
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = n.type || type;
      osc.frequency.setValueAtTime(n.freq || 440, t);
      const peak = (n.gain ?? gain) * this._volume('sfx');
      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.015);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(amp).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    }
  }

  async playMidiFile(name) {
    const path = this.manifest?.midi?.[name];
    if (!path) return;
    try {
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) return;
      const data = await res.json();
      this.playSequence(data.notes || [], data);
    } catch {
      if (!this._missing.has(path)) {
        this._missing.add(path);
        console.info(`[audio] MIDI 序列占位尚未提供：${path}`);
      }
    }
  }
}
