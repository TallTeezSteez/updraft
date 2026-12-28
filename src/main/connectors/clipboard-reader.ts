// Connectors' read-only view of clipboard history: answers the worker's clip-ask (search_clipboard,
// list_recent_clipboard). It lives here, outside src/main/clipboard/, and only ever calls two public, read-only methods
// of ClipboardService: rows() (the live list, with the stored 160 px previews) and image(id) (one full picture). It
// never changes anything there and keeps nothing it read between calls.
//
// What's never sent: copied files (their paths name your folders), anything deleted or past "Keep history", items from
// apps you ignore (checked again at answer time, so older items from a newly ignored app are left out too), and the
// text of anything that looks like a secret (keys, tokens, card numbers, password-like single words, fresh 6-8 digit
// codes). Links lose their query when it holds a token, key, code or signature.
//
// Kept gentle on dictation, with history-reader.ts's pacing: nothing runs while a dictation does, nor in the 500 ms
// after one; at most about 10 ms of main time per 100 ms (a step that goes over pushes the next one later). Search and
// the secret check only look at the first 8,000 characters of each item. A full picture (one `id` fetch) is read and
// decrypted in one paced step on main, then decoded and made smaller in a worker thread (picture-shrink.ts), and
// refused without reading anything above CLIP_PICTURE_OFF_MAIN_MAX_PIXELS / _BYTES. Without the worker (tests, the
// fallback) it's the old three paced steps on main with the 1 MP / 1 MB cap.
import { performance } from 'node:perf_hooks';
import { isExpired, type ClipRow } from '../../shared/clipboard';
import type { Settings } from '../../shared/settings';
import { BUDGET_MS, BUSY_POLL_MS, QUIET_MS, WINDOW_MS, localDay } from '../history/history-reader';
import {
  CLIP_HIDDEN_TEXT,
  CLIP_ITEM_TEXT_CHARS,
  CLIP_LIST_TEXT_CHARS,
  CLIP_PICTURE_BYTES,
  CLIP_PICTURE_SIDE,
  CLIP_SEARCH_WINDOW_CHARS,
  CLIP_THUMBS_PER_CALL,
  type ClipAsk,
  type ClipItemOut,
  type ClipKindOut,
  type ClipPicture,
  type ClipReply,
} from './protocol';

/**
 * The biggest picture an `id` fetch reads. Timed on the work PC (2026-11-09): read + decrypt + decode + resize took
 * about 85-100 ms for 8 MP / 2.5-5 MB and 60-75 ms for 3.7-4 MP / 3-3.7 MB. The Dictation Guard (gaming PC, Nov 9)
 * measured a 4 MP / 3 MB picture at about 30 ms of main time (read 4, decode 18, shrink 8 ms); forced at key-down and
 * key-up it put release-to-text p95 6.8-8.9% over main (limit 5%). The work grows with the picture's size, so the cap
 * is now 1 MP / 1 MB (about 8 ms by the same numbers): region snips are still sent in full, a full-screen screenshot
 * gets its preview and its size. If the guard still fails, set CLIP_FULL_PICTURE_FETCH to false (previews still ship).
 */
export const CLIP_PICTURE_MAX_PIXELS = 1_000_000;
export const CLIP_PICTURE_MAX_BYTES = 1_000_000;
/**
 * The cap when the picture is decoded and shrunk off main (PictureTools.shrinkOffMain, the app's way since Nov 13):
 * main then only reads and decrypts the stored file (one paced step, about 4 ms per 3 MB on the gaming PC) and starts
 * a worker thread. 8 MB / 40 MP covers a full 4K or 5K screenshot.
 */
export const CLIP_PICTURE_OFF_MAIN_MAX_PIXELS = 40_000_000;
export const CLIP_PICTURE_OFF_MAIN_MAX_BYTES = 8_000_000;
const CLIP_FULL_PICTURE_FETCH = true;
/** Rows checked per paced turn while searching or listing. */
const ROWS_PER_TURN = 250;
/** A lone 6-8 digit code copied less than this long ago is hidden (a sign-in code). */
const RECENT_CODE_MS = 10 * 60_000;

