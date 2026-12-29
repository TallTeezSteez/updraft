import path from 'node:path';
import { app, clipboard, dialog, ipcMain, nativeTheme, Notification, shell, type Tray } from 'electron';
import type { AppStatus, NavigateRequest } from '../shared/app';
import { HistoryChannel } from '../shared/history';
import { AppIpc } from './app-ipc';
import { safeStorageCipher } from './history/cipher';
import { HistoryIpc } from './history/history-ipc';
import { HistoryReader } from './history/history-reader';
import { seedHistory } from './history/history-seed';
import { HistoryService } from './history/history-service';
import { HistoryStore } from './history/history-store';
import { InsightsStore } from './history/insights-store';
import { computeInsights, InsightsChannel } from '../shared/insights';
import { MAC_COPIED_MESSAGE, pasteAgain } from './history/paste-again';
import { Cleaner, describeCleanupError } from './cleanup';
import { config } from './config';
import { DictationController } from './dictation';
import { GpuWarmer, gpuWarmAllowed } from './gpu-warm';
import { MediaPauser } from '../shared/media-pause';
import { WebGpuNudge } from './gpu-warm-window';
import { Helper, resolveHelperPath } from './helper';
import { HotkeyCapture } from './hotkey-capture';
import { KeyState, vkName } from './keys';
import { applyLaunchAtLogin, createShortcuts } from './launch';
import { startFileLog } from './log';
import { MainWindow, themeSourceFor } from './main-window';
import { NoteWindow } from './note-window';
import { snapshotClipboard } from './clipboard-snapshot';
import { CopyKeys, ReleaseHotkeys, runOnSelection } from './selection';
import { Transformer } from './transformer';
import { ScratchpadStore } from './scratchpad-store';
import { ScratchpadChannel } from '../shared/scratchpad';
import { Overlay } from './overlay';
import { stages } from './perf/stages';
import { pillExperiment } from '../shared/pill-experiment';
import { APP_NAME, APP_USER_MODEL_ID } from '../shared/app-identity';
import { describeMoves, folderPairs, moveDataFolders, otherCopyRunning, processAlive } from './data-folders';
import { LiveDictation } from './live/live-dictation';
import { LiveOverlay } from './live/live-overlay';
import { chooseLiveEngine, hasNvidiaGpu, resolveLiveEnginePath } from './live/setup';
import { cudaRuntimeDir } from './live/engines';
import { currentPlatform } from './platform';
import { Recorder } from './recorder';
import { HoldSpaceMute } from './space-mute';
import { SettingsStore } from './settings';
import { SettingsIpc } from './settings-ipc';
import { meetingsRoot, setupMeetings, speakerEngineInfo, type Meetings } from './meetings/setup';
import { defaultWhisperDir, listInstalledModels, setBundledWhisperDir, WhisperServerProvider } from './stt/whisper-server';
import { WHISPER_VAD_THRESHOLD } from './stt/whisper-mode';
import { fluidCpuThreads, fluidModelDir, ParakeetProvider } from './stt/parakeet';
import { FLUID_ITEM_ID, LIVE_LANGUAGES_ITEM_ID } from './models/catalog';
import { SpeechEngineSwitch } from './stt/engine-switch';
import { AirpodsGestures } from './airpods';
import { applyReplacements } from '../shared/dictionary';
import { hotkeyName } from '../shared/platform-words';
import { spellLikeDictionary } from '../shared/voice-score';
import { VoiceTestChannel } from '../shared/voice-test';
import { ImprovementService } from './improvement/service';
import { setupClipboard, type ClipboardSetup } from './clipboard/setup';
import { setupConnectors } from './connectors/setup';
import { setupVoiceCapture } from './voice-capture/setup';
import { setupModels } from './models/setup';
import { setupUpdates } from './updates/setup';
import { busyReason } from './updates/busy';
import { VoiceStore } from './improvement/voice-store';
import { registerImprovementIpc } from './improvement/ipc';
import { decodeWav, peakOf } from './wav';
import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { appIcon, createTray, setTrayMenu, type TrayHandlers } from './tray';
import type { Settings } from '../shared/settings';
import type { RecorderOptions } from '../shared/recorder-protocol';
import type { MacIntegration } from './platform/mac/setup';

// Hold the hotkey to record; release to transcribe locally with Whisper, optionally polish with
// Claude, and paste into the focused app. Lives in the tray; Home, Meetings and Settings in one window.

// Your data lives in %APPDATA%\updraft (settings, Claude key, history, logs, insights), ~\.updraft (speech engines
// and models) and "Updraft Meetings". Up to 0.7.7 these were called wisper-clone / .wisper-clone / "Wisper Clone
// Meetings"; the first start of a newer version renames them once (main/data-folders.ts). Without setting userData,
// the installed app would use %APPDATA%\Updraft and start empty. (Automated testing only: UPDRAFT_USER_DATA_DIR runs a
// separate copy alongside the real one. Only the installed app moves folders.)
app.setName(APP_NAME);
const folderPaths = { appData: app.getPath('appData'), home: app.getPath('home'), documents: app.getPath('documents') };
const testCopy = Boolean(process.env.UPDRAFT_USER_DATA_DIR);
const olderCopyRunning =
  process.platform !== 'win32' &&
  otherCopyRunning(folderPairs(folderPaths).data.from, { readlink: readlinkSync, alive: processAlive });
// Only the installed app moves folders: a development copy run before the installed app has updated would
// otherwise move the data out from under it. A development copy just uses whichever names are there.
const folderMoves = moveDataFolders(folderPaths, { move: app.isPackaged && !testCopy && !olderCopyRunning });
app.setPath('userData', process.env.UPDRAFT_USER_DATA_DIR ?? folderMoves.userData);
// Windows groups the taskbar button, notifications and the installer's shortcuts by this id.
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
// The installed app carries a CPU speech engine and base.en, used only for what your own install doesn't have.
if (app.isPackaged) setBundledWhisperDir(path.join(process.resourcesPath, 'whisper'));

