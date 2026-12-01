import { promises as fs } from "node:fs";
import path from "node:path";
import { rank } from "../memory.ts";

/**
 * Meetings recorded by Cicada (github.com/wquguru/cicada — live subtitles, interpreting and meeting notes for
 * Teams, Zoom or any call). With Cicada's Settings › General › Save to folder pointed at JARVIS_MEETINGS_DIR,
 * every settled meeting is written there as Markdown with a `cicada: 1` frontmatter. JARVIS reads those files
 * only: it can list, search and quote meetings, and turns their open to-dos into "Needs you" items.
 */

export interface Meeting {
  file: string;
  id: string;
  title: string;
  started: string;
  ended: string;
  minutes: number;
  languages: string[];
  notes: "final" | "draft" | "none";
  body: string;
}

const unquote = (v: string) => {
  const t = v.trim();
  if (t.startsWith('"')) {
    try {
      return JSON.parse(t) as string;
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
};

/** Parses one Cicada export; null for any other Markdown file. */
export function parseMeeting(file: string, text: string): Meeting | null {
  const m = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const fm: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!fm.cicada) return null;
  let languages: string[] = [];
  try {
    languages = JSON.parse(fm.languages ?? "[]") as string[];
  } catch {
    /* keep empty */
  }
  const notes = unquote(fm.notes ?? '"none"');
  return {
    file,
    id: unquote(fm.id ?? `"${file}"`),
    title: unquote(fm.title ?? '""') || path.basename(file, ".md"),
    started: unquote(fm.started ?? '""'),
    ended: unquote(fm.ended ?? '""'),
    minutes: Number(fm.minutes ?? 0) || 0,
    languages,
    notes: notes === "final" || notes === "draft" ? notes : "none",
    body: m[2],
  };
}

/** Open action items ("- [ ] …") written into the meeting notes. */
export function openTodos(meeting: Meeting): string[] {
  return meeting.body
    .split("\n")
    .map((l) => l.match(/^\s*[-*] \[ \] (.+)$/)?.[1]?.trim())
    .filter((t): t is string => Boolean(t))
    .slice(0, 30);
}

/** The notes part of the body (everything before the transcript), for summaries. */
export function notesPart(meeting: Meeting, max = 6000): string {
  const i = meeting.body.search(/^## (Transcript|文字记录|文字記錄|文字起こし|스크립트)/m);
  return (i > 0 ? meeting.body.slice(0, i) : meeting.body).trim().slice(0, max);
}

export async function loadMeetings(dir: string, limit = 200): Promise<Meeting[]> {
  let names: string[] = [];
  try {
    names = (await fs.readdir(dir)).filter((n) => n.toLowerCase().endsWith(".md"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Meetings folder not found: ${dir}`);
    throw err;
  }
  // file names start with the local start time (yyyy-MM-dd HHmm), so name order is time order
  names.sort().reverse();
  const out: Meeting[] = [];
  for (const n of names.slice(0, limit)) {
    const full = path.join(dir, n);
    const st = await fs.stat(full).catch(() => null);
    if (!st?.isFile() || st.size > 3_000_000) continue;
    const m = parseMeeting(n, await fs.readFile(full, "utf8"));
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.started.localeCompare(a.started));
}

export const summary = (m: Meeting) => ({ id: m.id, title: m.title || "(untitled meeting)", started: m.started, minutes: m.minutes, languages: m.languages, notes: m.notes, openTodos: openTodos(m).length, file: m.file });

export async function recentMeetings(dir: string, limit = 10) {
  return (await loadMeetings(dir)).slice(0, limit).map(summary);
}

export async function readMeeting(dir: string, ref: string) {
  const all = await loadMeetings(dir);
  const m = all.find((x) => x.id === ref || x.file === ref) ?? rank(ref, all, (x) => `${x.title} ${x.file}`, 1)[0]?.item;
  if (!m) return null;
  return { ...summary(m), todos: openTodos(m), notes: notesPart(m), transcriptExcerpt: m.body.slice(notesPart(m).length, notesPart(m).length + 4000) };
}

export async function searchMeetings(dir: string, query: string, limit = 5) {
  const all = await loadMeetings(dir);
  return rank(query, all, (m) => `${m.title} ${m.body}`, limit).map(({ item }) => {
    const q = query.toLowerCase().split(/\s+/).find((w) => w.length > 2) ?? "";
    const at = q ? item.body.toLowerCase().indexOf(q) : -1;
    return { ...summary(item), excerpt: at >= 0 ? item.body.slice(Math.max(0, at - 200), at + 400) : notesPart(item, 600) };
  });
}

/** Open to-dos from meetings of the last `days` days. */
export async function meetingAttention(dir: string, now = Date.now(), days = 7) {
  const since = now - days * 86_400_000;
  const out: Array<{ id: string; title: string; detail: string; meeting: string; priority: number }> = [];
  for (const m of await loadMeetings(dir, 60)) {
    const at = Date.parse(m.started);
    if (!Number.isFinite(at) || at < since) continue;
    const ago = Math.max(0, Math.floor((now - at) / 86_400_000));
    openTodos(m).forEach((t, i) =>
      out.push({ id: `meeting-${m.id}-${i}`, title: t, detail: `from "${m.title || "meeting"}" · ${ago === 0 ? "today" : ago === 1 ? "yesterday" : `${ago} days ago`}`, meeting: m.title, priority: Math.max(45, 68 - ago * 3) }),
    );
  }
  return out.slice(0, 12);
}
