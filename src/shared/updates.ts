// Check for updates: what's in the version file posted with each release, and what the Settings button shows. Pure, so the
// tests and both systems share it.

export interface UpdateManifest {
  version: string;
  notes: string;
  file: string;
  url: string;
  sha256: string;
  size: number;
}

export type UpdateState =
  | { stage: 'idle' }
  | { stage: 'checking' }
  | { stage: 'up-to-date'; version: string }
  | { stage: 'available'; version: string; notes: string; sizeMb: number }
  | { stage: 'downloading'; version: string; notes: string; percent: number }
  /**
   * Windows: ready to install after you confirm. `automatic`: downloaded by "Update automatically" (both systems);
   * one click installs it ("Restart to update"; on a Mac that opens the disk for today's steps).
   */
  | { stage: 'ready-to-install'; version: string; notes: string; automatic?: true; message?: string }
  /** Mac: the .dmg is open, and it's your turn to drag it. */
  | { stage: 'disk-open'; version: string; notes: string }
  | { stage: 'installing'; version: string }
  | { stage: 'error'; message: string; version?: string; notes?: string };

export const UpdatesChannel = {
  State: 'updates:state',
  Check: 'updates:check',
  Download: 'updates:download',
  Cancel: 'updates:cancel',
  Install: 'updates:install',
  OpenDisk: 'updates:openDisk',
  QuitForUpdate: 'updates:quit',
  Changed: 'updates:changed',
} as const;

export interface UpdatesApi {
  state(): Promise<UpdateState>;
  check(): Promise<UpdateState>;
  download(): Promise<UpdateState>;
  cancel(): Promise<UpdateState>;
  install(): Promise<UpdateState>;
  openDisk(): Promise<UpdateState>;
  quitForUpdate(): Promise<void>;
  onChanged(callback: (state: UpdateState) => void): void;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Above zero when `a` is newer than `b`. Anything that isn't a plain version counts as oldest, so it's never offered. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => VERSION.exec(v)?.slice(1).map(Number) ?? null;
  const [x, y] = [parse(a), parse(b)];
  if (!x) return y ? -1 : 0;
  if (!y) return 1;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// Brakes for automatic updates (nothing uses them automatically yet). The release script signs the version, link,
// file name, size, fingerprint, notes and release date; `autoPaused` sits outside the signed part, so the pause switch can be flipped by
// editing the posted file without the key. Copies from before this ignore all three new fields, and so does the button.

/** Automatic updates wait this long after the release date (a weak brake: the date comes from the release computer). */
export const AUTO_UPDATE_WAIT_MS = 24 * 60 * 60 * 1000;

/** What the release script signs. A JSON array, so no field can run into the next one. Mirrored in scripts/release-key.mjs. */
export function signedPayload(m: SignedFields): string {
  return JSON.stringify(['updraft-update-v2', m.version, m.url, m.file, m.size, m.sha256.toLowerCase(), m.notes, m.releasedAt]);
}

/** Everything the signature covers. Notes longer than parseManifest keeps (5000 characters) can't be signed. */
export type SignedFields = Pick<UpdateManifest, 'version' | 'url' | 'file' | 'size' | 'sha256' | 'notes'> & { releasedAt: string };

export interface UpdateBrakes {
  /** ISO date the version file was signed, or null if it's missing or not a date. */
  releasedAt: string | null;
  /** Base64 Ed25519 signature, or null if missing or the wrong shape. */
  signature: string | null;
  /** The pause switch: true stops automatic downloads and installs. The button still works. */
  autoPaused: boolean;
}

/** Reads the new fields from a version file. Anything missing or odd reads as "not signed" / "not paused". */
export function parseBrakes(text: string): UpdateBrakes {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { releasedAt: null, signature: null, autoPaused: false };
  }
  const m = (raw && typeof raw === 'object' ? raw : {}) as { releasedAt?: unknown; signature?: unknown; autoPaused?: unknown };
  const releasedAt = typeof m.releasedAt === 'string' && m.releasedAt.length <= 40 && Number.isFinite(Date.parse(m.releasedAt)) ? m.releasedAt : null;
  const signature = typeof m.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(m.signature) ? m.signature : null;
  return { releasedAt, signature, autoPaused: m.autoPaused === true };
}

/** True once a full day has passed since the release date. A date in the future never counts as waited. */
export function waitedLongEnough(releasedAt: string, now: number): boolean {
  const at = Date.parse(releasedAt);
  return Number.isFinite(at) && now - at >= AUTO_UPDATE_WAIT_MS;
}

/** Checks a downloaded version file. Returns null for anything that doesn't look exactly right. */
export function parseManifest(text: string, isAllowedUrl: (url: string) => boolean): UpdateManifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const m = raw as Partial<UpdateManifest> | null;
  if (!m || typeof m !== 'object') return null;
  if (typeof m.version !== 'string' || !VERSION.test(m.version)) return null;
  if (typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(m.sha256)) return null;
  if (typeof m.file !== 'string' || !/^[A-Za-z0-9._-]+$/.test(m.file) || m.file.startsWith('.')) return null;
  if (typeof m.url !== 'string' || !isAllowedUrl(m.url)) return null;
  if (typeof m.size !== 'number' || !(m.size > 0)) return null;
  return { version: m.version, sha256: m.sha256.toLowerCase(), file: m.file, url: m.url, size: m.size, notes: typeof m.notes === 'string' ? m.notes.slice(0, 5000) : '' };
}
