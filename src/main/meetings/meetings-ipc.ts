import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import {
  autoSpeakerLabel,
  MeetingsChannel,
  type AskResult,
  type LiveLine,
  type SpeakerEdit,
  type SpeakerNames,
  type MeetingFile,
  type MeetingsState,
  type PhoneUploadState,
} from '../../shared/meetings';
import { editSpeakers } from './speakers';
import { type AskTurn, askAboutMeeting, describeAskError, MAX_QUESTION } from './ask';
import { writeFileAtomic } from '../fs-atomic';
import { listMeetings, listMeetingsAsync, MY_NOTES_FILE, NOTES_FILE, readMeta, setMeetingSpeakers, TRANSCRIPT_FILE } from './library';
import type { MeetingController } from './controller';
import { MeetingsList } from './list-flight';
import { lineClip, liveLineClip, readTimedTranscript } from './playback';
import { MEETING_AUDIO_RETENTION_OPTIONS, type MeetingAudioRetention } from '../../shared/settings';
import type { PhoneUpload } from './phone-upload';

export interface MeetingsIpcDeps {
  controller: MeetingController;
  phone: PhoneUpload;
  root(): string;
  toggle(): Promise<void>;
  /** The main window, for dialogs and events; null if it isn't open. */
  target(): BrowserWindow | null;
  /** Other windows that show meetings (the popped-out meeting note); they get the same events. */
  otherTargets?(): BrowserWindow[];
  popOutNote?(id: string): void;
  /** For Ask anything: the saved key (or null) and the notes model. */
  claude?(): { apiKey: string | null; model: string };
  liveLines?(id: string): LiveLine[];
  /** Settings → Keep meeting audio, for when each meeting's kept audio expires. */
  audioRetention?(): MeetingAudioRetention;
  /** Settings.meetingsListSingleFlight (speed experiment E1): share list scans and fold bursts of change events. */
  listSingleFlight?(): boolean;
}

/** The longest "my notes" kept (about 50 pages of text). */
const MY_NOTES_MAX = 200_000;

const AUDIO_EXTENSIONS = ['m4a', 'mp3', 'wav', 'aac', 'caf', 'flac', 'ogg', 'opus', 'wma', 'webm', 'mp4', 'mov', 'mkv', 'amr', '3gp'];

/** The IPC behind the Meetings page. Moved unchanged from the old Meetings window. */
export class MeetingsIpc {
  private readonly list: MeetingsList;

