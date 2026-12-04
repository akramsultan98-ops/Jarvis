"use client";

import { Endpointer, extractCommand, isArabic, pickBestVoice, takeSpeakable } from "./speech.ts";
import { NeuralMouth, type FetchAudio } from "./neuralVoice.ts";

/**
 * Two-way voice for JARVIS in the browser:
 *  - ears: Web Speech recognition (continuous, interim captions) + a microphone analyser for the orb;
 *  - mouth: speech synthesis fed clause-by-clause and sentence-by-sentence while the answer is still streaming;
 *  - barge-in: say "Jarvis…" (or press Esc / click the core) while it speaks and it stops to listen.
 * No audio is recorded or uploaded by this code; recognition is the browser's own service.
 */

type Rec = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};

export type VoiceLang = "en-US" | "en-GB" | "ar-EG";

export interface VoiceEvents {
  onInterim(text: string): void;
  onCommand(text: string): void;
  onWake(): void;
  onBargeIn(): void;
  onListening(on: boolean): void;
  onSpeaking(on: boolean): void;
  onError(message: string): void;
}

export const speechSupported = () =>
  typeof window !== "undefined" && Boolean((window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).SpeechRecognition || (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition);

export class VoiceIO {
  mode: "wake" | "open" = "wake";
  lang: VoiceLang = "en-US";
  muted = false;
  private rec: Rec | null = null;
  private wantListening = false;
  private followUntil = 0;
  private speakBuf = "";
  private followAfterSpeech = true;
  private speaking = false;
  private speakLevel = 0;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private micStream: MediaStream | null = null;
  private data: Uint8Array<ArrayBuffer> | null = null;
  private voices: { en: SpeechSynthesisVoice | null; ar: SpeechSynthesisVoice | null } = { en: null, ar: null };
  /** Voices the user picked by name (null = automatic: best male natural voice). */
  chosen: { en: string | null; ar: string | null } = { en: null, ar: null };
  /** Speaking speed multiplier (0.8–1.3). */
  rate = 1.05;
  private keepAlive = 0;
  /** Collects what the user says until they actually stop talking. */
  private utterance = new Endpointer(1700);
  private endTimer = 0;

  private ev: VoiceEvents;
  /** JARVIS's own voice (server-synthesised neural voice + studio chain); the browser voice is the fallback. */
  private neural: NeuralMouth | null = null;
  /** Use JARVIS's own voice when it is reachable. */
  useNeural = true;

  constructor(ev: VoiceEvents, opts: { fetchAudio?: FetchAudio } = {}) {
    this.ev = ev;
    if (opts.fetchAudio)
      this.neural = new NeuralMouth(opts.fetchAudio, {
        onStart: () => {},
        onIdle: () => this.mouthIdle(),
        fallback: (text) => this.enqueueBrowser(text),
      });
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      const pick = () => (this.voices = this.pickVoices());
      pick();
      window.speechSynthesis.addEventListener?.("voiceschanged", pick);
    }
  }

  /** Must be called from a user gesture (click) — browsers require it for the microphone and audio. */
  async start(): Promise<void> {
    this.neural?.unlock();
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      this.audioCtx = new AudioContext();
      const src = this.audioCtx.createMediaStreamSource(this.micStream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.6;
      src.connect(this.analyser);
      this.data = new Uint8Array(new ArrayBuffer(this.analyser.frequencyBinCount));
    } catch {
      this.ev.onError("Microphone unavailable — you can still type to JARVIS.");
    }
    this.wantListening = true;
    this.listen();
  }

  stop(): void {
    this.wantListening = false;
    this.utterance.clear();
    window.clearInterval(this.endTimer);
    this.rec?.abort();
    this.rec = null;
    this.micStream?.getTracks().forEach((t) => t.stop());
    void this.audioCtx?.close();
    this.audioCtx = null;
    this.analyser = null;
    this.cancelSpeech();
    this.ev.onListening(false);
  }

  setLang(lang: VoiceLang) {
    this.lang = lang;
    if (this.rec) {
      this.rec.abort(); // onend restarts with the new language
    }
  }

  /** 0..1 — microphone loudness while listening, synthetic envelope while speaking. */
  level(): number {
    if (this.speaking && this.neural?.busy) return this.neural.level();
    if (this.speaking) {
      this.speakLevel += (0.35 + Math.random() * 0.55 - this.speakLevel) * 0.25;
      return this.speakLevel;
    }
    if (!this.analyser || !this.data) return 0;
    this.analyser.getByteFrequencyData(this.data);
    let sum = 0;
    for (let i = 2; i < 64; i++) sum += this.data[i];
    return Math.min(1, (sum / 62 / 255) * 2.2);
  }

  /** Opens a window where no wake word is needed (after JARVIS answers, or after "Jarvis" alone). */
  openFollowUp(ms = 9000) {
    this.followUntil = Date.now() + ms;
  }

  private listen() {
    const Ctor = (window as unknown as { SpeechRecognition?: new () => Rec; webkitSpeechRecognition?: new () => Rec }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => Rec }).webkitSpeechRecognition;
    if (!Ctor) {
      this.ev.onError("Voice recognition needs Chrome, Edge or Safari. Typing works everywhere.");
      return;
    }
    const rec = new Ctor();
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => this.ev.onListening(true);
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0].transcript;
        if (!r.isFinal) {
          interim += text;
          if (text.trim()) this.utterance.heard(Date.now());
          // Barge-in on the wake word as soon as it is heard, without waiting for the phrase to end.
          if (this.speaking && /\bjarvis\b|جارفيس/i.test(text)) {
            this.cancelSpeech();
            this.ev.onBargeIn();
          }
          continue;
        }
        // Once they have started a command, the rest of the sentence belongs to it (no wake word needed).
        const continuing = this.utterance.pending;
        const cmd = extractCommand(text, this.mode, { followUp: continuing || Date.now() < this.followUntil, speaking: this.speaking && !continuing });
        if (cmd === null) continue;
        if (this.speaking) {
          this.cancelSpeech();
          this.ev.onBargeIn();
        }
        if (cmd === "" && !continuing) {
          this.openFollowUp();
          this.ev.onWake();
        } else if (cmd) {
          this.utterance.final(cmd, Date.now());
          this.waitForPause();
        }
      }
      this.ev.onInterim(this.utterance.pending ? `${this.pendingText()} ${interim}`.trim() : interim);
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        this.wantListening = false;
        this.ev.onError("Microphone permission denied — allow it in the address bar, or type instead.");
      } else if (e.error === "network") this.ev.onError("Speech service unreachable — typing still works.");
    };
    rec.onend = () => {
      this.ev.onListening(false);
      if (this.rec === rec) this.rec = null;
      if (this.wantListening) setTimeout(() => this.wantListening && !this.rec && this.listen(), 250); // Chrome ends sessions periodically
    };
    this.rec = rec;
    try {
      rec.start();
    } catch {
      /* already started */
    }
  }

  /** Send the collected words once the user has paused for real. */
  private waitForPause() {
    window.clearInterval(this.endTimer);
    this.endTimer = window.setInterval(() => {
      const cmd = this.utterance.take(Date.now());
      if (cmd === null) return;
      window.clearInterval(this.endTimer);
      this.followUntil = 0;
      this.ev.onInterim("");
      this.ev.onCommand(cmd);
    }, 150);
  }

  private pendingText(): string {
    return this.utterance.current;
  }

  // ── mouth ────────────────────────────────────────────────────────────────
  //
  // Smoothness: every piece is handed to the browser's own speech queue the moment it is ready, so the next
  // sentence follows the previous one with no round trip through JavaScript (waiting for `onend` before
  // calling speak() left an audible gap after every sentence). The first piece of an answer is its first
  // natural clause, so the voice starts early. No periodic pause()/resume() (it stuttered); a quiet watchdog
  // only rescues a queue the browser has silently dropped.

  /** Feed streamed answer text; speakable pieces are queued immediately. */
  feed(delta: string) {
    if (this.muted) return;
    this.answering = true;
    this.speakBuf += delta;
    // JARVIS's own voice reads whole sentences (a clause on its own sounds broken); the browser voice starts on the first clause.
    const neural = this.useNeural && Boolean(this.neural?.available);
    const { chunks, rest } = takeSpeakable(this.speakBuf, false, neural ? { minChars: 20 } : { first: !this.answerSpoke });
    this.speakBuf = rest;
    chunks.forEach((c) => this.enqueue(c));
  }

  /** Speak a short standalone phrase now (an acknowledgement while tools run) without touching the answer buffer. */
  say(text: string) {
    if (this.muted || !text.trim()) return;
    this.answering = true;
    takeSpeakable(text, true).chunks.forEach((c) => this.enqueue(c, false));
  }

  /** End of the answer: speak what is left. `followUp` = listen without the wake word afterwards (not after greetings). */
  flush(followUp = true) {
    this.followAfterSpeech = followUp;
    this.answering = false;
    this.answerSpoke = false;
    if (this.muted) return void (this.speakBuf = "");
    const { chunks } = takeSpeakable(this.speakBuf, true);
    this.speakBuf = "";
    chunks.forEach((c) => this.enqueue(c));
    this.answerSpoke = false;
    if (!this.live.length && !this.neural?.busy) this.finished();
  }

  cancelSpeech() {
    this.live = [];
    this.speakBuf = "";
    this.answering = false;
    this.answerSpoke = false;
    window.clearTimeout(this.idleTimer);
    this.neural?.stop();
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    window.clearInterval(this.keepAlive);
    if (this.speaking) {
      this.speaking = false;
      this.ev.onSpeaking(false);
    }
  }

  get isSpeaking() {
    return this.speaking;
  }

  /** Utterances handed to the browser and not finished yet (references also stop Chrome dropping them). */
  private live: SpeechSynthesisUtterance[] = [];
  /** An answer is streaming (between the first feed and flush). */
  private answering = false;
  /** Something of the current answer has been queued (later pieces wait for whole sentences). */
  private answerSpoke = false;
  private idleTimer = 0;
  private stalled = 0;

  private enqueue(text: string, partOfAnswer = true) {
    if (partOfAnswer) this.answerSpoke = true;
    if (this.useNeural && this.neural?.available) {
      window.clearTimeout(this.idleTimer);
      this.neural.rate = this.rate;
      this.neural.say(text, isArabic(text));
      if (!this.speaking) {
        this.speaking = true;
        this.ev.onSpeaking(true);
      }
      return;
    }
    this.enqueueBrowser(text);
  }

  /** JARVIS's own voice has said everything queued so far. */
  private mouthIdle() {
    if (this.live.length) return; // a fallback piece is still being read by the browser
    if (this.answering) this.idleTimer = window.setTimeout(() => !this.live.length && !this.neural?.busy && this.finished(), 1200);
    else this.finished();
  }

  /** The browser's own speech synthesis (fallback voice). */
  private enqueueBrowser(text: string) {
    if (!("speechSynthesis" in window)) return;
    if (!this.voices.en && !this.voices.ar) this.voices = this.pickVoices();
    // Each piece gets the voice of its own language: English read by an Arabic voice sounds broken.
    const ar = isArabic(text);
    const voice = ar ? this.voices.ar : this.voices.en;
    const u = new SpeechSynthesisUtterance(text);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? (ar ? "ar-EG" : "en-US");
    const neural = Boolean(voice && /natural|neural|online/i.test(voice.name));
    u.rate = Math.min(1.3, Math.max(0.8, this.rate * (neural ? 1 : ar ? 0.95 : 1)));
    u.pitch = neural ? 1 : 0.9;
    u.onboundary = () => (this.speakLevel = 1);
    u.onend = () => this.utteranceDone(u);
    u.onerror = () => this.utteranceDone(u);
    this.live.push(u);
    window.clearTimeout(this.idleTimer);
    if (!this.speaking) {
      this.speaking = true;
      this.ev.onSpeaking(true);
      this.stalled = 0;
      window.clearInterval(this.keepAlive);
      this.keepAlive = window.setInterval(() => this.watchdog(), 1500);
    }
    window.speechSynthesis.speak(u);
  }

  private utteranceDone(u: SpeechSynthesisUtterance) {
    const i = this.live.indexOf(u);
    if (i < 0) return; // cancelled
    this.live.splice(i, 1);
    if (this.live.length || this.neural?.busy) return;
    // The answer may still be streaming: stay "speaking" through a short pause instead of flickering.
    if (this.answering) this.idleTimer = window.setTimeout(() => !this.live.length && this.finished(), 1200);
    else this.finished();
  }

  private finished() {
    window.clearTimeout(this.idleTimer);
    window.clearInterval(this.keepAlive);
    if (this.speaking) {
      this.speaking = false;
      this.ev.onSpeaking(false);
    }
    if (!this.answering && this.followAfterSpeech) this.openFollowUp();
  }

  /** The browser occasionally drops its queue without firing onend; notice it and carry on. */
  private watchdog() {
    const s = window.speechSynthesis;
    if (!this.live.length) return;
    if (s.paused) s.resume();
    if (s.speaking || s.pending) return void (this.stalled = 0);
    if (++this.stalled >= 2) {
      this.live = [];
      this.finished();
    }
  }

  /** Use a specific voice (by name) for a language, or null for automatic. */
  setVoice(lang: "en" | "ar", name: string | null) {
    this.chosen = { ...this.chosen, [lang]: name };
    this.voices = this.pickVoices();
  }

  /** Speak a short sample right away (voice picker preview). */
  preview(text: string) {
    this.cancelSpeech();
    this.feed(text);
    this.flush();
  }

  /** Best English and Arabic voices on this device — neural ("Natural"/"Online") voices first. */
  voiceNames(): { en: string | null; ar: string | null } {
    if (!this.voices.en && !this.voices.ar) this.voices = this.pickVoices();
    return { en: this.voices.en?.name ?? null, ar: this.voices.ar?.name ?? null };
  }

  private pickVoices(): { en: SpeechSynthesisVoice | null; ar: SpeechSynthesisVoice | null } {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return { en: null, ar: null };
    const voices = window.speechSynthesis.getVoices();
    const byName = (name: string | null) => (name ? (voices.find((v) => v.name === name) ?? null) : null);
    return { en: byName(this.chosen.en) ?? pickBestVoice(voices, "en"), ar: byName(this.chosen.ar) ?? pickBestVoice(voices, "ar") };
  }

}
