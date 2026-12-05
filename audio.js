/* TetBreak 3D – procedural instruments and board foley. */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof window !== 'undefined') window.TBAudio = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof define === 'function' && define.amd) define([], () => api);
})(typeof window !== 'undefined' ? window : globalThis, function (host) {
  'use strict';

  const doc = host.document;
  const hz = midi => 440 * Math.pow(2, (midi - 69) / 12);
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const finite = (x, fallback) => Number.isFinite(x) ? x : fallback;
  const integer = (x, lo, hi) => clamp(Math.round(finite(x, lo)), lo, hi);
  const layerNotes = [62, 64, 66, 68, 69, 71, 73, 74]; // D Lydian

  // Each voicing stays inside D Lydian, including the F# minor pentatonic colours.
  // Widen the chord at each step while keeping the bass in a comfortable register.
  const chords = [
    { root: 50, notes: [0, 4, 7, 11, 14, 19] }, // Dmaj9
    { root: 52, notes: [0, 4, 7, 9, 14, 19] },  // E6/9
    { root: 54, notes: [0, 3, 7, 10, 14, 19] }, // F#m9
    { root: 57, notes: [0, 4, 7, 11, 14, 19] }, // Amaj9
    { root: 59, notes: [0, 3, 7, 10, 14, 19] }, // Bm9
    { root: 61, notes: [0, 3, 7, 10, 17, 19] }, // C#m11
    { root: 62, notes: [0, 4, 7, 11, 14, 19] },
    { root: 64, notes: [0, 4, 7, 9, 14, 19] }
  ];

  function readFlag(key, fallback) {
    try {
      const sVal = host.sessionStorage?.getItem(key);
      if (sVal === 'true' || sVal === '1') return true;
      if (sVal === 'false' || sVal === '0') return false;
    } catch (_) {}
    try {
      const value = host.localStorage.getItem(key);
      if (value === 'true' || value === '1') return true;
      if (value === 'false' || value === '0') return false;
    } catch (_) { /* Private browsing can disable storage. */ }
    return fallback;
  }

  function writeFlag(key, value) {
    try {
      host.localStorage.setItem(key, String(value));
      try { host.sessionStorage?.removeItem(key); } catch (_) {}
      return true;
    } catch (_) {
      try { host.sessionStorage?.setItem(key, String(value)); return true; } catch (_) {}
      return false;
    }
  }

  let muted = readFlag('tetbreak.muted', false);
  let ambience = readFlag('tetbreak.ambience', true);
  let dirtyMuted = false;
  let dirtyAmbience = false;
  let tension = 0;
  let ctx = null;
  let graph = null;
  let lastGrace = false;
  let previewTier = 0;
  let lastClearStartTime = -Infinity;
  let lastClearEndTime = -Infinity;
  // Five pad sources and four preview sources (including their two LFOs).
  const transientLimit = 23;
  const transients = new Set();
  const pad = { bank: null, freeAt: 0 };
  const preview = { bank: null, freeAt: 0 };
  let lastTick = -Infinity;
  let lastHover = -Infinity;
  let lastChime = -Infinity;
  let soundedTier = 0;

  function noiseBuffers(context) {
    const length = Math.ceil(context.sampleRate * 0.75);
    const white = context.createBuffer(1, length, context.sampleRate);
    const pink = context.createBuffer(1, length, context.sampleRate);
    const w = white.getChannelData(0);
    const p = pink.getChannelData(0);
    let fast = 0, mid = 0, slow = 0;
    for (let i = 0; i < length; i++) {
      const sample = Math.random() * 2 - 1;
      fast = fast * 0.57000 + sample * 1.0526913;
      mid = mid * 0.96300 + sample * 0.2965164;
      slow = slow * 0.99765 + sample * 0.0990460;
      w[i] = sample * 0.8 + (i ? w[i - 1] * 0.2 : 0);
      p[i] = (fast + mid + slow + sample * 0.1848) * 0.24;
    }
    return { white, pink };
  }

  function roomImpulse(context) {
    const rate = context.sampleRate;
    const length = Math.ceil(rate * 1.8);
    const buffer = context.createBuffer(2, length, rate);
    const decay = Math.exp(-7.3 / length);
    const bright = 1 - Math.exp(-2 * Math.PI * 7500 / rate);
    const dark = 1 - Math.exp(-2 * Math.PI * 1400 / rate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      const onset = Math.round(rate * (0.012 + ch * 0.0027));
      const build = rate * 0.024;
      let damped = 0, envelope = 1;
      for (let i = onset; i < length; i++) {
        const colour = dark + (bright - dark) * envelope;
        damped += colour * (Math.random() * 2 - 1 - damped);
        data[i] = damped * envelope * Math.min(1, (i - onset) / build);
        envelope *= decay;
      }
      // Discrete early wall reflections arrive at different times in each ear.
      data[Math.round(rate * (0.018 + ch * 0.005))] += 0.8;
      data[Math.round(rate * (0.039 - ch * 0.007))] -= 0.55;
      data[Math.round(rate * (0.051 + ch * 0.008))] += 0.36;
    }
    return buffer;
  }

  function buildGraph(context) {
    const glue = context.createDynamicsCompressor();
    glue.threshold.value = -15;
    glue.knee.value = 15;
    glue.ratio.value = 3;
    glue.attack.value = 0.006;
    glue.release.value = 0.18;

    const master = context.createGain();
    master.gain.value = muted || (doc && doc.hidden) ? 0 : 0.82;
    // Transparent through normal peaks, with a soft ceiling for repeated inputs.
    const ceiling = context.createWaveShaper();
    ceiling.curve = Float32Array.from({ length: 2049 }, (_, i) => {
      const x = (i - 1024) / 1024;
      const excess = Math.max(0, Math.abs(x) - 0.75);
      return excess ? Math.sign(x) * (0.75 + 0.20 * Math.tanh(excess / 0.20)) : x;
    });
    glue.connect(ceiling);
    ceiling.connect(master);
    master.connect(context.destination);

    const room = context.createConvolver();
    room.buffer = roomImpulse(context);
    const send = context.createBiquadFilter();
    send.type = 'highpass';
    send.frequency.value = 185;
    send.Q.value = 0.65;
    send.connect(room);
    room.connect(glue);
    return { glue, master, send, noise: noiseBuffers(context) };
  }

  function spatial(panX) {
    if (!ctx.createStereoPanner) return ctx.createGain();
    const node = ctx.createStereoPanner();
    node.pan.value = clamp(finite(panX, 0), -0.85, 0.85);
    return node;
  }

  // The pad and the preview each own one bank. Frequencies and levels move
  // inside it as the board changes, so hovering between cells never retriggers it.
  function createBank(t, sendLevel) {
    const gain = ctx.createGain();
    const wet = ctx.createGain();
    gain.gain.value = 0;
    wet.gain.value = sendLevel;
    gain.connect(graph.glue);
    gain.connect(wet);
    wet.connect(graph.send);
    return { gain, nodes: [gain, wet], sources: [], start: t, end: Infinity };
  }

  function string(bank, dest, wave, note, cents, level, pan) {
    const osc = ctx.createOscillator();
    const trim = ctx.createGain();
    const position = spatial(pan);
    osc.type = wave;
    osc.frequency.value = hz(note);
    osc.detune.value = cents;
    trim.gain.value = level;
    osc.connect(trim);
    trim.connect(position);
    position.connect(dest);
    bank.sources.push(osc);
    bank.nodes.push(trim, position);
    return osc;
  }

  function tremolo(bank, param, rate, depth) {
    const lfo = ctx.createOscillator();
    const amount = ctx.createGain();
    lfo.frequency.value = rate;
    amount.gain.value = depth;
    lfo.connect(amount);
    amount.connect(param);
    bank.sources.push(lfo);
    bank.nodes.push(amount);
  }

  const padChords = [
    [50, 57, 64, 78], // D, A, E
    [50, 57, 66, 81], // resolve the ninth to the major third
    [50, 59, 66, 83], // D6
    [50, 61, 68, 85]  // major seventh and raised fourth
  ];

  function padNotes() { return padChords[Math.min(tension, padChords.length - 1)]; }

  function buildPad(t) {
    const bank = createBank(t, 0.24);
    const notes = padNotes();
    const pulse = ctx.createGain();
    const high = ctx.createGain();
    pulse.gain.value = lastGrace ? 1 : 0;
    high.gain.value = 0.55;
    high.connect(pulse);
    pulse.connect(bank.gain);
    bank.nodes.push(high, pulse);
    bank.strings = [
      string(bank, bank.gain, 'triangle', notes[0], -2, 0.46, -0.12),
      string(bank, bank.gain, 'sine', notes[1], 2, 0.24, -0.39),
      string(bank, bank.gain, 'sine', notes[2], -3, 0.26, 0.38),
      string(bank, high, 'sine', notes[3], 3, 0.20, 0.20)
    ];
    tremolo(bank, high.gain, 1.12, 0.42);
    bank.pulse = pulse;
    return bank;
  }

  function buildPreview(t) {
    const bank = createBank(t, 0.27);
    const filter = ctx.createBiquadFilter();
    const breath = ctx.createGain();
    const colour = ctx.createGain();
    filter.type = 'bandpass';
    filter.Q.value = 0.72;
    filter.frequency.value = previewTier === 2 ? 1450 : 1020;
    breath.gain.value = 0.83;
    colour.gain.value = previewTier === 2 ? 0.42 : 0.09;
    colour.connect(filter);
    filter.connect(breath);
    breath.connect(bank.gain);
    bank.nodes.push(filter, breath, colour);
    string(bank, filter, 'triangle', 78, -3, 0.50, -0.34);
    string(bank, filter, 'sine', 81, 3, 0.37, 0.36);
    string(bank, colour, 'sine', 88, -2, 0.53, 0.12);
    tremolo(bank, breath.gain, 0.39, 0.16);
    bank.filter = filter;
    bank.colour = colour;
    return bank;
  }

  function releaseBank(bank, duration) {
    const now = ctx.currentTime;
    const end = now < bank.start ? now : now + duration;
    if (end >= bank.end) return;
    const amp = bank.gain.gain;
    const level = amp.value;
    if (amp.cancelAndHoldAtTime) amp.cancelAndHoldAtTime(now);
    else amp.cancelScheduledValues(now);
    // Anchor the release even when the attack ended several seconds ago.
    amp.setValueAtTime(level, now);
    amp.linearRampToValueAtTime(0, end);
    for (const source of bank.sources) source.stop(end);
    bank.end = end;
  }

  function syncBank(slot, wanted, build, level, attack, release) {
    const bank = slot.bank;
    if (!wanted) {
      if (bank) releaseBank(bank, release);
      return;
    }
    if (bank && bank.end === Infinity) return;
    const now = ctx.currentTime;
    // On rapid re-entry, finish the previous bank's fade in at most 8 ms.
    // Successive banks never overlap, even on repeated toggles in one frame.
    if (bank && bank.end > now) {
      releaseBank(bank, 0.008);
      slot.freeAt = Math.max(slot.freeAt, bank.end);
    }
    const start = Math.max(now, slot.freeAt);
    const next = build(start);
    slot.bank = next;
    next.gain.gain.setValueAtTime(0, start);
    next.gain.gain.linearRampToValueAtTime(level, start + attack);
    let remaining = next.sources.length;
    for (const source of next.sources) {
      source.onended = () => {
        source.disconnect();
        if (--remaining === 0) {
          for (const node of next.nodes) node.disconnect();
          if (slot.bank === next) slot.bank = null;
        }
      };
      source.start(start);
    }
  }

  function syncPreview() {
    syncBank(preview, audible() && previewTier > 0, buildPreview, 0.035, 0.110,
      audible() ? 0.140 : 0.012);
  }

  function syncMix() {
    if (!graph) return;
    const on = audible();
    const t = ctx.currentTime;
    const gain = graph.master.gain;
    const current = gain.value;
    if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(t);
    else gain.cancelScheduledValues(t);
    gain.setValueAtTime(current, t);
    if (on) gain.linearRampToValueAtTime(0.82, t + 0.014);
    else gain.linearRampToValueAtTime(0, t + 0.012);
    syncBank(pad, on && ambience, buildPad, 0.040, 0.75, on ? 0.24 : 0.012);
    syncPreview();
  }

  function needsUnlock() { return !ctx || ctx.state !== 'running'; }

  function unlock() {
    try {
      if (!ctx || ctx.state === 'closed') {
        const Context = host.AudioContext || host.webkitAudioContext;
        if (!Context) return Promise.resolve(false);
        const context = new Context();
        try {
          graph = buildGraph(context);
        } catch (error) {
          if (context.close) Promise.resolve(context.close()).catch(() => {});
          throw error;
        }
        ctx = context;
        pad.bank = preview.bank = null;
        pad.freeAt = preview.freeAt = 0;
        transients.clear();
        lastClearStartTime = lastClearEndTime = -Infinity;
        lastTick = lastHover = lastChime = -Infinity;
        soundedTier = 0;
        ctx.onstatechange = () => { if (ctx === context) syncMix(); };
      }
      if (!needsUnlock()) {
        syncMix();
        return Promise.resolve(true);
      }
      // Invoke resume inside the gesture, before yielding to the promise queue.
      return Promise.resolve(ctx.resume()).then(() => {
        syncMix();
        return !needsUnlock();
      }).catch(() => !needsUnlock());
    } catch (_) {
      return Promise.resolve(!needsUnlock());
    }
  }

  function setMuted(value) {
    muted = Boolean(value);
    dirtyMuted = !writeFlag('tetbreak.muted', muted);
    syncMix();
  }

  function setAmbience(value) {
    ambience = Boolean(value);
    dirtyAmbience = !writeFlag('tetbreak.ambience', ambience);
    syncMix();
  }

  function syncFromStorage(changedKey = null) {
    if (changedKey === 'tetbreak.muted') {
      dirtyMuted = false;
      try { host.sessionStorage?.removeItem(changedKey); } catch (_) {}
    } else if (changedKey === 'tetbreak.ambience') {
      dirtyAmbience = false;
      try { host.sessionStorage?.removeItem(changedKey); } catch (_) {}
    } else if (changedKey === true) dirtyMuted = dirtyAmbience = false;
    const nextMuted = dirtyMuted ? muted : readFlag('tetbreak.muted', muted);
    const nextAmbience = dirtyAmbience ? ambience : readFlag('tetbreak.ambience', ambience);
    if (nextMuted === muted && nextAmbience === ambience) return false;
    muted = nextMuted;
    ambience = nextAmbience;
    syncMix();
    return true;
  }

  function setComboTension(streak, graceLeft = 3) {
    const next = integer(streak, 0, chords.length);
    const pulse = next >= 1 && graceLeft === 1;
    if (tension === next && lastGrace === pulse) return;
    tension = next;
    lastGrace = pulse;
    const bank = pad.bank;
    if (!bank || bank.end !== Infinity) return;
    const t = Math.max(ctx.currentTime, bank.start);
    padNotes().forEach((note, i) => bank.strings[i].frequency.setTargetAtTime(hz(note), t, 0.22));
    bank.pulse.gain.setTargetAtTime(pulse ? 1 : 0, t, 0.12);
  }

  function setClearPreview(active, planeCount = 1, axisCount = 1) {
    const tier = active ? (planeCount >= 2 || axisCount >= 2 ? 2 : 1) : 0;
    if (previewTier === tier) return;
    previewTier = tier;
    if (!graph) return;
    syncPreview();
    const bank = preview.bank;
    if (!tier || !bank || bank.end !== Infinity) return;
    const t = Math.max(ctx.currentTime, bank.start);
    bank.filter.frequency.setTargetAtTime(tier === 2 ? 1450 : 1020, t, 0.065);
    bank.colour.gain.setTargetAtTime(tier === 2 ? 0.42 : 0.09, t, 0.065);
  }

  if (doc && doc.addEventListener) doc.addEventListener('visibilitychange', syncMix);

  function audible() {
    return graph && ctx.state === 'running' && !muted && !(doc && doc.hidden);
  }

  // A strike shares one stereo position and room send across all its partials.
  // Its last source to finish owns the disconnection of the shared nodes.
  function strike(panX, sendLevel) {
    return { panX, sendLevel, pending: 0 };
  }

  function connectStrike(voice) {
    const input = spatial(voice.panX);
    const wet = ctx.createGain();
    wet.gain.value = voice.sendLevel;
    input.connect(graph.glue);
    input.connect(wet);
    wet.connect(graph.send);
    voice.input = input;
    voice.wet = wet;
  }

  // Reserve on the audio clock: a scheduled arpeggio costs voices only while
  // its strings sound. Check every onset inside the proposed interval.
  function reserve(t, duration) {
    const end = t + duration;
    if (transients.size >= transientLimit) {
      let count = 0;
      const edges = [];
      for (const voice of transients) {
        if (voice.end <= t || voice.t >= end) continue;
        if (voice.t <= t) count++;
        else edges.push([voice.t, 1]);
        if (voice.end < end) edges.push([voice.end, -1]);
      }
      if (count >= transientLimit) return null;
      edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (const [, delta] of edges) {
        count += delta;
        if (count >= transientLimit) return null;
      }
    }
    const slot = { t, end };
    transients.add(slot);
    return slot;
  }

  function articulate(voice, source, slot, filter, level, attack, offset) {
    if (!voice.pending) connectStrike(voice);
    const { t, end } = slot;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(level, t + attack);
    env.gain.exponentialRampToValueAtTime(level * 0.002, end - 0.002);
    env.gain.linearRampToValueAtTime(0, end);
    if (filter) {
      source.connect(filter);
      filter.connect(env);
    } else {
      source.connect(env);
    }
    env.connect(voice.input);
    voice.pending++;
    source.onended = () => {
      transients.delete(slot);
      source.disconnect();
      if (filter) filter.disconnect();
      env.disconnect();
      if (--voice.pending === 0) {
        voice.input.disconnect();
        voice.wet.disconnect();
      }
    };
    if (filter) source.start(t, offset);
    else source.start(t);
    source.stop(end);
  }

  function tone(voice, t, freq, duration, level, options = {}) {
    const slot = reserve(t, duration);
    if (!slot) return;
    const osc = ctx.createOscillator();
    osc.type = options.wave || 'sine';
    osc.frequency.setValueAtTime(freq, t);
    if (options.to) osc.frequency.exponentialRampToValueAtTime(options.to, t + options.glide);
    articulate(voice, osc, slot, null, level, options.attack || 0.004);
  }

  function brush(voice, t, colour, freq, endFreq, duration, level, q = 0.85, attack = 0.002) {
    const slot = reserve(t, duration);
    if (!slot) return;
    const source = ctx.createBufferSource();
    source.buffer = graph.noise[colour];
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(freq, t);
    filter.frequency.exponentialRampToValueAtTime(endFreq, t + duration);
    filter.Q.value = q;
    const offset = Math.random() * (source.buffer.duration - duration);
    articulate(voice, source, slot, filter, level, attack, offset);
  }

  function glass(voice, t, freq, duration, level) {
    // The high modes die first, leaving a round, pitched glass resonance.
    const treble = Math.min(1, 650 / freq);
    tone(voice, t, freq, duration, level, { attack: 0.006 });
    tone(voice, t, freq * 2.003, duration * 0.54, level * 0.28 * treble);
  }

  function wood(voice, t, freq, duration, level) {
    tone(voice, t, freq, duration, level, { to: freq * 0.986, glide: 0.032 });
    tone(voice, t, freq * 2.73, duration * 0.40, level * 0.28);
  }

  function layerNote(y, n) {
    const top = integer(n, 1, 256) - 1;
    const layer = integer(y, 0, top);
    const index = top < layerNotes.length ? layer : Math.round(layer * (layerNotes.length - 1) / top);
    return layerNotes[index];
  }

  function playPickup(cellCount = 3) {
    if (!audible()) return;
    soundedTier = 0;
    const t = ctx.currentTime;
    const root = hz(62 - (integer(cellCount, 1, 12) - 3) * 0.48);
    const v = strike(-0.06, 0.15);
    wood(v, t, root * 0.75, 0.16, 0.13);
    tone(v, t + 0.009, root * 1.62, 0.23, 0.075, { to: root * 2, glide: 0.075, attack: 0.009 });
    brush(v, t, 'pink', 1100, 2700, 0.09, 0.13, 0.7, 0.008);
  }

  function playHoverSnap(y, n = 4, willClear = false, planeCount = 0) {
    if (!audible()) return;
    const t = ctx.currentTime;
    const pitch = hz(layerNote(y, n));
    const tier = willClear ? (planeCount >= 2 ? 2 : 1) : 0;
    if (t - lastHover > 0.28 || tier < soundedTier) soundedTier = 0;
    lastHover = t;
    if (t - lastTick >= 0.044) {
      lastTick = t;
      const v = strike(0, 0.06);
      wood(v, t, pitch * 1.5, 0.051, 0.043);
      brush(v, t, 'white', 1700, 2300, 0.018, 0.07);
    }
    if (tier > soundedTier && t - lastChime >= 0.115) {
      lastChime = t;
      soundedTier = tier;
      const v = strike(0.16, 0.37);
      glass(v, t + 0.005, pitch * 2, 0.42, 0.047);
      if (tier === 2) glass(v, t + 0.043, pitch * 3, 0.53, 0.039);
    }
  }

  function playRotate(axis = 'y') {
    if (!audible()) return;
    const t = ctx.currentTime;
    const yaw = axis === 'y';
    const v = strike(yaw ? 0.14 : -0.14, 0.09);
    brush(v, t, 'pink', yaw ? 850 : 640, yaw ? 3100 : 1900, 0.075, 0.20, 0.9, 0.014);
    wood(v, t + 0.008, yaw ? 560 : 395, 0.035, 0.065);
    wood(v, t + 0.051, yaw ? 705 : 490, 0.080, 0.082);
    brush(v, t + 0.051, 'white', yaw ? 2600 : 1900, 1150, 0.020, 0.085);
  }

  function playLayerSelect(y, n = 4) {
    if (!audible()) return;
    const t = ctx.currentTime;
    const v = strike(0, 0.23);
    if (y === -1) {
      glass(v, t, hz(62), 0.28, 0.068);
      glass(v, t + 0.068, hz(69), 0.36, 0.054);
    } else {
      glass(v, t, hz(layerNote(y, n) + 12), 0.43, 0.094);
    }
  }

  function playCancel() {
    setClearPreview(false);
    if (!audible()) return;
    const t = ctx.currentTime;
    const v = strike(-0.12, 0.14);
    tone(v, t, hz(64), 0.24, 0.13, { to: hz(54), glide: 0.13, attack: 0.010 });
    tone(v, t + 0.012, hz(71), 0.14, 0.045, { to: hz(62), glide: 0.10 });
  }

  function playPlace(cellCount = 3, panX = 0) {
    setClearPreview(false);
    if (!audible()) return;
    const t = ctx.currentTime;
    const size = integer(cellCount, 1, 12);
    const body = hz(56 - (size - 3) * 0.65);
    const impact = strike(panX, 0.045);
    tone(impact, t, 125, 0.29, 0.43, { to: 48, glide: 0.089, attack: 0.003 });
    const shell = strike(panX, 0.19);
    wood(shell, t + 0.002, body, 0.24 + 0.006 * size, 0.26);
    brush(shell, t, 'white', 2380, 1720, 0.028, 0.32, 0.90);
    brush(shell, t + 0.003, 'pink', 920, 580, 0.064, 0.14);
  }

  const fanfareNotes = [62, 66, 69, 73, 76]; // D major ninth, rolled like a harp.

  function getClearTimings({ planeCount = 1, streak = 1, boardCleared = false } = {}) {
    const multi = planeCount >= 2;
    return {
      firstNoteMs: 18,
      noteGapMs: multi ? 63 : 75,
      noteCount: multi ? 6 : (integer(streak, 1, chords.length) > 1 ? 5 : 4),
      fanfareOffsetsMs: boardCleared ? fanfareNotes.map((_, i) => 490 + i * 92) : []
    };
  }

  function boardFanfare(t, pan, offsetsMs) {
    let end = t;
    fanfareNotes.forEach((note, i) => {
      const v = strike(pan * 0.35 - 0.52 + i * 0.26, 0.53);
      const hit = t + offsetsMs[i] / 1000;
      const duration = 0.50 + i * 0.055;
      tone(v, hit, hz(note + 12), duration, 0.081 - i * 0.006, { attack: 0.011 });
      end = hit + duration;
    });
    return end;
  }

  function playClear({ planeCount = 1, axisCount = 1, streak = 1, boardCleared = false,
    cellCount = 16, panX = 0 } = {}) {
    if (!audible()) return;
    const t = ctx.currentTime;
    lastClearStartTime = t;
    const step = integer(streak, 1, chords.length) - 1;
    const chord = chords[step];
    const multi = planeCount >= 2;
    const pan = clamp(finite(panX, 0), -0.85, 0.85);
    const size = integer(cellCount, 1, 256);
    const bass = hz(chord.root - 12);
    const bloom = strike(pan * 0.65, multi ? 0.24 : 0.16);
    tone(bloom, t + 0.024, bass * (multi ? 1.85 : 1.45), multi ? 0.75 : 0.55, multi ? 0.29 : 0.24,
      { to: bass, glide: 0.095, attack: 0.007 });
    if (multi) tone(bloom, t + 0.043, bass * 2, 0.31, 0.070, { wave: 'triangle', attack: 0.025 });

    const { firstNoteMs, noteGapMs, noteCount, fanfareOffsetsMs } = getClearTimings({ planeCount, streak, boardCleared });
    const width = multi ? 0.72 : 0.47;
    for (let i = 0; i < noteCount; i++) {
      const spread = width * (2 * i / (noteCount - 1) - 1);
      const v = strike(pan * 0.45 + spread, multi ? 0.49 : 0.33);
      const freq = hz(chord.root + 12 + chord.notes[i]);
      const hit = t + (firstNoteMs + i * noteGapMs) / 1000;
      glass(v, hit, freq, 0.38 + 0.032 * i, 0.135 - 0.012 * i);
    }
    const tail = t + noteCount * noteGapMs / 1000;
    const halo = strike(pan * 0.4 + 0.25, multi ? 0.60 : 0.42);
    const ring = hz(chord.root + 24 + chord.notes[1]);
    tone(halo, tail, ring, 0.86, 0.061, { attack: 0.030 });
    brush(halo, tail, 'pink', 1600, 3900, 0.34, 0.07 + Math.min(size, 64) * 0.0007, 0.8, 0.055);
    if (axisCount >= 2) {
      const glint = strike(-0.53 + pan * 0.33, 0.56);
      tone(glint, tail + 0.045, hz(chord.root + 24), 0.39, 0.064);
      tone(glint, tail + 0.125, hz(chord.root + 31), 0.55, 0.057);
    }
    lastClearEndTime = boardCleared ? boardFanfare(t, pan, fanfareOffsetsMs) : tail + 0.86;
  }

  function afterClear(beat, delay) {
    const requested = ctx.currentTime + Math.max(0, finite(delay, 0));
    if (requested >= lastClearEndTime) return requested;
    return Math.max(requested, lastClearStartTime + beat);
  }

  function playDeal(count = 3, delaySec = 0) {
    if (!audible()) return;
    const t = afterClear(0.240, delaySec);
    const pieces = integer(count, 0, 16);
    for (let i = 0; i < pieces; i++) {
      const position = pieces > 1 ? i / (pieces - 1) - 0.5 : 0;
      const v = strike(position * 0.95, 0.10);
      const hit = t + i * 0.055;
      brush(v, hit, 'pink', 3100, 850, 0.083, 0.15, 0.68, 0.010);
      tone(v, hit + 0.030, hz(62 + position * 4), 0.065, 0.054, { wave: 'triangle' });
    }
  }

  function playNewRecord(delaySec = 0) {
    if (!audible()) return;
    const t = afterClear(0.340, delaySec);
    [69, 73, 78, 80].forEach((note, i) => {
      const v = strike(-0.36 + i * 0.24, 0.44);
      const hit = t + i * 0.128;
      tone(v, hit, hz(note), 0.48 + i * 0.08, 0.105, { wave: 'triangle', attack: 0.012 });
      if (i === 3) tone(v, hit + 0.012, hz(note + 12), 0.60, 0.037, { attack: 0.027 });
    });
  }

  function playStreakLost(prevStreak = 2) {
    if (!audible()) return;
    const t = ctx.currentTime;
    const warmth = 0.075 + 0.005 * integer(prevStreak, 1, 6);
    [66, 62].forEach((note, i) => {
      const v = strike(i ? -0.07 : 0.10, 0.35);
      const hit = t + i * 0.16;
      tone(v, hit, hz(note), i ? 0.60 : 0.31, warmth, { wave: 'triangle', attack: 0.013 });
      tone(v, hit, hz(note) * 2.71, 0.083, warmth * 0.16);
    });
  }

  function playStoneWave(cellDelaysSec = [], spanSec = 0.75) {
    if (!audible()) return;
    const t = ctx.currentTime;
    const minGap = 0.043;
    const span = Math.max(0, finite(spanSec, 0.75));
    const beats = [];
    let cells = 0;
    let lastCell = 0;
    if (Array.isArray(cellDelaysSec)) {
      // Collapse simultaneous cells before sampling the sweep. A dense first
      // layer then contributes one beat and leaves room for the later layers.
      for (const delay of cellDelaysSec) {
        if (!Number.isFinite(delay) || delay < 0) continue;
        cells++;
        lastCell = delay;
        if (!beats.length || delay - beats[beats.length - 1] >= minGap) beats.push(delay);
      }
      if (beats.length > 1) beats[beats.length - 1] = lastCell;
      if (!cells) cells = 6;
    } else {
      cells = integer(cellDelaysSec, 0, 256);
    }
    const available = beats.length || Math.min(cells, 1 + Math.floor(span / minGap));
    const groups = Math.min(available, integer(Math.sqrt(cells), 5, 8));
    const notes = [83, 81, 78, 76, 74, 73, 71, 69];
    for (let i = 0; i < groups; i++) {
      const position = i / Math.max(1, groups - 1);
      const offset = beats.length ? beats[Math.round(position * (beats.length - 1))] : position * span;
      const v = strike(position * 0.92 - 0.46, 0.15);
      const note = notes[Math.round(position * (notes.length - 1))];
      tone(v, t + offset, hz(note), 0.105, 0.066, { to: hz(note) * 0.97, glide: 0.039 });
      brush(v, t + offset, 'white', 2680 - 750 * position, 930, 0.033, 0.095, 1.3);
    }
  }

  function playCameraSnap(dir = 1) {
    if (!audible()) return;
    const v = strike(dir < 0 ? -0.45 : 0.45, 0.10);
    brush(v, ctx.currentTime, 'pink', 1100, 3400, 0.117, 0.16, 0.74, 0.023);
  }

  function playCameraPreset(preset = 'iso') {
    if (!audible()) return;
    const t = ctx.currentTime;
    const under = preset === 'under';
    const note = under ? 57 : preset === 'front' ? 64 : preset === 'high' ? 76 : 69;
    const v = strike(under ? -0.18 : 0.16, under ? 0.37 : 0.22);
    glass(v, t, hz(note), under ? 0.50 : 0.32, 0.080);
  }

  function playLocked() {
    if (!audible()) return;
    const v = strike(0, 0);
    wood(v, ctx.currentTime, 620, 0.032, 0.105);
    wood(v, ctx.currentTime + 0.038, 515, 0.045, 0.082);
  }

  function playBlocked() {
    if (!audible()) return;
    const v = strike(0, 0.045);
    tone(v, ctx.currentTime, 113, 0.14, 0.21, { to: 95, glide: 0.062, attack: 0.007 });
    brush(v, ctx.currentTime, 'pink', 590, 260, 0.051, 0.090, 0.75, 0.005);
  }

  function playGameOver() {
    setClearPreview(false);
    if (!audible()) return;
    const t = ctx.currentTime;
    [69, 66, 64, 62, 50].forEach((note, i) => {
      const v = strike(0.3 - i * 0.15, 0.36);
      const hit = t + i * 0.139;
      tone(v, hit, hz(note), 1.28, 0.115, { wave: 'triangle', attack: 0.065 });
      tone(v, hit + 0.018, hz(note) * 1.003, 1.52, 0.08, { attack: 0.090 });
    });
  }

  function playButton() {
    if (!audible()) return;
    const v = strike(0, 0.06);
    wood(v, ctx.currentTime, hz(74), 0.062, 0.065);
    brush(v, ctx.currentTime, 'pink', 1540, 980, 0.021, 0.065);
  }

  return {
    init: unlock, unlock, needsUnlock, isMuted: () => muted, setMuted,
    isAmbienceEnabled: () => ambience, setAmbience, syncFromStorage, setComboTension, setClearPreview,
    playPickup, playHoverSnap, playRotate, playLayerSelect, playCancel,
    playPlace, playClear, getClearTimings, playDeal, playNewRecord, playGameOver, playButton,
    playStreakLost, playStoneWave, playCameraSnap, playCameraPreset, playLocked, playBlocked
  };
});
