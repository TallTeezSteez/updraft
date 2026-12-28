// Mail search for a meeting (Gmail and Outlook, read-only): emails that mention the meeting's name, from a week
// before to a week after it. Only the subject, the sender's NAME, the time, the provider's short preview and a link
// to open it are kept; never addresses or full bodies. Nothing is sent, moved, marked read or deleted.
import type { AccountId, MailHit } from '../../shared/accounts';
import type { FetchLike } from './oauth';

export const MAIL_WINDOW_MS = 7 * 24 * 3_600_000;
export const MAX_HITS = 10;

/** The words of a meeting name worth searching for (drops the ones every meeting has). */
export function searchWords(title: string): string[] {
  const common = new Set(['meeting', 'call', 'teams', 'zoom', 'the', 'and', 'with', 'for', 'a', 'an', 'of', 'in', 'on', 'to']);
  const words = (title.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).filter((w) => w.length > 1 && !common.has(w));
  return [...new Set(words)].slice(0, 6);
}

const day = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
};

/** Gmail's search box words: every word, inside the date window. */
export function gmailQuery(words: string[], at: number): string {
  return `${words.map((w) => `"${w.replace(/"/g, '')}"`).join(' ')} after:${day(at - MAIL_WINDOW_MS)} before:${day(at + MAIL_WINDOW_MS + 86_400_000)}`;
}

/** Outlook's search (KQL): every word, inside the date window. */
export function outlookSearch(words: string[], at: number): string {
  const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
  return `"${words.map((w) => w.replace(/["\\]/g, '')).join(' ')} received>=${iso(at - MAIL_WINDOW_MS)} received<=${iso(at + MAIL_WINDOW_MS)}"`;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});
const isoTime = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString() : '');
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** "Jane Smith <jane@x.com>" -> "Jane Smith"; a bare address -> the part before @. */
export function senderName(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<[^>]*>\s*$/.exec(from);
  const name = (m ? m[1] : from).trim();
  if (name && !name.includes('@')) return name.slice(0, 80);
  const addr = (m ? from : name).replace(/.*<|>.*/g, '');
  return addr.split('@')[0]?.slice(0, 80) ?? '';
}

async function getJson(fetchFn: FetchLike, url: string, token: string, timeoutMs: number, extra: Record<string, string> = {}): Promise<unknown> {
  const res = await fetchFn(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...extra }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`mail answered HTTP ${res.status}`);
  return res.json();
}

export async function searchGmail(fetchFn: FetchLike, token: string, words: string[], at: number, timeoutMs: number): Promise<MailHit[]> {
  const base = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
  const list = obj(await getJson(fetchFn, `${base}?${new URLSearchParams({ q: gmailQuery(words, at), maxResults: String(MAX_HITS) })}`, token, timeoutMs));
  const ids = (Array.isArray(list.messages) ? list.messages : []).map((m) => str(obj(m).id, 64)).filter(Boolean).slice(0, MAX_HITS);
  const hits = await Promise.all(
    ids.map(async (id) => {
      const q = new URLSearchParams({ format: 'metadata' });
      for (const h of ['Subject', 'From', 'Date']) q.append('metadataHeaders', h);
      const m = obj(await getJson(fetchFn, `${base}/${encodeURIComponent(id)}?${q}`, token, timeoutMs));
      const headers = Array.isArray(obj(m.payload).headers) ? (obj(m.payload).headers as unknown[]).map(obj) : [];
      const h = (n: string) => str(headers.find((x) => String(x.name).toLowerCase() === n.toLowerCase())?.value, 300);
      const ms = Number(m.internalDate);
      return {
        source: 'google' as const,
        subject: h('Subject') || '(no subject)',
        from: senderName(h('From')),
        at: isoTime(Number.isFinite(ms) && ms > 0 ? ms : Date.parse(h('Date'))),
        preview: str(m.snippet, 200),
        link: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(str(m.threadId, 64) || id)}`,
      };
    }),
  );
  return hits;
}

export async function searchOutlook(fetchFn: FetchLike, token: string, words: string[], at: number, timeoutMs: number): Promise<MailHit[]> {
  const q = new URLSearchParams({ $search: outlookSearch(words, at), $top: String(MAX_HITS), $select: 'subject,from,receivedDateTime,bodyPreview,webLink' });
  const body = obj(await getJson(fetchFn, `https://graph.microsoft.com/v1.0/me/messages?${q}`, token, timeoutMs));
  const items = Array.isArray(body.value) ? (body.value as unknown[]).map(obj) : [];
  return items.slice(0, MAX_HITS).map((m) => {
    const sender = obj(obj(m.from).emailAddress);
    const name = str(sender.name, 80);
    return {
      source: 'microsoft' as const,
      subject: str(m.subject, 300) || '(no subject)',
      from: name && !name.includes('@') ? name : senderName(str(sender.address, 200)),
      at: isoTime(Date.parse(str(m.receivedDateTime, 40))),
      preview: str(m.bodyPreview, 200),
      link: str(m.webLink, 2000),
    };
  });
}

/** Both lists together, newest first, at most MAX_HITS. */
export function mergeHits(lists: MailHit[][]): MailHit[] {
  return lists
    .flat()
    .filter((h) => !Number.isNaN(Date.parse(h.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_HITS);
}

export const MAIL_SOURCES: AccountId[] = ['google', 'microsoft'];