  constructor(private readonly deps: MeetingsIpcDeps) {
    this.list = new MeetingsList({
      scanSync: listMeetings,
      scanAsync: (root, retention) => listMeetingsAsync(root, retention),
      send: () => this.send(MeetingsChannel.ListChanged),
      enabled: () => deps.listSingleFlight?.() ?? false,
    });
    ipcMain.handle(MeetingsChannel.GetState, () => deps.controller.state);
    ipcMain.handle(MeetingsChannel.List, () => this.list.list(deps.root(), deps.audioRetention?.() ?? 'forever'));
    ipcMain.handle(MeetingsChannel.ReadTimed, (_e, id: string) => readTimedTranscript(path.join(deps.root(), deps.controller.currentId(this.checkId(id)))));
    ipcMain.handle(MeetingsChannel.LineAudio, (_e, id: string, index: number) => {
      if (!Number.isInteger(index) || index < 0) throw new Error('Invalid line');
      const wav = lineClip(path.join(deps.root(), deps.controller.currentId(this.checkId(id))), index);
      // An ArrayBuffer of exactly the clip (a Buffer may be a view into a bigger shared one).
      return wav ? wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) : null;
    });
    ipcMain.handle(MeetingsChannel.LiveLineAudio, (_e, id: string, track: unknown, start: unknown, end: unknown) => {
      if ((track !== 'you' && track !== 'them') || typeof start !== 'number' || typeof end !== 'number') throw new Error('Invalid line');
      const folder = path.join(deps.root(), deps.controller.currentId(this.checkId(id)));
      if (!existsSync(folder)) return null;
      const wav = liveLineClip(folder, track, start, end);
      return wav ? wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) : null;
    });
    ipcMain.handle(MeetingsChannel.CountExpiredAudio, (_e, retention: unknown) => {
      if (!(MEETING_AUDIO_RETENTION_OPTIONS as readonly unknown[]).includes(retention)) throw new Error('Invalid choice');
      return deps.controller.countExpiredAudio(retention as MeetingAudioRetention);
    });
    ipcMain.handle(MeetingsChannel.Toggle, () => deps.toggle());
    ipcMain.handle(MeetingsChannel.Retry, (_e, id: string) => deps.controller.retry(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.Open, async (_e, id: string, what: MeetingFile) => {
      const folder = path.join(deps.root(), this.checkId(id));
      const target = what === 'notes' ? path.join(folder, NOTES_FILE) : what === 'transcript' ? path.join(folder, TRANSCRIPT_FILE) : folder;
      const error = await shell.openPath(target);
      if (error) throw new Error(error);
    });
    ipcMain.handle(MeetingsChannel.Read, (_e, id: string, what: 'notes' | 'transcript') => {
      const folder = path.join(deps.root(), this.checkId(id));
      return readFileSync(path.join(folder, what === 'notes' ? NOTES_FILE : TRANSCRIPT_FILE), 'utf8');
    });
    ipcMain.handle(MeetingsChannel.OpenFolder, async () => {
      const error = await shell.openPath(deps.root());
      if (error) throw new Error(error);
    });
    ipcMain.handle(MeetingsChannel.ImportFile, async () => {
      const options: Electron.OpenDialogOptions = {
        title: 'Import a recording',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Recordings', extensions: AUDIO_EXTENSIONS },
          { name: 'All files', extensions: ['*'] },
        ],
      };
      const parent = deps.target();
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      if (result.canceled) return 0;
      for (const file of result.filePaths) {
        // The file's date is the best guess at when it was recorded until its own metadata says otherwise.
        deps.controller.importRecording(file, { move: false, recordedAt: statSync(file).mtime });
      }
      return result.filePaths.length;
    });
    ipcMain.handle(MeetingsChannel.PhoneStart, () => deps.phone.start());
    ipcMain.handle(MeetingsChannel.PhoneStop, () => deps.phone.stop());
    ipcMain.handle(MeetingsChannel.Rename, (_e, id: string, title: string) => deps.controller.rename(this.checkId(id), String(title)));
    ipcMain.handle(MeetingsChannel.Delete, (_e, id: string) => deps.controller.remove(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.SetGroup, (_e, id: string, group: string | null) =>
      deps.controller.setGroup(this.checkId(id), typeof group === 'string' ? group : null),
    );
    ipcMain.handle(MeetingsChannel.Keep, (_e, id: string) => deps.controller.keep(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.Discard, (_e, id: string) => deps.controller.discard(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.Pause, () => deps.controller.pause());
    ipcMain.handle(MeetingsChannel.Resume, () => deps.controller.resume());
    ipcMain.handle(MeetingsChannel.FinishPaused, () => deps.controller.finishPaused());
    ipcMain.handle(MeetingsChannel.ResolveId, (_e, id: string) => deps.controller.currentId(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.ReadMyNotes, (_e, id: string) => {
      const file = path.join(deps.root(), deps.controller.currentId(this.checkId(id)), MY_NOTES_FILE);
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    });
    ipcMain.handle(MeetingsChannel.SaveMyNotes, (_e, id: string, text: string) => {
      const current = deps.controller.currentId(this.checkId(id));
      const folder = path.join(deps.root(), current);
      if (!existsSync(folder)) throw new Error('This meeting is no longer in the meetings folder');
      writeFileAtomic(path.join(folder, MY_NOTES_FILE), String(text).slice(0, MY_NOTES_MAX));
      return current;
    });
    ipcMain.handle(MeetingsChannel.SetSpeakers, (_e, id: string, names: SpeakerNames) => {
      setMeetingSpeakers(path.join(deps.root(), deps.controller.currentId(this.checkId(id))), names ?? {});
      this.sendListChanged();
    });
    ipcMain.handle(MeetingsChannel.EditSpeakers, (_e, id: string, edit: SpeakerEdit) => {
      const folder = path.join(deps.root(), deps.controller.currentId(this.checkId(id)));
      if (!existsSync(folder)) throw new Error('This meeting is no longer in the meetings folder');
      editSpeakers(folder, edit);
      this.sendListChanged();
    });
    ipcMain.handle(MeetingsChannel.LiveLines, (_e, id: string) => deps.liveLines?.(this.checkId(id)) ?? []);
    ipcMain.handle(MeetingsChannel.PopOutNote, (_e, id: string) => deps.popOutNote?.(this.checkId(id)));
    ipcMain.handle(MeetingsChannel.Ask, async (_e, id: string, question: string, history: AskTurn[]): Promise<AskResult> => {
      const claude = deps.claude?.() ?? { apiKey: null, model: 'claude-haiku-5-5' };
      try {
        const q = String(question ?? '').trim();
        if (!q) return { ok: false, error: 'Type a question first.' };
        const folder = path.join(deps.root(), deps.controller.currentId(this.checkId(id)));
        const transcriptFile = path.join(folder, TRANSCRIPT_FILE);
        if (!existsSync(transcriptFile)) return { ok: false, error: 'You can ask once this meeting has been transcribed.' };
        const notesFile = path.join(folder, NOTES_FILE);
        const turns = (Array.isArray(history) ? history : [])
          .filter((t) => t && typeof t.question === 'string' && typeof t.answer === 'string')
          .map((t) => ({ question: t.question.slice(0, MAX_QUESTION), answer: t.answer.slice(0, 8000) }));
        const started = Date.now();
        const names = readMeta(folder).speakers;
        const named = [
          names?.you ? `"You" is ${names.you}.` : '',
          names?.them ? `"Them" is ${names.them}.` : '',
          ...Object.entries(names?.others ?? {}).map(([k, v]) => `"${autoSpeakerLabel(k)}" is ${v}.`),
        ]
          .filter(Boolean)
          .join(' ');
        const answer = await askAboutMeeting({
          ...claude,
          transcript: (named ? `> ${named}\n\n` : '') + readFileSync(transcriptFile, 'utf8'),
          notes: existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : null,
          history: turns,
          question: q,
        });
        // Never log the question or the answer.
        console.log(`[meetings] answered a question with ${claude.model} (${Date.now() - started} ms)`);
        return { ok: true, answer };
      } catch (err) {
        console.warn(`[meetings] question not answered: ${err instanceof Error ? err.constructor.name : 'error'}`);
        return { ok: false, error: describeAskError(err, claude.model) };
      }
    });
  }

  sendState(state: MeetingsState): void {
    this.send(MeetingsChannel.State, state);
  }

  sendPhoneState(state: PhoneUploadState): void {
    this.send(MeetingsChannel.PhoneState, state);
  }

  sendLive(lines: LiveLine[]): void {
    this.send(MeetingsChannel.Live, lines);
  }

  sendListChanged(): void {
    this.list.changed();
  }

  private send(channel: string, ...args: unknown[]): void {
    for (const win of [this.deps.target(), ...(this.deps.otherTargets?.() ?? [])]) {
      if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
    }
  }

  /** Ids are folder names; refuse anything that could point outside the meetings folder. */
  private checkId(id: string): string {
    if (typeof id !== 'string' || !id || id !== path.basename(id) || id === '.' || id === '..') throw new Error('Invalid meeting');
    return id;
  }
}
