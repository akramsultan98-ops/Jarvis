import { detectLanguage } from "../client/speech.ts";

/**
 * Small pieces that make JARVIS sound like a person rather than a template: a short spoken acknowledgement
 * while tools run, a nudge to open differently from the last reply, and matching the user's energy.
 * Pure functions (randomness injectable) — unit tested.
 */

type Lang = "ar" | "en";

const ACKS: Record<Lang, Record<string, string[]>> = {
  ar: {
    any: ["ثانية واحدة…", "لحظة كده…", "ماشي، ثانية…", "حاضر، ثانية أشوف…", "طيب، خليني أبص…"],
    mail: ["ثانية أبص على الإيميل…", "لحظة، بشوف البريد…", "خليني أبص في الإيميلات…"],
    calendar: ["ثانية أشوف الكالندر…", "لحظة، ببص على مواعيدك…", "خليني أشوف جدولك…"],
    tasks: ["ثانية أبص على المهام…", "لحظة، بشوف القايمة…", "خليني أشوف المهام…"],
    memory: ["ثانية أفتكر…", "خليني أفتكر كده…", "لحظة، بشوف أنا عارف إيه…"],
    meetings: ["ثانية أراجع الاجتماعات…", "لحظة، ببص على محاضر الاجتماعات…"],
    github: ["لحظة، ببص على GitHub…", "ثانية أشوف GitHub…"],
    notion: ["ثانية أبص في Notion…", "لحظة، بشوف Notion…"],
    n8n: ["لحظة، بشوف الـ workflows…", "ثانية أبص على n8n…"],
    knowledge: ["ثانية أدور في ملفاتك…", "لحظة، بدور في الملاحظات…"],
    attention: ["ثانية أجمعلك المهم…", "لحظة، بشوف إيه اللي محتاجك…"],
  },
  en: {
    any: ["One sec…", "Give me a moment…", "Right, checking…", "On it…", "Let me look…"],
    mail: ["One sec, checking your inbox…", "Let me look at your mail…", "Checking your email…"],
    calendar: ["Let me check your calendar…", "One moment, looking at your schedule…", "Checking your diary…"],
    tasks: ["Checking your list…", "One sec, pulling up your tasks…", "Let me look at your list…"],
    memory: ["Let me think back…", "One sec, checking what I know…", "Let me check my notes…"],
    meetings: ["Let me go through your meetings…", "One sec, checking the meeting notes…"],
    github: ["Checking GitHub…", "One sec, looking at GitHub…"],
    notion: ["Let me look in Notion…", "One sec, checking Notion…"],
    n8n: ["Checking your workflows…", "One sec, looking at n8n…"],
    knowledge: ["Let me search your notes…", "One sec, looking through your files…"],
    attention: ["Let me pull together what needs you…", "One sec, gathering what's urgent…"],
  },
};

/** Tools that finish instantly or speak for themselves: no acknowledgement. */
const SILENT = new Set(["memory_save", "memory_forget", "open_link", "system_status"]);

function topicOf(tool: string): string {
  if (tool === "calendar_upcoming") return "calendar";
  if (tool.startsWith("email_")) return "mail";
  if (tool === "tasks") return "tasks";
  if (tool.startsWith("memory_")) return "memory";
  if (tool.startsWith("meeting")) return "meetings";
  if (tool.startsWith("github_")) return "github";
  if (tool.startsWith("notion_")) return "notion";
  if (tool.startsWith("n8n_")) return "n8n";
  if (tool === "knowledge_search") return "knowledge";
  if (tool === "needs_attention") return "attention";
  return "any";
}

/**
 * A short, natural acknowledgement to speak while tools run, in the user's language, never the same as the
 * previous one. Null when nothing needs saying (instant tools only).
 */
export function ackFor(tools: string[], userText: string, previous: string | null = null, rand: () => number = Math.random): string | null {
  const slow = tools.filter((t) => !SILENT.has(t));
  if (!slow.length) return null;
  const lang: Lang = detectLanguage(userText) === "en" ? "en" : "ar";
  const topics = [...new Set(slow.map(topicOf))];
  const pool = ACKS[lang][topics.length === 1 ? topics[0] : "any"] ?? ACKS[lang].any;
  const options = pool.filter((p) => p !== previous);
  const list = options.length ? options : pool;
  return list[Math.min(list.length - 1, Math.floor(rand() * list.length))];
}

/** The first words of a reply ("تمام يا أكرم", "Right, here's"), lower-cased — used to vary openings. */
export function openerOf(text: string): string {
  const first = text.trim().split(/[.!?؟…\n]/)[0] ?? "";
  const head = first.split(/[,،:—-]/)[0];
  return head.split(/\s+/).filter(Boolean).slice(0, 3).join(" ").toLowerCase();
}

/**
 * One or two lines for the model about THIS turn: open differently from the last reply, and match the user's
 * energy (brief → brief, playful → light, stressed → calm and direct).
 */
export function styleNote(lastUser: string, lastAssistant = ""): string {
  const notes: string[] = ["Keep it to at most three short spoken sentences (about 40 words) unless they asked for detail, a list or an explanation — this is a conversation, not a briefing."];
  const opener = openerOf(lastAssistant);
  if (opener) notes.push(`Your previous reply opened with "${opener}" — open this one differently (or simply answer straight away).`);
  const t = lastUser.trim();
  const words = t.split(/\s+/).filter(Boolean).length;
  if (/(ه{3,}|😂|🤣|lol|haha|hhh|5{3,})/i.test(t) || /!{1,}\s*$/.test(t)) notes.push("They're in a light, upbeat mood — match it, with a touch of humour.");
  else if (/(urgent|asap|quick|بسرعة|ضروري|مستعجل|الحق|حالا|حالاً|مشكلة|زهقت|متضايق|stressed|annoyed)/i.test(t)) notes.push("They sound pressed — be calm, direct and brief; no jokes.");
  else if (words <= 4) notes.push("They were brief — keep the reply short.");
  return notes.join(" ");
}
