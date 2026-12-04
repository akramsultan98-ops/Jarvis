"use client";

/**
 * JARVIS's voice in the page. The first sentence of an answer is synthesised on the server (Microsoft neural
 * voices) as soon as it is ready; everything that arrives while it is being synthesised is joined into ONE
 * piece, so the voice reads whole passages with natural intonation instead of restarting every few words.
 * Each piece is trimmed of the silence the service adds and followed by a short, even sentence pause. The
 * sound goes through a small studio chain (warmth, presence, gentle compression, a faint doubled "system"
 * shimmer and a short room) for the calm, slightly processed tone of the film's AI.
 * If the voice service fails, the piece is handed back so the browser's own voice can say it.
 */

export type FetchAudio = (text: string, lang: "en" | "ar", rate: number) => Promise<ArrayBuffer>;

interface Piece {
  text: string;
  ar: boolean;
  audio: Promise<AudioBuffer | null>;
}

export class NeuralMouth {
  private ctx: AudioContext | null = null;
  private input: AudioNode | null = null;
  private analyser: AnalyserNode | null = null;
  private data: Uint8Array<ArrayBuffer> | null = null;
  private queue: Piece[] = [];
  /** Text not sent for synthesis yet: it is joined into one piece while the previous piece is synthesising. */
  private waiting: { text: string; ar: boolean }[] = [];
  private inFlight = 0;
  private playing: AudioBufferSourceNode[] = [];
  private pumping = false;
  private generation = 0;
  private endsAt = 0;
  /** Unavailable until this time after a failure (the browser voice takes over meanwhile). */
  private downUntil = 0;
  rate = 1;
  private fetchAudio: FetchAudio;
  private ev: { onStart(): void; onIdle(): void; fallback(text: string): void };

  constructor(fetchAudio: FetchAudio, ev: { onStart(): void; onIdle(): void; fallback(text: string): void }) {
    this.fetchAudio = fetchAudio;
    this.ev = ev;
  }

  get available(): boolean {
    return typeof window !== "undefined" && "AudioContext" in window && Date.now() >= this.downUntil;
  }

  get busy(): boolean {
    return this.queue.length > 0 || this.playing.length > 0 || this.waiting.length > 0 || this.inFlight > 0;
  }

  /** Must run inside a click (browsers only allow audio after a user gesture). */
  unlock() {
    if (!this.ctx) this.build();
    void this.ctx?.resume();
  }

  /** 0..1 loudness of what JARVIS is saying right now (drives the orb). */
  level(): number {
    if (!this.analyser || !this.data || !this.playing.length) return 0;
    this.analyser.getByteTimeDomainData(this.data);
    let sum = 0;
    for (const v of this.data) sum += ((v - 128) / 128) ** 2;
    return Math.min(1, Math.sqrt(sum / this.data.length) * 4);
  }

  /** Queue text to say. Text of the same language that arrives while a piece is synthesising joins one piece. */
  say(text: string, ar: boolean) {
    if (!this.ctx) this.build();
    const last = this.waiting[this.waiting.length - 1];
    if (last && last.ar === ar) last.text = `${last.text} ${text}`;
    else this.waiting.push({ text, ar });
    this.dispatch();
  }

  /** Send the waiting text for synthesis, unless a piece is still being synthesised (then it keeps growing). */
  private dispatch() {
    if (this.inFlight > 0 || !this.waiting.length) return;
    const gen = this.generation;
    for (const w of this.waiting.splice(0)) {
      if (!this.available) {
        this.queue.push({ ...w, audio: Promise.resolve(null) });
        continue;
      }
      this.inFlight++;
      const audio = this.fetchAudio(w.text, w.ar ? "ar" : "en", this.rate)
        .then((buf) => (gen === this.generation && this.ctx ? this.ctx.decodeAudioData(buf) : null))
        .then((b) => (b && this.ctx ? trimSilence(this.ctx, b) : null))
        .catch(() => {
          this.downUntil = Date.now() + 60_000;
          return null;
        })
        .finally(() => {
          if (gen !== this.generation) return;
          this.inFlight--;
          this.dispatch();
        });
      this.queue.push({ ...w, audio });
    }
    if (!this.pumping) void this.pump();
  }

