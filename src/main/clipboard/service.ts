// Clipboard history's rules, free of Electron so they can be tested with the test clipboard.
//   Kept: text, links, images and copied file paths, newest first, with the app and time.
//   Never kept: Updraft's own clipboard writes (dictation pastes, and putting your clipboard back after one), copies
//   apps mark private (password managers), apps you ignore, anything while paused or off, and things too big.
//   Copying the same thing again moves it to the top. Pinned items stay on top in your order and never expire.
// Nothing here is ever sent anywhere: not to Claude, the cloud, or any connector.
import { createHash, randomUUID } from 'node:crypto';
import {
  CLIP_LIMITS,
  classifyText,
  isExpired,
  orderClips,
  type ClipItem,
  type ClipRow,
  type ClipboardView,
  type PhoneTransferState,
  type ShortcutCheck,
} from '../../shared/clipboard';
import type { Settings } from '../../shared/settings';
import type { AppTarget, ClipboardPlatform, ClipChange } from './platform';
import { checkShortcut } from './shortcuts';
import type { ClipStore } from './store';

/** Copies arrive in bursts (apps put several formats on the clipboard one by one); read once they settle. */
const SETTLE_MS = 120;
const DAY_MS = 86_400_000;
/** Updraft's own program (installed, and in development). */
const OWN_APPS = new Set(['updraft.exe', 'electron.exe', 'updraft', 'electron']);

export interface ClipboardDeps {
  platform: ClipboardPlatform;
  store: ClipStore;
  settings: { get(): Settings; update(patch: Partial<Settings>): unknown };
  /** Updraft's other shortcuts (dictation, meetings, transforms), for conflict checks. */
  otherShortcuts(): { label: string; spec: string }[];
  /** Hides Updraft's windows before pasting into the app you were in. */
  hideWindows(): void;
  notify(): void;
  phone?: () => PhoneTransferState;
  now?: () => number;
}

const NO_PHONE: PhoneTransferState = { active: false, url: null, qrSvg: null, otherUrls: [], offered: null, status: null, error: null };

export class ClipboardService {
  private timer: NodeJS.Timeout | null = null;
  private pending: ClipChange | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  /** Skipped items, counted for the log (never their content). */
  skipped = { private: 0, own: 0, ignored: 0, tooBig: 0, paused: 0 };

