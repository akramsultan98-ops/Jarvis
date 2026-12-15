"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BrainEvent, BrainKind, BrainStatus, ChatTurn, ConnectorInfo, CoreState, Stage } from "@/brain/types";
import { createSSEParser } from "@/brain/client/sse";
import { VoiceIO, speechSupported, type VoiceLang } from "@/brain/client/voice";
import { LANGUAGE_SWITCH_LINE, isMaleVoice, isNaturalVoice, languageCommand, pickBestVoice, rankVoices } from "@/brain/client/speech";
import { DEFAULT_LANG, DEFAULT_VOICE, loadPrefs, nextListenLang, savePrefs, type VoicePrefs } from "@/brain/client/prefs";
import { greeting } from "@/brain/client/greeting";
import { nextReveal } from "@/brain/client/reveal";
import type { LabelPos, NeuralCore } from "@/brain/client/orb";
import BinaryRain from "./BinaryRain";

interface ToolTrace {
  id: string;
  name: string;
  connector: string;
  status: "start" | "done" | "error";
  summary?: string;
}

interface Turn {
  id: string;
  role: "user" | "assistant";
  text: string;
  thought: string;
  tools: ToolTrace[];
  actions: Array<{ url: string; label: string }>;
  pending?: boolean;
  mode?: "live" | "demo";
  servedBy?: string;
  brain?: BrainKind;
  notice?: string;
  /** What JARVIS said while tools ran ("ثانية أبص على المهام…") — spoken and captioned, not part of the answer. */
  ack?: string;
  rating?: "up" | "down";
  learned?: boolean;
}

const STAGES: Array<{ id: Stage; label: string; hint: string }> = [
  { id: "capture", label: "Capture", hint: "voice & text in" },
  { id: "classify", label: "Classify", hint: "understand intent" },
  { id: "route", label: "Route", hint: "pick connectors" },
  { id: "process", label: "Process", hint: "tools run" },
  { id: "respond", label: "Respond", hint: "speak & show" },
  { id: "gate", label: "Human gate", hint: "you confirm actions" },
];

interface AttentionView {
  generatedAt: string;
  items: Array<{ id: string; source: string; title: string; detail: string; url?: string; priority: number; ask: string }>;
  sources: Array<{ name: string; ok: boolean; error?: string }>;
  briefing: { en: string; ar: string };
}

const KEY_STORE = "jarvis.accessKey";
const PREF_STORE = "jarvis.prefs";
const uid = () => Math.random().toString(36).slice(2, 10);
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

/** "MonomythDevelopment/hermes-4.3-36b-tools:latest" → "hermes-4.3-36b-tools" */
const shortName = (m: string) => m.split("/").pop()!.replace(/:latest$/, "");

/** Streams assistant text at a steady reading pace instead of in bursts (see reveal.ts). */
function SmoothText({ text, live, onGrow }: { text: string; live: boolean; onGrow?: () => void }) {
  const [shown, setShown] = useState(() => (live ? 0 : text.length));
  const state = useRef({ shown, text, live });
  state.current.text = text;
  state.current.live = live;
  useEffect(() => {
    if (state.current.shown >= text.length) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const s = state.current;
      const next = nextReveal(s.text, s.shown, now - last, !s.live);
      last = now;
      if (next !== s.shown) {
        s.shown = next;
        setShown(next);
        onGrow?.();
      }
      if (s.shown < s.text.length) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, live, onGrow]);
  return <>{text.slice(0, shown)}</>;
}

