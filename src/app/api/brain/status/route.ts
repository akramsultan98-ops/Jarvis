import { checkAccess, loadConfig } from "@/brain/server/config";
import { MemoryStore } from "@/brain/server/memory";
import { connectorCatalog } from "@/brain/server/tools";
import { hermesStatus } from "@/brain/server/hermes";
import { pickBrain } from "@/brain/server/router";
import type { BrainStatus } from "@/brain/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason, protected: Boolean(cfg.accessToken) }, { status: access.status });
  const doc = await new MemoryStore(cfg.dataDir).read();
  const h = await hermesStatus(cfg);
  const host = new URL(cfg.hermes.baseUrl).hostname;
  const defaultBrain = pickBrain(cfg, "auto", h.up || h.localReady);
  const status: BrainStatus = {
    mode: defaultBrain === "demo" ? "demo" : "live",
    model: defaultBrain === "hermes" ? cfg.hermes.model : cfg.model,
    defaultBrain,
    brains: {
      claude: { available: cfg.live, model: cfg.model },
      hermes: { available: h.modelReady || h.localReady, reachable: h.up, model: cfg.hermes.model, endpoint: host, local: ["localhost", "127.0.0.1"].includes(host), thinkModel: cfg.hermes.thinkModel, thinkReady: h.thinkReady, thinking: cfg.hermes.think, cloud: host === "openrouter.ai" ? "OpenRouter" : null, credits: h.credits, localFallback: cfg.hermes.localFallback ? { model: cfg.hermes.localFallback.model, ready: h.localReady } : null },
    },
    effort: cfg.effort,
    connectors: await connectorCatalog(cfg),
    memory: {
      facts: doc.items.filter((i) => i.kind !== "correction").length,
      corrections: doc.items.filter((i) => i.kind === "correction").length,
      tasks: doc.tasks.filter((t) => !t.done).length,
      feedback: doc.feedback.length,
    },
    storage: cfg.ephemeralStorage ? "ephemeral" : "persistent",
    user: { name: cfg.userName, nameAr: cfg.userNameAr },
    protected: Boolean(cfg.accessToken),
  };
  return Response.json(status, { headers: { "cache-control": "no-store" } });
}