  stop() {
    this.generation++;
    this.queue = [];
    this.waiting = [];
    this.inFlight = 0;
    for (const s of this.playing) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.playing = [];
    this.endsAt = 0;
  }

  private async pump() {
    this.pumping = true;
    const gen = this.generation;
    while (this.queue.length && gen === this.generation) {
      const piece = this.queue[0];
      const buf = await piece.audio;
      if (gen !== this.generation) break;
      this.queue.shift();
      if (!buf || !this.ctx || !this.input) {
        this.ev.fallback(piece.text);
        continue;
      }
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.input);
      // an even, natural pause between pieces (the service's own silence was trimmed off)
      const startAt = Math.max(this.ctx.currentTime + 0.02, this.endsAt ? this.endsAt + PIECE_GAP : 0);
      if (!this.playing.length) this.ev.onStart();
      src.start(startAt);
      this.endsAt = startAt + buf.duration;
      this.playing.push(src);
      src.onended = () => {
        this.playing = this.playing.filter((s) => s !== src);
        if (!this.playing.length && !this.queue.length) {
          this.endsAt = 0;
          this.ev.onIdle();
        }
      };
    }
    this.pumping = false;
  }

  private build() {
    const ctx = new AudioContext();
    this.ctx = ctx;
    const eq = (type: BiquadFilterType, freq: number, gain = 0, q = 0.8) => {
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = freq;
      f.gain.value = gain;
      f.Q.value = q;
      return f;
    };
    // tone: clean lows, warm body, less mud, clear presence, a little air
    const chain = [eq("highpass", 80), eq("lowshelf", 180, 3), eq("peaking", 420, -2.5, 1), eq("peaking", 3200, 3, 0.9), eq("highshelf", 8500, 2)];
    for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.ratio.value = 3;
    comp.attack.value = 0.005;
    comp.release.value = 0.15;
    chain[chain.length - 1].connect(comp);

    const out = ctx.createGain();
    out.gain.value = 0.95;
    comp.connect(out);

    // faint "system" shimmer: a very short doubled copy, filtered, low in the mix
    const dbl = ctx.createDelay(0.05);
    dbl.delayTime.value = 0.011;
    const dblTone = eq("bandpass", 2400, 0, 0.7);
    const dblGain = ctx.createGain();
    dblGain.gain.value = 0.07;
    comp.connect(dbl).connect(dblTone).connect(dblGain).connect(out);

    // small room so it doesn't sound like it's inside your head
    const room = ctx.createConvolver();
    room.buffer = impulse(ctx, 0.45, 3.2);
    const roomGain = ctx.createGain();
    roomGain.gain.value = 0.08;
    comp.connect(room).connect(roomGain).connect(out);

    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.data = new Uint8Array(new ArrayBuffer(this.analyser.fftSize));
    out.connect(this.analyser);
    out.connect(ctx.destination);
    this.input = chain[0];
  }
}

/** Pause between two pieces, like the pause between two sentences. */
const PIECE_GAP = 0.14;

/**
 * The voice service pads every piece with silence at both ends; played back to back that sounds like the
 * voice keeps stopping. Keeps a few milliseconds around the speech so nothing is clipped.
 */
export function trimSilence(ctx: BaseAudioContext, buf: AudioBuffer, threshold = 0.008, lead = 0.02, tail = 0.06): AudioBuffer {
  const d = buf.getChannelData(0);
  let s = 0;
  while (s < d.length && Math.abs(d[s]) < threshold) s++;
  let e = d.length - 1;
  while (e > s && Math.abs(d[e]) < threshold) e--;
  if (s >= e) return buf;
  const from = Math.max(0, s - Math.round(lead * buf.sampleRate));
  const to = Math.min(d.length, e + 1 + Math.round(tail * buf.sampleRate));
  if (from === 0 && to === d.length) return buf;
  const out = ctx.createBuffer(buf.numberOfChannels, to - from, buf.sampleRate);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) out.getChannelData(ch).set(buf.getChannelData(ch).subarray(from, to));
  return out;
}

/** A short, smooth room reverb tail (decaying noise), generated so no audio file is needed. */
function impulse(ctx: AudioContext, seconds: number, decay: number): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** decay;
  }
  return buf;
}
