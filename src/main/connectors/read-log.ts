// connectors-reads.jsonl: one line per tool call, so you can see when Claude Code looked at your meetings.
// Only the time, the client's name, the tool and a short hash of each meeting ID (for dictation history, only how many
// dictations were returned). Never titles, query words or text.
import { createHash, createHmac } from 'node:crypto';
import { appendFile, rename, stat } from 'node:fs/promises';

/**
 * A short, one-way stand-in for a meeting ID (the folder name holds the title, so the ID itself isn't logged). With
 * this install's random salt, the hash can't be matched by guessing likely titles.
 */
export function shortHash(id: string, salt = ''): string {
  return (salt ? createHmac('sha256', salt) : createHash('sha256')).update(id).digest('hex').slice(0, 12);
}

/** The client's name from its User-Agent: letters, digits and . _ / - only, short. */
export function clientName(userAgent: string | undefined): string {
  const first = (userAgent ?? '').trim().split(/\s+/)[0] ?? '';
  return first.replace(/[^A-Za-z0-9._/-]/g, '').slice(0, 40) || 'unknown';
}

/** A web app's name from its metadata document: letters, digits, spaces and . _ - only, short. */
function remoteClientName(name: string | undefined): string {
  return (name ?? '').replace(/[^A-Za-z0-9 ._-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'unknown';
}

export interface ReadEntry {
  t: string;
  client: string;
  tool: string;
  ids: string[];
  /** History tools: how many dictations were returned. Never their text, times or the search words. */
  count?: number;
  /** Web access (step 6): the read came through the web address. `client` is then the app's name from its document. */
  via?: 'remote';
  /** Web access: the host the app's document is on (claude.ai, chatgpt.com). */
  host?: string;
}

const MAX_LOG_BYTES = 1024 * 1024;

export class ReadLog {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private file: string | null,
    private readonly salt = '',
  ) {}

  setFile(file: string | null): void {
    this.file = file;
  }

  /** Adds a line. Meeting IDs are hashed here; a write that fails is skipped (it must never break a tool call). */
  record(client: string, tool: string, meetingIds: string[], now = new Date(), count?: number): Promise<void> {
    const entry: ReadEntry = { t: now.toISOString(), client: clientName(client), tool: tool.replace(/[^a-z_]/g, '').slice(0, 40), ids: this.hashes(meetingIds) };
    // History tools: only how many dictations were returned.
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0) entry.count = count;
    return this.write(entry);
  }

  /** A read through web access: the app's name from its metadata document (not its User-Agent) and "remote". */
  recordRemote(name: string, host: string, tool: string, meetingIds: string[], now = new Date()): Promise<void> {
    return this.write({ t: now.toISOString(), client: remoteClientName(name), tool: tool.replace(/[^a-z_]/g, '').slice(0, 40), ids: this.hashes(meetingIds), via: 'remote', host: host.replace(/[^a-z0-9.-]/g, '').slice(0, 60) });
  }

  private hashes(meetingIds: string[]): string[] {
    return [...new Set(meetingIds)].slice(0, 50).map((id) => shortHash(id, this.salt));
  }

  private write(entry: ReadEntry): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue
      .then(async () => {
        // Kept small: past 1 MB the old lines move to .old (replacing the one before).
        const size = await stat(file).then((s) => s.size, () => 0);
        if (size > MAX_LOG_BYTES) await rename(file, `${file}.old`).catch(() => {});
        await appendFile(file, line);
      })
      .catch(() => {});
    return this.queue;
  }
}
