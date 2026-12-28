// The Connectors key: a random secret Claude Code sends with every request. Encrypted with safeStorage (Windows DPAPI,
// the macOS Keychain) and saved atomically in userData. No key file exists until Connectors is first turned on.
// The same file holds this install's random salt for the read log's meeting-ID hashes (also encrypted). A new key
// keeps the salt, so the log's hashes stay comparable.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Cipher } from '../history/cipher';
import { writeFileAtomic } from '../fs-atomic';
import { KEY_FILE } from './protocol';

export function newKey(): string {
  return randomBytes(32).toString('base64url');
}

interface Saved {
  encrypted?: unknown;
  salt?: unknown;
}

export class KeyStore {
  readonly file: string;

  constructor(dir: string, private readonly cipher: Cipher) {
    this.file = path.join(dir, KEY_FILE);
  }

  private saved(): Saved | null {
    if (!existsSync(this.file)) return null;
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Saved;
    } catch {
      return null;
    }
  }

  private decrypt(v: unknown): string | null {
    if (typeof v !== 'string' || !this.cipher.available()) return null;
    try {
      const text = this.cipher.decrypt(Buffer.from(v, 'base64'));
      return /^[A-Za-z0-9_-]{32,}$/.test(text) ? text : null;
    } catch {
      return null;
    }
  }

  /** The saved key, or null if there's none (or it can't be decrypted on this PC). */
  load(): string | null {
    return this.decrypt(this.saved()?.encrypted);
  }

  /** This install's read-log salt, or null before the first key. */
  salt(): string | null {
    return this.decrypt(this.saved()?.salt);
  }

  private write(key: string, salt: string): void {
    const enc = (s: string) => this.cipher.encrypt(s).toString('base64');
    writeFileAtomic(this.file, JSON.stringify({ version: 2, encrypted: enc(key), salt: enc(salt) }));
  }

  /** Makes and saves a new key (replacing any old one, keeping the salt). Throws if secure storage isn't available. */
  create(): string {
    if (!this.cipher.available()) throw new Error("Secure storage isn't available, so no key can be kept.");
    const key = newKey();
    this.write(key, this.salt() ?? newKey());
    return key;
  }

  /** The saved key, or a new one the first time. Makes sure there is a salt too. */
  loadOrCreate(): string {
    const key = this.load();
    if (!key) return this.create();
    if (!this.salt()) this.write(key, newKey());
    return key;
  }
}
