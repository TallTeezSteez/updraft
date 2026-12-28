// Send to Drift: text you send from the Clipboard page waits in a small list on this PC (drift-clips.json in
// Updraft's data folder) until Drift reads it through the local connector (list_drift_clips) and saves it as a
// highlight in Reading. Clips older than 30 days, and anything past 500, drop off. Nothing leaves this PC.

export const DRIFT_CLIPS_FILE = 'drift-clips.json';
export const DRIFT_CLIPS_MAX = 500;
export const DRIFT_CLIPS_DAYS = 30;
export const DRIFT_CLIP_MAX_CHARS = 20_000;

export interface DriftClip {
  id: string;
  /** When it was sent (ISO). */
  at: string;
  text: string;
  /** Where it came from: the app it was copied from, or "Clipboard". */
  from: string;
}

export const DriftClipsChannel = { Send: 'driftClips:send' } as const;

/** Exposed to the main window by its preload script as `window.driftApi`. */
export interface DriftApi {
  /** Queues text for Drift. Resolves false when Send to Drift is off or there's no text. */
  send(text: string, from: string): Promise<boolean>;
}

/** Adds a clip (same text again = moved to the newest), drops old ones and keeps at most DRIFT_CLIPS_MAX. Pure. */
export function addDriftClip(list: readonly DriftClip[], clip: { text: string; from: string }, now: number, id: string): DriftClip[] {
  const text = clip.text.trim().slice(0, DRIFT_CLIP_MAX_CHARS);
  if (!text) return pruneDriftClips(list, now);
  const kept = list.filter((c) => c.text !== text);
  return pruneDriftClips([...kept, { id, at: new Date(now).toISOString(), text, from: clip.from.slice(0, 80) }], now);
}

export function pruneDriftClips(list: readonly DriftClip[], now: number): DriftClip[] {
  const cut = now - DRIFT_CLIPS_DAYS * 86_400_000;
  return list.filter((c) => Date.parse(c.at) >= cut).slice(-DRIFT_CLIPS_MAX);
}

/** Clips sent after `since` (ISO; empty = all), oldest first. */
export function driftClipsSince(list: readonly DriftClip[], since: string | null | undefined): DriftClip[] {
  const t = since ? Date.parse(since) : NaN;
  return list.filter((c) => Number.isNaN(t) || Date.parse(c.at) > t).sort((a, b) => a.at.localeCompare(b.at));
}

/** Reads the saved list, tolerating a missing or broken file. */
export function parseDriftClips(raw: string | null): DriftClip[] {
  if (!raw) return [];
  try {
    const j = JSON.parse(raw) as unknown;
    if (!Array.isArray(j)) return [];
    return j.filter((c): c is DriftClip => !!c && typeof c.id === 'string' && typeof c.at === 'string' && typeof c.text === 'string' && typeof c.from === 'string');
  } catch {
    return [];
  }
}
