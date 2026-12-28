// Calendar names for recordings: reads the events around a recording (read-only) and picks the one that overlaps it
// the most. Only the event's name and the invited people's NAMES are kept (attendee pick A); emails are dropped here.
import type { AccountId } from '../../shared/accounts';
import type { FetchLike } from './oauth';

export interface CalendarEvent {
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  /** Cancelled, or you declined it. */
  skipped: boolean;
  attendees: string[];
}

/** Around the recording: events that started up to 15 minutes before or ended up to 15 minutes after. */
export const WINDOW_MS = 15 * 60_000;
/** An event must cover at least this much of the recording (or half of a short recording). */
export const MIN_OVERLAP_MS = 5 * 60_000;
export const MAX_ATTENDEES = 20;

/** A name worth keeping: not empty, not an email address, not absurdly long. */
function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  if (!t || t.includes('@') || t.length > 80) return null;
  return t;
}

function names(list: unknown[]): string[] {
  const out: string[] = [];
  for (const n of list) {
    const c = cleanName(n);
    if (c && !out.includes(c)) out.push(c);
    if (out.length >= MAX_ATTENDEES) break;
  }
  return out;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});

/** Google Calendar API events -> CalendarEvent. Rooms and you are left out of the names. */
export function googleEvents(raw: unknown): CalendarEvent[] {
  const items = Array.isArray(obj(raw).items) ? (obj(raw).items as unknown[]) : [];
  return items.map((it) => {
    const e = obj(it);
    const start = obj(e.start);
    const end = obj(e.end);
    const attendees = Array.isArray(e.attendees) ? (e.attendees as unknown[]).map(obj) : [];
    const me = attendees.find((a) => a.self === true);
    return {
      title: cleanName(e.summary) ?? '',
      start: Date.parse(String(start.dateTime ?? start.date ?? '')),
      end: Date.parse(String(end.dateTime ?? end.date ?? '')),
      allDay: !start.dateTime,
      skipped: e.status === 'cancelled' || me?.responseStatus === 'declined',
      attendees: names(attendees.filter((a) => a.self !== true && a.resource !== true).map((a) => a.displayName)),
    };
  });
}

/** Graph times come back in UTC without a zone mark when asked for UTC. */
function graphTime(t: Obj): number {
  const s = String(t.dateTime ?? '');
  return Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);
}

/** Microsoft Graph calendarView -> CalendarEvent. Rooms are left out of the names. */
export function outlookEvents(raw: unknown): CalendarEvent[] {
  const items = Array.isArray(obj(raw).value) ? (obj(raw).value as unknown[]) : [];
  return items.map((it) => {
    const e = obj(it);
    const attendees = Array.isArray(e.attendees) ? (e.attendees as unknown[]).map(obj) : [];
    return {
      title: cleanName(e.subject) ?? '',
      start: graphTime(obj(e.start)),
      end: graphTime(obj(e.end)),
      allDay: e.isAllDay === true,
      skipped: e.isCancelled === true || obj(e.responseStatus).response === 'declined',
      attendees: names(attendees.filter((a) => a.type !== 'resource').map((a) => obj(a.emailAddress).name)),
    };
  });
}

/** The event that overlaps the recording the most (ties: the one that started closest to it), or null. */
export function pickEvent(events: CalendarEvent[], start: number, end: number): CalendarEvent | null {
  const length = Math.max(0, end - start);
  const need = Math.min(MIN_OVERLAP_MS, Math.max(1, length / 2));
  let best: { e: CalendarEvent; overlap: number; gap: number } | null = null;
  for (const e of events) {
    if (e.allDay || e.skipped || !e.title || !Number.isFinite(e.start) || !Number.isFinite(e.end)) continue;
    const overlap = Math.min(end, e.end) - Math.max(start, e.start);
    if (overlap < need) continue;
    const gap = Math.abs(e.start - start);
    if (!best || overlap > best.overlap || (overlap === best.overlap && gap < best.gap)) best = { e, overlap, gap };
  }
  return best?.e ?? null;
}

/** The address that lists events between two times (read-only calls). */
export function eventsUrl(id: AccountId, from: number, to: number): string {
  const a = new Date(from).toISOString();
  const b = new Date(to).toISOString();
  if (id === 'google') {
    const q = new URLSearchParams({ timeMin: a, timeMax: b, singleEvents: 'true', orderBy: 'startTime', maxResults: '50', fields: 'items(summary,status,start,end,attendees(displayName,self,resource,responseStatus))' });
    return `https://www.googleapis.com/calendar/v3/calendars/primary/events?${q}`;
  }
  const q = new URLSearchParams({ startDateTime: a, endDateTime: b, $top: '50', $select: 'subject,start,end,isAllDay,isCancelled,responseStatus,attendees' });
  return `https://graph.microsoft.com/v1.0/me/calendarView?${q}`;
}

export async function fetchEvents(fetchFn: FetchLike, id: AccountId, accessToken: string, from: number, to: number, timeoutMs: number): Promise<CalendarEvent[]> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  if (id === 'microsoft') headers.Prefer = 'outlook.timezone="UTC"';
  const res = await fetchFn(eventsUrl(id, from, to), { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`calendar answered HTTP ${res.status}`);
  const body = await res.json();
  return id === 'google' ? googleEvents(body) : outlookEvents(body);
}
