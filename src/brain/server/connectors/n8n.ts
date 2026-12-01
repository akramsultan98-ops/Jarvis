/**
 * n8n connector (read-only): your automations and their failures, through the n8n public API
 * (N8N_BASE_URL + N8N_API_KEY — n8n → Settings → n8n API → Create an API key).
 */

type Fetch = typeof fetch;

export interface N8nFailure {
  workflowId: string;
  workflow: string;
  failures: number;
  lastAt: string;
  url: string;
}

export class N8n {
  private base: string;
  private key: string;
  private fetchFn: Fetch;

  constructor(baseUrl: string, apiKey: string, opts: { fetchFn?: Fetch } = {}) {
    this.base = baseUrl.replace(/\/+$/, "");
    this.key = apiKey;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetchFn(`${this.base}/api/v1${path}`, {
      headers: { "x-n8n-api-key": this.key, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (res.status === 401) throw new Error("n8n rejected the API key — check N8N_API_KEY");
    if (!res.ok) throw new Error(`n8n ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
    return (await res.json()) as T;
  }

  async workflows() {
    const r = await this.get<{ data: Array<{ id: string; name: string; active: boolean; updatedAt: string; tags?: Array<{ name: string }> }> }>("/workflows?limit=100");
    return r.data.map((w) => ({ id: w.id, name: w.name, active: w.active, updated: w.updatedAt, tags: (w.tags ?? []).map((t) => t.name), url: `${this.base}/workflow/${w.id}` }));
  }

  /**
   * Failed executions in the last `hours`, grouped per workflow (newest first). A workflow whose latest
   * run succeeded after its last failure has recovered and is left out — old failures are not news.
   */
  async failures(hours = 24, now = Date.now()): Promise<N8nFailure[]> {
    const [ex, wf] = await Promise.all([
      this.get<{ data: Array<{ id: string; workflowId: string; startedAt: string; status?: string }> }>("/executions?status=error&limit=100"),
      this.workflows().catch(() => [] as Array<{ id: string; name: string }>),
    ]);
    const names = new Map(wf.map((w) => [w.id, w.name]));
    const since = now - hours * 3_600_000;
    const groups = new Map<string, N8nFailure>();
    for (const e of ex.data) {
      if (Date.parse(e.startedAt) < since) continue;
      const g = groups.get(e.workflowId) ?? { workflowId: e.workflowId, workflow: names.get(e.workflowId) ?? `workflow ${e.workflowId}`, failures: 0, lastAt: e.startedAt, url: `${this.base}/workflow/${e.workflowId}/executions/${e.id}` };
      g.failures++;
      if (e.startedAt > g.lastAt) {
        g.lastAt = e.startedAt;
        g.url = `${this.base}/workflow/${e.workflowId}/executions/${e.id}`;
      }
      groups.set(e.workflowId, g);
    }
    const open = await Promise.all(
      [...groups.values()].map(async (g) => {
        const ok = await this.get<{ data: Array<{ startedAt: string }> }>(`/executions?workflowId=${encodeURIComponent(g.workflowId)}&status=success&limit=1`).catch(() => ({ data: [] }));
        const lastOk = ok.data[0]?.startedAt;
        return lastOk && lastOk > g.lastAt ? null : g;
      }),
    );
    return open.filter((g): g is N8nFailure => g !== null).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  }
}
