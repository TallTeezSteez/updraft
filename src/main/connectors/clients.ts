// connectors-clients.json in userData: which AI apps Updraft set up itself, so the page can say "Connected" without
// ever reading another app's settings (Claude Code's ~/.claude.json is never opened). Each record holds the app, the
// time and a one-way fingerprint of the key it was given; never the key. If the key changes (tray "Make a new key",
// Disconnect all), the fingerprint no longer matches and the page says "Key changed: Connect again".
// The file only appears after the first successful Connect; reading it never writes anything.
import { createHash, createHmac } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { ClientStatus } from '../../shared/connectors';
import { writeFileAtomic } from '../fs-atomic';
import { CLIENTS_FILE } from './protocol';

export interface ClientRecord {
  app: string;
  /** ISO time of the Connect. */
  time: string;
  fingerprint: string;
}

/** A short, one-way stand-in for the key (HMAC with this install's salt), so the file can't be used to connect. */
export function keyFingerprint(key: string, salt: string | null): string {
  return (salt ? createHmac('sha256', salt) : createHash('sha256')).update(`connectors-key:${key}`).digest('hex').slice(0, 24);
}

/**
 * Connected (with the newest read), "Key changed", or not connected. With `firstUse` (Claude Desktop, where Updraft
 * can't see whether you clicked Install), it's "Waiting for first use" until a read comes in after the record.
 */
export function clientStatus(record: ClientRecord | undefined, key: string | null, salt: string | null, lastRead: string | null, opts: { firstUse?: boolean } = {}): ClientStatus {
  if (!record) return { kind: 'not-connected' };
  if (!key || record.fingerprint !== keyFingerprint(key, salt)) return { kind: 'key-changed' };
  if (opts.firstUse && !(lastRead && Date.parse(lastRead) >= Date.parse(record.time))) return { kind: 'waiting' };
  return { kind: 'connected', lastRead };
}

export class ClientStore {
  readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, CLIENTS_FILE);
  }

  /** Every record; an empty list if there's no file (or it can't be read). Never writes. */
  async read(): Promise<Record<string, ClientRecord>> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as { clients?: unknown };
      const out: Record<string, ClientRecord> = {};
      if (parsed.clients && typeof parsed.clients === 'object') {
        for (const [id, r] of Object.entries(parsed.clients as Record<string, Partial<ClientRecord>>)) {
          if (r && typeof r.app === 'string' && typeof r.time === 'string' && typeof r.fingerprint === 'string') out[id] = { app: r.app, time: r.time, fingerprint: r.fingerprint };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private async write(clients: Record<string, ClientRecord>): Promise<void> {
    if (!Object.keys(clients).length) {
      await unlink(this.file).catch(() => {});
      return;
    }
    writeFileAtomic(this.file, JSON.stringify({ version: 1, clients }, null, 1));
  }

  /** After a successful Connect. */
  async record(app: string, key: string, salt: string | null, now = new Date()): Promise<void> {
    const clients = await this.read();
    clients[app] = { app, time: now.toISOString(), fingerprint: keyFingerprint(key, salt) };
    await this.write(clients);
  }

  async remove(app: string): Promise<void> {
    const clients = await this.read();
    if (!(app in clients)) return;
    delete clients[app];
    await this.write(clients);
  }

  async clear(): Promise<void> {
    await this.write({});
  }
}
