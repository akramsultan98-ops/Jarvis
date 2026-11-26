import { z } from "zod";
import { checkAccess, loadConfig } from "@/brain/server/config";
import { MemoryStore } from "@/brain/server/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  rating: z.enum(["up", "down"]),
  question: z.string().max(4000),
  answer: z.string().max(8000),
  note: z.string().max(2000).default(""),
});

/** POST /api/brain/feedback — 👍/👎 on an answer. A 👎 with a note becomes a correction JARVIS obeys from now on. */
export async function POST(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid feedback" }, { status: 400 });
  const r = await new MemoryStore(cfg.dataDir).addFeedback(parsed.data);
  return Response.json({ ok: true, correction: r.correction });
}
