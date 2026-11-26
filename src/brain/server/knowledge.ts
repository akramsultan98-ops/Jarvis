import { promises as fs } from "node:fs";
import path from "node:path";
import { rank } from "./memory.ts";

/**
 * Personal knowledge base: a folder of your own notes and documents (Markdown, text, CSV, JSON) that JARVIS
 * can search and quote. Files never leave your server except as the short excerpts a search returns.
 */

export interface Chunk {
  file: string; // relative to the knowledge root
  heading: string;
  text: string;
}

const EXT = new Set([".md", ".markdown", ".txt", ".csv", ".json", ".org", ".rst"]);
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 2_000_000;
const CHUNK = 900;

/** Splits a document into ~900-character passages that keep the nearest Markdown heading for context. */
export function chunkText(file: string, content: string): Chunk[] {
  const out: Chunk[] = [];
  let heading = path.basename(file);
  let buf = "";
  const flush = () => {
    const text = buf.trim();
    if (text) out.push({ file, heading, text });
    buf = "";
  };
  for (const para of content.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const h = para.match(/^#{1,6}\s+(.+)/);
    if (h) {
      flush();
      heading = h[1].trim().slice(0, 120);
    }
    if (buf.length + para.length > CHUNK) flush();
    if (para.length > CHUNK) {
      for (let i = 0; i < para.length; i += CHUNK) out.push({ file, heading, text: para.slice(i, i + CHUNK) });
      continue;
    }
    buf += `${para}\n\n`;
  }
  flush();
  return out;
}

async function walk(root: string, dir: string, files: string[]): Promise<void> {
  if (files.length >= MAX_FILES) return;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(root, full, files);
    else if (entry.isFile() && EXT.has(path.extname(entry.name).toLowerCase())) files.push(full);
    if (files.length >= MAX_FILES) return;
  }
}

let cache: { root: string; at: number; chunks: Chunk[]; files: number } | null = null;

export async function loadKnowledge(root: string): Promise<{ chunks: Chunk[]; files: number }> {
  if (cache && cache.root === root && Date.now() - cache.at < 60_000) return cache;
  const files: string[] = [];
  await walk(root, root, files);
  const chunks: Chunk[] = [];
  for (const f of files) {
    const st = await fs.stat(f);
    if (st.size > MAX_FILE_BYTES) continue;
    chunks.push(...chunkText(path.relative(root, f), await fs.readFile(f, "utf8")));
  }
  cache = { root, at: Date.now(), chunks, files: files.length };
  return cache;
}

export async function searchKnowledge(root: string, query: string, limit = 5): Promise<Array<Chunk & { score: number }>> {
  const { chunks } = await loadKnowledge(root);
  return rank(query, chunks, (c) => `${c.heading} ${c.file} ${c.text}`, limit).map((r) => ({ ...r.item, score: Number(r.score.toFixed(3)) }));
}
