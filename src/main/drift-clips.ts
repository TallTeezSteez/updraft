// Send to Drift (Clipboard page): queues text in drift-clips.json in Updraft's data folder. Not on the dictation path:
// it only runs when you press the button, and only while Settings has driftClipsEnabled on.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ipcMain } from 'electron';
import { DRIFT_CLIPS_FILE, DriftClipsChannel, addDriftClip, parseDriftClips } from '../shared/drift-clips';
import { writeFileAtomic } from './fs-atomic';

export function registerDriftClips(userData: string, enabled: () => boolean): void {
  const file = path.join(userData, DRIFT_CLIPS_FILE);
  ipcMain.handle(DriftClipsChannel.Send, (_e, text: unknown, from: unknown) => {
    if (!enabled() || typeof text !== 'string' || !text.trim()) return false;
    let raw: string | null = null;
    try { raw = readFileSync(file, 'utf8'); } catch { /* first clip */ }
    const next = addDriftClip(parseDriftClips(raw), { text, from: typeof from === 'string' && from ? from : 'Clipboard' }, Date.now(), randomUUID());
    writeFileAtomic(file, JSON.stringify(next));
    console.log(`[drift] clip queued (${next.length} waiting)`);
    return true;
  });
}
