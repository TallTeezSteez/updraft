import { existsSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { MEETING_APPS, type Settings } from '../../shared/settings';
import { LEGACY_MEETINGS_FOLDER, MEETINGS_FOLDER } from '../../shared/app-identity';
import { followMove, pickFolder, type FolderPair } from '../folder-rule';
import { config } from '../config';
import { parseHotkey, ToggleHotkey } from '../keys';
import { currentPlatform } from '../platform';
import type { SettingsStore } from '../settings';
import { WhisperServerProvider } from '../stt/whisper-server';
import { convertRecording } from './audio-import';
import { MeetingCapture } from './capture';
import { MeetingController } from './controller';
import { MeetingDetector, type MeetingAppId } from './detector';
import type { MainWindow } from '../main-window';
import { MeetingBar } from './meeting-bar';
import { MeetingsIpc } from './meetings-ipc';
import { MeetingsFolderWatch } from './folder-watch';
import { LiveTranscriber } from './live';
import { listInstalledModels } from '../stt/whisper-server';
import { fastModelFor } from '../../shared/models';
import { ClaudeNotesGenerator } from './notes';
import { PhoneUpload } from './phone-upload';
import type { NoteWindow } from '../note-window';
import { cudaRuntimeDir } from '../live/engines';
import { hasNvidiaGpu, resolveLiveEnginePath } from '../live/setup';
import { SortformerSeparator, speakerModelPath } from './speakers';
import { ObsidianChannel } from '../../shared/obsidian';
import { EXPORT_RECORD_FILE, ObsidianExporter, isInside, safeName, startExportGuard } from './obsidian-export';
import { actionLines, driftSubfolder, findDriftRoot, inboxNote, writeNew } from '../drift-folder';

import { registerObsidianIpc } from './obsidian-ipc';
import { registerAccountsIpc } from '../accounts/ipc';
import { DriveSaver } from '../accounts/drive';
import type { AccountsService } from '../accounts/service';
import type { FetchLike } from '../accounts/oauth';
import { AccountsChannel } from '../../shared/accounts';
import { readMeta } from './library';

/** In userData: which Drift file each meeting was saved as (the Drift copy of the Obsidian record). */
const DRIFT_EXPORT_RECORD_FILE = 'drift-exports.json';

/** Where meetings go when no folder is chosen. Not Documents: Windows often lets OneDrive take that over. */
function defaultMeetingsRoot(): string {
  // Earlier versions saved in Documents; keep using that folder if it already exists so no meetings go missing.
  // Each place uses "Updraft Meetings", or "Wisper Clone Meetings" if it hasn't moved yet (main/data-folders.ts).
  const docs = pickFolder(path.join(app.getPath('documents'), MEETINGS_FOLDER), path.join(app.getPath('documents'), LEGACY_MEETINGS_FOLDER));
  if (existsSync(docs)) return docs;
  return pickFolder(path.join(app.getPath('home'), MEETINGS_FOLDER), path.join(app.getPath('home'), LEGACY_MEETINGS_FOLDER));
}

export function meetingsRoot(s: Settings): string {
  return config.meetingsDirOverride ?? (s.meetingsFolder ? followMove(s.meetingsFolder, meetingsMoves()) : null) ?? defaultMeetingsRoot();
}

/** A meetings folder picked in Settings that was (or was inside) an old "Wisper Clone Meetings" follows its move. */
function meetingsMoves(): FolderPair[] {
  return [app.getPath('home'), app.getPath('documents')].map((d) => ({ from: path.join(d, LEGACY_MEETINGS_FOLDER), to: path.join(d, MEETINGS_FOLDER) }));
}

function appName(id: string): string {
  return MEETING_APPS.find((a) => a.id === id)?.name ?? id;
}

export interface Meetings {
  readonly controller: MeetingController;
  /** The meeting bar (exposed for the throwaway test copy). */
  readonly bar: MeetingBar;
  readonly isRecording: boolean;
  toggle(): Promise<void>;
  /** Call after every key transition, like dictation; returns true if the meeting hotkey was pressed. */
  onKeysChanged(held: ReadonlySet<number>): boolean;
  shutdown(): Promise<void>;
}

/**
 * Speaker labels' engine: the live-engine program with the speaker model from `setup:live --speakers`, on the NVIDIA
 * GPU when its runtime is installed (else the CPU). Null when the program or the model is missing.
 */
function createSpeakerSeparator(): SortformerSeparator | null {
  const exe = resolveLiveEnginePath();
  const model = speakerModelPath();
  if (!exe || !model) return null;
  return new SortformerSeparator({ exe, model, cudaDir: hasNvidiaGpu() ? cudaRuntimeDir() : null });
}

/** For Settings → Meetings: where speaker labels would run, or null when the model isn't installed. */
export function speakerEngineInfo(): { label: string } | null {
  const s = createSpeakerSeparator();
  return s ? { label: s.label } : null;
}

/** Builds the meetings feature: recorder, controller, indicator/prompt bar, page IPC, detector, hotkey. */
export async function setupMeetings(opts: {
  store: SettingsStore;
  mainWindow: MainWindow;
  noteWindow: NoteWindow;
  onRecordingChanged(recording: boolean): void;
  /** A dictation is recording, transcribing or pasting: Obsidian saves wait for it. Only read, never changed. */
  dictationBusy?(): boolean;
}): Promise<Meetings> {
  const { store } = opts;
  const platform = currentPlatform();
  const capture = new MeetingCapture(platform.computerAudio?.() ?? null);
  const bar = new MeetingBar();
  await Promise.all([capture.init(), bar.init()]);

  let meetingsIpc: MeetingsIpc | null = null;
  let wasRecording = false;
  /** The meeting being (or last) recorded, for "Open meeting" once it stops. */
  let lastRecordingId: string | null = null;
  // Live preview (test 11: base.en on 2 low-priority threads keeps up on this PC). The small fast model for your language is used.
  const live = new LiveTranscriber({
    createEngine: () => {
      const s = store.get();
      const fast = fastModelFor(s.language, listInstalledModels());
      const engine = new WhisperServerProvider({
        label: 'live-whisper',
        model: fast ?? s.whisperModel,
        language: s.language,
        threads: config.liveWhisperThreads,
        vocabulary: s.vocabulary,
        timestamps: true,
        lowPriority: true,
      });
      console.log(`[meetings] live transcript: ${engine.name} with ${config.liveWhisperThreads} threads`);
      return engine;
    },
    onLines: (_id, lines) => meetingsIpc?.sendLive(lines),
  });
  // Obsidian (off by default): its hook only queues the meeting; saves run on the exporter's own queue.
  const obsidian = new ObsidianExporter({
    settings: () => store.get(),
    meetingsRoot: () => meetingsRoot(store.get()),
    recordFile: path.join(app.getPath('userData'), EXPORT_RECORD_FILE),
    dictationBusy: opts.dictationBusy,
    onChanged: () => opts.mainWindow.send(ObsidianChannel.Changed),
  });
  // Drift (on by default when Drift is on this PC): the same saver, into Drift's Notes/Meetings, with an "Open in
  // Updraft" link and the to-dos in Drift's Inbox. Skipped while the Obsidian folder is already inside Drift.
  const driftPaths = { appData: app.getPath('appData'), documents: app.getPath('documents') };
  const driftMeetings = (): string | null => {
    const st = store.get();
    if (!st.sendToDrift) return null;
    const root = findDriftRoot(driftPaths);
    if (!root) return null;
    if (st.obsidianExportEnabled && st.obsidianFolder && isInside(st.obsidianFolder, root)) return null;
    return driftSubfolder(driftPaths, 'Notes', 'Meetings');
  };
  const drift = new ObsidianExporter({
    name: 'drift',
    settings: () => {
      const folder = driftMeetings();
      return { obsidianExportEnabled: folder !== null, obsidianFolder: folder };
    },
    meetingsRoot: () => meetingsRoot(store.get()),
    recordFile: path.join(app.getPath('userData'), DRIFT_EXPORT_RECORD_FILE),
    dictationBusy: opts.dictationBusy,
    footer: (id) => `\n\n[[updraft:meeting/${id}|Open in Updraft]]\n`,
    afterNew: async ({ file, notes, meta }) => {
      const lines = actionLines(notes);
      const inbox = lines.length ? driftSubfolder(driftPaths, 'Inbox') : null;
      if (!inbox) return;
      await writeNew(inbox, safeName(`To-dos - ${meta.title}`), '.md', inboxNote(meta.title, file, lines));
    },
  });
  // Your accounts (Google, Microsoft): sign-in and Calendar names (off by default). Nothing runs until a button is
  // clicked or a recording stops.
  // Google Drive save (off by default): its hook only queues the meeting; saves run on the saver's own queue.
  let accountsRef: AccountsService | null = null;
  const drive = new DriveSaver({
    settings: () => store.get(),
    token: async () => (accountsRef ? accountsRef.accessToken('google', 'drive') : null),
    fetch: globalThis.fetch as unknown as FetchLike,
    dir: app.getPath('userData'),
    dictationBusy: opts.dictationBusy,
    onChanged: () => opts.mainWindow.send(AccountsChannel.Changed),
  });
  const accounts = registerAccountsIpc({
    store,
    parent: () => opts.mainWindow.parent(),
    send: (channel) => opts.mainWindow.send(channel),
    driveError: () => drive.lastError,
    meetingMeta: (id) => {
      try {
        return readMeta(path.join(meetingsRoot(store.get()), id));
      } catch {
        return null;
      }
    },
  });
  accountsRef = accounts;
  const controller: MeetingController = new MeetingController({
    audio: capture,
    convertImport: convertRecording,
    createEngine: () => {
      const s = store.get();
      const engine = new WhisperServerProvider({
        label: 'meeting-whisper',
        model: s.whisperModel,
        language: s.language,
        threads: config.meetingWhisperThreads,
        vocabulary: s.vocabulary,
        timestamps: true,
        lowPriority: true,
        requestTimeoutMs: config.meetingWhisperTimeoutMs,
      });
      console.log(`[meetings] starting ${engine.name} with ${config.meetingWhisperThreads} threads`);
      return engine;
    },
    notes: new ClaudeNotesGenerator(() => store.getApiKey(), () => store.get().meetingNotesModel),
    settings: () => store.get(),
    root: () => meetingsRoot(store.get()),
    syncedBy: (dir) => platform.syncedFolderService(dir),
    systemAudio: platform.systemAudioCapture,
    hooks: [obsidian.hook, drift.hook, drive.hook],
    calendarName: (meta) => accounts.calendarName(meta),
    speakers: createSpeakerSeparator,
    askIfShorterThanMs: config.meetingMistakeBelowMs,
    live: () => (store.get().meetingLiveTranscript ? live : null),
    onState: (state) => {
      meetingsIpc?.sendState(state);
      const r = state.recording;
      if (r) lastRecordingId = r.id;
      if (r) {
        bar.show({ kind: 'recording', elapsedMs: r.elapsedMs, level: Math.max(r.levels.you, r.levels.them), warning: r.warning });
      }
      if (wasRecording !== (r !== null)) {
        wasRecording = r !== null;
        if (!r && state.mistake) bar.show({ kind: 'mistake', id: state.mistake.id, seconds: Math.round(state.mistake.durationMs / 1000) });
        else if (!r && lastRecordingId) bar.show({ kind: 'saved', id: lastRecordingId, text: 'Meeting saved. Transcribing on this PC...' });
        opts.onRecordingChanged(wasRecording);
      }
      // Answered in the main window (or timed out): take the question off the bar too.
      if (!state.mistake && bar.kind === 'mistake') bar.hide();
    },
    onListChanged: () => meetingsIpc?.sendListChanged(),
  });

  const toggle = async (source: string, app: string | null = null) => {
    console.log(`[meetings] ${controller.isRecording ? 'stop' : 'start'} requested (${source})`);
    try {
      await controller.toggle(app);
    } catch (err) {
      bar.show({ kind: 'info', text: `Couldn't start recording: ${err instanceof Error ? err.message : String(err)}` });
      throw err;
    }
  };

  // Phone uploads land in app data first (never a synced folder), then move into their meeting folder.
  const phone = new PhoneUpload(path.join(app.getPath('userData'), 'phone-uploads'));
  phone.onState = (state) => meetingsIpc?.sendPhoneState(state);
  phone.onFile = (file) => {
    try {
      controller.importRecording(file.path, { move: true, recordedAt: file.lastModified, title: file.title ?? undefined });
    } catch (err) {
      console.error(`[phone] could not import ${file.originalName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  meetingsIpc = new MeetingsIpc({
    controller,
    phone,
    root: () => meetingsRoot(store.get()),
    toggle: () => toggle('Meetings page'),
    target: () => opts.mainWindow.parent(),
    otherTargets: () => opts.noteWindow.windows(),
    popOutNote: (id) => opts.noteWindow.open(id),
    claude: () => ({ apiKey: store.getApiKey(), model: store.get().meetingNotesModel }),
    liveLines: (id) => live.linesFor(id),
    audioRetention: () => store.get().meetingAudioRetention,
    listSingleFlight: () => store.get().meetingsListSingleFlight,
  });
  // The phone page is only open while someone can see the QR code: stop it when the window is closed.
  // (The page also stops it when you leave the Meetings page.)
  opts.mainWindow.on('closedByUser', () => {
    if (phone.state.active) phone.stop();
  });

  bar.onStop = () => {
    console.log('[meetings] stop requested (indicator)');
    void controller.stop();
  };
  bar.onNotes = () => {
    const id = controller.state.recording?.id;
    if (id) opts.noteWindow.open(id);
  };
  // After a recording: the same meeting note window, for this meeting (its id may have changed with its title).
  bar.onOpen = (id) => opts.noteWindow.open(controller.currentId(id));
  bar.onMistake = (id, answer) => {
    console.log(`[meetings] started by mistake? ${answer}`);
    try {
      if (answer === 'discard') controller.discard(id);
      else controller.keep(id);
    } catch (err) {
      console.error(`[meetings] ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  bar.onAnswer = (appId, answer) => {
    console.log(`[meetings] ${appName(appId)} prompt: ${answer}`);
    if (answer === 'record' && !controller.isRecording) void toggle('prompt', appName(appId)).catch(() => {});
    else if (answer === 'ignoreApp') {
      const ignored = store.get().meetingIgnoredApps;
      if (!ignored.includes(appId)) store.update({ meetingIgnoredApps: [...ignored, appId] });
    }
  };

  const detector = platform.readMicUsers
    ? new MeetingDetector(
        platform.readMicUsers,
        {
          prompt: (id) => {
            console.log(`[meetings] ${appName(id)} has been using the mic for ${config.meetingDetectThresholdMs / 1000}s; asking`);
            bar.show({ kind: 'prompt', appId: id, appName: appName(id) });
          },
          released: (id: MeetingAppId) => {
            if (bar.promptFor === id) bar.hide();
          },
          isIgnored: (id) => store.get().meetingIgnoredApps.includes(id),
          isRecording: () => controller.isRecording,
        },
        { thresholdMs: config.meetingDetectThresholdMs, pollMs: config.meetingDetectPollMs },
      )
    : null;
  if (detector && store.get().meetingDetection) detector.start();

  const hotkey = new ToggleHotkey(parseHotkey(store.get().meetingHotkey));
  store.on('change', (s, prev) => {
    if (s.meetingHotkey !== prev.meetingHotkey) {
      hotkey.hotkey = parseHotkey(s.meetingHotkey);
      console.log(`[meetings] meeting hotkey is now ${hotkey.hotkey.label}`);
    }
    if (s.meetingDetection !== prev.meetingDetection) {
      if (s.meetingDetection) detector?.start();
      else detector?.stop();
    }
    if (s.meetingIgnoredApps.includes(bar.promptFor ?? '')) bar.hide();
    if (meetingsRoot(s) !== meetingsRoot(prev)) meetingsIpc?.sendListChanged();
    if (s.meetingAudioRetention !== prev.meetingAudioRetention) {
      console.log(`[meetings] keep meeting audio: ${s.meetingAudioRetention}`);
      sweep();
      meetingsIpc?.sendListChanged();
    }
  });

  registerObsidianIpc({
    store,
    exporter: obsidian,
    meetingsRoot: () => meetingsRoot(store.get()),
    syncedBy: (dir) => platform.syncedFolderService(dir),
    parent: () => opts.mainWindow.parent(),
    send: (channel) => opts.mainWindow.send(channel),
  });
  const stopGuard = config.obsidianGuardMeetings && config.obsidianGuardAllowed ? startExportGuard({ exporter: obsidian, root: () => meetingsRoot(store.get()), count: config.obsidianGuardMeetings }) : null;

  controller.recover();
  // A meeting folder deleted (or added) in File Explorer refreshes the Meetings page and the meeting note.
  const folderWatch = new MeetingsFolderWatch(() => meetingsRoot(store.get()), () => meetingsIpc?.sendListChanged());
  folderWatch.start();
  // Expired meeting audio is deleted at start, once a day, and when the setting changes. Transcripts stay.
  const sweep = () => {
    try {
      controller.sweepAudio();
    } catch (err) {
      console.warn(`[meetings] audio clean-up failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  sweep();
  setInterval(sweep, config.meetingAudioSweepMs).unref();

  return {
    controller,
    bar,
    get isRecording() {
      return controller.isRecording;
    },
    toggle: () => toggle('tray'),
    onKeysChanged(held) {
      const pressed = hotkey.onKeysChanged(held);
      if (pressed) void toggle(`hotkey ${hotkey.hotkey.label}`).catch(() => {});
      return pressed;
    },
    async shutdown() {
      folderWatch.stop();
      stopGuard?.();
      detector?.stop();
      phone.stop();
      await controller.shutdown();
    },
  };
}
