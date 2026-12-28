// The Speech Models page: downloads with progress and a SHA-256 check, and removal. Everything here lives in your own speech
// folders, never inside the app, so updates leave it alone. What's bundled in the installer can't be removed.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ModelsView, ModelView, SystemFacts } from '../../shared/models';
import { recommendModelFor } from '../../shared/models';
import { downloadVerified, DownloadError, plainDownloadError, requireFreeSpace, type FetchLike } from '../download';
import { catalogFor, itemSizeMb, type CatalogItem, type ModelRoot } from './catalog';

export interface ModelDeps {
  platform: NodeJS.Platform;
  roots: Record<ModelRoot, string>;
  /** The speech folder inside the installed app, or null in a development copy. */
  bundledWhisperDir(): string | null;
  system(): SystemFacts;
  /** The model the speech engine has loaded. */
  loadedModel(): string;
  /** The model you've chosen, or null for the best installed. */
  savedModel(): string | null;
  setSavedModel(id: string | null): void;
  /** The spoken language setting; English when not given. */
  language?(): string;
  liveEngineSupported: boolean;
  /** Why the NVIDIA speed files can't be used here, or null if they can. */
  nvidiaBlocked(): string | null;
  gpuNote(): string | null;
  firstRun: boolean;
  markFirstRunDone(): void;
  unpack(kind: 'engine' | 'dlls', archive: string, into: string): Promise<void>;
  /** Stops what's using these files, so they can be replaced or removed. */
  beforeChange(id: string): Promise<void>;
  /** Picks up what changed: restarts the speech engine or live preview as needed. */
  afterChange(id: string): Promise<void>;
  notify(view: ModelsView): void;
  fetch?: FetchLike;
}

export class ModelService {
  private active: { id: string; abort: AbortController; done: number; total: number; shown: number } | null = null;
  private readonly errors = new Map<string, string>();
  private firstRun: boolean;

  constructor(private readonly deps: ModelDeps) {
    this.firstRun = deps.firstRun;
  }

  private items(): CatalogItem[] {
    return catalogFor(this.deps.platform);
  }

  private item(id: string): CatalogItem {
    const item = this.items().find((i) => i.id === id);
    if (!item) throw new Error('Unknown model');
    return item;
  }

  private inRoot(root: ModelRoot, relative: string): string {
    const base = path.resolve(this.deps.roots[root]);
    const full = path.resolve(base, relative);
    if (full === base || !full.startsWith(base + path.sep)) throw new Error('Refusing a path outside the speech folders');
    return full;
  }

  private isInstalledByYou(item: CatalogItem): boolean {
    return item.present.every((p) => existsSync(this.inRoot(p.root, p.path)));
  }

  private isIncluded(item: CatalogItem): boolean {
    const bundled = this.deps.bundledWhisperDir();
    return Boolean(bundled && item.present.every((p) => p.root === 'whisper' && existsSync(path.join(bundled, p.path))));
  }

  private unavailable(item: CatalogItem): string | null {
    if (item.group === 'nvidia') return this.deps.nvidiaBlocked();
    if (item.group === 'extras' && !this.deps.liveEngineSupported) return `${item.name} needs macOS 13.4 or newer.`;
    return null;
  }

  view(): ModelsView {
    const rec = recommendModelFor(this.deps.system(), this.deps.language?.() ?? 'en');
    const loaded = this.deps.loadedModel();
    const items: ModelView[] = this.items().map((item) => {
      const mine = this.isInstalledByYou(item);
      const included = this.isIncluded(item);
      const downloading = this.active?.id === item.id;
      const inUse = item.selectable && item.id === loaded;
      return {
        id: item.id,
        name: item.name,
        technical: item.technical,
        description: item.description,
        sizeMb: itemSizeMb(item),
        group: item.group,
        status: downloading ? 'downloading' : mine ? 'installed' : included ? 'included' : 'available',
        selectable: item.selectable,
        inUse,
        recommended: item.id === rec.id,
        removable: mine && !inUse && !downloading && !(item.selectable && item.id === this.deps.savedModel()),
        unavailable: mine || included ? null : this.unavailable(item),
        percent: downloading && this.active ? Math.floor((this.active.done / this.active.total) * 100) : null,
        error: this.errors.get(item.id) ?? null,
      };
    });
    return { items, firstRun: this.firstRun, recommendedId: rec.id, recommendedWhy: rec.why, gpuNote: this.deps.gpuNote(), downloading: this.active !== null };
  }

