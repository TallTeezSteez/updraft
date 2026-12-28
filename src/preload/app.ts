import { contextBridge, ipcRenderer } from 'electron';
import { VoiceCaptureAppChannel, type VoiceCaptureApi } from '../shared/voice-capture';
import { exposePlatform } from './platform';
import { ModelsChannel, type ModelsApi, type ModelsView } from '../shared/models';
import { UpdatesChannel, type UpdatesApi, type UpdateState } from '../shared/updates';
import { AppChannel, type AppApi, type AppStatus, type NavigateRequest } from '../shared/app';
import { HistoryChannel, type HistoryApi } from '../shared/history';
import { VoiceTestChannel, type VoiceApi } from '../shared/voice-test';
import { ClipboardChannel, type ClipboardApi, type PhoneTransferState } from '../shared/clipboard';
import { DriftClipsChannel, type DriftApi } from '../shared/drift-clips';
import { InsightsChannel, type InsightsApi } from '../shared/insights';
import { ScratchpadChannel, type ScratchpadApi } from '../shared/scratchpad';
import { MeetingsChannel, type LiveLine, type MeetingsApi, type MeetingsState, type PhoneUploadState } from '../shared/meetings';
import { SettingsChannel, type SettingsApi } from '../shared/settings';
import { ConnectorsChannel, type ConnectorsApi } from '../shared/connectors';
import { ObsidianChannel, type ObsidianApi } from '../shared/obsidian';
import { AccountsChannel, type AccountsApi } from '../shared/accounts';

exposePlatform();

const settingsApi: SettingsApi = {
  get: () => ipcRenderer.invoke(SettingsChannel.Get),
  update: (patch) => ipcRenderer.invoke(SettingsChannel.Update, patch),
  setApiKey: (key) => ipcRenderer.invoke(SettingsChannel.SetApiKey, key),
  captureHotkey: () => ipcRenderer.invoke(SettingsChannel.CaptureHotkey),
  testCleanup: (text) => ipcRenderer.invoke(SettingsChannel.TestCleanup, text),
  setMacDictationKey: (on) => ipcRenderer.invoke(SettingsChannel.SetMacDictationKey, on),
  createShortcuts: () => ipcRenderer.invoke(SettingsChannel.CreateShortcuts),
  chooseMeetingsFolder: () => ipcRenderer.invoke(SettingsChannel.ChooseMeetingsFolder),
  listShortcuts: () => ipcRenderer.invoke(SettingsChannel.ListShortcuts),
};

const meetingsApi: MeetingsApi = {
  getState: () => ipcRenderer.invoke(MeetingsChannel.GetState),
  list: () => ipcRenderer.invoke(MeetingsChannel.List),
  toggle: () => ipcRenderer.invoke(MeetingsChannel.Toggle),
  open: (id, what) => ipcRenderer.invoke(MeetingsChannel.Open, id, what),
  read: (id, what) => ipcRenderer.invoke(MeetingsChannel.Read, id, what),
  retry: (id) => ipcRenderer.invoke(MeetingsChannel.Retry, id),
  openFolder: () => ipcRenderer.invoke(MeetingsChannel.OpenFolder),
  importFile: () => ipcRenderer.invoke(MeetingsChannel.ImportFile),
  phoneStart: () => ipcRenderer.invoke(MeetingsChannel.PhoneStart),
  phoneStop: () => ipcRenderer.invoke(MeetingsChannel.PhoneStop),
  rename: (id, title) => ipcRenderer.invoke(MeetingsChannel.Rename, id, title),
  remove: (id) => ipcRenderer.invoke(MeetingsChannel.Delete, id),
  setGroup: (id, group) => ipcRenderer.invoke(MeetingsChannel.SetGroup, id, group),
  keep: (id) => ipcRenderer.invoke(MeetingsChannel.Keep, id),
  discard: (id) => ipcRenderer.invoke(MeetingsChannel.Discard, id),
  pause: () => ipcRenderer.invoke(MeetingsChannel.Pause),
  resume: () => ipcRenderer.invoke(MeetingsChannel.Resume),
  finishPaused: () => ipcRenderer.invoke(MeetingsChannel.FinishPaused),
  resolveId: (id) => ipcRenderer.invoke(MeetingsChannel.ResolveId, id),
  readMyNotes: (id) => ipcRenderer.invoke(MeetingsChannel.ReadMyNotes, id),
  saveMyNotes: (id, text) => ipcRenderer.invoke(MeetingsChannel.SaveMyNotes, id, text),
  popOutNote: (id) => ipcRenderer.invoke(MeetingsChannel.PopOutNote, id),
  ask: (id, question, history) => ipcRenderer.invoke(MeetingsChannel.Ask, id, question, history),
  liveLines: (id) => ipcRenderer.invoke(MeetingsChannel.LiveLines, id),
  setSpeakers: (id, names) => ipcRenderer.invoke(MeetingsChannel.SetSpeakers, id, names),
  editSpeakers: (id, edit) => ipcRenderer.invoke(MeetingsChannel.EditSpeakers, id, edit),
  readTimed: (id) => ipcRenderer.invoke(MeetingsChannel.ReadTimed, id),
  lineAudio: (id, index) => ipcRenderer.invoke(MeetingsChannel.LineAudio, id, index),
  liveLineAudio: (id, track, start, end) => ipcRenderer.invoke(MeetingsChannel.LiveLineAudio, id, track, start, end),
  countExpiredAudio: (retention) => ipcRenderer.invoke(MeetingsChannel.CountExpiredAudio, retention),
  onLive: (callback) => ipcRenderer.on(MeetingsChannel.Live, (_event, lines: LiveLine[]) => callback(lines)),
  onState: (callback) => ipcRenderer.on(MeetingsChannel.State, (_event, state: MeetingsState) => callback(state)),
  onListChanged: (callback) => ipcRenderer.on(MeetingsChannel.ListChanged, () => callback()),
  onPhoneState: (callback) => ipcRenderer.on(MeetingsChannel.PhoneState, (_event, state: PhoneUploadState) => callback(state)),
};

