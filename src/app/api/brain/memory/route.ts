import { checkAccess, loadConfig } from "@/brain/server/config";
import { MemoryStore } from "@/brain/server/memory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET — everything JARVIS remembers (memory items + tasks), so the user can inspect it. */
export async function GET(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const doc = await new MemoryStore(cfg.dataDir).read();
  return Response.json({ items: doc.items.slice().reverse(), tasks: doc.tasks.slice().reverse() }, { headers: { "cache-control": "no-store" } });
}

/** DELETE ?id=m_… — forget one memory. */
export async function DELETE(req: Request) {
  const cfg = loadConfig();
  const access = checkAccess(cfg, req.headers);
  if (!access.ok) return Response.json({ error: access.reason }, { status: access.status });
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (!/^m_[a-z0-9-]{4,}$/i.test(id)) return Response.json({ error: "Invalid id" }, { status: 400 });
  return Response.json({ deleted: await new MemoryStore(cfg.dataDir).forget(id) });
}
