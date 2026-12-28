import { existsSync, watch, type FSWatcher } from 'node:fs';

/**
 * Watches the meetings folder, so a meeting folder deleted, added or renamed in File Explorer refreshes the
 * Meetings page and the meeting note by itself. Only the folder's own entries are watched (not every file inside),
 * and changes are batched. If the folder doesn't exist yet, or moves, it keeps trying.
 */
export class MeetingsFolderWatch {
  private watcher: FSWatcher | null = null;
  private watching: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;

  constructor(
    private readonly root: () => string,
    private readonly onChange: () => void,
    private readonly opts: { debounceMs?: number; retryMs?: number } = {},
  ) {}

  start(): void {
    this.arm();
    this.retry ??= setInterval(() => {
      // The folder setting changed, or the folder was created or deleted: watch the right one.
      if (this.watching !== this.root() || !this.watcher) this.arm();
    }, this.opts.retryMs ?? 5000);
    this.retry.unref?.();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    this.watching = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.retry) clearInterval(this.retry);
    this.timer = null;
    this.retry = null;
  }

  private arm(): void {
    this.watcher?.close();
    this.watcher = null;
    const dir = this.root();
    this.watching = dir;
    if (!existsSync(dir)) return;
    try {
      this.watcher = watch(dir, { persistent: false }, () => this.changed());
      this.watcher.on('error', () => {
        // e.g. the meetings folder itself was deleted: try again later.
        this.watcher?.close();
        this.watcher = null;
        this.changed();
      });
    } catch {
      this.watcher = null;
    }
  }

  private changed(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onChange();
    }, this.opts.debounceMs ?? 400);
  }
}