const appApi: AppApi = {
  takeNavigate: () => ipcRenderer.invoke(AppChannel.TakeNavigate),
  onNavigate: (callback) => ipcRenderer.on(AppChannel.Navigate, (_event, req: NavigateRequest) => callback(req)),
  version: () => ipcRenderer.invoke(AppChannel.Version),
  openLog: () => ipcRenderer.invoke(AppChannel.OpenLog),
  openFiles: () => ipcRenderer.invoke(AppChannel.OpenFiles),
  openLicense: (id) => ipcRenderer.invoke(AppChannel.OpenLicense, id),
  clearLogs: () => ipcRenderer.invoke(AppChannel.ClearLogs),
  status: () => ipcRenderer.invoke(AppChannel.Status),
  onStatus: (callback) => ipcRenderer.on(AppChannel.StatusChanged, (_event, status: AppStatus) => callback(status)),
};

const historyApi: HistoryApi = {
  list: () => ipcRenderer.invoke(HistoryChannel.List),
  copy: (id) => ipcRenderer.invoke(HistoryChannel.Copy, id),
  pasteAgain: (id) => ipcRenderer.invoke(HistoryChannel.PasteAgain, id),
  retry: (id) => ipcRenderer.invoke(HistoryChannel.Retry, id),
  remove: (id) => ipcRenderer.invoke(HistoryChannel.Remove, id),
  clearAll: () => ipcRenderer.invoke(HistoryChannel.ClearAll),
  onChanged: (callback) => ipcRenderer.on(HistoryChannel.Changed, () => callback()),
};

const insightsApi: InsightsApi = {
  get: () => ipcRenderer.invoke(InsightsChannel.Get),
};