if (!app.requestSingleInstanceLock()) {
  // Already running (the running copy opens its window via 'second-instance'). Exit right away:
  // app.quit() would let startup continue and spawn a second helper and speech engine.
  app.exit(0);
}
const { file: logFile, dir: logDir } = startFileLog();
for (const lineText of describeMoves(folderMoves.moves)) console.log(`[main] ${lineText}`);
if (olderCopyRunning) console.log('[main] Data folders: an older copy of Updraft is running; folders move next start');

/** What to open for start options, on first start or from a second launch. */
function navigateFor(argv: readonly string[]): NavigateRequest | undefined {
  if (argv.includes('--settings')) return { settings: 'general' };
  if (argv.includes('--meetings')) return { page: 'meetings' };
  return undefined;
}

// The recorder window is never shown, so it never gets a user gesture to unlock audio.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
let helper: Helper | null = null;
let stt: WhisperServerProvider | null = null;
let tray: Tray | null = null;
let meetings: Meetings | null = null;
let live: LiveDictation | null = null;
/** Stops Fluid Speech Pro's engine, if it was made. */
let stopFluid: (() => Promise<void>) | null = null;
let clip: ClipboardSetup | null = null;
/** Stops the small Ctrl+C helper Transforms uses, if it was started. */
let stopKeyHelper: (() => void) | null = null;
const keys = new KeyState();
/** The dictation mic's options. Skipping a Bluetooth default mic is Mac-only. */
function recorderOptions(s: Settings): RecorderOptions {
  return {
    deviceId: s.micDeviceId,
    warm: s.keepMicWarm,
    avoidBluetooth: process.platform === 'darwin' && s.avoidBluetoothMic,
  };
}

const shownHotkey = (spec: string) => hotkeyName(spec, process.platform === 'darwin');

function whisperOptions(s: Settings) {
  return {
    model: s.whisperModel,
    language: s.language,
    threads: config.whisperThreads,
    vocabulary: s.vocabulary,
    retryOnCrash: s.whisperRetryOnCrash,
    // Whisper Mode (perf/whisper-mode, off by default): a lower voice-detection threshold. Off = the old arguments.
    ...(s.whisperMode ? { vadThreshold: WHISPER_VAD_THRESHOLD } : {}),
  };
}

