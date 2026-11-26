import { checkAccess, loadConfig } from "@/brain/server/config";
import { MemoryStore } from "@/brain/server/memory";
import { connectorCatalog } from "@/brain/server/tools";
import type { BrainStatus } from "@/brain/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason, protected: Boolean(cfg.accessToken) }, { status: access.status });
  const doc = await new MemoryStore(cfg.dataDir).read();
  const status: BrainStatus = {
    mode: cfg.live ? "live" : "demo",
    model: cfg.model,
    effort: cfg.effort,
    connectors: await connectorCatalog(cfg),
    memory: {
      facts: doc.items.filter((i) => i.kind !== "correction").length,
      corrections: doc.items.filter((i) => i.kind === "correction").length,
      tasks: doc.tasks.filter((t) => !t.done).length,
      feedback: doc.feedback.length,
    },
    storage: cfg.ephemeralStorage ? "ephemeral" : "persistent",
    protected: Boolean(cfg.accessToken),
  };
  return Response.json(status, { headers: { "cache-control": "no-store" } });
}
