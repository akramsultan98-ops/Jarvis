import { checkAccess, loadConfig } from "@/brain/server/config";
import { MemoryStore } from "@/brain/server/memory";
import { gatherAttention } from "@/brain/server/attention";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/brain/attention[?fresh=1] — what needs the user now (tasks, GitHub, Notion). No model calls. */
export async function GET(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const fresh = new URL(req.url).searchParams.get("fresh") === "1";
  const report = await gatherAttention(cfg, new MemoryStore(cfg.dataDir), { fresh });
  return Response.json(report, { headers: { "cache-control": "no-store" } });
}
