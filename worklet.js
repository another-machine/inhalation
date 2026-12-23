// JavaScript host for in-halation-core.wasm. Plain script (no imports/exports) so
// it can be inlined into an AudioWorklet and also loaded in Node for tests.
// Defines globalThis.InHalationWasm.
(function () {
  const VOICE_FLOATS = 68; // frequency, amplitude, pan, roughness/progress, waveform[64]; then an int, the instrument
  // ih_traits (in_halation_c.h): these doubles, then these ints, then 4 bytes of padding. The size and
  // offsets are checked in in_halation_c.cpp.
  const TRAIT_DOUBLES = ['volume', 'light', 'chordLength', 'padDrift', 'padOverlap', 'padWidth',
    'motifDensity', 'motifNoteLength', 'motifArticulation', 'motifReverb', 'noiseTone', 'noisePan', 'noiseWidth',
    'motifLevel', 'padLevel', 'noiseLevel', 'motifFxAmount', 'padFxAmount', 'noiseFxAmount'];
  const TRAIT_INTS = ['padOctaveLow', 'padOctaveHigh', 'padTransition', 'motifOctaveLow', 'motifOctaveHigh',
    'noiseSweep', 'motifFx', 'padFx', 'noiseFx'];
  const TRAITS_SIZE = 192;

  function utf8Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i++];
      if (b < 0x80) out += String.fromCharCode(b);
      else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
      else if (b < 0xf0) out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
      else { i += 3; out += '\uFFFD'; }   // U+FFFD for bytes that aren't valid UTF-8
    }
    return out;
  }

  class InHalationWasm {
    constructor(module, sampleRate) {
      const self = this;
      const wasi = {
        fd_close: () => 0,
        fd_seek: () => 0,
        fd_write: (fd, iovs, count, written) => {
          new DataView(self.memory.buffer).setUint32(written, 0, true);
          return 0;
        },
      };
      this.instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: wasi });
      this.x = this.instance.exports;
      this.memory = this.x.memory;
      if (this.x._initialize) this.x._initialize();
      this.engine = this.x.ih_engine_create(sampleRate);
      this.visual = this.x.ih_visual_state_create();
      this.leftPtr = this.x.ih_alloc(128 * 4);
      this.rightPtr = this.x.ih_alloc(128 * 4);
    }

    string(ptr) {
      const bytes = new Uint8Array(this.memory.buffer);
      let end = ptr;
      while (bytes[end]) end++;
      return utf8Decode(bytes.subarray(ptr, end));
    }

    withString(text, fn) {
      const bytes = [];
      for (const ch of text) {
        let c = ch.codePointAt(0);
        if (c < 0x80) bytes.push(c);
        else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
      const ptr = this.x.ih_alloc(bytes.length + 1);
      const view = new Uint8Array(this.memory.buffer, ptr, bytes.length + 1);
      view.set(bytes);
      view[bytes.length] = 0;
      try { return fn(ptr); } finally { this.x.ih_free(ptr); }
    }

    /** Parses a query string into settings (clamped; unknown keys ignored). */
    parseQuery(query, randomSeed) {
      const ptr = this.x.ih_alloc(TRAITS_SIZE);
      try {
        const seed = this.withString(query, (q) => this.x.ih_parse_query(q, randomSeed, ptr));
        const d = new DataView(this.memory.buffer, ptr, TRAITS_SIZE);
        const traits = {};
        TRAIT_DOUBLES.forEach((key, i) => { traits[key] = d.getFloat64(i * 8, true); });
        TRAIT_INTS.forEach((key, i) => { traits[key] = d.getInt32(TRAIT_DOUBLES.length * 8 + i * 4, true); });
        return { traits, seed };
      } finally { this.x.ih_free(ptr); }
    }

    /**
     * The allowed-values model: `spec` (an object or JSON text) has, per query key, a fixed
     * value, {pick: [...], weights: [...]} or {range: [lo, hi]}. Returns the query Regen plays
     * for this seed ("seed=…&…"), or null if the spec is bad.
     */
    sampleAllowed(spec, seed) {
      const text = typeof spec === 'string' ? spec : JSON.stringify(spec);
      const size = 4096, buf = this.x.ih_alloc(size);
      try {
        const n = this.withString(text, (s) => this.x.ih_sample_allowed(s, seed, buf, size));
        return n < 0 ? null : this.string(buf);
      } finally { this.x.ih_free(buf); }
    }

    /** The specimen sheet: how many instruments of a kind (0 chord, 1 melody). */
    instrumentCount(kind) { return this.x.ih_instrument_count(kind); }

    /** Sets one field of an instrument (fields: see ih_set_instrument). Returns true if set. */
    setInstrument(kind, index, field, value) { return !!this.x.ih_set_instrument(kind, index, field, value); }

    /** A person's own instruments, the whole list: [{kind, slot, id, fields: {field: value}}]. The page
     *  picks the slots, so every engine uses the same index (the built-in count + slot). */
    setOwnInstruments(list) {
      const key = (it) => `${it.kind}:${it.slot}`, next = new Map(list.map((it) => [key(it), it]));
      const define = (it, id) => this.withString(id, (s) => this.x.ih_define_instrument(it.kind, it.slot, s));
      for (const [k, it] of this.own || []) if (!next.has(k) || next.get(k).id !== it.id) define(it, '');
      for (const it of list) {
        const index = define(it, it.id);
        if (index >= 0) for (const f in it.fields) this.setInstrument(it.kind, index, Number(f), it.fields[f]);
      }
      this.own = next;
    }

    /** Parses a query, generates the scene and crossfades to it. */
    play(query, randomSeed) {
      const seed = this.withString(query, (q) => this.x.ih_engine_play_query(this.engine, q, randomSeed));
      return { ...this.scene(), seed };
    }
    /** Generates the scene for a query without playing it. */
    preview(query, randomSeed) {
      const seed = this.withString(query, (q) => this.x.ih_engine_preview_query(this.engine, q, randomSeed));
      return { ...this.scene(), seed };
    }
    setSweep(mode) { this.x.ih_engine_set_sweep(this.engine, mode); }
    setVolume(v) { this.x.ih_engine_set_volume(this.engine, v); }
    pause() { this.x.ih_engine_pause(this.engine); }
    touchBegin(id, frequency, character, pan) { this.x.ih_engine_touch_begin(this.engine, id, frequency, character, pan); }
    touchMove(id, frequency) { this.x.ih_engine_touch_move(this.engine, id, frequency); }
    touchEnd(id) { this.x.ih_engine_touch_end(this.engine, id); }
    /** The specimen sheet: hold one note of an instrument (kind 0 chord, voice 0..2; 1 melody). */
    auditionBegin(id, kind, index, frequency, voice) { this.x.ih_engine_audition_begin(this.engine, id, kind, index, frequency, voice || 0); }
    auditionEnd(id) { this.x.ih_engine_audition_end(this.engine, id); }
    /** Moves time on without sound (Listen together: join a scene mid-way). */
    seek(seconds) { this.x.ih_engine_seek(this.engine, seconds); }
    /** Planning (a silent engine of its own): record each scheduled note of the playing scene. */
    setPlanning(on) { this.x.ih_engine_set_planning(this.engine, on ? 1 : 0); }
    /** The recorded notes: [{time (s from the scene's start), duration, frequency, kind 0 pad / 1 motif}]. */
    takePlan() {
      const out = [], max = 256, ptr = this.x.ih_alloc(max * 16);
      try {
        for (;;) {
          const n = this.x.ih_engine_take_plan(this.engine, ptr, max);
          const f = new Float32Array(this.memory.buffer, ptr, n * 4), k = new Int32Array(this.memory.buffer, ptr, n * 4);
          for (let i = 0; i < n; i++) out.push({ time: f[i * 4], duration: f[i * 4 + 1], frequency: f[i * 4 + 2], kind: k[i * 4 + 3] });
          if (n < max) return out;
        }
      } finally { this.x.ih_free(ptr); }
    }
    get playing() { return this.x.ih_engine_is_playing(this.engine) !== 0; }
    collectGarbage() { this.x.ih_engine_collect_garbage(this.engine); }

    scene() {
      const x = this.x, e = this.engine;
      const chords = [];
      for (let i = 0; i < x.ih_scene_chord_count(e); i++) chords.push(this.string(x.ih_scene_chord_label(e, i)));
      // The chord sound that most of the chord voices use (the first of equals).
      const count = new Map();
      for (let i = 0; i < x.ih_scene_chord_count(e); i++) for (let v = 0; v < 3; v++) {
        const k = x.ih_scene_chord_instrument(e, i, v);
        count.set(k, (count.get(k) || 0) + 1);
      }
      const mainInstrument = [...count].reduce((a, b) => (b[1] > a[1] ? b : a), [-1, 0])[0];
      const pool = [];
      for (let i = 0; i < x.ih_scene_pool_count(e); i++) pool.push(x.ih_scene_pool_at(e, i));
      const harmony = ['', 'chords', 'pairs', 'drone'][x.ih_scene_harmony(e)];
      return { key: this.string(x.ih_scene_key(e)), harmony, chords, pool, mainInstrument };
    }

    /** Renders 128 frames into two Float32Arrays. */
    render(left, right) {
      this.x.ih_engine_render(this.engine, this.leftPtr, this.rightPtr, 128);
      const buf = this.memory.buffer;
      left.set(new Float32Array(buf, this.leftPtr, 128));
      right.set(new Float32Array(buf, this.rightPtr, 128));
    }

    /** The latest visual snapshot: voices, touches, noise level, Sweep positions, spectrum. */
    visualState() {
      const x = this.x, v = this.visual;
      const fresh = x.ih_engine_visual_state(this.engine, v) !== 0;
      const buf = this.memory.buffer;
      const read = (ptr) => {
        const f = new Float32Array(buf, ptr, VOICE_FLOATS);
        return [f[0], f[1], f[2], f[3], Array.from(f.subarray(4)), new Int32Array(buf, ptr + VOICE_FLOATS * 4, 1)[0]];
      };
      const voices = [];
      for (let i = 0; i < x.ih_visual_voice_count(v); i++) {
        const [frequency, amplitude, pan, roughness, waveform, instrument] = read(x.ih_visual_voice_at(v, i));
        voices.push({ frequency, amplitude, pan, roughness, waveform, instrument });
      }
      const touches = [];
      for (let i = 0; i < x.ih_visual_touch_count(v); i++) {
        const [frequency, amplitude, pan, progress, waveform, instrument] = read(x.ih_visual_touch_at(v, i));
        touches.push({ frequency, amplitude, pan, progress, waveform, instrument });
      }
      const spectrum = x.ih_visual_has_spectrum(v)
        ? Array.from(new Uint8Array(buf, x.ih_visual_spectrum(v), 128)) : null;
      return { fresh, time: x.ih_visual_time(v), noise: x.ih_visual_noise(v), sweepTone: x.ih_visual_sweep_tone(v),
               sweepPan: x.ih_visual_sweep_pan(v), sweepWidth: x.ih_visual_sweep_width(v), voices, touches, spectrum };
    }
  }

  globalThis.InHalationWasm = InHalationWasm;
})();

