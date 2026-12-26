// AudioManager.js — 统一音频入口：WAV/MP3 文件、程序化 MIDI 序列与占位音效。
export class AudioManager {
  constructor(settings = {}) {
    this.settings = { master: 0.7, sfx: 0.8, music: 0.5, ...settings };
    this.ctx = null;
    this.manifest = null;
    this.musicEl = null;
    this.musicName = null;
    this._missing = new Set();
    this._seqTimer = null;
    this._pendingSequence = null;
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
    if (this.ctx?.state === 'suspended') {
      this.ctx.resume().then(() => this._flushPendingSequence()).catch(() => {});
    }
    return this.ctx;
  }

  /** 在“开始”按钮等明确用户手势中调用：唤醒音频上下文，并重试此前被自动播放策略拦截的音乐。 */
  unlockFromGesture() {
    const ctx = this.unlock();
    try {
      if (ctx?.state === 'suspended') ctx.resume().then(() => this._flushPendingSequence()).catch(() => {});
    } catch {}
    const cur = this.musicName;
    if (cur && !this.musicEl && !this._seqTimer && !this._pendingSequence) {
      this.musicName = null;
      this.playMusic(cur).catch(() => {});
    }
    return ctx;
  }

  _flushPendingSequence() {
    if (this.ctx?.state !== 'running' || !this._pendingSequence) return;
    const pending = this._pendingSequence;
    this._pendingSequence = null;
    this.playSequence(pending.notes, pending.options);
  }

  setVolumes(next = {}) {
    Object.assign(this.settings, next);
    if (this.musicEl) this.musicEl.volume = this._volume('music');
    return this.settings;
  }

  _volume(kind) {
    return Math.max(0, Math.min(1, (this.settings.master ?? 0.7) * (this.settings[kind] ?? 0.7)));
  }

  _path(file) {
    if (!file) return null;
    return /^(data:|https?:|blob:)/.test(file) ? file : 'data/audio/' + file.replace(/^\.?\//, '');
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
      return null;
    }
  }

  async playSfx(name) {
    const path = this._path(this.manifest?.sfx?.[name]);
    if (!path) { this.playSynthSfx(name); return null; }
    this.unlock();
    if (this._missing.has(path)) { this.playSynthSfx(name); return null; }
    const audio = await this._file(path, { kind: 'sfx' });
    if (!audio) this.playSynthSfx(name);
    return audio;
  }

  async playMusic(name) {
    if (!name || this.musicName === name) return this.musicEl;
    this.stopMusic();
    const path = this._path(this.manifest?.music?.[name]);
    this.musicName = name;
    this.unlock();
    if (path && !this._missing.has(path)) {
      this.musicEl = await this._file(path, { loop: true, kind: 'music' });
      if (this.musicEl) return this.musicEl;
    }
    await this.playMidiFile(name, { loop: true });
    return this.musicEl;
  }

  stopMusic() {
    this._pendingSequence = null;
    if (this._seqTimer) {
      clearTimeout(this._seqTimer);
      this._seqTimer = null;
    }
    if (this.musicEl) {
      try { this.musicEl.pause(); } catch {}
      this.musicEl = null;
    }
    this.musicName = null;
  }

  playSynthSfx(name) {
    const ctx = this.unlock();
    if (!ctx) return;
    const now = ctx.currentTime + 0.01;
    const master = ctx.createGain();
    master.gain.value = this._volume('sfx');
    master.connect(ctx.destination);
    const tone = (freq, start, dur, { type = 'sine', gain = 0.16, slideTo = null } = {}) => {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), start + dur);
      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), start + 0.008);
      amp.gain.exponentialRampToValueAtTime(0.0001, start + dur);
      osc.connect(amp).connect(master);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    };
    const noise = (start, dur, gain = 0.35, cutoff = 1200) => {
      const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = cutoff;
      const amp = ctx.createGain();
      amp.gain.value = gain;
      src.connect(filter).connect(amp).connect(master);
      src.start(start);
      src.stop(start + dur);
    };
    if (name === 'ui-click') tone(880, now, 0.045, { type: 'triangle', gain: 0.1, slideTo: 620 });
    else if (name === 'ui-confirm') {
      tone(660, now, 0.08, { type: 'triangle', gain: 0.12 });
      tone(990, now + 0.09, 0.12, { type: 'triangle', gain: 0.12 });
    } else if (name === 'weapon-fire') {
      noise(now, 0.09, 0.5, 2200);
      tone(170, now, 0.09, { type: 'sawtooth', gain: 0.22, slideTo: 70 });
    } else if (name === 'explosion') {
      noise(now, 0.5, 0.65, 420);
      tone(58, now, 0.42, { type: 'sine', gain: 0.32, slideTo: 28 });
    } else if (name === 'medical') {
      tone(440, now, 0.22, { type: 'sine', gain: 0.12, slideTo: 880 });
    } else if (name === 'warning') {
      tone(640, now, 0.12, { type: 'square', gain: 0.08 });
      tone(640, now + 0.17, 0.12, { type: 'square', gain: 0.08 });
    }
  }

  /**
   * 播放 MIDI 风格的音符序列。
   * notes: [{ t: 拍, freq: Hz, dur: 拍, gain?: 0~1, type?: oscillator }]
   */
  playSequence(notes = [], { bpm = 100, type = 'triangle', gain = 0.12 } = {}) {
    const ctx = this.unlock();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      this._pendingSequence = { notes, options: { bpm, type, gain } };
      return;
    }
    const beat = 60 / Math.max(20, bpm);
    const base = ctx.currentTime + 0.03;
    for (const n of notes) {
      const t = base + (n.t || 0) * beat;
      const dur = Math.max(0.03, (n.dur || 0.5) * beat);
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = n.type || type;
      osc.frequency.setValueAtTime(n.freq || 440, t);
      const peak = (n.gain ?? gain) * this._volume('music');
      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.015);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(amp).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    }
  }

  async playMidiFile(name, { loop = false } = {}) {
    const path = this._path(this.manifest?.midi?.[name]);
    if (!path) return;
    try {
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) return;
      const data = await res.json();
      const notes = data.notes || [];
      const beat = 60 / Math.max(20, data.bpm || 100);
      const end = notes.reduce((m, n) => Math.max(m, (n.t || 0) + (n.dur || 0.5)), 0);
      const play = () => {
        if (loop && this.musicName !== name) return;
        this.playSequence(notes, data);
      };
      play();
      if (loop) this._seqTimer = setTimeout(play, Math.max(1000, end * beat * 1000 + 250));
    } catch {
      if (!this._missing.has(path)) {
        this._missing.add(path);
        console.info(`[audio] MIDI 序列占位尚未提供：${path}`);
      }
    }
  }
}

