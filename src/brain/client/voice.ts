"use client";

import { extractCommand, isArabic, pickBestVoice, takeSpeakable } from "./speech.ts";

/**
 * Two-way voice for JARVIS in the browser:
 *  - ears: Web Speech recognition (continuous, interim captions) + a microphone analyser for the orb;
 *  - mouth: speech synthesis fed sentence-by-sentence while the answer is still streaming;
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
  private queue: string[] = [];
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
  /** Chrome drops utterances that are garbage-collected mid-speech (their onend never fires) — keep a reference. */
  private current: SpeechSynthesisUtterance | null = null;
  private keepAlive = 0;

  private ev: VoiceEvents;

  constructor(ev: VoiceEvents) {
    this.ev = ev;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      const pick = () => (this.voices = this.pickVoices());
      pick();
      window.speechSynthesis.addEventListener?.("voiceschanged", pick);
    }
  }

  /** Must be called from a user gesture (click) — browsers require it for the microphone and audio. */
  async start(): Promise<void> {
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
          // Barge-in on the wake word as soon as it is heard, without waiting for the phrase to end.
          if (this.speaking && /\bjarvis\b|جارفيس/i.test(text)) {
            this.cancelSpeech();
            this.ev.onBargeIn();
          }
          continue;
        }
        const cmd = extractCommand(text, this.mode, { followUp: Date.now() < this.followUntil, speaking: this.speaking });
        if (cmd === null) continue;
        if (this.speaking) {
          this.cancelSpeech();
          this.ev.onBargeIn();
        }
        if (cmd === "") {
          this.openFollowUp();
          this.ev.onWake();
        } else {
          this.followUntil = 0;
          this.ev.onCommand(cmd);
        }
      }
      this.ev.onInterim(interim);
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

  // ── mouth ────────────────────────────────────────────────────────────────

  /** Feed streamed answer text; complete sentences are spoken immediately. */
  feed(delta: string) {
    if (this.muted) return;
    this.speakBuf += delta;
    const { chunks, rest } = takeSpeakable(this.speakBuf);
    this.speakBuf = rest;
    chunks.forEach((c) => this.enqueue(c));
  }

  /** End of the answer: speak what is left. `followUp` = listen without the wake word afterwards (not after greetings). */
  flush(followUp = true) {
    this.followAfterSpeech = followUp;
    if (this.muted) return void (this.speakBuf = "");
    const { chunks } = takeSpeakable(this.speakBuf, true);
    this.speakBuf = "";
    chunks.forEach((c) => this.enqueue(c));
    if (!this.queue.length && !this.speaking && followUp) this.openFollowUp();
  }

  cancelSpeech() {
    this.queue = [];
    this.speakBuf = "";
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    this.current = null;
    window.clearInterval(this.keepAlive);
    if (this.speaking) {
      this.speaking = false;
      this.ev.onSpeaking(false);
    }
  }

  get isSpeaking() {
    return this.speaking;
  }

  private enqueue(text: string) {
    if (!("speechSynthesis" in window)) return;
    this.queue.push(text);
    if (!this.speaking) this.next();
  }

  private next() {
    const text = this.queue.shift();
    if (!text) {
      this.current = null;
      window.clearInterval(this.keepAlive);
      this.speaking = false;
      this.ev.onSpeaking(false);
      if (this.followAfterSpeech) this.openFollowUp();
      return;
    }
    if (!this.voices.en && !this.voices.ar) this.voices = this.pickVoices();
    // Each sentence gets the voice of its own language: English read by an Arabic voice sounds broken.
    const ar = isArabic(text);
    const voice = ar ? this.voices.ar : this.voices.en;
    const u = new SpeechSynthesisUtterance(text);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? (ar ? "ar-EG" : "en-US");
    const neural = Boolean(voice && /natural|neural|online/i.test(voice.name));
    u.rate = Math.min(1.3, Math.max(0.8, this.rate * (neural ? 1 : ar ? 0.95 : 1)));
    u.pitch = neural ? 1 : 0.9;
    u.onboundary = () => (this.speakLevel = 1);
    u.onend = () => this.current === u && this.speaking && this.next();
    u.onerror = () => this.current === u && this.speaking && this.next();
    this.current = u;
    if (!this.speaking) {
      this.speaking = true;
      this.ev.onSpeaking(true);
      // Chrome stops long speech after ~15 s unless it is nudged; pause/resume is inaudible.
      window.clearInterval(this.keepAlive);
      this.keepAlive = window.setInterval(() => {
        if (window.speechSynthesis.speaking && !window.speechSynthesis.paused) {
          window.speechSynthesis.pause();
          window.speechSynthesis.resume();
        }
      }, 10_000);
    }
    window.speechSynthesis.speak(u);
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