  /** Something outside changed, like what's known about the graphics card. */
  refresh(): void {
    this.changed();
  }

  private changed(): ModelsView {
    const view = this.view();
    this.deps.notify(view);
    return view;
  }

  /** Starts the download and returns right away; progress comes through notify. */
  download(id: string): ModelsView {
    const item = this.item(id);
    if (this.active) return this.view();
    const blocked = this.unavailable(item);
    if (blocked) {
      this.errors.set(id, blocked);
      return this.changed();
    }
    this.errors.delete(id);
    const total = Math.max(1, itemSizeMb(item) * 1e6);
    const active = { id, abort: new AbortController(), done: 0, total, shown: -1 };
    this.active = active;
    void this.run(item, active);
    return this.changed();
  }

  private async run(item: CatalogItem, active: NonNullable<ModelService['active']>): Promise<void> {
    try {
      for (const root of new Set(item.files.map((f) => f.root))) {
        requireFreeSpace(this.deps.roots[root], item.files.filter((f) => f.root === root).reduce((n, f) => n + f.sizeMb * 1e6, 0));
      }
      // Replacing something in use, like the NVIDIA engine on Windows, needs it stopped first. Only when it's there already.
      if (this.isInstalledByYou(item)) await this.deps.beforeChange(item.id);
      for (const file of item.files) {
        const dest = this.inRoot(file.root, file.to);
        await downloadVerified({
          url: file.url,
          dest,
          sha256: file.sha256,
          fetch: this.deps.fetch,
          signal: active.abort.signal,
          onBytes: (n) => {
            active.done = Math.min(active.total, active.done + n);
            const percent = Math.floor((active.done / active.total) * 100);
            if (percent !== active.shown) {
              active.shown = percent;
              this.changed();
            }
          },
        });
        if (file.unpack) {
          await this.deps.unpack(file.unpack.kind, dest, this.inRoot(file.root, file.unpack.into));
          rmSync(dest, { force: true });
        }
      }
      if (item.notice) {
        const notice = this.inRoot(item.notice.root, item.notice.to);
        mkdirSync(path.dirname(notice), { recursive: true });
        writeFileSync(notice, item.notice.text);
      }
      console.log(`[models] installed ${item.id}`);
      this.active = null;
      this.errors.delete(item.id);
      await this.deps.afterChange(item.id).catch((err: Error) => console.warn(`[models] after ${item.id}: ${err.message}`));
    } catch (err) {
      this.active = null;
      if (!(err instanceof DownloadError && err.kind === 'cancelled')) {
        console.warn(`[models] ${item.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        this.errors.set(item.id, plainDownloadError(err));
      }
      // Whatever arrived before the failure can stay: each file was checked, and it's only used once all are there.
    }
    this.changed();
  }

  cancel(): ModelsView {
    this.active?.abort.abort();
    return this.view();
  }

  async remove(id: string): Promise<ModelsView> {
    const item = this.item(id);
    if (this.active?.id === id) throw new Error("That's downloading right now. Cancel it first.");
    if (!this.isInstalledByYou(item)) throw new Error('Only what you downloaded can be removed. The model included with Updraft stays.');
    if (item.selectable && (item.id === this.deps.loadedModel() || item.id === this.deps.savedModel())) {
      throw new Error("That's the model in use. Choose another one first.");
    }
    await this.deps.beforeChange(item.id);
    for (const target of item.removes) rmSync(this.inRoot(target.root, target.path), { recursive: true, force: true });
    console.log(`[models] removed ${item.id}`);
    await this.deps.afterChange(item.id).catch((err: Error) => console.warn(`[models] after ${item.id}: ${err.message}`));
    return this.changed();
  }

  /** Choose this as your dictation model. */
  use(id: string): ModelsView {
    const item = this.item(id);
    if (!item.selectable) throw new Error('That one is used automatically.');
    if (!this.isInstalledByYou(item) && !this.isIncluded(item)) throw new Error('Download it first.');
    this.deps.setSavedModel(id);
    return this.changed();
  }

  finishFirstRun(): ModelsView {
    this.firstRun = false;
    this.deps.markFirstRunDone();
    return this.changed();
  }
}
