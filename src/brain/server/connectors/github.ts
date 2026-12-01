/**
 * GitHub connector (read-only). Uses a personal access token (GITHUB_TOKEN) — create a fine-grained token with
 * read-only access to the repositories JARVIS may see. Nothing here writes to GitHub.
 */

const API = "https://api.github.com";

export interface GitHubAttention {
  id: string;
  kind: "review" | "ci" | "issue" | "pr";
  title: string;
  detail: string;
  url: string;
  repo: string;
  ageDays: number;
}

type Fetch = typeof fetch;

/** The service's own error message ("Bad credentials", "Could not find page…"), not the raw JSON. */
async function reason(res: Response): Promise<string> {
  const raw = await res.text().catch(() => "");
  try {
    const j = JSON.parse(raw) as { message?: string };
    if (j.message) return j.message.slice(0, 160);
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 160) || res.statusText;
}

export class GitHub {
  private token: string;
  private fetchFn: Fetch;
  private base: string;
  private login: string | null = null;

  constructor(token: string, opts: { fetchFn?: Fetch; baseUrl?: string } = {}) {
    this.token = token;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.base = opts.baseUrl ?? API;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetchFn(`${this.base}${path}`, {
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "jarvis-neural-core",
      },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${await reason(res)}`);
    return (await res.json()) as T;
  }

  async me(): Promise<string> {
    if (!this.login) this.login = (await this.get<{ login: string }>("/user")).login;
    return this.login;
  }

  /** Repositories you own or belong to, most recently pushed first. */
  async repos(limit = 15) {
    const r = await this.get<Array<{ full_name: string; description: string | null; pushed_at: string; open_issues_count: number; private: boolean; html_url: string; default_branch: string; language: string | null }>>(
      `/user/repos?sort=pushed&per_page=${Math.min(limit, 50)}`,
    );
    return r.map((x) => ({ repo: x.full_name, description: x.description, language: x.language, private: x.private, pushed: x.pushed_at, openIssuesAndPRs: x.open_issues_count, url: x.html_url, defaultBranch: x.default_branch }));
  }

  /** Recent activity of one repository: commits on the default branch, open PRs, latest CI runs. */
  async repoActivity(repo: string) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must look like owner/name");
    const [commits, pulls, runs] = await Promise.all([
      this.get<Array<{ sha: string; commit: { message: string; author: { name: string; date: string } } }>>(`/repos/${repo}/commits?per_page=5`),
      this.get<Array<{ number: number; title: string; user: { login: string }; html_url: string; draft: boolean; updated_at: string }>>(`/repos/${repo}/pulls?state=open&per_page=10`),
      this.get<{ workflow_runs: Array<{ name: string; head_branch: string; status: string; conclusion: string | null; html_url: string; created_at: string }> }>(`/repos/${repo}/actions/runs?per_page=5`).catch(() => ({ workflow_runs: [] })),
    ]);
    return {
      repo,
      recentCommits: commits.map((c) => ({ sha: c.sha.slice(0, 7), message: c.commit.message.split("\n")[0].slice(0, 120), author: c.commit.author.name, date: c.commit.author.date })),
      openPullRequests: pulls.map((p) => ({ number: p.number, title: p.title, author: p.user.login, draft: p.draft, updated: p.updated_at, url: p.html_url })),
      latestRuns: runs.workflow_runs.map((w) => ({ workflow: w.name, branch: w.head_branch, status: w.status, conclusion: w.conclusion, at: w.created_at, url: w.html_url })),
    };
  }

  /** Issues and pull requests across GitHub (search syntax, e.g. "is:open is:issue assignee:@me"). */
  async search(query: string, limit = 10) {
    const me = await this.me();
    const q = query.replace(/@me\b/g, me);
    const r = await this.get<{ items: Array<{ title: string; html_url: string; repository_url: string; state: string; updated_at: string; pull_request?: unknown; number: number }> }>(
      `/search/issues?q=${encodeURIComponent(q)}&sort=updated&per_page=${Math.min(limit, 30)}`,
    );
    return r.items.map((i) => ({ repo: i.repository_url.split("/repos/")[1], number: i.number, title: i.title, type: i.pull_request ? "pull request" : "issue", state: i.state, updated: i.updated_at, url: i.html_url }));
  }

  /** What needs you on GitHub: reviews requested from you, your failing CI, your stale assigned issues. */
  async attention(now = Date.now()): Promise<GitHubAttention[]> {
    const me = await this.me();
    const age = (d: string) => Math.max(0, Math.floor((now - Date.parse(d)) / 86_400_000));
    const out: GitHubAttention[] = [];
    const [reviews, assigned, mine] = await Promise.all([
      this.search(`is:open is:pr review-requested:${me} archived:false`, 10).catch(() => []),
      this.search(`is:open is:issue assignee:${me} archived:false`, 20).catch(() => []),
      this.repos(6).catch(() => []),
    ]);
    for (const r of reviews) out.push({ id: `gh-review-${r.repo}#${r.number}`, kind: "review", title: `Review requested: ${r.title}`, detail: `${r.repo} #${r.number}`, url: r.url, repo: r.repo ?? "", ageDays: age(r.updated) });
    for (const i of assigned) {
      const days = age(i.updated);
      if (days >= 7) out.push({ id: `gh-issue-${i.repo}#${i.number}`, kind: "issue", title: `Stale issue assigned to you: ${i.title}`, detail: `${i.repo} #${i.number} · no activity for ${days} days`, url: i.url, repo: i.repo ?? "", ageDays: days });
    }
    // failing CI on the default branch of your most active repositories
    await Promise.all(
      mine.slice(0, 6).map(async (r) => {
        const runs = await this.get<{ workflow_runs: Array<{ name: string; head_branch: string; conclusion: string | null; html_url: string; created_at: string }> }>(
          `/repos/${r.repo}/actions/runs?branch=${encodeURIComponent(r.defaultBranch)}&per_page=1`,
        ).catch(() => ({ workflow_runs: [] }));
        const last = runs.workflow_runs[0];
        if (last && last.conclusion === "failure") out.push({ id: `gh-ci-${r.repo}`, kind: "ci", title: `CI failing on ${r.repo}`, detail: `${last.name} · ${last.head_branch}`, url: last.html_url, repo: r.repo, ageDays: age(last.created_at) });
      }),
    );
    return out;
  }
}