  constructor(private readonly deps: ClipboardDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(): void {
    this.deps.store.load();
    this.sweep();
    this.deps.platform.watch((c) => this.onChange(c));
    this.sweepTimer = setInterval(() => this.sweep(), DAY_MS / 4);
    this.sweepTimer.unref?.();
    console.log(`[clipboard] watching (${this.deps.platform.name}); ${this.deps.store.items.length} items${this.deps.store.persistent ? '' : ', not saved (secure storage unavailable)'}`);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.deps.store.flush();
  }

  // ---- Capture ----

  private quietUntil = 0;
  private quietDepth = 0;

  /** Updraft's own clipboard work for a moment: not kept. */
  ignoreFor(ms: number): void {
    this.quietUntil = Math.max(this.quietUntil, this.now() + ms);
  }

  private skipText: { text: string; until: number } | null = null;
  /** What Updraft's own Copy or Paste just put on the clipboard (its item's hash). */
  private lastWrite: { hash: string; until: number } | null = null;

  /** A dictation copied instead of pasted is Updraft's own text: that exact text isn't kept (other copies are). */
  ignoreText(text: string, ms = 3000): void {
    this.skipText = { text, until: this.now() + ms };
  }

  /** Runs Updraft's own clipboard work (Transforms' copy and restore) without keeping any of it. */
  async quietly<T>(fn: () => Promise<T>): Promise<T> {
    this.quietDepth++;
    try {
      return await fn();
    } finally {
      this.quietDepth--;
      this.ignoreFor(500);
    }
  }

  private onChange(change: ClipChange): void {
    const s = this.deps.settings.get();
    if (!s.clipboardEnabled) return;
    // Checked straight away and cheaply; the content is read only once the copy settles.
    if (change.own || this.quietDepth > 0 || this.now() < this.quietUntil) return void this.skipped.own++;
    if (s.clipboardPaused) return void this.skipped.paused++;
    this.pending = change;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const c = this.pending;
      this.pending = null;
      if (c) void this.capture(c).catch((err) => console.warn(`[clipboard] could not read a copy: ${err instanceof Error ? err.message : String(err)}`));
    }, SETTLE_MS);
    this.timer.unref?.();
  }

  /** Reads and keeps one copy (if the rules allow). Exposed for tests. */
  async capture(change: ClipChange): Promise<ClipItem | null> {
    const s = this.deps.settings.get();
    if (!s.clipboardEnabled || s.clipboardPaused || change.own) return null;
    if (change.private) {
      this.skipped.private++;
      return null;
    }
    if (change.source && s.clipboardIgnoredApps.some((a) => a.toLowerCase() === change.source!.toLowerCase())) {
      this.skipped.ignored++;
      return null;
    }
    const p = this.deps.platform;
    if (change.files.length) {
      const files = change.files.slice(0, CLIP_LIMITS.maxFiles);
      const text = files.join('\n');
      return this.keep({ kind: 'files', text, files, bytes: Buffer.byteLength(text) }, change.source);
    }
    if (change.text) {
      const text = await p.readText();
      if (this.skipText && this.now() < this.skipText.until && text === this.skipText.text) {
        this.skipText = null;
        this.skipped.own++;
        return null;
      }
      if (text.trim()) {
        if (text.length > CLIP_LIMITS.maxTextChars) {
          this.skipped.tooBig++;
          console.log(`[clipboard] skipped a copy of ${text.length} characters (too big)`);
          return null;
        }
        return this.keep({ kind: classifyText(text), text, bytes: Buffer.byteLength(text) }, change.source);
      }
    }
    if (change.image) {
      const img = await p.readImage({ maxPixels: CLIP_LIMITS.maxImagePixels, maxBytes: CLIP_LIMITS.maxImageBytes });
      if (img === 'too-big') {
        this.skipped.tooBig++;
        console.log('[clipboard] skipped an image (too big)');
        return null;
      }
      if (img) return this.keep({ kind: 'image', text: '', image: { width: img.width, height: img.height, bytes: img.png.length }, bytes: img.png.length }, change.source, img);
    }
    return null;
  }

  /** Adds an item, or moves the same one to the top. */
  private keep(
    content: Pick<ClipItem, 'kind' | 'text' | 'bytes'> & Partial<Pick<ClipItem, 'files' | 'image'>>,
    source: string | null,
    img?: { png: Buffer; thumb: string },
  ): ClipItem | null {
    const hash = createHash('sha256')
      .update(content.kind === 'image' ? img!.png : content.kind === 'link' ? `text\u0000${content.text}` : `${content.kind}\u0000${content.text}`)
      .digest('hex');
    const store = this.deps.store;
    const at = new Date(this.now()).toISOString();
    let item = store.items.find((i) => i.hash === hash);
    // Updraft's own Copy or Paste coming back: it only moves its item to the top. If that item was deleted
    // meanwhile, it isn't brought back as a new copy "from Updraft".
    const echo = Boolean(this.lastWrite && this.lastWrite.hash === hash && this.now() < this.lastWrite.until && source && OWN_APPS.has(source.toLowerCase()));
    if (!item && echo) return null;
    if (item) {
      item.copiedAt = at;
      // Copied again from another app: that's its app now. Put back by Updraft (Copy, Paste): it keeps its own.
      if (source && !OWN_APPS.has(source.toLowerCase())) item.source = source;
    } else {
      item = { id: randomUUID(), ...content, hash, createdAt: at, copiedAt: at, source, pinned: false };
      if (img) store.putImage(item.id, img.png, img.thumb);
      store.items.push(item);
      this.trim();
    }
    store.saveSoon();
    this.deps.notify();
    return item;
  }

  /** Keeps at most maxItems unpinned items (oldest first out). */
  private trim(): void {
    const unpinned = this.deps.store.items.filter((i) => !i.pinned).sort((a, b) => b.copiedAt.localeCompare(a.copiedAt));
    for (const old of unpinned.slice(CLIP_LIMITS.maxItems)) this.drop(old.id);
  }

  private drop(id: string): void {
    const store = this.deps.store;
    const item = store.items.find((i) => i.id === id);
    if (!item) return;
    store.items = store.items.filter((i) => i.id !== id);
    if (item.kind === 'image') store.deleteImage(id);
  }

  /** Deletes unpinned items older than "Keep history". */
  sweep(): number {
    const r = this.deps.settings.get().clipboardRetention;
    const old = this.deps.store.items.filter((i) => isExpired(i, r, this.now()));
    for (const i of old) this.drop(i.id);
    if (old.length) {
      this.deps.store.saveSoon();
      this.deps.notify();
      console.log(`[clipboard] removed ${old.length} item(s) past "Keep history"`);
    }
    return old.length;
  }

  // ---- The page and the picker ----

  rows(): ClipRow[] {
    // Newest last in the store, so reversed first: items copied in the same millisecond still come newest first.
    return orderClips([...this.deps.store.items].reverse()).map(({ hash: _h, ...rest }) => ({ ...rest, ...(rest.kind === 'image' ? { thumb: this.deps.store.thumb(rest.id) } : {}) }));
  }

  view(): ClipboardView {
    const s = this.deps.settings.get();
    return { enabled: s.clipboardEnabled, paused: s.clipboardPaused, items: this.rows(), pickerHotkey: s.clipboardPickerHotkey, phone: this.deps.phone?.() ?? NO_PHONE };
  }

  private require(id: string): ClipItem {
    const item = this.deps.store.items.find((i) => i.id === id);
    if (!item) throw new Error('That item is no longer in your clipboard history');
    return item;
  }

  /** Puts an item on the clipboard (plain: its text only). It moves to the top. */
  async copy(id: string, plain = false): Promise<void> {
    const item = this.require(id);
    const p = this.deps.platform;
    // Updraft's own write comes back as a copy of the same thing: it only moves the item to the top, and the item
    // keeps the app it really came from (see keep()).
    this.lastWrite = { hash: plain && item.kind !== 'text' && item.kind !== 'link' ? '' : item.hash, until: this.now() + 3000 };
    if (plain || item.kind === 'text' || item.kind === 'link') await p.writeText(item.text);
    else if (item.kind === 'image') {
      const png = this.deps.store.image(item.id);
      if (!png) throw new Error('That image is no longer saved');
      await p.writeImage(png);
    } else if (!(await p.writeFiles(item.files ?? []))) throw new Error("The files couldn't be put on the clipboard");
    item.copiedAt = new Date(this.now()).toISOString();
    this.deps.store.saveSoon();
    this.deps.notify();
  }

  /** Pastes into `target` (the app you were in), or into whatever is in front after Updraft's windows hide. */
  async paste(id: string, opts: { plain?: boolean; target?: AppTarget | null } = {}): Promise<boolean> {
    await this.copy(id, opts.plain);
    this.deps.hideWindows();
    if (!opts.target) await new Promise((r) => setTimeout(r, 200));
    const ok = await this.deps.platform.paste(opts.target ?? null);
    if (!ok) console.warn('[clipboard] paste was not confirmed; the item is on the clipboard (paste it yourself)');
    return ok;
  }

  pin(id: string, pinned: boolean): ClipboardView {
    const item = this.require(id);
    if (pinned && !item.pinned) {
      item.pinned = true;
      item.pinOrder = Math.max(-1, ...this.deps.store.items.filter((i) => i.pinned && i !== item).map((i) => i.pinOrder ?? 0)) + 1;
    } else if (!pinned && item.pinned) {
      item.pinned = false;
      delete item.pinOrder;
      delete item.name;
      item.shortcut = null;
    }
    this.renumberPins();
    this.changed();
    return this.view();
  }

  rename(id: string, name: string): ClipboardView {
    const item = this.require(id);
    if (!item.pinned) throw new Error('Pin it first to give it a name');
    const clean = name.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (clean) item.name = clean;
    else delete item.name;
    this.changed();
    return this.view();
  }

  /** Pinned items in the order given (unknown or unpinned ids are ignored; missing ones keep their place after). */
  reorder(ids: string[]): ClipboardView {
    const pinned = this.deps.store.items.filter((i) => i.pinned);
    const order = [...ids.filter((id) => pinned.some((p) => p.id === id)), ...orderClips(pinned).map((p) => p.id).filter((id) => !ids.includes(id))];
    order.forEach((id, k) => (this.require(id).pinOrder = k));
    this.changed();
    return this.view();
  }

  private renumberPins(): void {
    orderClips(this.deps.store.items.filter((i) => i.pinned)).forEach((p, k) => (p.pinOrder = k));
  }

  remove(id: string): ClipboardView {
    this.require(id);
    this.drop(id);
    this.changed();
    return this.view();
  }

  /** Clear history: everything but pinned items (you confirmed it). */
  clear(): ClipboardView {
    for (const i of this.deps.store.items.filter((x) => !x.pinned)) this.drop(i.id);
    this.changed();
    console.log('[clipboard] history cleared (pinned items kept)');
    return this.view();
  }

  setPaused(paused: boolean): ClipboardView {
    this.deps.settings.update({ clipboardPaused: paused });
    console.log(`[clipboard] capture ${paused ? 'paused' : 'resumed'}`);
    this.deps.notify();
    return this.view();
  }

  // ---- Shortcuts ----

  /** Every shortcut Updraft uses besides `exceptItem`'s own. */
  private taken(exceptItem?: string): { label: string; spec: string }[] {
    const s = this.deps.settings.get();
    return [
      ...this.deps.otherShortcuts(),
      { label: 'clipboard picker shortcut', spec: s.clipboardPickerHotkey },
      ...this.deps.store.items.filter((i) => i.pinned && i.shortcut && i.id !== exceptItem).map((i) => ({ label: `shortcut for "${i.name ?? i.text.slice(0, 30)}"`, spec: i.shortcut! })),
    ];
  }

  checkShortcut(id: string, spec: string): ShortcutCheck {
    return checkShortcut(spec, this.taken(id), process.platform === 'darwin');
  }

  /** The picker's own shortcut, checked against everything else. */
  checkPickerShortcut(spec: string): ShortcutCheck {
    return checkShortcut(spec, this.taken().filter((t) => t.label !== 'clipboard picker shortcut'), process.platform === 'darwin');
  }

  setShortcut(id: string, spec: string | null): ClipboardView {
    const item = this.require(id);
    if (!item.pinned) throw new Error('Only pinned items can have a shortcut');
    if (spec) {
      const c = this.checkShortcut(id, spec);
      if (!c.ok) throw new Error(c.conflict);
      item.shortcut = spec;
    } else item.shortcut = null;
    this.changed();
    return this.view();
  }

  /** Pinned items with shortcuts, for the hotkey listener. */
  itemShortcuts(): { spec: string; id: string }[] {
    return this.deps.store.items.filter((i) => i.pinned && i.shortcut).map((i) => ({ spec: i.shortcut!, id: i.id }));
  }

  image(id: string): string | null {
    const png = this.deps.store.image(id);
    return png ? `data:image/png;base64,${png.toString('base64')}` : null;
  }

  // ---- From the phone ----

  /** Text or a picture sent from your phone: kept (from "Phone") and put on the clipboard, ready to paste. */
  fromPhone(content: { text?: string; image?: { png: Buffer; width: number; height: number; thumb: string } }): ClipItem {
    let item: ClipItem;
    if (content.text !== undefined) {
      const text = content.text.slice(0, CLIP_LIMITS.maxTextChars);
      // From the phone: never an echo of Updraft's own write, so always kept.
      item = this.keep({ kind: classifyText(text), text, bytes: Buffer.byteLength(text) }, 'Phone')!;
    } else if (content.image) {
      const img = content.image;
      item = this.keep({ kind: 'image', text: '', image: { width: img.width, height: img.height, bytes: img.png.length }, bytes: img.png.length }, 'Phone', img)!;
    } else throw new Error('Nothing was sent');
    void this.copy(item.id).catch(() => {});
    return item;
  }

  /** What the phone page offers for an item: its text, or an image. */
  offerFor(id: string): { title: string; text?: string; image?: string } {
    const item = this.require(id);
    if (item.kind === 'image') return { title: item.name ?? 'Image', image: this.image(id) ?? undefined };
    return { title: item.name ?? (item.kind === 'files' ? 'File paths' : 'Text'), text: item.text };
  }

  private changed(): void {
    this.deps.store.saveSoon();
    this.deps.notify();
  }
}
