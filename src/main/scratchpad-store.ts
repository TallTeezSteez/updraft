import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_NOTE, MAX_NOTES, type ScratchNote, type ScratchpadView } from '../shared/scratchpad';
import { writeFileAtomic } from './fs-atomic';
import type { Cipher } from './history/cipher';

/**
 * Scratchpad notes in one encrypted file (Windows DPAPI, like history). An unreadable file is kept, never
 * overwritten: notes then can't be saved until it's sorted out. Without secure storage nothing is saved.
 */
export class ScratchpadStore {
  private notes: ScratchNote[] | null = null;
  private unreadable = false;
  private readonly file: string;

  constructor(private readonly opts: { dir: string; cipher: Cipher; now?: () => number }) {
    this.file = path.join(opts.dir, 'scratchpad.dat');
  }

  view(): ScratchpadView {
    const notes = this.load();
    return { available: this.opts.cipher.available() && !this.unreadable, notes: [...notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  }

  save(id: string | null, text: string): ScratchNote {
    if (!this.opts.cipher.available()) throw new Error("Windows secure storage isn't working, so notes can't be saved");
    const notes = this.load();
    if (this.unreadable) throw new Error("The scratchpad file couldn't be read, so it isn't changed");
    const body = text.slice(0, MAX_NOTE);
    const now = new Date(this.opts.now?.() ?? Date.now()).toISOString();
    let note = id ? notes.find((n) => n.id === id) : undefined;
    if (note) {
      note.text = body;
      note.updatedAt = now;
    } else {
      if (notes.length >= MAX_NOTES) throw new Error(`The scratchpad holds ${MAX_NOTES} notes; delete some first`);
      note = { id: randomUUID(), text: body, createdAt: now, updatedAt: now };
      notes.push(note);
    }
    this.write(notes);
    return { ...note };
  }

  remove(id: string): void {
    const notes = this.load();
    if (this.unreadable) return;
    this.notes = notes.filter((n) => n.id !== id);
    this.write(this.notes);
  }

  private load(): ScratchNote[] {
    if (this.notes) return this.notes;
    this.notes = [];
    if (!existsSync(this.file) || !this.opts.cipher.available()) return this.notes;
    try {
      const raw = JSON.parse(this.opts.cipher.decrypt(readFileSync(this.file))) as { notes?: ScratchNote[] };
      this.notes = (raw.notes ?? []).filter((n) => n && typeof n.id === 'string' && typeof n.text === 'string');
    } catch (err) {
      this.unreadable = true;
      console.error(`[scratchpad] could not read the notes file; it's kept as it is: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.notes;
  }

  private write(notes: ScratchNote[]): void {
    writeFileAtomic(this.file, this.opts.cipher.encrypt(JSON.stringify({ version: 1, notes })));
  }
}