contextBridge.exposeInMainWorld('historyApi', historyApi);
contextBridge.exposeInMainWorld('insightsApi', insightsApi);
const scratchpadApi: ScratchpadApi = {
  list: () => ipcRenderer.invoke(ScratchpadChannel.List),
  save: (id, text) => ipcRenderer.invoke(ScratchpadChannel.Save, id, text),
  remove: (id) => ipcRenderer.invoke(ScratchpadChannel.Remove, id),
};
contextBridge.exposeInMainWorld('scratchpadApi', scratchpadApi);
const V = VoiceTestChannel;
const voiceApi: VoiceApi = {
  view: () => ipcRenderer.invoke(V.View),
  setLabels: (mic, place) => ipcRenderer.invoke(V.SetLabels, mic, place),
  setNames: (names) => ipcRenderer.invoke(V.SetNames, names),
  startRecording: () => ipcRenderer.invoke(V.StartRecording),
  stopRecording: (phrase) => ipcRenderer.invoke(V.StopRecording, phrase),
  cancelRecording: () => ipcRenderer.invoke(V.CancelRecording),
  audio: (id) => ipcRenderer.invoke(V.Audio, id),
  edit: (id, patch) => ipcRenderer.invoke(V.Edit, id, patch),
  remove: (id) => ipcRenderer.invoke(V.Remove, id),
  removeAll: () => ipcRenderer.invoke(V.RemoveAll),
  runCheck: () => ipcRenderer.invoke(V.RunCheck),
  improvement: () => ipcRenderer.invoke(V.ImprovementView),
  compare: () => ipcRenderer.invoke(V.Compare),
  switchTo: (i) => ipcRenderer.invoke(V.Switch, i),
  rollback: () => ipcRenderer.invoke(V.Rollback),
  removeModel: (name) => ipcRenderer.invoke(V.RemoveModel, name),
  snoozeReminder: () => ipcRenderer.invoke(V.Snooze),
  approve: (id) => ipcRenderer.invoke(V.Approve, id),
  dismiss: (id) => ipcRenderer.invoke(V.Dismiss, id),
  exportData: () => ipcRenderer.invoke(V.Export),
  importData: () => ipcRenderer.invoke(V.Import),
  saveMistake: (id, corrected, mic, place) => ipcRenderer.invoke(V.SaveMistake, id, corrected, mic, place),
  fixText: (id, corrected) => ipcRenderer.invoke(V.FixText, id, corrected),
  onChanged: (callback) => ipcRenderer.on(V.Changed, () => callback()),
};
contextBridge.exposeInMainWorld('voiceApi', voiceApi);
const VC = VoiceCaptureAppChannel;
const voiceCaptureApi: VoiceCaptureApi = {
  view: () => ipcRenderer.invoke(VC.View),
  setEnabled: (on) => ipcRenderer.invoke(VC.SetEnabled, on),
  setStrictness: (s) => ipcRenderer.invoke(VC.SetStrictness, s),
  installModel: () => ipcRenderer.invoke(VC.InstallModel),
  enrollTake: (seconds) => ipcRenderer.invoke(VC.EnrollTake, seconds),
  enrollSave: () => ipcRenderer.invoke(VC.EnrollSave),
  enrollCancel: () => ipcRenderer.invoke(VC.EnrollCancel),
  resetEnrollment: () => ipcRenderer.invoke(VC.ResetEnrollment),
  openFolder: () => ipcRenderer.invoke(VC.OpenFolder),
  deleteClips: () => ipcRenderer.invoke(VC.DeleteClips),
  onChanged: (callback) => ipcRenderer.on(VC.Changed, () => callback()),
};
contextBridge.exposeInMainWorld('voiceCaptureApi', voiceCaptureApi);
const C = ClipboardChannel;
const clipboardApi: ClipboardApi = {
  view: () => ipcRenderer.invoke(C.View),
  paste: (id, plain) => ipcRenderer.invoke(C.Paste, id, Boolean(plain)),
  copy: (id) => ipcRenderer.invoke(C.Copy, id),
  pin: (id, pinned) => ipcRenderer.invoke(C.Pin, id, pinned),
  rename: (id, name) => ipcRenderer.invoke(C.Rename, id, name),
  reorder: (ids) => ipcRenderer.invoke(C.Reorder, ids),
  remove: (id) => ipcRenderer.invoke(C.Remove, id),
  clear: () => ipcRenderer.invoke(C.Clear),
  setPaused: (paused) => ipcRenderer.invoke(C.SetPaused, paused),
  setShortcut: (id, spec) => ipcRenderer.invoke(C.SetShortcut, id, spec),
  checkShortcut: (id, spec) => ipcRenderer.invoke(C.CheckShortcut, id, spec),
  image: (id) => ipcRenderer.invoke(C.Image, id),
  phoneStart: (offer) => ipcRenderer.invoke(C.PhoneStart, offer ?? null),
  phoneStop: () => ipcRenderer.invoke(C.PhoneStop),
  onChanged: (callback) => ipcRenderer.on(C.Changed, () => callback()),
  onPhoneState: (callback) => ipcRenderer.on(C.PhoneState, (_e, s: PhoneTransferState) => callback(s)),
};
const modelsApi: ModelsApi = {
  view: () => ipcRenderer.invoke(ModelsChannel.View),
  download: (id) => ipcRenderer.invoke(ModelsChannel.Download, id),
  cancel: () => ipcRenderer.invoke(ModelsChannel.Cancel),
  remove: (id) => ipcRenderer.invoke(ModelsChannel.Remove, id),
  use: (id) => ipcRenderer.invoke(ModelsChannel.Use, id),
  finishFirstRun: () => ipcRenderer.invoke(ModelsChannel.FinishFirstRun),
  onChanged: (callback) => ipcRenderer.on(ModelsChannel.Changed, (_e, view: ModelsView) => callback(view)),
};
const updatesApi: UpdatesApi = {
  state: () => ipcRenderer.invoke(UpdatesChannel.State),
  check: () => ipcRenderer.invoke(UpdatesChannel.Check),
  download: () => ipcRenderer.invoke(UpdatesChannel.Download),
  cancel: () => ipcRenderer.invoke(UpdatesChannel.Cancel),
  install: () => ipcRenderer.invoke(UpdatesChannel.Install),
  openDisk: () => ipcRenderer.invoke(UpdatesChannel.OpenDisk),
  quitForUpdate: () => ipcRenderer.invoke(UpdatesChannel.QuitForUpdate),
  onChanged: (callback) => ipcRenderer.on(UpdatesChannel.Changed, (_e, state: UpdateState) => callback(state)),
};
const X = ConnectorsChannel;
const connectorsApi: ConnectorsApi = {
  view: () => ipcRenderer.invoke(X.View),
  setEnabled: (on) => ipcRenderer.invoke(X.SetEnabled, on === true),
  setHistoryShared: (on) => ipcRenderer.invoke(X.SetHistoryShared, on === true),
  setClipboardShared: (on) => ipcRenderer.invoke(X.SetClipboardShared, on === true),
  connect: (app) => ipcRenderer.invoke(X.Connect, app),
  disconnect: (app) => ipcRenderer.invoke(X.Disconnect, app),
  disconnectAll: () => ipcRenderer.invoke(X.DisconnectAll),
  clearLog: () => ipcRenderer.invoke(X.ClearLog),
  copySetup: (app) => ipcRenderer.invoke(X.CopySetup, app),
  confirmInstall: (app) => ipcRenderer.invoke(X.ConfirmInstall, app),
  setRemoteEnabled: (on) => ipcRenderer.invoke(X.SetRemoteEnabled, on === true),
  openPairing: () => ipcRenderer.invoke(X.OpenPairing),
  closePairing: () => ipcRenderer.invoke(X.ClosePairing),
  approveCode: (code) => ipcRenderer.invoke(X.ApproveCode, code),
  denyAll: () => ipcRenderer.invoke(X.DenyAll),
  disconnectWebApp: (clientId) => ipcRenderer.invoke(X.DisconnectWebApp, clientId),
  checkTailscale: () => ipcRenderer.invoke(X.CheckTailscale),
  copyWebAddress: () => ipcRenderer.invoke(X.CopyWebAddress),
  openLink: (url) => ipcRenderer.invoke(X.OpenLink, url),
  onChanged: (callback) => ipcRenderer.on(X.Changed, () => callback()),
};
contextBridge.exposeInMainWorld('connectorsApi', connectorsApi);
const obsidianApi: ObsidianApi = {
  view: () => ipcRenderer.invoke(ObsidianChannel.View),
  pick: () => ipcRenderer.invoke(ObsidianChannel.Pick),
  stop: () => ipcRenderer.invoke(ObsidianChannel.Stop),
  onChanged: (callback) => ipcRenderer.on(ObsidianChannel.Changed, () => callback()),
};
contextBridge.exposeInMainWorld('obsidianApi', obsidianApi);
const A = AccountsChannel;
const accountsApi: AccountsApi = {
  view: () => ipcRenderer.invoke(A.View),
  setSwitch: (which, on) => ipcRenderer.invoke(A.SetSwitch, which, on),
  signIn: (id) => ipcRenderer.invoke(A.SignIn, id),
  cancel: (id) => ipcRenderer.invoke(A.Cancel, id),
  signOut: (id) => ipcRenderer.invoke(A.SignOut, id),
  chooseGoogleFile: () => ipcRenderer.invoke(A.ChooseGoogleFile),
  setMicrosoftIds: (clientId, tenantId) => ipcRenderer.invoke(A.SetMicrosoftIds, clientId, tenantId),
  searchMail: (meetingId) => ipcRenderer.invoke(A.SearchMail, meetingId),
  openMail: (url) => ipcRenderer.invoke(A.OpenMail, url),
  onChanged: (callback) => ipcRenderer.on(A.Changed, () => callback()),
};
contextBridge.exposeInMainWorld('accountsApi', accountsApi);
contextBridge.exposeInMainWorld('modelsApi', modelsApi);
contextBridge.exposeInMainWorld('updatesApi', updatesApi);
contextBridge.exposeInMainWorld('clipboardApi', clipboardApi);
const driftApi: DriftApi = { send: (text, from) => ipcRenderer.invoke(DriftClipsChannel.Send, text, from) };
contextBridge.exposeInMainWorld('driftApi', driftApi);
contextBridge.exposeInMainWorld('settingsApi', settingsApi);
contextBridge.exposeInMainWorld('meetingsApi', meetingsApi);
contextBridge.exposeInMainWorld('appApi', appApi);
