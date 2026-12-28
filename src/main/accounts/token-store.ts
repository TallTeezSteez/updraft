// Account tokens (Google, Microsoft), encrypted with the OS keychain (Electron safeStorage: Windows DPAPI, the macOS
// Keychain) and saved atomically in userData. No file exists until the first sign-in; Sign out removes the account.
// If the keychain isn't available, nothing is saved (sign-in still works until Updraft closes).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AccountFeature, AccountId } from '../../shared/accounts';
import type { Cipher } from '../history/cipher';
import { writeFileAtomic } from '../fs-atomic';

export const TOKENS_FILE = 'account-tokens.json';

export interface SavedAccount {
  refreshToken: string;
  accessToken: string | null;
  expiresAt: number;
  scope: string;
  granted: AccountFeature[];
  who: string | null;
}

const IDS: AccountId[] = ['google', 'microsoft'];

export class TokenStore {
  readonly file: string;
  /** Kept in memory too, so a PC without a keychain still works until Updraft closes. */
  private cache: Partial<Record<AccountId, SavedAccount>> | null = null;

  constructor(dir: string, private readonly cipher: Cipher) {
    this.file = path.join(dir, TOKENS_FILE);
  }

  private load(): Partial<Record<AccountId, SavedAccount>> {
    if (this.cache) return this.cache;
    const out: Partial<Record<AccountId, SavedAccount>> = {};
    try {
      if (existsSync(this.file) && this.cipher.available()) {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { accounts?: Record<string, unknown> };
        for (const id of IDS) {
          const enc = raw.accounts?.[id];
          if (typeof enc !== 'string') continue;
          const a = JSON.parse(this.cipher.decrypt(Buffer.from(enc, 'base64'))) as SavedAccount;
          if (typeof a.refreshToken === 'string' && a.refreshToken) out[id] = a;
        }
      }
    } catch (err) {
      console.warn(`[accounts] saved sign-ins could not be read; sign in again: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.cache = out;
    return out;
  }

  private save(all: Partial<Record<AccountId, SavedAccount>>): void {
    this.cache = all;
    const ids = IDS.filter((id) => all[id]);
    if (!ids.length) {
      rmSync(this.file, { force: true });
      return;
    }
    if (!this.cipher.available()) return;
    const accounts: Record<string, string> = {};
    for (const id of ids) accounts[id] = this.cipher.encrypt(JSON.stringify(all[id])).toString('base64');
    writeFileAtomic(this.file, JSON.stringify({ version: 1, accounts }));
  }

  get(id: AccountId): SavedAccount | null {
    return this.load()[id] ?? null;
  }

  set(id: AccountId, account: SavedAccount): void {
    this.save({ ...this.load(), [id]: account });
  }

  remove(id: AccountId): void {
    const all = { ...this.load() };
    delete all[id];
    this.save(all);
  }
}