/** Listen together: the seed of scene k of a timeline with this link seed. FNV-1a (32 bit) of
 *  "<seed to 6 places>:<k>", then (1 + floor(h × 999999 / 2^32)) / 10^6, in whole numbers so
 *  iOS (Together.seed(of:)) gets the same seed: 0.000001 … 0.999999, like Regen. Used by the
 *  worklet (the timeline) and the page (the chord strip's next scene). */
function togetherSeed(base, k) {
  const text = `${Number(base).toFixed(6)}:${k}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; ++i) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return (1 + Math.floor((h * 999999) / 4294967296)) / 1e6;
}
// AudioWorklet side: runs the WebAssembly engine on the audio rendering thread.
// Appended to host.js to make app/worklet.js (see web/wasm/build.sh).
if (typeof registerProcessor === 'function') {
  class InHalationProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ng = null;
      this.blocks = 0;
      this.spare = new Float32Array(128);
      // Auto regen runs here, on the audio clock: phones freeze a hidden page's timers but
      // keep the audio thread running. Frames left until the next new seed (0 = off).
      this.autoFrames = 0;
      this.autoLeft = 0;
      this.playing = false;
      this.query = '';
      this.spec = null;       // the allowed values sampled on each auto regen (null = only the seed)
      this.extra = '';
      // Listen together: every device with the same link plays scene k = floor(clock / period)
      // from k·period on the wall clock, with a seed made from the link's seed and k. A join
      // seeks into the current scene without sound, then fades in.
      this.together = null;   // {period, seed, spec, extra}
      this.latency = 0;       // s from render to the speaker (the page's outputLatency)
      this.tl = null;         // {k, start, frames, seeking}
      this.fade = 1;          // output gain after a join (0 → 1)
      this.hold = 0;          // frames of silence when the audio ran ahead of the clock
      this.silent = false;    // after the sleep timer, until the next play
      this.sleepFrames = 0;   // frames until the sleep timer stops the sound (0 = off)
      this.port.onmessage = (event) => this.handle(event.data);
    }

    handle(msg) {
      try {
        if (msg.type === 'init') {
          this.ng = new InHalationWasm(new WebAssembly.Module(msg.bytes), sampleRate);
          this.port.postMessage({ type: 'ready', sampleRate });
        } else if (!this.ng) {
          return;
        } else if (msg.type === 'together') {
          this.latency = Number(msg.latency) || 0;
          this.together = msg.on ? { period: msg.period, seed: msg.seed, spec: msg.spec, extra: msg.extra || '' } : null;
          if (!this.together) { this.tl = null; this.fade = 1; this.hold = 0; }
        } else if (msg.type === 'play') {
          this.query = msg.query;
          this.playing = true;
          this.silent = false;
          if (this.together) { this.join(); return; }
          this.autoLeft = this.autoFrames;   // the countdown restarts when the scene changes
          const scene = this.ng.play(msg.query, msg.randomSeed);
          this.seed = scene.seed;
          this.port.postMessage({ type: 'scene', scene });
        } else if (msg.type === 'autoRegen') {
          this.autoFrames = Math.round(msg.seconds * sampleRate);
          this.autoLeft = this.autoFrames;
        } else if (msg.type === 'allowed') {
          // The allowed-values model: each auto regen samples this spec with a new seed.
          this.spec = msg.spec || null;
          this.extra = msg.extra || '';   // keys added to every sampled query (e.g. volume)
        } else if (msg.type === 'volume') {
          this.ng.setVolume(msg.value);
        } else if (msg.type === 'sweep') {
          this.ng.setSweep(msg.value);
        } else if (msg.type === 'sleep') {
          this.sleepFrames = Math.round(msg.seconds * sampleRate);
        } else if (msg.type === 'pause') {
          this.playing = false;
          this.sleepFrames = 0;
          this.tl = null;
          this.fade = 1;
          this.ng.pause();
        } else if (msg.type === 'touchBegin') {
          this.ng.touchBegin(msg.id, msg.frequency, msg.character, msg.pan);
        } else if (msg.type === 'touchMove') {
          this.ng.touchMove(msg.id, msg.frequency);
        } else if (msg.type === 'touchEnd') {
          this.ng.touchEnd(msg.id);
        } else if (msg.type === 'auditionBegin') {
          this.ng.auditionBegin(msg.id, msg.kind, msg.index, msg.frequency, msg.voice);
        } else if (msg.type === 'auditionEnd') {
          this.ng.auditionEnd(msg.id);
        } else if (msg.type === 'instrument') {
          // The specimen sheet: {kind, index, field, value}, or {kind, index, fields: {field: value}}.
          const f = msg.fields || { [msg.field]: msg.value };
          for (const k in f) this.ng.setInstrument(msg.kind, msg.index, Number(k), f[k]);
        } else if (msg.type === 'ownInstruments') {
          this.ng.setOwnInstruments(msg.list);
        } else if (msg.type === 'quiet') {
          // A silent scene to play keys and examples over while paused (nothing else changes), or, with
          // `over`, in place of the scene that plays (the page sends `play` after the example).
          if (!this.playing || msg.over) { this.silent = false; this.ng.play(msg.query, 0.5); }
        } else if (msg.type === 'instrumentCount') {
          this.port.postMessage({ type: 'instrumentCount', chords: this.ng.instrumentCount(0), melody: this.ng.instrumentCount(1) });
        }
      } catch (error) {
        this.port.postMessage({ type: 'error', message: String(error && error.message || error) });
      }
    }

    // A new seed and a new pick inside the allowed values, like Regen; the page catches up
    // from the message.
    autoRegen() {
      this.autoLeft = this.autoFrames;
      // The next seed follows from this scene's (host.js togetherSeed(seed, 'next')), so the page
      // knows the next scene ahead and the chord strip shows it before it plays.
      const seed = togetherSeed(this.seed, 'next');
      this.seed = seed;
      const sampled = this.spec ? this.ng.sampleAllowed(this.spec, seed) : null;
      this.query = sampled ? sampled + this.extra : this.query.replace(/seed=[^&]*/, `seed=${seed.toFixed(6)}`);
      this.port.postMessage({ type: 'scene', auto: true, query: this.query, scene: this.ng.play(this.query, seed) });
    }

    // ---- Listen together ----
    wall() { return Date.now() / 1000 + this.latency; }
    position() { return this.tl.start + this.tl.frames / sampleRate; }
    togetherSeed(k) { return togetherSeed(this.together.seed, k); }   // host.js
    // Plays scene k (a crossfade, like Regen) and tells the page.
    playScene(k) {
      const seed = this.togetherSeed(k);
      this.seed = seed;
      const sampled = this.together.spec ? this.ng.sampleAllowed(this.together.spec, seed) : null;
      this.query = sampled ? sampled + this.together.extra : this.query.replace(/seed=[^&]*/, `seed=${seed.toFixed(6)}`);
      this.port.postMessage({ type: 'scene', auto: true, together: true, k, start: k * this.together.period, query: this.query, scene: this.ng.play(this.query, seed) });
    }
    // Joins the timeline: the scene of the clock's period, then a silent seek to the clock.
    join() {
      const k = Math.floor(this.wall() / this.together.period);
      this.playScene(k);
      this.tl = { k, start: k * this.together.period, frames: 0, seeking: true };
      this.fade = 0;
      this.hold = 0;
    }
    // A seek of at most `max` blocks toward the clock; true when caught up.
    catchUp(max) {
      const blocks = Math.min(max, Math.floor((this.wall() - this.position()) * sampleRate / 128));
      if (blocks <= 0) return true;
      this.ng.seek(blocks * 128 / sampleRate);
      this.tl.frames += blocks * 128;
      return blocks < max;
    }
    // Every 2 s: keep the audio on the clock. A big gap (the phone stopped the audio, the clock
    // was changed) is a new join; a small one is a short jump forward or a short silence.
    checkDrift() {
      const drift = this.wall() - this.position();
      if (Math.floor(this.wall() / this.together.period) !== this.tl.k || drift > 2) this.join();
      else if (drift > 0.08) this.catchUp(Infinity);
      else if (drift < -0.08) this.hold = Math.round(-drift * sampleRate);
    }
    stepTimeline() {
      this.tl.frames += 128;
      const next = this.tl.start + this.together.period;
      if (this.position() >= next) {
        this.tl.k += 1;
        this.tl.frames = Math.round((this.position() - next) * sampleRate);
        this.tl.start = next;
        this.playScene(this.tl.k);
      }
    }

    process(inputs, outputs) {
      const out = outputs[0];
      if (!this.ng || !out || out.length === 0) return true;
      const left = out[0];
      const right = out.length > 1 ? out[1] : this.spare;
      const tl = this.playing && this.together ? this.tl : null;
      if (tl && (tl.seeking || this.hold > 0)) {   // joining (silent seek, about 4 s of sound per call) or holding
        left.fill(0);
        right.fill(0);
        if (tl.seeking && this.catchUp(1500)) { tl.seeking = false; this.port.postMessage({ type: 'joined' }); }
        if (this.hold > 0) this.hold -= 128;
        return true;
      }
      if (left.length === 128) {
        this.ng.render(left, right);
        if (this.fade < 1) {   // fade in over 2 s after a join
          for (let j = 0; j < 128; ++j) {
            this.fade = Math.min(1, this.fade + 1 / (2 * sampleRate));
            left[j] *= this.fade;
            right[j] *= this.fade;
          }
        }
        if (this.silent) { left.fill(0); right.fill(0); }
        if (this.playing && this.sleepFrames > 0) {   // the last 30 s fade out
          const span = 30 * sampleRate;
          if (this.sleepFrames < span) for (let j = 0; j < 128; ++j) {
            const g = Math.max(0, (this.sleepFrames - j) / span) ** 2;
            left[j] *= g;
            right[j] *= g;
          }
          if ((this.sleepFrames -= 128) <= 0) {
            this.sleepFrames = 0;
            this.playing = false;
            this.silent = true;   // the engine's own fade after a pause stays unheard
            this.ng.pause();
            this.port.postMessage({ type: 'slept' });
          }
        }
      }
      if (tl) {
        this.stepTimeline();
        if (this.blocks % 750 === 0) this.checkDrift();
      } else if (this.playing && this.autoFrames > 0 && (this.autoLeft -= 128) <= 0) this.autoRegen();
      this.blocks += 1;
      if ((this.blocks & 1) === 0) {
        const v = this.ng.visualState();
        // autoLeft: seconds to the next auto regen on the audio clock (-1 = none), so the
        // page's countdown follows the worklet instead of the page's own clock.
        const autoLeft = this.playing && this.together && this.tl ? this.tl.start + this.together.period - this.position()
          : this.playing && this.autoFrames > 0 ? this.autoLeft / sampleRate : -1;
        if (v.fresh) this.port.postMessage({ type: 'visual', visual: v, autoLeft });
      }
      if (this.blocks % 400 === 0) this.ng.collectGarbage();
      return true;
    }
  }
  registerProcessor('in-halation', InHalationProcessor);
}