export type ClipReaderSettings = Pick<Settings, 'connectorsEnabled' | 'connectorsClipboardEnabled' | 'clipboardEnabled' | 'clipboardRetention' | 'clipboardIgnoredApps'>;

/** The two read-only ClipboardService methods the reader uses. */
export interface ClipSource {
  rows(): ClipRow[];
  /** One full picture as a PNG data URL, or null. */
  image(id: string): string | null;
}

/** Decoding and shrinking a picture (Electron's nativeImage in the app; a fake in tests). */
export interface PictureTools {
  decode(dataUrl: string): unknown;
  /** At most `side` px on the longest side and at most `bytes` long, or null if it can't be made that small. */
  shrink(decoded: unknown, side: number, bytes: number): (ClipPicture & { width: number; height: number }) | null;
  /**
   * Decode and shrink in one go OFF the main thread (a worker thread), from the stored PNG data URL. When present,
   * decode/shrink above are not used and the bigger off-main cap applies. Resolves null when it can't; never rejects.
   */
  shrinkOffMain?(dataUrl: string, side: number, bytes: number): Promise<(ClipPicture & { width: number; height: number }) | null>;
}

export interface ClipReaderDeps {
  /** ClipboardService, once clipboard history is set up (null or undefined: this copy can't reach it). */
  source(): ClipSource | null | undefined;
  settings(): ClipReaderSettings;
  /** A dictation is running (DictationController.busy). */
  busy(): boolean;
  picture?: PictureTools;
  clock?: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  budgetMs?: number;
  windowMs?: number;
  quietMs?: number;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const dayUtc = (d: string) => {
  const m = DAY.exec(d)!;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
};
const KINDS: readonly ClipKindOut[] = ['text', 'link', 'image'];
/** The most days back any call reaches: today and the 30 days before (as the tools' 31-day limit). */
const MAX_DAYS = 31;
/** The oldest local day an `id` fetch may return. */
function oldestDay(now: number): string {
  const d = new Date(now);
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (MAX_DAYS - 1)).getTime());
}
const ID = /^[a-z0-9-]{8,64}$/i;

/** The worker's ask, checked again on main. */
export function cleanClipAsk(raw: unknown): ClipAsk | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (a.kind !== 'search' && a.kind !== 'list' && a.kind !== 'item') return null;
  if (typeof a.from !== 'string' || typeof a.to !== 'string' || !DAY.test(a.from) || !DAY.test(a.to)) return null;
  const span = dayUtc(a.to) - dayUtc(a.from) + 1;
  if (!(span >= 1 && span <= 31)) return null;
  const limit = a.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) return null;
  const only = a.only === undefined ? undefined : KINDS.includes(a.only as ClipKindOut) ? (a.only as ClipKindOut) : null;
  if (only === null) return null;
  const words = Array.isArray(a.words) ? a.words.filter((w): w is string => typeof w === 'string' && w.length > 0 && w.length <= 200).slice(0, 8).map((w) => w.toLowerCase()) : [];
  if (a.kind === 'search' && !words.length) return null;
  if (a.kind === 'item' && (typeof a.id !== 'string' || !ID.test(a.id))) return null;
  return { kind: a.kind, words: a.kind === 'search' ? words : [], from: a.from, to: a.to, limit, ...(only ? { only } : {}), ...(a.kind === 'item' ? { id: a.id as string } : {}) };
}