export default function BrainApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const arcsRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<NeuralCore | null>(null);
  const voiceRef = useRef<VoiceIO | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const turnsRef = useRef<Turn[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const [phase, setPhase] = useState<"boot" | "ready" | "live">("boot");
  const [bootLines, setBootLines] = useState<string[]>([]);
  const [status, setStatus] = useState<BrainStatus | null>(null);
  const [accessIssue, setAccessIssue] = useState<{ code: 401 | 403; message: string } | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [interim, setInterim] = useState("");
  const [stage, setStage] = useState<Stage | null>(null);
  const [stagesDone, setStagesDone] = useState<Set<Stage>>(new Set());
  const [input, setInput] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [mode, setMode] = useState<"wake" | "open">("wake");
  const [lang, setLang] = useState<VoiceLang>(DEFAULT_LANG);
  const [muted, setMuted] = useState(false);
  /** False until the saved settings are loaded: saving before that would overwrite them with the defaults. */
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [brain, setBrain] = useState<"auto" | "claude" | "hermes">("auto");
  const brainRef = useRef(brain);
  brainRef.current = brain;
  const [statusForBrain, setStatusForBrain] = useState<boolean | null>(null);
  useEffect(() => {
    // Without a Claude key the choice is meaningless: always follow the server default (Hermes).
    if (statusForBrain === false && brain !== "auto") setBrain("auto");
  }, [statusForBrain, brain]);
  const [clock, setClock] = useState("");
  const [showLog, setShowLog] = useState(false);
  const [showSystems, setShowSystems] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memory, setMemory] = useState<{ items: Array<{ id: string; kind: string; text: string }>; tasks: Array<{ id: string; text: string; done: boolean }> } | null>(null);
  const [glFailed, setGlFailed] = useState(false);
  const [voiceOk, setVoiceOk] = useState(true);
  const [voicePrefs, setVoicePrefs] = useState<VoicePrefs>(DEFAULT_VOICE);
  const [voiceList, setVoiceList] = useState<{ en: string[]; ar: string[] }>({ en: [], ar: [] });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [attention, setAttention] = useState<AttentionView | null>(null);
  const [leftTab, setLeftTab] = useState<"attention" | "systems">("attention");

  turnsRef.current = turns;

  const headers = useCallback((): HeadersInit => {
    const k = store.get(KEY_STORE);
    return { "content-type": "application/json", ...(k ? { "x-jarvis-key": k } : {}) };
  }, []);

  const flash = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 4200);
  }, []);

  // ── status ───────────────────────────────────────────────────────────────
  const loadStatus = useCallback(async () => {
    const res = await fetch("/api/brain/status", { headers: headers(), cache: "no-store" }).catch(() => null);
    if (!res) return null;
    if (res.status === 401 || res.status === 403) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setAccessIssue({ code: res.status, message: body.error ?? "Access denied" });
      return null;
    }
    setAccessIssue(null);
    const s = (await res.json()) as BrainStatus;
    setStatus(s);
    setStatusForBrain(s.brains.claude.available);
    coreRef.current?.setConnectors(s.connectors);
    return s;
  }, [headers]);

  // ── boot: WebGL core + status + boot log ────────────────────────────────
  useEffect(() => {
    // v3 settings: English and the JARVIS voice by default; older saved settings don't override them (see prefs.ts).
    const p = loadPrefs(store.get(PREF_STORE));
    setBrain(p.brain);
    setVoicePrefs(p.voice);
    setMode(p.mode);
    setLang(p.lang);
    setMuted(p.muted);
    setPrefsLoaded(true);
    setVoiceOk(speechSupported());
    let core: NeuralCore | null = null;
    let cancelled = false;
    (async () => {
      const { NeuralCore, webglAvailable } = await import("@/brain/client/orb");
      if (cancelled || !canvasRef.current) return;
      if (!webglAvailable()) return setGlFailed(true);
      try {
        const low = window.innerWidth < 760 || (navigator.hardwareConcurrency ?? 8) <= 4;
        core = new NeuralCore(canvasRef.current, { low, reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches });
        coreRef.current = core;
        core.onLabels(renderLabels);
        core.onCore(({ x, y, r }) => {
          const el = arcsRef.current;
          if (!el) return;
          const size = r * 2.5;
          el.style.transform = `translate(${x - size / 2}px, ${y - size / 2}px)`;
          el.style.width = el.style.height = `${size}px`;
        });
        core.start();
      } catch {
        setGlFailed(true);
      }
    })();

    const lines: string[] = [];
    const push = (l: string) => {
      lines.push(l);
      setBootLines([...lines]);
    };
    (async () => {
      push("BOOT  neural lattice ............ online");
      await new Promise((r) => setTimeout(r, 280));
      const s = await loadStatus();
      push(`LINK  brain ..................... ${s ? (s.mode === "live" ? s.model : "DEMO MODE") : "unreachable"}`);
      if (s) {
        const h = s.brains.hermes;
        const missing = (m: string) => (h.cloud ? (h.reachable ? `— not available on ${h.cloud}` : `— ${h.cloud} unreachable (check OPENROUTER_API_KEY)`) : h.reachable ? `— run: ollama pull ${m}` : "— Ollama not running");
        const at = h.cloud ? ` · ${h.cloud}` : " · this PC";
        push(`      accuracy core ............. ${shortName(h.model)} ${h.reachable ? "✓" : missing(h.model)}${at}`);
        push(`      reasoning core ............ ${!h.thinking ? "off" : `${shortName(h.thinkModel)} ${h.thinkReady ? "✓" : missing(h.thinkModel)}`}`);
        if (h.credits !== null) push(`      credit .................... ${"$"}${h.credits.toFixed(2)} left`);
        if (h.localFallback) push(`      offline backup ............ ${h.localFallback.model} ${h.localFallback.ready ? "✓ · this PC" : "— install Ollama + ollama pull hermes3"}`);
        if (s.brains.claude.available) push(`      claude (optional) ......... ${s.brains.claude.model} ✓`);
      }
      await new Promise((r) => setTimeout(r, 220));
      if (s) {
        push(`MEM   cortex .................... ${s.memory.facts} memories · ${s.memory.corrections} corrections`);
        await new Promise((r) => setTimeout(r, 200));
        push(`NET   connectors ................ ${s.connectors.filter((c) => c.status === "online").length}/${s.connectors.length} online`);
        await new Promise((r) => setTimeout(r, 200));
      }
      push(`AUDIO voice I/O ................. ${speechSupported() ? "ready" : "text only (use Chrome/Edge for voice)"}`);
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        // Voices load asynchronously; give the browser a moment, then show which voice JARVIS will use.
        let voices = window.speechSynthesis.getVoices();
        for (let i = 0; i < 10 && !voices.length; i++) {
          await new Promise((r) => setTimeout(r, 150));
          voices = window.speechSynthesis.getVoices();
        }
        const en = pickBestVoice(voices, "en");
        const ar = pickBestVoice(voices, "ar");
        const human = (v: SpeechSynthesisVoice | null) => Boolean(v && /natural|neural|online/i.test(v.name));
        push(`      voice ..................... ${en ? en.name.replace(/ - English.*$/, "") : "none"}${human(en) ? " (natural)" : " — robotic: open JARVIS in Microsoft Edge for natural voices"}`);
        push(`      arabic voice .............. ${ar ? ar.name.replace(/ - Arabic.*$/, "") : "none installed"}${ar && !human(ar) ? " — robotic" : ""}`);
      }
      if (!cancelled) setPhase((p) => (p === "boot" ? "ready" : p));
    })();

    const tick = () => setClock(new Date().toLocaleTimeString("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    tick();
    const clockTimer = window.setInterval(tick, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(clockTimer);
      core?.dispose();
      coreRef.current = null;
      voiceRef.current?.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Saved only after loading: in development React mounts twice, and saving the first render's defaults made the
  // second mount read them back, so a reload in `npm run dev` lost every setting.
  useEffect(() => {
    if (prefsLoaded) store.set(PREF_STORE, savePrefs({ mode, lang, muted, brain, voice: voicePrefs }));
  }, [prefsLoaded, mode, lang, muted, brain, voicePrefs]);

  // Voice choices on this device, best (natural, male) first; applied to the live voice whenever they change.
  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const load = () => {
      const all = window.speechSynthesis.getVoices();
      setVoiceList({ en: rankVoices(all, "en").map((v) => v.name), ar: rankVoices(all, "ar").map((v) => v.name) });
    };
    load();
    window.speechSynthesis.addEventListener?.("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener?.("voiceschanged", load);
  }, []);
  useEffect(() => {
    const v = voiceRef.current;
    if (!v) return;
    v.rate = voicePrefs.rate;
    v.useNeural = voicePrefs.jarvis !== false;
    v.setVoice("en", voicePrefs.en);
    v.setVoice("ar", voicePrefs.ar);
  }, [voicePrefs]);

  // What needs you: refreshed on engage and every 10 minutes (no model calls, so it costs nothing).
  const loadAttention = useCallback(
    async (fresh = false): Promise<AttentionView | null> => {
      const res = await fetch(`/api/brain/attention${fresh ? "?fresh=1" : ""}`, { headers: headers(), cache: "no-store" }).catch(() => null);
      if (!res?.ok) return null;
      const a = (await res.json()) as AttentionView;
      setAttention(a);
      if (a.items.length) setLeftTab("attention");
      return a;
    },
    [headers],
  );
  useEffect(() => {
    if (phase !== "live") return;
    const id = window.setInterval(() => void loadAttention(true), 10 * 60_000);
    return () => window.clearInterval(id);
  }, [phase, loadAttention]);

  /** Connector labels follow the 3D nodes — positioned directly in the DOM each frame (no React renders). */
  const renderLabels = useCallback((labels: LabelPos[]) => {
    const host = labelsRef.current;
    if (!host) return;
    for (const l of labels) {
      let el = host.querySelector<HTMLDivElement>(`[data-id="${CSS.escape(l.id)}"]`);
      if (!el) {
        el = document.createElement("div");
        el.dataset.id = l.id;
        el.className = "jv-node-label";
        el.innerHTML = `<i></i><span></span>`;
        host.appendChild(el);
      }
      el.dataset.status = l.status;
      el.querySelector("span")!.textContent = l.label;
      const near = l.depth < 6.4;
      el.style.transform = `translate(${l.x}vw, ${l.y}vh) translate(-50%, -160%) scale(${near ? 1 : 0.86})`;
      el.style.opacity = String((near ? 0.95 : 0.45) + l.flash * 0.5);
      el.classList.toggle("is-flash", l.flash > 0.05);
    }
    for (const el of Array.from(host.children) as HTMLElement[]) if (!labels.some((l) => l.id === el.dataset.id)) el.remove();
  }, []);

  // ── orb state & audio level ──────────────────────────────────────────────
  const coreState: CoreState = speaking ? "speaking" : busy ? "thinking" : listening ? "listening" : "idle";
  useEffect(() => coreRef.current?.setState(coreState), [coreState]);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const v = voiceRef.current;
      coreRef.current?.setLevel(v ? v.level() * (speaking || listening ? 1 : 0.2) : 0);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [speaking, listening]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: "smooth" });
  }, [turns.length]);
  /** Keeps the newest line in view while text streams in — only when the reader is already at the bottom. */
  const followLog = useCallback(() => {
    const el = logRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 140) el.scrollTop = el.scrollHeight;
  }, []);

  // ── the conversation ─────────────────────────────────────────────────────
  const patchTurn = (id: string, fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));

  const send = useCallback(
    async (text: string) => {
      const q = text.trim();
      if (!q) return;
      // "Jarvis, Arabic" / "كلمني عربي" / "Jarvis, English": switch the microphone (and so the voice) here, without the
      // brain — the English recogniser can't write Arabic, so saying Arabic to it would never switch on its own.
      const switchTo = languageCommand(q);
      if (switchTo) {
        abortRef.current?.abort();
        abortRef.current = null;
        setBusy(false);
        setStage(null);
        setInterim("");
        setLang(switchTo === "ar" ? "ar-EG" : "en-US");
        const line = LANGUAGE_SWITCH_LINE[switchTo];
        setTurns((ts) => [
          ...ts.filter((t) => !t.pending),
          { id: uid(), role: "user", text: q, thought: "", tools: [], actions: [] },
          { id: uid(), role: "assistant", text: line, thought: "", tools: [], actions: [] },
        ]);
        const v = voiceRef.current;
        if (v) {
          v.cancelSpeech();
          v.feed(line); // Arabic text is spoken by Shakir, English by Ryan
          v.flush(true); // then listen for the next request without the wake word
        }
        return;
      }
      // The microphone follows the language you clearly used: Arabic script → Arabic, English → English, otherwise unchanged.
      setLang((l) => nextListenLang(l, q));
      abortRef.current?.abort();
      voiceRef.current?.cancelSpeech();
      const ac = new AbortController();
      abortRef.current = ac;
      const user: Turn = { id: uid(), role: "user", text: q, thought: "", tools: [], actions: [] };
      const reply: Turn = { id: uid(), role: "assistant", text: "", thought: "", tools: [], actions: [], pending: true };
      const history: ChatTurn[] = [...turnsRef.current.filter((t) => !t.pending && t.text), user].map((t) => ({ role: t.role, content: t.text }));
      setTurns((ts) => [...ts.filter((t) => !t.pending), user, reply]);
      setBusy(true);
      setInterim("");
      setStage("capture");
      setStagesDone(new Set<Stage>(["capture"]));

      const markStage = (s: Stage) => {
        setStage(s);
        setStagesDone((d) => new Set(d).add(s));
      };
      const onEvent = (e: BrainEvent) => {
        switch (e.type) {
          case "stage":
            markStage(e.stage);
            break;
          case "thinking":
            patchTurn(reply.id, (t) => ({ ...t, thought: (t.thought + e.text).slice(-4000) }));
            break;
          case "tool":
            coreRef.current?.pulse(e.connector);
            patchTurn(reply.id, (t) => {
              const exists = t.tools.some((x) => x.id === e.id);
              return { ...t, tools: exists ? t.tools.map((x) => (x.id === e.id ? { ...x, status: e.status, summary: e.summary ?? x.summary } : x)) : [...t.tools, { id: e.id, name: e.name, connector: e.connector, status: e.status, summary: e.summary }] };
            });
            break;
          case "text":
            voiceRef.current?.feed(e.text);
            patchTurn(reply.id, (t) => ({ ...t, text: t.text + e.text }));
            break;
          case "ack":
            voiceRef.current?.say(e.text);
            patchTurn(reply.id, (t) => ({ ...t, ack: e.text }));
            break;
          case "action":
            markStage("gate");
            patchTurn(reply.id, (t) => ({ ...t, actions: [...t.actions, { url: e.url, label: e.label }] }));
            break;
          case "done":
            patchTurn(reply.id, (t) => ({ ...t, pending: false, mode: e.mode, servedBy: e.servedBy, brain: e.brain }));
            break;
          case "notice":
            flash(e.text);
            patchTurn(reply.id, (t) => ({ ...t, notice: e.text }));
            break;
          case "error":
            voiceRef.current?.feed(` ${e.message}`);
            patchTurn(reply.id, (t) => ({ ...t, pending: false, text: t.text ? `${t.text}\n\n⚠ ${e.message}` : e.message }));
            break;
        }
      };

      try {
        const res = await fetch("/api/brain", { method: "POST", headers: headers(), body: JSON.stringify({ messages: history, brain: brainRef.current }), signal: ac.signal });
        if (res.status === 401 || res.status === 403) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          setAccessIssue({ code: res.status, message: body.error ?? "Access denied" });
          throw new Error(body.error ?? "Access denied");
        }
        if (!res.ok || !res.body) throw new Error(`Core returned ${res.status}`);
        const parse = createSSEParser(onEvent);
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parse(value);
        }
        voiceRef.current?.flush();
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          onEvent({ type: "error", message: (err as Error).message || "Connection to the core failed." });
          if (abortRef.current === ac) voiceRef.current?.flush();
        }
      } finally {
        if (abortRef.current === ac) {
          abortRef.current = null;
          setBusy(false);
          setStage(null);
          patchTurn(reply.id, (t) => ({ ...t, pending: false }));
          void loadStatus();
        }
      }
    },
    [headers, loadStatus, flash],
  );

  const sendRef = useRef(send);
  sendRef.current = send;

  // ── voice wiring ─────────────────────────────────────────────────────────
  const ensureVoice = useCallback(() => {
    if (voiceRef.current) return voiceRef.current;
    const v = new VoiceIO({
      onInterim: (t) => setInterim(t),
      onCommand: (t) => void sendRef.current(t),
      onWake: () => {
        coreRef.current?.wake();
        setInterim("Listening…");
      },
      onBargeIn: () => {
        abortRef.current?.abort();
        coreRef.current?.wake();
      },
      onListening: setListening,
      onSpeaking: setSpeaking,
      onError: flash,
    }, {
      // JARVIS's own voice, synthesised by this server; any failure falls back to the browser voice.
      fetchAudio: async (text, l, rate) => {
        const res = await fetch("/api/brain/tts", { method: "POST", headers: headers(), body: JSON.stringify({ text, lang: l, rate }) });
        if (!res.ok) throw new Error(`voice ${res.status}`);
        return res.arrayBuffer();
      },
    });
    voiceRef.current = v;
    return v;
  }, [flash, headers]);

  useEffect(() => {
    const v = voiceRef.current;
    if (!v) return;
    v.mode = mode;
    v.muted = muted;
    if (muted) v.cancelSpeech();
  }, [mode, muted]);
  useEffect(() => voiceRef.current?.setLang(lang), [lang]);

  const initialize = useCallback(async () => {
    const v = ensureVoice();
    v.mode = mode;
    v.muted = muted;
    v.lang = lang;
    v.rate = voicePrefs.rate;
    v.useNeural = voicePrefs.jarvis !== false;
    v.setVoice("en", voicePrefs.en);
    v.setVoice("ar", voicePrefs.ar);
    setPhase("live");
    coreRef.current?.wake();
    if (speechSupported()) await v.start();
    // Ask the server again: the boot-time status may be stale (e.g. a slow first check of the cloud).
    const fresh = (await loadStatus()) ?? status;
    const a = await loadAttention(true);
    const brief = a && a.items.length ? (lang.startsWith("ar") ? a.briefing.ar : a.briefing.en) : "";
    const g = `${greeting(lang, fresh?.mode !== "live", fresh?.user)}${brief ? ` ${brief}` : ""}`;
    setTurns((ts) => (ts.length ? ts : [{ id: uid(), role: "assistant", text: g, thought: "", tools: [], actions: [] }]));
    v.feed(g);
    v.flush(false); // after the greeting, wait for "Jarvis" — don't treat room noise as a question
  }, [ensureVoice, mode, muted, lang, status, loadStatus, loadAttention, voicePrefs]);

  const talkNow = useCallback(() => {
    const v = ensureVoice();
    if (v.isSpeaking) {
      v.cancelSpeech();
      abortRef.current?.abort();
    }
    v.openFollowUp(12000);
    coreRef.current?.wake();
    setInterim("Listening…");
  }, [ensureVoice]);

  // keyboard: Space talk · Esc stop · / type · M mute
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.tagName === "INPUT" || (e.target as HTMLElement)?.tagName === "TEXTAREA";
      if (e.key === "Escape") {
        voiceRef.current?.cancelSpeech();
        abortRef.current?.abort();
        setMemoryOpen(false);
        (e.target as HTMLElement)?.blur?.();
        return;
      }
      if (typing || phase !== "live") return;
      if (e.key === " ") {
        e.preventDefault();
        talkNow();
      } else if (e.key === "/") {
        e.preventDefault();
        inputRef.current?.focus();
      } else if (e.key.toLowerCase() === "m") setMuted((m) => !m);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, talkNow]);

  // ── feedback (the accuracy loop) ─────────────────────────────────────────
  const rate = useCallback(
    async (turn: Turn, rating: "up" | "down", note = "") => {
      const idx = turnsRef.current.findIndex((t) => t.id === turn.id);
      const question = [...turnsRef.current.slice(0, idx)].reverse().find((t) => t.role === "user")?.text ?? "";
      patchTurn(turn.id, (t) => ({ ...t, rating }));
      if (rating === "down" && !note) return; // wait for the correction text
      const res = await fetch("/api/brain/feedback", { method: "POST", headers: headers(), body: JSON.stringify({ rating, question, answer: turn.text, note }) }).catch(() => null);
      if (res?.ok) {
        patchTurn(turn.id, (t) => ({ ...t, learned: true }));
        flash(rating === "up" ? "Feedback stored." : "Correction learned — JARVIS will use it from now on.");
        void loadStatus();
      } else flash("Could not store feedback.");
    },
    [headers, flash, loadStatus],
  );

  const openMemory = useCallback(async () => {
    setMemoryOpen(true);
    const res = await fetch("/api/brain/memory", { headers: headers(), cache: "no-store" }).catch(() => null);
    if (res?.ok) setMemory(await res.json());
  }, [headers]);

  const forget = useCallback(
    async (id: string) => {
      await fetch(`/api/brain/memory?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: headers() }).catch(() => null);
      setMemory((m) => (m ? { ...m, items: m.items.filter((i) => i.id !== id) } : m));
      void loadStatus();
    },
    [headers, loadStatus],
  );

  const activeBrain: BrainKind = !status ? "demo" : brain === "claude" && status.brains.claude.available ? "claude" : brain === "hermes" && status.brains.hermes.reachable ? "hermes" : status.defaultBrain;
  const lastAssistant = [...turns].reverse().find((t) => t.role === "assistant");
  const caption = interim || (busy && lastAssistant?.pending ? (lastAssistant.text ? lastAssistant.text.split(/(?<=[.!?؟])\s/).slice(-1)[0] : (lastAssistant.ack ?? "")) : "");
  const online = status?.connectors.filter((c) => c.status === "online").length ?? 0;
  const rtl = lang.startsWith("ar");

  return (
    <div className={`jv-root jv-${coreState} ${phase === "live" ? "is-live" : ""}`}>
      <canvas ref={canvasRef} className="jv-canvas" aria-hidden />
      {glFailed && <div className="jv-fallback-orb" aria-hidden />}
      <div ref={arcsRef} className="jv-arcs" aria-hidden>
        <svg viewBox="0 0 200 200">
          <circle className="a1" cx="100" cy="100" r="96" />
          <circle className="a2" cx="100" cy="100" r="90" />
          <circle className="a3" cx="100" cy="100" r="84" />
          <circle className="a4" cx="100" cy="100" r="99" />
          <g className="ticks">
            {Array.from({ length: 72 }, (_, i) => (
              <line key={i} x1="100" y1="2" x2="100" y2={i % 6 === 0 ? 8 : 5} transform={`rotate(${i * 5} 100 100)`} />
            ))}
          </g>
        </svg>
      </div>
      <div ref={labelsRef} className="jv-labels" aria-hidden />
      <BinaryRain />
      <div className="jv-vignette" aria-hidden />

      {/* corner HUD */}
      <header className="jv-top">
        <div className="jv-brand">
          <span className="jv-logo">J.A.R.V.I.S</span>
          <span className="jv-sub">Neural Core · personal intelligence</span>
        </div>
        <div className="jv-top-right">
          <span
            className={`jv-badge ${activeBrain === "demo" ? "is-demo" : "is-live"}`}
            title={activeBrain === "claude" ? `Claude · ${status?.brains.claude.model} · effort ${status?.effort} — most accurate` : activeBrain === "hermes" ? `Hermes · ${status?.brains.hermes.model} on ${status?.brains.hermes.endpoint} — free` : "No brain configured — local intents only"}
          >
            {status
              ? activeBrain === "demo"
                ? "DEMO MODE"
                : activeBrain === "hermes"
                  ? `LIVE · ${status.brains.hermes.thinking && status.brains.hermes.thinkModel !== status.brains.hermes.model ? `${shortName(status.brains.hermes.thinkModel)} → ${shortName(status.brains.hermes.model)}` : `${shortName(status.brains.hermes.model)}${status.brains.hermes.thinking ? " · dual core" : ""}`}`
                  : `LIVE · ${status.brains.claude.model}`
              : "OFFLINE"}
          </span>
          <span className="jv-clock">{clock} CAI</span>
          <nav className="jv-modules" aria-label="Modules">
            <Link href="/air" title="JARVIS Air — control your computer with hand gestures">
              Air
            </Link>
            <Link href="/event" title="Event experience mode for LED walls">
              Event
            </Link>
          </nav>
        </div>
      </header>

      <aside className={`jv-systems ${showSystems ? "is-open" : ""}`} aria-label="Systems">
        <div className="jv-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={leftTab === "attention"} className={leftTab === "attention" ? "is-on" : ""} onClick={() => setLeftTab("attention")}>
            Needs you {attention && attention.items.length > 0 && <b>{attention.items.length}</b>}
          </button>
          <button type="button" role="tab" aria-selected={leftTab === "systems"} className={leftTab === "systems" ? "is-on" : ""} onClick={() => setLeftTab("systems")}>
            Systems
          </button>
        </div>
        {leftTab === "attention" ? (
          <div className="jv-attention">
            {!attention ? (
              <p className="jv-empty">{phase === "live" ? "Checking your work…" : "Engage to see what needs you."}</p>
            ) : attention.items.length === 0 ? (
              <p className="jv-empty">Nothing urgent. Connect GitHub and Notion in .env.local so I can watch more of your work.</p>
            ) : (
              <ul>
                {attention.items.slice(0, 8).map((it, i) => (
                  <li key={it.id} data-source={it.source} style={{ animationDelay: `${i * 70}ms` }}>
                    <i data-p={it.priority >= 80 ? "high" : it.priority >= 55 ? "mid" : "low"} />
                    <div>
                      <span dir="auto">{it.title}</span>
                      <small>
                        {it.source} · {it.detail}
                      </small>
                      <div className="jv-att-actions">
                        <button type="button" onClick={() => void send(it.ask)}>
                          Ask JARVIS
                        </button>
                        {it.url && (
                          <a href={it.url} target="_blank" rel="noopener noreferrer">
                            Open ↗
                          </a>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {attention && attention.sources.some((s) => !s.ok) && (
              <details className="jv-setup">
                <summary>Not connected: {attention.sources.filter((s) => !s.ok).map((s) => s.name).join(", ")}</summary>
                {attention.sources
                  .filter((s) => !s.ok)
                  .map((s) => (
                    <p key={s.name}>
                      {s.name}: {s.error}
                    </p>
                  ))}
              </details>
            )}
            <button type="button" className="jv-link" onClick={() => void loadAttention(true)}>
              Refresh ↻
            </button>
          </div>
        ) : (
        <>
        <div className="jv-panel-title">
          Systems <em>{status ? `${online}/${status.connectors.length}` : "—"}</em>
        </div>
        <ul>
          {(status?.connectors ?? []).map((c: ConnectorInfo) => (
            <li key={c.id} data-status={c.status} title={c.detail}>
              <i />
              <span>{c.label}</span>
              <small>{c.status === "online" ? c.detail : c.status === "needs-setup" ? "setup" : "offline"}</small>
            </li>
          ))}
        </ul>
        {status && (
          <div className="jv-mem">
            <div>
              <b>{status.memory.facts}</b> memories
            </div>
            <div>
              <b>{status.memory.corrections}</b> corrections
            </div>
            <div>
              <b>{status.memory.tasks}</b> open tasks
            </div>
            <button type="button" className="jv-link" onClick={openMemory}>
              Inspect memory →
            </button>
            {status.storage === "ephemeral" && <p className="jv-warn">Memory resets on this host. Set JARVIS_DATA_DIR for persistence.</p>}
          </div>
        )}
        </>
        )}
      </aside>

      {/* transcript */}
      <section className={`jv-log ${showLog ? "is-open" : ""}`} aria-label="Conversation">
        <div className="jv-panel-title">
          Transcript <em>{turns.filter((t) => t.role === "user").length}</em>
        </div>
        <div className="jv-log-scroll" ref={logRef}>
          {turns.length === 0 && <p className="jv-empty">Say “Jarvis…” or type below. Try “what's my status?”, “remember that my client meeting is on Sunday”, or “what do you know about me?”</p>}
          {turns.map((t) => (
            <article key={t.id} className={`jv-msg jv-${t.role} ${t.pending ? "is-pending" : ""}`}>
              {t.role === "assistant" && t.tools.length > 0 && (
                <div className="jv-tools">
                  {t.tools.map((x) => (
                    <span key={x.id} className={`jv-tool is-${x.status}`}>
                      {x.connector} · {x.summary ?? x.name}
                    </span>
                  ))}
                </div>
              )}
              <p dir="auto">{t.text ? t.role === "assistant" ? <SmoothText text={t.text} live={Boolean(t.pending)} onGrow={followLog} /> : t.text : t.pending ? "…" : ""}</p>
              {t.actions.map((a) => (
                <a key={a.url} className="jv-action" href={a.url} target="_blank" rel="noopener noreferrer">
                  {a.label} ↗
                </a>
              ))}
              {t.role === "assistant" && !t.pending && t.text && turns.indexOf(t) > 0 && (
                <div className="jv-rate">
                  {t.thought && (
                    <details>
                      <summary>reasoning</summary>
                      <pre>{t.thought}</pre>
                    </details>
                  )}
                  {(t.servedBy || t.brain) && <small title={t.notice ?? "Brain that answered"}>via {t.servedBy ?? (t.brain === "hermes" ? status?.brains.hermes.model ?? "hermes" : t.brain === "claude" ? "claude" : "demo")}</small>}
                  {!t.learned ? (
                    <>
                      <button type="button" aria-label="Good answer" className={t.rating === "up" ? "is-on" : ""} onClick={() => rate(t, "up")}>
                        ▲
                      </button>
                      <button type="button" aria-label="Wrong answer — correct it" className={t.rating === "down" ? "is-on" : ""} onClick={() => rate(t, "down")}>
                        ▼
                      </button>
                    </>
                  ) : (
                    <small className="jv-learned">learned ✓</small>
                  )}
                  {t.rating === "down" && !t.learned && (
                    <form
                      className="jv-correct"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const note = String(new FormData(e.currentTarget).get("note") ?? "").trim();
                        if (note) void rate(t, "down", note);
                      }}
                    >
                      <input name="note" placeholder="What's the correct answer?" autoFocus maxLength={2000} />
                      <button type="submit">Teach</button>
                    </form>
                  )}
                </div>
              )}
            </article>
          ))}
        </div>
      </section>

      {/* thought trace + caption */}
      <div className="jv-center" aria-live="polite">
        <div className="jv-state">{coreState === "idle" ? (phase === "live" ? (mode === "wake" ? "SAY “JARVIS”" : "LISTENING FREELY") : "STANDBY") : coreState.toUpperCase()}</div>
        {caption && (
          <div className="jv-caption" dir="auto">
            {caption}
          </div>
        )}
      </div>

      {/* pipeline */}
      <ol className="jv-pipeline" aria-label="Processing pipeline">
        {STAGES.map((s, i) => (
          <li key={s.id} className={`${stage === s.id ? "is-active" : ""} ${stagesDone.has(s.id) ? "is-done" : ""}`}>
            <span className="jv-dot" />
            <b>
              {String(i + 1).padStart(2, "0")} {s.label}
            </b>
            <small>{s.hint}</small>
          </li>
        ))}
      </ol>

      {/* command bar */}
      {phase === "live" && (
        <form
          className="jv-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
            setInput("");
          }}
        >
          <button type="button" className={`jv-mic ${listening ? "is-on" : ""}`} onClick={talkNow} title="Talk now (Space)" aria-label="Talk now">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
              <path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
            </svg>
          </button>
          <input ref={inputRef} value={input} onChange={(e) => setInput(e.target.value)} placeholder={voiceOk ? "Speak, or type a command…  ( / )" : "Type a command…"} dir="auto" aria-label="Command" />
          <div className="jv-toggles">
            {status?.brains.claude.available && (
            <button
              type="button"
              className="jv-brain"
              data-brain={brain}
              onClick={() => setBrain((b) => (b === "auto" ? "claude" : b === "claude" ? "hermes" : "auto"))}
              title="Brain: Auto (Claude if available, Hermes otherwise) · Claude (most accurate) · Hermes (free, on this machine)"
            >
              {brain === "auto" ? "Auto" : brain === "claude" ? "Claude" : "Hermes"}
              <i>{brain === "auto" ? (activeBrain === "demo" ? "demo" : activeBrain) : brain === "claude" ? "paid" : "free"}</i>
            </button>
            )}
            <button type="button" onClick={() => setMode((m) => (m === "wake" ? "open" : "wake"))} title="Wake word: only respond to “Jarvis…”. Conversation: respond to everything.">
              {mode === "wake" ? "Wake word" : "Conversation"}
            </button>
            <button type="button" onClick={() => setLang((l) => (l === "en-US" ? "ar-EG" : "en-US"))} title="The language you speak to JARVIS (the microphone listens for this language)">
              🎙 {lang.startsWith("en") ? "EN" : "عربي"}
            </button>
            <button type="button" className={muted ? "is-off" : ""} onClick={() => setMuted((m) => !m)} title="Voice replies (M)">
              {muted ? "Muted" : "Voice"}
            </button>
            <button type="button" className={settingsOpen ? "is-on" : ""} onClick={() => setSettingsOpen((o) => !o)} title="Voice settings" aria-label="Voice settings">
              ⚙
            </button>
          </div>
          {settingsOpen && (
            <div className="jv-settings" role="dialog" aria-label="Voice settings">
              <div className="jv-panel-title">Voice</div>
              <label>
                <span>Voice engine</span>
                <select value={voicePrefs.jarvis === false ? "browser" : "jarvis"} onChange={(e) => setVoicePrefs((p) => ({ ...p, jarvis: e.target.value === "jarvis" }))}>
                  <option value="jarvis">JARVIS voice (Ryan / Shakir, studio tone)</option>
                  <option value="browser">Browser voices (pick below)</option>
                </select>
              </label>
              {(["en", "ar"] as const).map((l) => (
                <label key={l}>
                  <span>{l === "en" ? "English voice" : "Arabic voice"}</span>
                  <select value={voicePrefs[l] ?? ""} onChange={(e) => setVoicePrefs((p) => ({ ...p, [l]: e.target.value || null }))}>
                    <option value="">Automatic — {voiceList[l][0] ? voiceList[l][0].replace(/ - .*$/, "") : "none"}</option>
                    {voiceList[l].map((n) => (
                      <option key={n} value={n}>
                        {n.replace(/ - .*$/, "")}
                        {isNaturalVoice(n) ? " · natural" : ""}
                        {isMaleVoice(n) ? " · male" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <label>
                <span>Speed {voicePrefs.rate.toFixed(2)}×</span>
                <input type="range" min={0.85} max={1.25} step={0.05} value={voicePrefs.rate} onChange={(e) => setVoicePrefs((p) => ({ ...p, rate: Number(e.target.value) }))} />
              </label>
              <div className="jv-settings-row">
                <button type="button" onClick={() => ensureVoice().preview(lang.startsWith("ar") ? "تحت أمرك يا فندم. كل الأنظمة شغالة." : "At your service, sir. All systems are online.")}>
                  ▶ Test voice
                </button>
                <button type="button" onClick={() => setSettingsOpen(false)}>
                  Done
                </button>
              </div>
              {!voiceList.en.some(isNaturalVoice) && <p className="jv-warn">Only robotic voices on this browser. Open JARVIS in Microsoft Edge for natural voices (Ryan, Thomas, Shakir).</p>}
            </div>
          )}
        </form>
      )}

      <div className="jv-mobile-tabs">
        <button type="button" onClick={() => (setShowSystems((s) => !s), setShowLog(false))}>
          Systems
        </button>
        <button type="button" onClick={() => (setShowLog((s) => !s), setShowSystems(false))}>
          Transcript
        </button>
      </div>

      {/* boot overlay */}
      {phase !== "live" && (
        <div className="jv-boot">
          <div className="jv-boot-box">
            <div className="jv-boot-logo">J.A.R.V.I.S</div>
            <div className="jv-boot-sub">Just A Rather Very Intelligent System</div>
            <pre className="jv-boot-log">{bootLines.join("\n")}</pre>
            {accessIssue ? (
              accessIssue.code === 401 ? (
                <form
                  className="jv-key"
                  onSubmit={(e) => {
                    e.preventDefault();
                    store.set(KEY_STORE, keyDraft.trim());
                    void loadStatus();
                  }}
                >
                  <input type="password" value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} placeholder="Access key" autoFocus />
                  <button type="submit">Unlock</button>
                </form>
              ) : (
                <p className="jv-warn">{accessIssue.message}</p>
              )
            ) : (
              <button type="button" className="jv-init" disabled={phase === "boot"} onClick={() => void initialize()}>
                {phase === "boot" ? "INITIALIZING…" : "ENGAGE"}
              </button>
            )}
            <p className="jv-boot-hint">Microphone is used for speech recognition in your browser. Nothing is recorded.</p>
          </div>
        </div>
      )}

      {memoryOpen && (
        <div className="jv-drawer" role="dialog" aria-label="Memory" onClick={(e) => e.target === e.currentTarget && setMemoryOpen(false)}>
          <div className="jv-drawer-box">
            <div className="jv-panel-title">
              Memory cortex
              <button type="button" className="jv-link" onClick={() => setMemoryOpen(false)}>
                close ✕
              </button>
            </div>
            {!memory ? (
              <p className="jv-empty">Loading…</p>
            ) : (
              <>
                {memory.items.length === 0 && <p className="jv-empty">Nothing yet. Tell JARVIS about yourself — it saves what matters.</p>}
                <ul className="jv-mem-list">
                  {memory.items.map((m) => (
                    <li key={m.id} data-kind={m.kind}>
                      <em>{m.kind}</em>
                      <span>{m.text}</span>
                      <button type="button" onClick={() => void forget(m.id)} aria-label="Forget">
                        forget
                      </button>
                    </li>
                  ))}
                </ul>
                {memory.tasks.length > 0 && (
                  <>
                    <div className="jv-panel-title">Tasks</div>
                    <ul className="jv-mem-list">
                      {memory.tasks.map((t) => (
                        <li key={t.id} className={t.done ? "is-done" : ""}>
                          <em>{t.done ? "done" : "open"}</em>
                          <span>{t.text}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {toast && <div className="jv-toast">{toast}</div>}
    </div>
  );
}