app.whenReady().then(async () => {
  const store = new SettingsStore();
  const newInstall = store.isFirstRun;
  // Started at login on a Mac: stay quietly in the menu bar until you open the window.
  const quietStart = process.platform === 'darwin' && process.argv.includes('--at-login');
  if (quietStart) app.dock?.hide();
  // Apply the saved theme before anything is shown.
  nativeTheme.themeSource = themeSourceFor(store.get().theme);
  if (store.get().launchAtLogin) applyLaunchAtLogin(true);
  let exePath: string;
  try {
    exePath = resolveHelperPath();
    stt = new WhisperServerProvider(whisperOptions(store.get()));
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    app.quit();
    return;
  }

  // Status for Home's ready tiles. Tracked from the start so no engine or helper event is missed.
  let appIpc: AppIpc | null = null;
  const status: Omit<AppStatus, 'keySource'> = { engine: 'starting', modelName: stt.modelName, helperRunning: false, micError: null };
  const updateStatus = (patch: Partial<typeof status>) => {
    Object.assign(status, patch);
    appIpc?.pushStatus();
  };
  const activeStt = stt;
  // Stage timing (UPDRAFT_STAGE_CSV only): the dictation engine's own timings go into each row.
  if (stages) stt.onStderr = stages.engineOutput;
  stt.onState = (engine) => updateStatus({ engine, modelName: activeStt.modelName });

  // Load the model in the background; the first dictation waits for it if needed.
  const sttStarted = Date.now();
  console.log(`[main] starting ${stt.name}...`);
  stt.start().then(
    () => console.log(`[main] speech engine ready (${Date.now() - sttStarted} ms)`),
    (err: Error) => console.error(`[main] speech engine failed to start: ${err.message}`),
  );
  // Speech engine (Settings › Speaking, Whisper by default). With Fluid Speech Pro chosen, it loads in the
  // background and makes the text once it's ready; Whisper above stays loaded as the way back.
  const fluid = new ParakeetProvider({
    exe: resolveLiveEnginePath,
    modelDir: () => fluidModelDir(),
    // Asked only when it starts, so nothing here runs while Whisper is the engine.
    device: () => {
      const cudaDir = process.platform === 'win32' && hasNvidiaGpu() ? cudaRuntimeDir() : null;
      return cudaDir ? { provider: 'cuda', cudaDir, threads: 2 } : { provider: 'cpu', cudaDir: null, threads: fluidCpuThreads() };
    },
    hotwords: () => store.get().vocabulary,
  });
  const speech = new SpeechEngineSwitch({
    whisper: activeStt,
    parakeet: fluid,
    setting: () => store.get().speechEngine,
    language: () => store.get().language,
    installed: () => resolveLiveEnginePath() !== null && fluidModelDir() !== null,
  });
  speech.apply();
  stopFluid = () => speech.stopParakeet();

  helper = new Helper(exePath);
  // The Claude key's home on a Mac. Waits only briefly, so a Keychain prompt you haven't answered can't hold up startup.
  // The throwaway test copy stays away from your Keychain unless a test names its own entry.
  if (process.platform === 'darwin' && (!config.exposeTestHooks || process.env.UPDRAFT_KEYCHAIN_SERVICE)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { KeychainKey } = require('./platform/mac/keychain') as typeof import('./platform/mac/keychain');
    const loaded = store
      .useSecretStore(new KeychainKey(exePath))
      .then(() => appIpc?.pushStatus())
      .catch((err: Error) => console.error(`[main] couldn't read the Keychain: ${err.message}`));
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  const recorder = new Recorder();
  // dictationHotkey is filled in once the dictation controller exists (it formats the hotkey).
  let dictationHotkey = '';
  // Test-only pill experiment (UPDRAFT_EXP_PILL, only with UPDRAFT_STAGE_CSV): read once; null leaves the pill as it is.
  const pillExp = stages ? pillExperiment(process.env) : null;
  stages?.setExperiment(pillExp ?? '');
  const overlay = new Overlay({
    idle: () =>
      store.get().pillIdle
        ? {
            kind: 'idle',
            meetingRecording: meetings?.isRecording ?? false,
            hotkey: dictationHotkey,
            meetingHotkey: shownHotkey(store.get().meetingHotkey),
          }
        : null,
    // Slim pill (off by default); hidden on systems where it can't work.
    slim: () => store.get().slimPill && currentPlatform().slimPillSupported,
    experimentHide: pillExp === 'hide',
  });
  // The slim pill's hover poll and its other timers stop when the app quits.
  app.on('before-quit', () => overlay.dispose());
  const liveOverlay = new LiveOverlay();
  // The live box keeps its gap above the pill, which is shorter while the slim pill shows its wave.
  overlay.onHeight = (height) => liveOverlay.setPillHeight(height);
  // Stage timing (UPDRAFT_STAGE_CSV only): each row says whether the slim pill was on.
  stages?.setSlim(() => store.get().slimPill && currentPlatform().slimPillSupported);
  await Promise.all([recorder.init(), overlay.init(), liveOverlay.init()]);
  let mac: MacIntegration | null = null;
  // The main window is made further down; until then, Mac permission messages show on their own.
  let openMainWindow: MainWindow | null = null;
  if (process.platform === 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MacIntegration: Integration } = require('./platform/mac/setup') as typeof import('./platform/mac/setup');
    mac = new Integration({ store, helper, parent: () => openMainWindow?.parent() ?? null });
    // The throwaway test copy never asks for permissions.
    if (!config.exposeTestHooks && !config.testAudioFile) await mac.requestMicrophone();
  }
  recorder.configure(recorderOptions(store.get()));
  recorder.onLevel = (peak) => overlay.level(peak);
  // Live dictation (off by default): a preview of your words while you talk. Never what's pasted.
  live = new LiveDictation({
    enabled: () => store.get().liveDictation,
    choose: () => chooseLiveEngine(() => store.get()),
    view: liveOverlay,
    // Your Dictionary on the live text too (Nemotron can't take a word list).
    polish: (text) => {
      const s = store.get();
      return applyReplacements(spellLikeDictionary(text, s.vocabulary), s.replacements).text;
    },
  });
  const activeLive = live;
  recorder.onAudio = (pcm, sampleRate) => {
    if (sampleRate === 16_000) activeLive.audio(pcm);
  };
  void live.apply();
  if (config.exposeTestHooks) {
    (globalThis as { __updraftTest?: unknown }).__updraftTest = {
      live: activeLive,
      pillResizes: () => overlay.lastDictationResizes,
      // For screen videos: where the pill is on screen and what it shows. Read-only; it never moves the mouse.
      pill: { bounds: () => overlay.testBounds(), state: () => overlay.testState() },
    };
  }
  recorder.onStatusChange = () => updateStatus({ micError: recorder.lastError });

  const cleaner = new Cleaner(() => store.getApiKey(), () => store.get().cleanupModel, config.cleanupTimeoutMs);
  // Transforms use the cleanup model and key.
  const transformer = new Transformer(() => store.getApiKey(), () => store.get().cleanupModel);
  let historyService: HistoryService | null = null;
  let improvement: ImprovementService | null = null;
  // Speed experiment gpuWarmOnKeyDown (gpu-warm.ts): Windows only. Its hidden window exists only while it's on.
  const gpuNudge = process.platform === 'win32' ? new WebGpuNudge() : null;
  if (gpuNudge && store.get().gpuWarmOnKeyDown) gpuNudge.prepare();
  const gpuWarm = gpuNudge ? new GpuWarmer({ enabled: () => gpuWarmAllowed(store.get()), nudge: () => gpuNudge }) : undefined;
  // Hold Space to mute (holdSpaceMute, off by default): only inside a hands-free dictation.
  const spaceMute = new HoldSpaceMute({
    enabled: () => store.get().holdSpaceMute,
    swallowKeys: (vks) => helper?.swallowKeys(vks, 'space'),
    tapSpace: () => helper?.tapSpace(),
    setAudioGate: (gate) => (recorder.audioGate = gate),
    show: (state) => overlay.show(state),
  });
  // Pause music and videos while I dictate (off by default): messages to the helper only, never awaited.
  const media = new MediaPauser(
    { pause: (id) => helper?.mediaPause(id), stop: (id) => helper?.mediaStop(id), resume: (ids) => helper?.mediaResume(ids) },
    () => store.get().pauseMediaWhileDictating,
  );
  const dictation = new DictationController({
    micInUse: () => improvement?.isRecording ?? false,
    recorder,
    // Whisper, or Fluid Speech Pro when it's chosen and ready (stt/engine-switch.ts); Whisper is always the way back.
    stt: speech,
    inserter: helper,
    // Stage timing (UPDRAFT_STAGE_CSV only) marks each pill state; unset, the pill is passed as it is.
    ui: stages ? stages.wrapUi(overlay) : overlay,
    cleaner,
    settings: () => store.get(),
    history: { record: (entry) => historyService?.record(entry) },
    // If you switch apps while dictating, the text is copied rather than pasted into the wrong one.
    copyText: (text) => {
      // A dictation copied instead of pasted is Updraft's own text: Clipboard history doesn't keep it.
      clip?.service.ignoreText(text);
      void clipboard.writeText(text);
    },
    transformer,
    live: activeLive,
    pasteKey: currentPlatform().pasteKey,
    gpuWarm,
    handsFree: spaceMute,
    media,
  });

  // Transforms on selected text: each transform's hotkey, when Transforms is on. Fires when the keys are let go.
  const transformKeys = new ReleaseHotkeys<string>();
  const copyKeys = new CopyKeys();
  let transforming = false;
  const setTransformKeys = (s: Settings) => {
    transformKeys.set(s.transformsEnabled ? s.transforms.filter((t) => t.hotkey).map((t) => ({ spec: t.hotkey!, value: t.id })) : []);
    if (!s.transformsEnabled) copyKeys.stop();
  };
  setTransformKeys(store.get());
  stopKeyHelper = () => copyKeys.stop();
  const activeHelperForTransforms = helper;
  const runTransform = async (id: string) => {
    const t = store.get().transforms.find((x) => x.id === id);
    if (!t || transforming) return;
    transforming = true;
    console.log(`[transforms] running "${t.id}" on the selection`);
    try {
      // Transforms copy your selection and put the clipboard back: Clipboard history keeps none of that.
      const run = (fn: () => Promise<string>) => (clip ? clip.service.quietly(fn) : fn());
      const outcome = await run(() => runOnSelection(
        {
          pressCopy: () => (process.platform === 'darwin' ? activeHelperForTransforms.sendCopy().then(() => {}) : copyKeys.copy()),
          clipboard: {
            snapshot: () => snapshotClipboard(),
            clear: () => clipboard.clear(),
            readText: () => clipboard.readText(),
            writeText: (text) => clipboard.writeText(text),
          },
          foreground: () => activeHelperForTransforms.foreground(),
          paste: (text) => activeHelperForTransforms.paste(text, store.get().pasteRestoreDelayMs),
          transform: (text, app) => transformer.run(t.instructions, text, app),
          notify: (state) => overlay.show(state),
          wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          pasteKey: currentPlatform().pasteKey,
        },
        t.name,
      ));
      console.log(`[transforms] "${t.id}": ${outcome}`);
    } finally {
      transforming = false;
    }
  };
  dictationHotkey = shownHotkey(dictation.hotkeyLabel);
  overlay.onAction = (action) => {
    console.log(`[main] pill: ${action}`);
    if (action === 'meeting') void meetings?.toggle().catch(() => {});
    else if (action === 'stop') dictation.stopFromPill();
    else dictation.toggleHandsFree();
  };
  overlay.refreshIdle();
  const capture = new HotkeyCapture();

  const mainWindow = new MainWindow(() => store.get().theme, () => store.get().windowTransparency);
  openMainWindow = mainWindow;
  appIpc = new AppIpc({ mainWindow, settingsStore: store, logFile, logDir, status: () => ({ ...status, keySource: 'none' }) });

  // Dictation history: on this PC only, encrypted (DPAPI), one file per day.
  const activeHelper = helper;
  const historyStore = new HistoryStore({ dir: path.join(app.getPath('userData'), 'history'), cipher: safeStorageCipher });
  // Connectors' read-only view of the same files (off unless Connectors and its history switch are both on).
  const historyReader = new HistoryReader({ dir: path.join(app.getPath('userData'), 'history'), cipher: safeStorageCipher, settings: () => store.get(), busy: () => dictation.busy });
  store.on('change', (s, prev) => historyReader.settingsChanged(s, prev));
  const insightsStore = new InsightsStore({ dir: app.getPath('userData'), cipher: safeStorageCipher });
  historyService = new HistoryService({
    historyStore,
    insights: insightsStore,
    settingsStore: store,
    dictation,
    pasteAgain: (text) =>
      pasteAgain(text, {
        hideWindow: () => {
          mainWindow.hideForPaste();
          if (process.platform === 'darwin') void activeHelper.activatePrevious();
        },
        copiedMessage: process.platform === 'darwin' ? MAC_COPIED_MESSAGE : undefined,
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        foreground: () => activeHelper.foreground(),
        paste: (t, delay) => activeHelper.paste(t, delay),
        copy: (t) => clipboard.writeText(t),
        notify: (t) => overlay.show({ kind: 'info', text: t }),
        ownPid: process.pid,
        restoreDelayMs: store.get().pasteRestoreDelayMs,
        focusDelayMs: config.pasteAgainFocusDelayMs,
      }),
    copy: (t) => clipboard.writeText(t),
    notifyChanged: () => {
      historyReader.changed();
      mainWindow.send(HistoryChannel.Changed);
    },
  });
  new HistoryIpc(historyService);
  if (config.exposeTestHooks && process.env.UPDRAFT_USER_DATA_DIR) {
    // Test copies only: made-up history for the Dictation Guard (scripts/connectors-hammer.mjs --history).
    Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, { seedHistory: (days: number, perDay: number) => seedHistory(historyStore, { days, perDay }) });
  }
  // Scratchpad: notes on this PC, encrypted like history.
  const scratchpad = new ScratchpadStore({ dir: app.getPath('userData'), cipher: safeStorageCipher });
  // Scratchpad moves to Drift (Nov 15, 2026): once, when Drift is on this PC, every note is copied into Drift's Inbox
  // (Updraft's own encrypted copy stays). The Scratchpad tab then hides. Without Drift nothing changes.
  setTimeout(() => {
    const st = store.get();
    if (!st.sendToDrift || st.scratchpadMovedToDrift) return;
    void (async () => {
      const { moveScratchpadToDrift } = await import('./drift-folder');
      const view = scratchpad.view();
      if (!view.available) return;
      const n = await moveScratchpadToDrift({ appData: app.getPath('appData'), documents: app.getPath('documents') }, view.notes);
      if (n === null) return;
      console.log(`[drift] scratchpad: ${n} note(s) copied to Drift's Inbox`);
      void store.update({ scratchpadMovedToDrift: true });
    })().catch((err) => console.log(`[drift] scratchpad copy failed: ${err instanceof Error ? err.message : err}`));
  }, 20_000).unref?.();
  ipcMain.handle(ScratchpadChannel.List, () => scratchpad.view());
  ipcMain.handle(ScratchpadChannel.Save, (_e, id: string | null, text: string) => scratchpad.save(typeof id === 'string' ? id : null, String(text ?? '')));
  ipcMain.handle(ScratchpadChannel.Remove, (_e, id: string) => {
    scratchpad.remove(String(id));
    return scratchpad.view();
  });
  // Insights: counted on this PC from the running totals and the history you keep.
  ipcMain.handle(InsightsChannel.Get, () => {
    const s = store.get();
    const list = historyStore.list();
    return computeInsights(insightsStore.get(), list.entries, {
      now: Date.now(),
      counting: s.historyEnabled && list.available,
      cleanupOn: s.cleanupEnabled,
    });
  });
  historyService.start();

  // The local improvement system: Voice Test, the improvement check, suggestions, safe model switching.
  // On this PC only; nothing here sends, downloads or changes anything unless you click it.
  const activeHistory = historyService;
  let reconfiguring: Promise<void> = Promise.resolve();
  const sampleFromTestFile = () => {
    // Testing only (UPDRAFT_TEST_AUDIO): the throwaway copy "hears" a test WAV instead of the mic.
    const { pcm, sampleRate } = decodeWav(readFileSync(config.testAudioFile!));
    return { pcm, sampleRate, peak: peakOf(pcm), durationMs: (pcm.length / 2 / sampleRate) * 1000 };
  };
  improvement = new ImprovementService({
    store: new VoiceStore(app.getPath('userData')),
    settings: store,
    createEngine: ({ model, language, vocabulary, whisperMode }) =>
      new WhisperServerProvider({ label: 'voice-check', model, language, threads: config.whisperThreads, vocabulary, lowPriority: true, ...(whisperMode ? { vadThreshold: WHISPER_VAD_THRESHOLD } : {}) }),
    installedModels: () => listInstalledModels(),
    userModelsDir: () => path.join(defaultWhisperDir(), 'models'),
    currentModel: () => activeStt.modelName,
    verifyEngine: async () => {
      await reconfiguring;
      await activeStt.start();
    },
    liveEngine: () => {
      const s = activeLive.status;
      return !store.get().liveDictation ? 'Live dictation is off' : s.state === 'ready' ? s.label : s.state === 'failed' ? `Not running (${s.error})` : 'Starting';
    },
    mic: {
      busy: () => dictation.busy,
      start: async () => void (await recorder.start()),
      stop: async () => {
        const rec = await recorder.stop();
        if (rec && config.testAudioFile) return sampleFromTestFile();
        return rec ? { pcm: rec.pcm, sampleRate: rec.sampleRate, peak: rec.peak, durationMs: rec.durationMs } : null;
      },
      cancel: async () => void (await recorder.stop()),
    },
    recentDictation: (id) => dictation.recent(id),
    historyText: (id) => activeHistory.textOf(id),
    forgetRecent: (id) => {
      dictation.dropAudio(id);
      mainWindow.send(HistoryChannel.Changed);
    },
    notify: () => mainWindow.send(VoiceTestChannel.Changed),
  });
  registerImprovementIpc({ service: improvement, parent: () => mainWindow.parent(), syncedBy: (dir) => currentPlatform().syncedFolderService(dir) });
  // The monthly reminder is only a card in the window; this just refreshes an open window now and then.
  setInterval(() => mainWindow.send(VoiceTestChannel.Changed), 6 * 3_600_000).unref();
  if (config.exposeTestHooks) Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, { improvement, dictation, history: historyService, stt: activeStt });

  new SettingsIpc({
    store,
    parent: () => mainWindow.parent(),
    installedModels: () => listInstalledModels(),
    captureHotkey: () => {
      dictation.reset('recording a new hotkey');
      return capture.start();
    },
    testCleanup: async (text) => {
      try {
        const r = await cleaner.clean(text, { vocabulary: store.get().vocabulary });
        return { ok: true, text: r.text, elapsedMs: r.elapsedMs };
      } catch (err) {
        return { ok: false, text: '', elapsedMs: 0, error: describeCleanupError(err) };
      }
    },
    createShortcuts: () => {
      const written = createShortcuts();
      console.log(`[main] shortcuts created: ${written.join(', ')}`);
      return written;
    },
    meetingsFolder: () => meetingsRoot(store.get()),
    syncedFolderService: (dir) => currentPlatform().syncedFolderService(dir),
    // Saving or removing the key emits no settings change, so tell Home's Claude tile directly.
    onApiKeyChanged: () => appIpc?.pushStatus(),
    liveStatus: () => activeLive.status,
    speakerEngine: speakerEngineInfo,
    macDictationKey: mac
      ? {
          isOn: () => mac!.remap.isOn(),
          set: (on) => mac!.setDictationKey(on),
        }
      : undefined,
  });

  const updates = setupUpdates({
    send: (channel, state) => mainWindow.send(channel, state),
    autoUpdate: () => store.get().autoUpdate,
    busy: () =>
      busyReason({
        dictation: () => dictation.busy,
        liveStarting: () => activeLive.status.state === 'starting',
        meeting: () => (meetings ? { recording: meetings.isRecording, paused: meetings.controller.isPaused } : null),
        voiceTest: () => improvement?.isRecording ?? false,
      }),
    openUpdates: () => mainWindow.open({ settings: 'about' }),
    refreshTray: () => void (tray && setTrayMenu(tray, trayHandlers, meetings?.isRecording ?? false)),
  });
  store.on('change', (s, prev) => s.autoUpdate !== prev.autoUpdate && updates.autoChanged());
  setupModels({
    loadedModel: () => activeStt.modelName,
    savedModel: () => store.get().whisperModel,
    setSavedModel: (id) => store.update({ whisperModel: id }),
    language: () => store.get().language,
    firstRun: newInstall,
    beforeChange: async (id) => {
      if (id === 'live-preview' || id === LIVE_LANGUAGES_ITEM_ID || id === 'nvidia-speed') await activeLive.close();
      if (id === 'nvidia-speed') await activeStt.stop();
      if (id === FLUID_ITEM_ID || id === 'nvidia-speed') await speech.stopParakeet();
    },
    afterChange: async (id) => {
      // Another language than English may now switch to a model that understands it, so that restarts too.
      const otherLanguage = store.get().language !== 'en';
      const restart = id === 'nvidia-speed' || store.get().whisperModel === null || otherLanguage;
      if (id === 'live-preview' || id === LIVE_LANGUAGES_ITEM_ID || id === 'nvidia-speed' || otherLanguage) await activeLive.restart(id === LIVE_LANGUAGES_ITEM_ID);
      // Fluid Speech Pro picks up its new files (or the NVIDIA runtime) on its next start; only when it's chosen.
      if (id === FLUID_ITEM_ID || id === 'nvidia-speed') speech.apply();
      if (id === 'live-preview' || id === LIVE_LANGUAGES_ITEM_ID || id === 'speaker-labels' || id === FLUID_ITEM_ID || !restart) return;
      // The best installed model may have changed, or the engine itself did.
      reconfiguring = activeStt.reconfigure(whisperOptions(store.get()));
      await reconfiguring;
      await activeStt.start();
    },
    send: (channel, view) => mainWindow.send(channel, view),
  });

  // Clipboard history: on this PC only, apart from dictation history, never sent anywhere. Dictation pastes are the
  // helper's own clipboard writes, which it never keeps, so dictation works exactly as before.
  clip = setupClipboard({
    helper,
    cipher: safeStorageCipher,
    settings: store,
    otherShortcuts: () => {
      const s = store.get();
      return [
        { label: 'dictation hotkey', spec: s.hotkey },
        { label: 'meeting hotkey', spec: s.meetingHotkey },
        ...(s.transformsEnabled ? s.transforms.filter((t) => t.hotkey).map((t) => ({ label: `"${t.name}" transform hotkey`, spec: t.hotkey! })) : []),
      ];
    },
    hideWindows: () => mainWindow.hideForPaste(),
    returnFocus: process.platform === 'darwin' ? (hwnd) => void activeHelper.focus(hwnd) : undefined,
    send: (channel, ...args) => mainWindow.send(channel, ...args),
    onChanged: () => sendClipChanged(),
    testClipboard: config.testClipboard,
  });
  // Like the Meetings phone page: open only while someone can see the QR code, so closing or minimizing the window ends it.
  // That only hides the window, so the Clipboard page never gets to stop it itself.
  mainWindow.on('closedByUser', () => {
    if (clip?.phone.state.active) clip.phone.stop('Closed with the window. Click Phone to open it again.');
  });
  const activeClip = clip;
  // The picker's shortcut and pinned items' shortcuts (they fire when the keys are let go).
  const clipKeys = new ReleaseHotkeys<string>();
  const setClipKeys = () => {
    const s = store.get();
    clipKeys.set(s.clipboardEnabled ? [{ spec: s.clipboardPickerHotkey, value: 'picker' }, ...activeClip.service.itemShortcuts().map((i) => ({ spec: i.spec, value: i.id }))] : []);
  };
  setClipKeys();
  /** Pins, shortcuts or Pause changed: update the shortcuts listened for and the tray's Pause check mark. */
  function sendClipChanged(): void {
    setClipKeys();
    if (tray) setTrayMenu(tray, trayHandlers, meetings?.isRecording ?? false);
  }
  activeClip.service.start();
  if (config.exposeTestHooks) Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, { clipboard: activeClip, helper });

  const tooltip = () => `Updraft - hold ${shownHotkey(dictation.hotkeyLabel)} to dictate, ${shownHotkey(store.get().meetingHotkey)} for meetings`;
  const trayHandlers: TrayHandlers = {
    openApp: () => mainWindow.open(),
    openSettings: () => mainWindow.open({ settings: 'general' }),
    openMeetings: () => mainWindow.open({ page: 'meetings' }),
    toggleMeeting: () => void meetings?.toggle().catch(() => {}),
    openLog: () => void shell.openPath(logFile),
    quit: () => app.quit(),
    clipboard: {
      enabled: () => store.get().clipboardEnabled,
      paused: () => store.get().clipboardPaused,
      togglePause: () => void activeClip.service.setPaused(!store.get().clipboardPaused),
      open: () => mainWindow.open({ page: 'clipboard' }),
    },
    updates: updates.tray,
  };
  tray = createTray(trayHandlers, tooltip());
  if (config.exposeTestHooks) Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, { mainWindow, trayHandlers });
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--at-login')) mainWindow.open(navigateFor(argv));
  });
  // Clicking the Dock icon. Only Macs send this.
  const startedAt = Date.now();
  app.on('activate', () => {
    // macOS can send this while a quiet start is still launching; that shouldn't open the window.
    if (quietStart && Date.now() - startedAt < 5000) return;
    mainWindow.open();
  });
  if (process.platform === 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { setMacMenu } = require('./platform/mac/menu') as typeof import('./platform/mac/menu');
    setMacMenu({ openSettings: () => mainWindow.open({ settings: 'general' }) });
    app.dock?.setIcon(appIcon([[512, 1]]));
  }

  // Meetings are separate from dictation: their own recorder, speech engine and hotkey, so neither
  // can block or cancel the other. A failure here must never stop dictation from working.
  try {
    meetings = await setupMeetings({
      store,
      mainWindow,
      noteWindow: new NoteWindow(() => store.get().theme, () => nativeTheme.shouldUseDarkColors),
      dictationBusy: () => dictation.busy,
      onRecordingChanged: (recording) => {
        overlay.refreshIdle();
        if (tray) setTrayMenu(tray, trayHandlers, recording);
        tray?.setToolTip(recording ? 'Updraft - recording a meeting' : tooltip());
      },
    });
    // Testing only: the throwaway copy records a test WAV through the real meeting pipeline (never the mic).
    if (config.exposeTestHooks) Object.assign((globalThis as { __updraftTest?: object }).__updraftTest ?? {}, { meetings: meetings.controller, meetingBar: meetings.bar });
  } catch (err) {
    console.error(`[main] meetings unavailable: ${err instanceof Error ? err.stack : String(err)}`);
  }

  store.on('change', (s, prev) => {
    if (s.theme !== prev.theme) mainWindow.applyTheme(s.theme);
    if (s.windowTransparency !== prev.windowTransparency) mainWindow.applyTransparency();
    if (s.transformsEnabled !== prev.transformsEnabled || JSON.stringify(s.transforms) !== JSON.stringify(prev.transforms)) setTransformKeys(s);
    if (s.pillIdle !== prev.pillIdle || s.slimPill !== prev.slimPill || s.meetingHotkey !== prev.meetingHotkey) overlay.refreshIdle();
    if (s.clipboardEnabled !== prev.clipboardEnabled || s.clipboardPaused !== prev.clipboardPaused || s.clipboardPickerHotkey !== prev.clipboardPickerHotkey) sendClipChanged();
    if (s.clipboardRetention !== prev.clipboardRetention) activeClip.service.sweep();
    if (s.launchAtLogin !== prev.launchAtLogin) {
      applyLaunchAtLogin(s.launchAtLogin);
      console.log(`[main] start with Windows: ${s.launchAtLogin ? 'on' : 'off'}`);
    }
    if (s.hotkey !== prev.hotkey || s.meetingHotkey !== prev.meetingHotkey) {
      if (s.hotkey !== prev.hotkey) {
        dictation.setHotkey(s.hotkey);
        dictationHotkey = shownHotkey(dictation.hotkeyLabel);
        overlay.refreshIdle();
        mac?.syncSwallowedKeys();
      }
      tray?.setToolTip(tooltip());
      console.log(`[main] hotkey is now ${dictation.hotkeyLabel}`);
    }
    if (s.liveDictation !== prev.liveDictation) {
      console.log(`[main] live dictation: ${s.liveDictation ? 'on' : 'off'}`);
      void activeLive.apply();
    }
    if (s.micDeviceId !== prev.micDeviceId || s.keepMicWarm !== prev.keepMicWarm || s.avoidBluetoothMic !== prev.avoidBluetoothMic) {
      recorder.configure(recorderOptions(s));
    }
    if (s.whisperModel !== prev.whisperModel || s.language !== prev.language || s.vocabulary.join('\n') !== prev.vocabulary.join('\n') || s.whisperMode !== prev.whisperMode) {
      console.log('[main] speech settings changed; restarting the speech engine');
      reconfiguring = activeStt.reconfigure(whisperOptions(s));
      reconfiguring.catch((err: Error) => console.error(`[main] ${err.message}`));
    }
    // No restart needed: it only changes what happens when a request fails.
    if (s.whisperRetryOnCrash !== prev.whisperRetryOnCrash) activeStt.setRetryOnCrash(s.whisperRetryOnCrash);
    // Fluid Speech Pro starts in the background when chosen and stops when not. Dictionary words need no restart:
    // each request carries them, and the engine rebuilds its boost only when they change.
    if (s.speechEngine !== prev.speechEngine) {
      console.log(`[main] speech engine: ${s.speechEngine === 'parakeet' ? 'Fluid Speech Pro (Whisper as the way back)' : 'Whisper'}`);
    }
    if (s.speechEngine !== prev.speechEngine || s.language !== prev.language) speech.apply();
    if (gpuNudge && s.gpuWarmOnKeyDown !== prev.gpuWarmOnKeyDown) {
      console.log(`[main] GPU warm-up at key-down: ${s.gpuWarmOnKeyDown ? 'on' : 'off'}`);
      if (s.gpuWarmOnKeyDown) gpuNudge.prepare();
      else gpuNudge.dispose();
    }
    // New Dictionary words reach the live preview's Whisper fallback too (it takes them when it starts). A new
    // language or model can change which live engine fits (Nemotron is English only), so those restart it too.
    if (s.language !== prev.language || s.livePreviewOtherLanguages !== prev.livePreviewOtherLanguages) void activeLive.restart(true);
    else if (s.vocabulary.join('\n') !== prev.vocabulary.join('\n') || s.whisperModel !== prev.whisperModel) void activeLive.restart();
  });

  // ---- AirPods gestures (Mac only, off by default; perf/airpods-mac): jaw starts, nod pastes, shake scraps ----
  const airpods = new AirpodsGestures({ helper, dictation, enabled: () => store.get().airpodsGestures });
  helper.on('ready', () => airpods.apply(true));
  store.on('change', (s, prev) => {
    if (s.airpodsGestures !== prev.airpodsGestures) airpods.apply();
  });

  helper.on('ready', (version, elevated) => {
    console.log(
      `[main] helper ready (v${version}${elevated ? ', admin' : ''}) - hold ${dictation.hotkeyLabel} to dictate; ` +
        'open Updraft from the tray; Ctrl+C here to quit',
    );
    updateStatus({ helperRunning: true });
    void mac?.start();
  });
  helper.on('key', (msg) => {
    mac?.noteKey(msg);
    if (msg.injected && !config.acceptInjectedKeys) return;
    if (!keys.apply(msg)) return;
    spaceMute.onKey(msg);
    if (config.logKeys) {
      console.log(`${msg.event.padEnd(4)} ${vkName(msg.vk).padEnd(10)} vk=${msg.vk}  held=[${keys.heldNames().join('+')}]`);
    }
    if (capture.active) capture.onKeysChanged(keys.heldKeys);
    else {
      meetings?.onKeysChanged(keys.heldKeys);
      dictation.onKeysChanged(keys.heldKeys);
      const fired = transformKeys.onKeysChanged(keys.heldKeys);
      if (fired) void runTransform(fired);
      const clipFired = clipKeys.onKeysChanged(keys.heldKeys);
      if (clipFired === 'picker') void activeClip.picker.toggle();
      else if (clipFired) void activeClip.service.paste(clipFired).catch((err: Error) => console.warn(`[clipboard] ${err.message}`));
    }
  });
  helper.on('exit', () => {
    // Key-ups may have been lost while the helper was down.
    keys.clear();
    dictation.reset('helper restarted');
    updateStatus({ helperRunning: false });
  });
  helper.start();
  if (mac && !config.exposeTestHooks && !config.testAudioFile) void mac.requestAccessibility();

  const startRequest = navigateFor(process.argv);
  if (startRequest) mainWindow.open(startRequest);
  else if (newInstall) mainWindow.open({ page: 'models' });
  // A Mac app shows its window when you open it. On Windows it starts quietly in the tray.
  else if (process.platform === 'darwin' && !quietStart) mainWindow.open();

  app.on('before-quit', () => mainWindow.markQuitting());

  // Voice Capture (off by default; Improvement › Capture my voice): keeps clips of your voice only, for training. Its own
  // hidden window and mic; it pauses itself whenever dictation, a meeting or the Voice Test is using the mic.
  setupVoiceCapture({
    busy: () => dictation.busy || (meetings?.isRecording ?? false) || (improvement?.isRecording ?? false),
    micDeviceId: () => store.get().micDeviceId,
    send: (channel) => mainWindow.send(channel),
  });

  // Connectors (off by default): the tray check mark is wired now; the worker starts only after startup, and only if on.
  const connectors = setupConnectors({
    store,
    markOwnCopy: (text) => clip?.service.ignoreText(text),
    onChanged: () => void (tray && setTrayMenu(tray, trayHandlers, meetings?.isRecording ?? false)),
    send: (channel) => mainWindow.send(channel),
    history: historyReader,
    clipboard: { service: () => clip?.service, busy: () => dictation.busy },
    // Web access approvals: a tray balloon (Windows) or a notification, never a window brought to the front.
    // Clicking it is you asking, so that opens Settings › Connectors.
    notify: (title, body) => {
      const open = () => mainWindow.open({ settings: 'connectors' });
      if (process.platform === 'win32' && tray) {
        tray.removeAllListeners('balloon-click');
        tray.once('balloon-click', open);
        tray.displayBalloon({ iconType: 'info', title, content: body, respectQuietTime: true });
      } else if (Notification.isSupported()) {
        const n = new Notification({ title, body, silent: false });
        n.once('click', open);
        n.show();
      }
    },
  });
  trayHandlers.connectors = connectors.tray;
  if (tray) setTrayMenu(tray, trayHandlers, meetings?.isRecording ?? false);
  setTimeout(() => store.get().connectorsEnabled && connectors.startIfEnabled(), 5000).unref();
  app.on('before-quit', () => connectors.stop());

  // On an older Mac, say once what won't work here, rather than leaving it to be discovered.
  const limits = currentPlatform().limits;
  const noticeFile = path.join(app.getPath('userData'), 'older-mac-notice.json');
  if (limits.length && !quietStart && !config.exposeTestHooks && !existsSync(noticeFile)) {
    writeFileSync(noticeFile, JSON.stringify({ shown: limits }));
    void dialog.showMessageBox({ type: 'info', title: 'Updraft on this Mac', message: 'Some features need a newer version of macOS.', detail: limits.join('\n\n'), buttons: ['OK'] });
  }
}).catch((err: unknown) => {
  // Without this, a failure part way through startup leaves a half-started app and says nothing on screen.
  console.error(`[main] startup failed: ${err instanceof Error ? err.stack : String(err)}`);
  dialog.showErrorBox('Updraft could not finish starting', `${err instanceof Error ? err.message : String(err)}\n\nDetails are in ${logFile}`);
});

// Background app: keep running when the main window is closed (it only hides).
app.on('window-all-closed', () => {});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting || (!helper && !stt && !meetings)) return;
  event.preventDefault();
  quitting = true;
  // A meeting being recorded is saved and gets transcribed the next time the app starts.
  stopKeyHelper?.();
  clip?.service.stop();
  clip?.phone.stop();
  clip?.picker.destroy();
  Promise.allSettled([helper?.stop(), stt?.stop(), stopFluid?.(), meetings?.shutdown(), live?.close()]).finally(() => app.quit());
});