// ---- Secrets ----
// Every pattern either starts at a rare prefix and succeeds after a fixed number of characters, or has a bounded
// repeat, so none can backtrack badly; the hostile-string test keeps it that way.
const SECRET_PATTERNS: readonly RegExp[] = [
  // Webhook links: the secret is in the path, so cutting the query isn't enough.
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_-]{8}/i,
  /discord(?:app)?\.com\/api\/webhooks\/[0-9]{5,30}\/[A-Za-z0-9_-]{10}/i,
  /\.webhook\.office\.com\/webhookb2\/[A-Za-z0-9@_-]{10}/i,
  /outlook\.office(?:365)?\.com\/webhook\/[A-Za-z0-9@_-]{10}/i,
  /hooks\.zapier\.com\/hooks\/catch\/[0-9]{3,15}\/[A-Za-z0-9]{4}/i,
  /api\.telegram\.org\/bot[0-9]{5,15}:[A-Za-z0-9_-]{20}/i,
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/,
  /\b(?:sk|rk)-[A-Za-z0-9_-]{16}/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16}/,
  /\bgh[pousr]_[A-Za-z0-9]{20}/,
  /\bgithub_pat_[A-Za-z0-9_]{20}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bBearer[ \t]{1,4}[A-Za-z0-9._~+/=-]{16}/i,
  /\b(?:password|passwd|pwd|passcode|secret|api[_-]?key|access[_-]?token|auth[_-]?token)["']?[ \t]{0,3}[:=][ \t]{0,3}["']?[^\s"']{6}/i,
];
/** JWTs: header.payload.signature, each base64url. */
const JWT = /\beyJ[A-Za-z0-9_-]{8,600}\.[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8}/;
/** Long runs of key-like characters (checked for randomness below). */
const LONG_RUN = /[A-Za-z0-9+/=_-]{32,}/g;
/** Runs of digits with spaces or dashes (checked as card numbers below). */
const DIGIT_RUN = /[0-9][0-9 -]{11,30}[0-9]/g;

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** A long random-looking run: letters and digits mixed, high entropy (keys, tokens, the Connectors key). */
function randomRun(window: string): boolean {
  LONG_RUN.lastIndex = 0;
  for (let m = LONG_RUN.exec(window); m; m = LONG_RUN.exec(window)) {
    const run = m[0].slice(0, 200);
    if (/[A-Za-z]/.test(run) && /[0-9]/.test(run) && entropy(run) >= 3.5) return true;
  }
  return false;
}

