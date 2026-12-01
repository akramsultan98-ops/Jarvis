/**
 * Outlook (company mail & calendar) through the user's own n8n — the "JARVIS · Outlook bridge (read-only)"
 * workflow. n8n holds the Microsoft sign-in; JARVIS only calls its webhook with a shared secret
 * (N8N_OUTLOOK_URL + N8N_WEBHOOK_SECRET). The bridge can only read: it never sends, moves or deletes mail.
 */

type Fetch = typeof fetch;

export interface MailItem {
  id: string;
  from: string;
  fromAddress: string;
  subject: string;
  received: string;
  isRead: boolean;
  importance: string;
  flagged: boolean;
  hasAttachments: boolean;
  preview: string;
  link: string;
}

export interface EventItem {
  id: string;
  subject: string;
  start: string;
  end: string;
  timeZone: string;
  location: string;
  organizer: string;
  online: boolean;
  joinUrl: string;
  link: string;
}

export interface OutlookAttention {
  id: string;
  kind: "mail" | "meeting";
  title: string;
  detail: string;
  url: string;
  priority: number;
}

/** Graph returns calendar times as "2026-12-01T10:00:00.0000000" plus a separate time zone (UTC here). */
export function eventTime(dateTime: string, timeZone = "UTC"): number {
  const t = dateTime.trim();
  const hasZone = /[zZ]|[+-]\d\d:?\d\d$/.test(t);
  return Date.parse(hasZone || timeZone !== "UTC" ? t : `${t.replace(/\.\d+$/, "")}Z`);
}

/** Important mail and imminent meetings, by fixed rules (no model involved). */
export function outlookAttention(mail: MailItem[], events: EventItem[], now = Date.now()): OutlookAttention[] {
  const out: OutlookAttention[] = [];
  for (const m of mail) {
    if (m.isRead) continue;
    const ageH = Math.max(0, Math.round((now - Date.parse(m.received)) / 3_600_000));
    const important = m.importance === "high";
    if (!important && !m.flagged) continue;
    out.push({
      id: `mail-${m.id}`,
      kind: "mail",
      title: `${important ? "Important" : "Flagged"} email from ${m.from}: ${m.subject}`,
      detail: `unread · ${ageH < 1 ? "just now" : ageH < 24 ? `${ageH}h ago` : `${Math.round(ageH / 24)}d ago`}`,
      url: m.link,
      priority: important ? 84 : 72,
    });
  }
  for (const e of events) {
    const mins = Math.round((eventTime(e.start, e.timeZone) - now) / 60_000);
    if (mins < -5 || mins > 180) continue;
    out.push({
      id: `meeting-${e.id}`,
      kind: "meeting",
      title: `Meeting: ${e.subject}`,
      detail: mins <= 0 ? "starting now" : `in ${mins} min${e.location ? ` · ${e.location}` : ""}${e.online ? " · online" : ""}`,
      url: e.joinUrl || e.link,
      priority: mins <= 15 ? 93 : mins <= 60 ? 86 : 70,
    });
  }
  return out;
}

export class Outlook {
  private url: string;
  private secret: string;
  private fetchFn: Fetch;

  constructor(url: string, secret: string, opts: { fetchFn?: Fetch } = {}) {
    this.url = url;
    this.secret = secret;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async call<T>(body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jarvis-key": this.secret },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    });
    const text = await res.text().catch(() => "");
    if (res.status === 401) throw new Error("the n8n bridge refused the secret — check N8N_WEBHOOK_SECRET");
    if (res.status === 404) throw new Error("the n8n bridge is not active — publish 'JARVIS · Outlook bridge' in n8n");
    let j: { ok?: boolean; items?: T; error?: string; message?: string } = {};
    try {
      j = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    const reason = j.error ?? j.message ?? text.slice(0, 160);
    if (/reconnect|refresh token|revoked/i.test(reason)) throw new Error("Outlook sign-in in n8n expired — open n8n → Credentials → Microsoft Outlook account → Reconnect");
    if (/forbidden|403|access ?denied|insufficient/i.test(reason))
      throw new Error(body.action === "calendar" ? "Outlook calendar access denied — the Outlook sign-in in n8n has no calendar permission (Calendars.Read)" : "Outlook mail access denied — the Outlook sign-in in n8n has no mail permission (Mail.Read)");
    if (!res.ok || j.ok === false) throw new Error(`n8n bridge ${res.status}: ${reason}`);
    return (j.items ?? ([] as unknown)) as T;
  }

  inbox(opts: { limit?: number; days?: number; unreadOnly?: boolean } = {}): Promise<MailItem[]> {
    return this.call<MailItem[]>({ action: "inbox", limit: opts.limit ?? 25, days: opts.days ?? 3, unreadOnly: opts.unreadOnly ?? true });
  }

  search(query: string, limit = 15): Promise<MailItem[]> {
    return this.call<MailItem[]>({ action: "search", query: query.slice(0, 200), limit });
  }

  calendar(hours = 24): Promise<EventItem[]> {
    return this.call<EventItem[]>({ action: "calendar", hours });
  }

  /** Mail and calendar are checked independently: one failing (e.g. no calendar permission) never hides the other. */
  async attention(now = Date.now()): Promise<{ items: OutlookAttention[]; problems: string[] }> {
    const [mail, events] = await Promise.allSettled([this.inbox({ limit: 40, days: 3 }), this.calendar(6)]);
    if (mail.status === "rejected" && events.status === "rejected") throw mail.reason;
    const problems = [mail, events].filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => String((r.reason as Error)?.message ?? r.reason));
    return { items: outlookAttention(mail.status === "fulfilled" ? mail.value : [], events.status === "fulfilled" ? events.value : [], now), problems };
  }
}