// ---------------------------------------------------------------- 事件 → 音效路由（E1）
// 纯逻辑，可独立测试：把战斗/爆炸/医疗/警告事件映射到现有音效，
// 按音效节流并按监听位置过滤远处声音。缺少 AudioContext 时不抛错，由 AudioManager 静默降级。
export const SFX_EVENT_MAP = {
  weaponFire: 'weapon-fire',
  explosion: 'explosion',
  medical: 'medical',
  uiClick: 'ui-click',
  uiConfirm: 'ui-confirm'
};

export const SFX_THROTTLE_MS = {
  'weapon-fire': 70,
  explosion: 120,
  medical: 250,
  warning: 450,
  'ui-click': 0,
  'ui-confirm': 0
};

export const SFX_MAX_DISTANCE = {
  'weapon-fire': 260,
  explosion: 700,
  medical: 180
};

export class SfxRouter {
  constructor({ play = null, listener = null, clock = null, maxDistance = null } = {}) {
    this.play = typeof play === 'function' ? play : () => {};
    this.listener = typeof listener === 'function' ? listener : null;
    this.clock = typeof clock === 'function' ? clock : () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    this.maxDistance = maxDistance || SFX_MAX_DISTANCE;
    this._last = new Map();
    this._bus = null;
    this._handlers = null;
    this.dropped = 0;
    this.played = 0;
  }

  /** 将事件映射为音效名；notify 只有 warn/bad 会触发警告音。 */
  mapEvent(type, payload = {}) {
    if (type === 'notify') {
      const kind = payload.kind || payload.level;
      return kind === 'warn' || kind === 'bad' ? 'warning' : null;
    }
    return SFX_EVENT_MAP[type] || null;
  }

  _payloadPos(payload) {
    if (!payload) return null;
    const x = Number(payload.x ?? payload.position?.x);
    const z = Number(payload.z ?? payload.position?.z);
    if (Number.isFinite(x) && Number.isFinite(z)) return { x, z };
    const tr = payload.entity?.get?.('transform') || payload.transform;
    if (tr && Number.isFinite(tr.x) && Number.isFinite(tr.z)) return { x: tr.x, z: tr.z };
    return null;
  }

  _tooFar(sfx, payload) {
    const max = this.maxDistance?.[sfx];
    if (!Number.isFinite(max) || !this.listener) return false;
    const pos = this._payloadPos(payload);
    if (!pos) return false;
    const l = this.listener();
    if (!l || !Number.isFinite(l.x) || !Number.isFinite(l.z)) return false;
    return Math.hypot(pos.x - l.x, pos.z - l.z) > max;
  }

  /**
   * 路由单条事件：返回实际播放的音效名，被过滤/节流/映射忽略则返回 null。
   * 可在测试中直接传入 now 控制节流时间，不访问 DOM。
   */
  route(type, payload = {}, now = this.clock()) {
    const sfx = this.mapEvent(type, payload);
    if (!sfx) return null;
    if (this._tooFar(sfx, payload)) return null;
    const interval = SFX_THROTTLE_MS[sfx] ?? 0;
    const last = this._last.get(sfx);
    if (last !== undefined && now - last < interval) {
      this.dropped++;
      return null;
    }
    this._last.set(sfx, now);
    this.played++;
    try { this.play(sfx, payload); } catch { /* 音频不可用时静默降级 */ }
    return sfx;
  }

  attach(bus) {
    this.detach();
    if (!bus || typeof bus.on !== 'function') return this;
    this._bus = bus;
    const make = (type) => (payload) => this.route(type, payload);
    this._handlers = {
      weaponFire: make('weaponFire'),
      explosion: make('explosion'),
      medical: make('medical'),
      notify: make('notify')
    };
    for (const [evt, fn] of Object.entries(this._handlers)) bus.on(evt, fn);
    return this;
  }

  detach() {
    if (this._bus && this._handlers && typeof this._bus.off === 'function') {
      for (const [evt, fn] of Object.entries(this._handlers)) this._bus.off(evt, fn);
    }
    this._bus = null;
    this._handlers = null;
  }
}