function cardNumber(window: string): boolean {
  DIGIT_RUN.lastIndex = 0;
  for (let m = DIGIT_RUN.exec(window); m; m = DIGIT_RUN.exec(window)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

/** One word, 8-64 characters, with at least three of: lower case, upper case, digits, symbols. */
export function passwordLike(text: string): boolean {
  const t = text.trim();
  if (t.length < 8 || t.length > 64 || /\s/.test(t)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(t)).length;
  return classes >= 3;
}

/** A lone 6-8 digit code ("123456", "123 456", "1234-5678"). */
export function codeLike(text: string): boolean {
  const t = text.trim();
  if (t.length > 9 || !/^[0-9]{3,4}[ -]?[0-9]{3,4}$/.test(t)) return false;
  const n = t.replace(/[ -]/g, '').length;
  return n >= 6 && n <= 8;
}

/**
 * Does this copied text look like a secret? Only the first `chars` characters are looked at. Links skip the
 * long-random rule (their query is cut instead, see cutLinkQuery), since document links often have long random ids.
 */
export function looksSecret(text: string, kind: ClipKindOut, copiedAtMs: number, now: number, chars = CLIP_SEARCH_WINDOW_CHARS): boolean {
  if (kind === 'image' || !text) return false;
  const window = text.length > chars ? text.slice(0, chars) : text;
  if (SECRET_PATTERNS.some((re) => re.test(window))) return true;
  if (JWT.test(window)) return true;
  if (cardNumber(window)) return true;
  if (kind === 'link') return false;
  if (randomRun(window)) return true;
  if (passwordLike(window)) return true;
  if (codeLike(window) && now - copiedAtMs < RECENT_CODE_MS) return true;
  return false;
}

const SENSITIVE_PARAM = /token|key|secret|sig|code|auth|pass|session|otp|ticket/i;

/** A link with its query (and fragment) removed when one of them carries a token, key, code or signature. */
export function cutLinkQuery(link: string): { text: string; removed: boolean } {
  const raw = link.trim();
  let u: URL;
  try {
    u = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
  } catch {
    return { text: link, removed: false };
  }
  const hasUser = Boolean(u.username || u.password);
  const params = [...u.searchParams.keys()];
  const sensitive = params.some((k) => SENSITIVE_PARAM.test(k)) || SENSITIVE_PARAM.test(u.hash);
  if (!sensitive && !hasUser) return { text: link, removed: false };
  u.username = '';
  u.password = '';
  if (!sensitive) return { text: u.toString(), removed: true };
  return { text: `${u.origin}${u.pathname}`, removed: true };
}

/** A stored data URL as type and base64 data, or null. */
function fromDataUrl(url: string | undefined): ClipPicture | null {
  if (!url || !url.startsWith('data:image/')) return null;
  const comma = url.indexOf(',');
  const head = url.slice(5, comma);
  if (comma < 0 || !head.endsWith(';base64')) return null;
  const mimeType = head.slice(0, -7);
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return null;
  return { mimeType, data: url.slice(comma + 1) };
}

class Cancelled extends Error {}

/** Electron-free so it can be tested: setup.ts gives it the clipboard service, dictation.busy and nativeImage. */
export class ClipboardReader {
  private readonly clock: () => number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly budgetMs: number;
  private readonly windowMs: number;
  private readonly quietMs: number;
  /** Bumped when clipboard history may no longer be shared (a switch off): running reads stop. */
  private epoch = 0;
  private running = false;
  private windowStart = -Infinity;
  private used = 0;
  private lastCost = 0;
  private quietUntil = -Infinity;

  constructor(private readonly deps: ClipReaderDeps) {
    this.clock = deps.clock ?? (() => performance.now());
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))));
    this.budgetMs = deps.budgetMs ?? BUDGET_MS;
    this.windowMs = deps.windowMs ?? WINDOW_MS;
    this.quietMs = deps.quietMs ?? QUIET_MS;
  }

  /** Every settings change: a switch turned off stops running reads. */
  settingsChanged(s: ClipReaderSettings, prev: ClipReaderSettings): void {
    const turnedOff = (k: 'connectorsEnabled' | 'connectorsClipboardEnabled' | 'clipboardEnabled') => prev[k] && !s[k];
    if (turnedOff('connectorsEnabled') || turnedOff('connectorsClipboardEnabled') || turnedOff('clipboardEnabled')) this.epoch++;
  }

  /** The worker gave up waiting (its 15 s limit): stop the running read. */
  abandon(): void {
    if (this.running) this.epoch++;
  }

  private offReason(): Extract<ClipReply, { status: 'off' }>['reason'] | null {
    const s = this.deps.settings();
    if (!s.connectorsEnabled) return 'connectors-off';
    if (!s.connectorsClipboardEnabled) return 'switch-off';
    if (!this.deps.source()) return 'unavailable';
    if (!s.clipboardEnabled) return 'clipboard-off';
    return null;
  }

  /** Answers one clip-ask. Never throws. */
  async ask(raw: ClipAsk): Promise<ClipReply> {
    const off = this.offReason();
    if (off) return { status: 'off', reason: off };
    const ask = cleanClipAsk(raw);
    if (!ask) return { status: 'failed' };
    if (this.running) return { status: 'busy' };
    this.running = true;
    const epoch = this.epoch;
    try {
      return ask.kind === 'item' ? await this.item(ask, epoch) : await this.many(ask, epoch);
    } catch (err) {
      if (err instanceof Cancelled) {
        const reason = this.offReason();
        return reason ? { status: 'off', reason } : { status: 'failed' };
      }
      console.warn(`[clipboard-reader] a read failed: ${err instanceof Error ? err.name : 'error'}`);
      return { status: 'failed' };
    } finally {
      this.running = false;
    }
  }

  private check(epoch: number): void {
    if (epoch !== this.epoch || this.offReason()) throw new Cancelled();
  }

  /** Waits until main may spend time: no dictation, the quiet time over, room in this window (as history-reader.ts). */
  private async slot(epoch: number): Promise<void> {
    for (;;) {
      this.check(epoch);
      const t = this.clock();
      if (this.deps.busy()) {
        this.quietUntil = t + this.quietMs;
        await this.sleep(BUSY_POLL_MS);
        continue;
      }
      if (t < this.quietUntil) {
        await this.sleep(this.quietUntil - t);
        continue;
      }
      if (t - this.windowStart >= this.windowMs) {
        this.windowStart = t;
        this.used = 0;
      }
      if (this.used > 0 && this.used + this.lastCost > this.budgetMs) {
        await this.sleep(this.windowStart + this.windowMs - t);
        continue;
      }
      return;
    }
  }

  /** Runs one step of main-thread work and counts its time against the budget (an overrun uses later windows too). */
  private spend<T>(fn: () => T): T {
    const started = this.clock();
    try {
      return fn();
    } finally {
      const cost = this.clock() - started;
      this.used += cost;
      this.lastCost = cost;
      if (this.used > this.budgetMs) {
        const windows = Math.ceil(this.used / this.budgetMs);
        this.windowStart += (windows - 1) * this.windowMs;
        this.used = this.budgetMs;
      }
    }
  }

  private source(): ClipSource {
    const s = this.deps.source();
    if (!s) throw new Cancelled();
    return s;
  }

  /** Never shared at all: copied files, other kinds, expired, or from an ignored app (the current settings decide). */
  private shareable(r: ClipRow, now: number, s: ClipReaderSettings, ignored: Set<string>): r is ClipRow & { kind: ClipKindOut } {
    if (!r || typeof r.id !== 'string' || !KINDS.includes(r.kind as ClipKindOut)) return false;
    if (!Number.isFinite(Date.parse(r.copiedAt)) || isExpired(r, s.clipboardRetention, now)) return false;
    if (r.source && ignored.has(r.source.toLowerCase())) return false;
    return true;
  }

  private shape(r: ClipRow & { kind: ClipKindOut }, chars: number, secretChars: number, now: number): ClipItemOut {
    const base = { id: r.id, kind: r.kind, at: r.copiedAt, app: r.source ?? null, pinned: r.pinned === true, ...(r.name ? { name: r.name.slice(0, 200) } : {}) };
    if (r.kind === 'image') return { ...base, text: '', cut: false, ...(r.image ? { image: { width: r.image.width, height: r.image.height, bytes: r.image.bytes } } : {}) };
    const text = typeof r.text === 'string' ? r.text : '';
    if (looksSecret(text, r.kind, Date.parse(r.copiedAt), now, secretChars)) return { ...base, text: CLIP_HIDDEN_TEXT, cut: false, hidden: true };
    let out = text;
    let queryRemoved = false;
    if (r.kind === 'link') {
      const c = cutLinkQuery(text);
      out = c.text;
      queryRemoved = c.removed;
    }
    const cut = out.length > chars;
    return { ...base, text: cut ? out.slice(0, chars) : out, cut, ...(queryRemoved ? { queryRemoved: true } : {}) };
  }

  private matches(r: ClipRow, words: string[], textToo: boolean): boolean {
    const raw = textToo && typeof r.text === 'string' ? (r.text.length > CLIP_SEARCH_WINDOW_CHARS ? r.text.slice(0, CLIP_SEARCH_WINDOW_CHARS) : r.text) : '';
    // A link is searched as it would be sent: a cut query can't be confirmed by guessing it.
    const text = raw && r.kind === 'link' ? cutLinkQuery(raw).text : raw;
    const hay = `${text}\n${r.name ?? ''}\n${r.source ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  }

  /** list and search: newest first by when it was last copied, within the days asked. */
  private async many(ask: ClipAsk, epoch: number): Promise<ClipReply> {
    await this.slot(epoch);
    const rows = this.spend(() => this.source().rows());
    const s = this.deps.settings();
    const ignored = new Set(s.clipboardIgnoredApps.map((a) => a.toLowerCase()));
    const now = this.now();
    const found: (ClipRow & { kind: ClipKindOut })[] = [];
    for (let i = 0; i < rows.length; i += ROWS_PER_TURN) {
      await this.slot(epoch);
      this.spend(() => {
        for (const r of rows.slice(i, i + ROWS_PER_TURN)) {
          if (!this.shareable(r, now, s, ignored)) continue;
          if (ask.only && r.kind !== ask.only) continue;
          const day = localDay(Date.parse(r.copiedAt));
          if (day < ask.from || day > ask.to) continue;
          if (ask.kind === 'search' && !this.matches(r, ask.words, true)) continue;
          found.push(r);
        }
      });
    }
    found.sort((a, b) => Date.parse(b.copiedAt) - Date.parse(a.copiedAt));
    await this.slot(epoch);
    const items = this.spend(() => {
      const out: ClipItemOut[] = [];
      for (const r of found) {
        if (out.length > ask.limit) break;
        const item = this.shape(r, CLIP_LIST_TEXT_CHARS, CLIP_SEARCH_WINDOW_CHARS, now);
        // A hidden item is found only by its app or name, never by its text (no guessing a secret by searching).
        if (item.hidden && ask.kind === 'search' && !this.matches(r, ask.words, false)) continue;
        out.push(item);
      }
      return out;
    });
    const more = items.length > ask.limit;
    items.length = Math.min(items.length, ask.limit);
    let thumbs = 0;
    for (const item of items) {
      if (item.kind !== 'image') continue;
      // Says up front which pictures an `id` fetch won't send in full.
      if (!ClipboardReader.pictureAllowed(item.image, this.offMain)) item.pictureLeftOut = 'too-big';
      if (thumbs >= CLIP_THUMBS_PER_CALL) continue;
      const thumb = fromDataUrl(found.find((r) => r.id === item.id)?.thumb);
      if (thumb) {
        item.thumb = thumb;
        thumbs++;
      }
    }
    return this.answer(items, more, epoch);
  }

  /** One item in full: text up to 20,000 characters, a picture made smaller (or why not). */
  private async item(ask: ClipAsk, epoch: number): Promise<ClipReply> {
    await this.slot(epoch);
    const now = this.now();
    const s = this.deps.settings();
    const ignored = new Set(s.clipboardIgnoredApps.map((a) => a.toLowerCase()));
    const row = this.spend(() => this.source().rows().find((r) => r.id === ask.id));
    if (!row || !this.shareable(row, now, s, ignored)) return { status: 'not-found' };
    // The same 31-day limit as a list: an older item (a pinned one, or with long "Keep history") isn't sent by id either.
    if (localDay(Date.parse(row.copiedAt)) < oldestDay(now)) return { status: 'not-found' };
    const item = this.shape(row, CLIP_ITEM_TEXT_CHARS, CLIP_ITEM_TEXT_CHARS, now);
    if (row.kind === 'image') {
      const picture = await this.picture(row, epoch);
      if ('data' in picture) item.picture = picture;
      else item.pictureLeftOut = picture.leftOut;
    }
    return this.answer([item], false, epoch);
  }

  /** Too big (by the size the list already has) is refused before any file is read. */
  static pictureAllowed(image: ClipRow['image'], offMain = false): boolean {
    if (!image) return false;
    if (offMain) return image.width * image.height <= CLIP_PICTURE_OFF_MAIN_MAX_PIXELS && image.bytes <= CLIP_PICTURE_OFF_MAIN_MAX_BYTES;
    return image.width * image.height <= CLIP_PICTURE_MAX_PIXELS && image.bytes <= CLIP_PICTURE_MAX_BYTES;
  }

  /** Pictures are decoded and shrunk off main (the app; the bigger 8 MB / 4K limit applies); otherwise on main in paced steps (the old way). */
  get offMain(): boolean {
    return Boolean(this.deps.picture?.shrinkOffMain);
  }

  private async picture(row: ClipRow, epoch: number): Promise<(ClipPicture & { width: number; height: number }) | { leftOut: 'too-big' | 'unreadable' | 'off' }> {
    const tools = this.deps.picture;
    if (!CLIP_FULL_PICTURE_FETCH || !tools) return { leftOut: 'off' };
    if (!ClipboardReader.pictureAllowed(row.image, this.offMain)) return { leftOut: 'too-big' };
    // Read and decrypt on main in its own paced turn; then decode and shrink, off main when the app can.
    await this.slot(epoch);
    let url: string | null = this.spend(() => this.source().image(row.id));
    if (!url) return { leftOut: 'unreadable' };
    if (tools.shrinkOffMain) {
      const pending = this.spend(() => tools.shrinkOffMain!(url!, CLIP_PICTURE_SIDE, CLIP_PICTURE_BYTES));
      url = null;
      const small = await pending;
      // A switch turned off while the worker ran: the answer is dropped.
      this.check(epoch);
      return small ?? { leftOut: 'unreadable' };
    }
    // The old way, three paced turns on main: read and decrypt (above), decode, shrink.
    await this.slot(epoch);
    const stored = url;
    const decoded = this.spend(() => tools.decode(stored));
    url = null;
    if (!decoded) return { leftOut: 'unreadable' };
    await this.slot(epoch);
    const small = this.spend(() => tools.shrink(decoded, CLIP_PICTURE_SIDE, CLIP_PICTURE_BYTES));
    return small ?? { leftOut: 'unreadable' };
  }

  /** Checks the live list once more just before answering, so nothing deleted meanwhile is sent. */
  private async answer(items: ClipItemOut[], more: boolean, epoch: number): Promise<ClipReply> {
    await this.slot(epoch);
    const live = this.spend(() => new Set(this.source().rows().map((r) => r.id)));
    this.check(epoch);
    return { status: 'ok', items: items.filter((i) => live.has(i.id)), more };
  }

  /**
   * Test copies only (the Dictation Guard's forced collision): the full-picture work for one item right now, with no
   * pacing at all. Returns how long each step took, never the picture.
   */
  pictureNow(id: string): { readMs: number; decodeMs: number; shrinkMs: number; ok: boolean } {
    const src = this.deps.source();
    const tools = this.deps.picture;
    const row = src?.rows().find((r) => r.id === id);
    if (!src || !tools || !row || row.kind !== 'image' || !ClipboardReader.pictureAllowed(row.image, this.offMain)) return { readMs: 0, decodeMs: 0, shrinkMs: 0, ok: false };
    const t0 = this.clock();
    const url = src.image(id);
    const t1 = this.clock();
    if (tools.shrinkOffMain) {
      // Off main: decodeMs is only what main spends starting the worker; the shrink runs on the worker thread.
      const ok = Boolean(url);
      if (url) void tools.shrinkOffMain(url, CLIP_PICTURE_SIDE, CLIP_PICTURE_BYTES);
      return { readMs: t1 - t0, decodeMs: this.clock() - t1, shrinkMs: 0, ok };
    }
    const decoded = url ? tools.decode(url) : null;
    const t2 = this.clock();
    const small = decoded ? tools.shrink(decoded, CLIP_PICTURE_SIDE, CLIP_PICTURE_BYTES) : null;
    const t3 = this.clock();
    return { readMs: t1 - t0, decodeMs: t2 - t1, shrinkMs: t3 - t2, ok: Boolean(small) };
  }
}
