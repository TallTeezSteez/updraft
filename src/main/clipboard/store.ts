// Clipboard history on disk, apart from dictation history:
//   <userData>\clipboard\
//     items.dat    the list (encrypted with Windows DPAPI, like dictation history)
//     thumbs.dat   small image previews (encrypted)
//     img\<id>.dat each image (encrypted)
// If Windows' secure storage isn't working, nothing is written: history lasts until Updraft quits.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { ClipItem } from '../../shared/clipboard';
import { writeFileAtomic } from '../fs-atomic';
import type { Cipher } from '../history/cipher';

const SAVE_DELAY_MS = 400;

export class ClipStore {
  items: ClipItem[] = [];
  private thumbs = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private thumbsDirty = false;
  readonly dir: string;

  constructor(private readonly opts: { dir: string; cipher: Cipher }) {
    this.dir = opts.dir;
  }

  get persistent(): boolean {
    try {
      return this.opts.cipher.available();
    } catch {
      return false;
    }
  }

  private read<T>(file: string, fallback: T): T {
    const p = path.join(this.dir, file);
    if (!existsSync(p)) return fallback;
    try {
      return JSON.parse(this.opts.cipher.decrypt(readFileSync(p))) as T;
    } catch (err) {
      console.warn(`[clipboard] could not read ${file}; starting empty (the file was left as it is): ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    }
  }

  load(): void {
    if (!this.persistent) return;
    const items = this.read<ClipItem[]>('items.dat', []);
    this.items = Array.isArray(items) ? items.filter((i) => i && typeof i.id === 'string' && typeof i.hash === 'string') : [];
    this.thumbs = new Map(Object.entries(this.read<Record<string, string>>('thumbs.dat', {})));
  }

  thumb(id: string): string | undefined {
    return this.thumbs.get(id);
  }

  /** Saves a little later (several copies in a row are written once). */
  saveSoon(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.persistent) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileAtomic(path.join(this.dir, 'items.dat'), this.opts.cipher.encrypt(JSON.stringify(this.items)));
      if (this.thumbsDirty) {
        writeFileAtomic(path.join(this.dir, 'thumbs.dat'), this.opts.cipher.encrypt(JSON.stringify(Object.fromEntries(this.thumbs))));
        this.thumbsDirty = false;
      }
    } catch (err) {
      console.error(`[clipboard] could not save: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private imageFile(id: string): string {
    if (!/^[a-z0-9-]{8,64}$/i.test(id)) throw new Error('Invalid item');
    return path.join(this.dir, 'img', `${id}.dat`);
  }

  /** Images held in memory when nothing can be saved. */
  private memoryImages = new Map<string, Buffer>();

  putImage(id: string, png: Buffer, thumb: string): void {
    this.thumbs.set(id, thumb);
    this.thumbsDirty = true;
    if (!this.persistent) {
      this.memoryImages.set(id, png);
      return;
    }
    mkdirSync(path.join(this.dir, 'img'), { recursive: true });
    writeFileAtomic(this.imageFile(id), this.opts.cipher.encrypt(png.toString('base64')));
  }

  image(id: string): Buffer | null {
    if (!this.persistent) return this.memoryImages.get(id) ?? null;
    const f = this.imageFile(id);
    if (!existsSync(f)) return null;
    try {
      return Buffer.from(this.opts.cipher.decrypt(readFileSync(f)), 'base64');
    } catch {
      return null;
    }
  }

  deleteImage(id: string): void {
    this.memoryImages.delete(id);
    if (this.thumbs.delete(id)) this.thumbsDirty = true;
    try {
      rmSync(this.imageFile(id), { force: true });
    } catch {
      // an invalid id has no file
    }
  }
}
