import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

/**
 * JARVIS's own voice: Microsoft neural voices (the ones Edge's "Read aloud" uses), synthesised on this
 * server and played by the page through an audio chain that gives the calm, slightly processed sound of
 * the film's AI. Free, no key. It is not an official API, so the page falls back to the browser's voice
 * whenever this fails.
 */

export const JARVIS_VOICE = {
  en: { name: "en-GB-RyanNeural", locale: "en-GB", pitch: "-6%", rate: "+2%" },
  ar: { name: "ar-EG-ShakirNeural", locale: "ar-EG", pitch: "-2%", rate: "+5%" },
} as const;

export type TtsLang = keyof typeof JARVIS_VOICE;

/** Text is placed inside SSML, so it must never be able to inject markup. */
export function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** What the voice should actually read: no markdown symbols, URLs read as "link", bounded length. */
export function speakableText(text: string, max = 600): string {
  return text
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/[*_`#>|~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Speed multiplier from the voice settings (0.8–1.3) → SSML rate relative to the voice's own rate. */
export function ssmlRate(base: string, multiplier: number): string {
  const b = Number(base.replace("%", "")) || 0;
  const m = Math.round((Math.min(1.3, Math.max(0.8, multiplier)) - 1) * 100);
  const total = b + m;
  return `${total >= 0 ? "+" : ""}${total}%`;
}

const clients = new Map<TtsLang, Promise<MsEdgeTTS>>();

function client(lang: TtsLang): Promise<MsEdgeTTS> {
  let c = clients.get(lang);
  if (!c) {
    c = (async () => {
      const tts = new MsEdgeTTS({ connectionTimeoutMs: 6000, synthesisTimeoutMs: 12000 });
      await tts.setMetadata(JARVIS_VOICE[lang].name, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      return tts;
    })();
    clients.set(lang, c);
    c.catch(() => clients.delete(lang));
  }
  return c;
}

/** MP3 audio of one spoken piece. Throws when the voice service is unreachable. */
export async function synthesize(text: string, lang: TtsLang, rate = 1): Promise<Buffer> {
  const clean = speakableText(text);
  if (!clean) throw new Error("nothing to say");
  const v = JARVIS_VOICE[lang];
  try {
    const tts = await client(lang);
    const { audioStream } = tts.toStream(escapeXml(clean), { pitch: v.pitch, rate: ssmlRate(v.rate, rate) });
    const parts: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      audioStream.on("data", (d: Buffer) => parts.push(d));
      audioStream.on("end", () => resolve());
      audioStream.on("close", () => resolve());
      audioStream.on("error", reject);
    });
    const audio = Buffer.concat(parts);
    if (!audio.length) throw new Error("the voice service returned no audio");
    return audio;
  } catch (err) {
    // A broken connection must not stick: the next request starts a fresh client.
    clients.get(lang)?.then((t) => t.close()).catch(() => {});
    clients.delete(lang);
    throw err;
  }
}
