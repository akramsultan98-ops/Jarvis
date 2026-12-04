import { z } from "zod";
import { checkAccess, loadConfig } from "@/brain/server/config";
import { synthesize } from "@/brain/server/tts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  text: z.string().min(1).max(1200),
  lang: z.enum(["en", "ar"]),
  rate: z.number().min(0.8).max(1.3).default(1),
});

/** POST /api/brain/tts — one spoken piece in JARVIS's voice (audio/mpeg). 502 = use the browser's voice. */
export async function POST(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400 });
  try {
    const audio = await synthesize(parsed.data.text, parsed.data.lang, parsed.data.rate);
    return new Response(new Uint8Array(audio), { headers: { "content-type": "audio/mpeg", "cache-control": "no-store" } });
  } catch (err) {
    return Response.json({ error: `Voice service unavailable: ${(err as Error).message.slice(0, 160)}` }, { status: 502 });
  }
}
