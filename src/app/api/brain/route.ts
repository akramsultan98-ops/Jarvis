import { z } from "zod";
import { checkAccess, loadConfig } from "@/brain/server/config";
import { think } from "@/brain/server/brain";
import { demoThink } from "@/brain/server/demo";
import type { BrainEvent } from "@/brain/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const Body = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(20_000) })).min(1).max(200),
});

/** POST /api/brain — streams the brain's work as Server-Sent Events (one BrainEvent per `data:` line). */
export async function POST(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400 });

  const source = cfg.live ? think(parsed.data.messages, cfg, req.signal) : demoThink(parsed.data.messages, cfg);
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: BrainEvent) => controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
      const beat = setInterval(() => controller.enqueue(enc.encode(": keep-alive\n\n")), 15_000);
      try {
        for await (const e of source) send(e);
      } catch (err) {
        console.error("[jarvis] brain failure", err);
        send({ type: "error", message: "Something went wrong in my core." });
      } finally {
        clearInterval(beat);
        controller.close();
      }
    },
    cancel() {
      void source.return(undefined);
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
  });
}
