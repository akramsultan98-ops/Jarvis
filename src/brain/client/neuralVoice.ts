"use client";

/**
 * JARVIS's voice in the page: pieces of the answer are synthesised on the server (Microsoft neural voices) as
 * soon as they are ready — several at once — and played strictly in order, back to back with no gap. The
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
    return this.queue.length > 0 || this.playing.length > 0;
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

  /** Queue a piece; its audio is requested immediately so it is ready by the time the previous one ends. */
  say(text: string, ar: boolean) {
    if (!this.ctx) this.build();
    const gen = this.generation;
    const audio = this.fetchAudio(text, ar ? "ar" : "en", this.rate)
      .then((buf) => (gen === this.generation && this.ctx ? this.ctx.decodeAudioData(buf) : null))
      .catch(() => {
        this.downUntil = Date.now() + 60_000;
        return null;
      });
    this.queue.push({ text, ar, audio });
    if (!this.pumping) void this.pump();
  }

  stop() {
    this.generation++;
    this.queue = [];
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
      const startAt = Math.max(this.ctx.currentTime + 0.02, this.endsAt);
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
    dblGain.gain.value = 0.16;
    comp.connect(dbl).connect(dblTone).connect(dblGain).connect(out);

    // small room so it doesn't sound like it's inside your head
    const room = ctx.createConvolver();
    room.buffer = impulse(ctx, 0.45, 3.2);
    const roomGain = ctx.createGain();
    roomGain.gain.value = 0.12;
    comp.connect(room).connect(roomGain).connect(out);

    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.data = new Uint8Array(new ArrayBuffer(this.analyser.fftSize));
    out.connect(this.analyser);
    out.connect(ctx.destination);
    this.input = chain[0];
  }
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
