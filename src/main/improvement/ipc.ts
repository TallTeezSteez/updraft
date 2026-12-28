// The window's side of the improvement system: Voice Test, the Improvement page, export and import dialogs.
import { localizeText } from '../../shared/platform-words';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { EXPORT_WARNING, VoiceTestChannel, type ImportSummary, type PhraseCategory } from '../../shared/voice-test';
import type { ImprovementService } from './service';

export interface ImprovementIpcDeps {
  service: ImprovementService;
  parent(): BrowserWindow | null;
  /** The cloud service syncing a folder (OneDrive...), or null. */
  syncedBy(dir: string): string | null;
}

const ask = async (parent: BrowserWindow | null, options: Electron.MessageBoxOptions) =>
  (parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)).response;

/** Writes an export file (no dialogs). Used by the Export button after it asks, and by tests. */
function writeExport(service: ImprovementService, file: string): void {
  writeFileSync(file, JSON.stringify(service.exportFile()));
}

export function registerImprovementIpc(d: ImprovementIpcDeps): void {
  const { service } = d;
  ipcMain.handle(VoiceTestChannel.View, () => service.view());
  ipcMain.handle(VoiceTestChannel.SetLabels, (_e, mic: string, place: string) => service.setLabels(String(mic ?? ''), String(place ?? '')));
  ipcMain.handle(VoiceTestChannel.SetNames, (_e, names: unknown) => service.setNames(Array.isArray(names) ? names.map(String) : []));
  ipcMain.handle(VoiceTestChannel.StartRecording, () => service.startRecording());
  ipcMain.handle(VoiceTestChannel.StopRecording, (_e, p: { id: string | null; text: string; category: PhraseCategory }) =>
    service.stopRecording({ id: typeof p?.id === 'string' ? p.id : null, text: String(p?.text ?? ''), category: p?.category ?? 'sentences' }),
  );
  ipcMain.handle(VoiceTestChannel.CancelRecording, () => service.cancelRecording());
  ipcMain.handle(VoiceTestChannel.Audio, (_e, id: string) => {
    const wav = service.audio(String(id));
    return wav ? wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) : null;
  });
  ipcMain.handle(VoiceTestChannel.Edit, (_e, id: string, patch: { text?: string; mic?: string; place?: string }) => service.edit(String(id), patch ?? {}));
  ipcMain.handle(VoiceTestChannel.Remove, (_e, id: string) => service.remove(String(id)));
  ipcMain.handle(VoiceTestChannel.RemoveAll, () => service.removeAll());
  ipcMain.handle(VoiceTestChannel.RunCheck, () => service.runCheck());
  ipcMain.handle(VoiceTestChannel.ImprovementView, () => service.improvementView());
  ipcMain.handle(VoiceTestChannel.Compare, () => service.compare());
  ipcMain.handle(VoiceTestChannel.Switch, (_e, i: number) => service.switchTo(Number(i)));
  ipcMain.handle(VoiceTestChannel.Rollback, () => service.rollback());
  ipcMain.handle(VoiceTestChannel.RemoveModel, (_e, name: string) => service.removeModel(String(name)));
  ipcMain.handle(VoiceTestChannel.Snooze, () => service.snooze());
  ipcMain.handle(VoiceTestChannel.Approve, (_e, id: string) => service.approve(String(id)));
  ipcMain.handle(VoiceTestChannel.Dismiss, (_e, id: string) => service.dismiss(String(id)));
  ipcMain.handle(VoiceTestChannel.SaveMistake, (_e, id: string, corrected: string, mic: string, place: string) =>
    service.saveMistake(String(id), String(corrected ?? ''), String(mic ?? ''), String(place ?? '')),
  );
  ipcMain.handle(VoiceTestChannel.FixText, (_e, id: string, corrected: string) => service.fixText(String(id), String(corrected ?? '')));

  ipcMain.handle(VoiceTestChannel.Export, async (): Promise<string | null> => {
    const parent = d.parent();
    const ok = await ask(parent, {
      type: 'warning',
      title: 'Export voice data',
      message: 'This export contains your voice recordings.',
      detail: localizeText(`${EXPORT_WARNING}\n\nUpdraft never uploads it. Save it somewhere only you can reach, such as a USB drive, then copy it to your other PC and use Import there.`, process.platform === 'darwin'),
      buttons: ['Cancel', 'Choose where to save'],
      defaultId: 1,
      cancelId: 0,
    });
    if (ok !== 1) return null;
    const stamp = new Date().toISOString().slice(0, 10);
    const options: Electron.SaveDialogOptions = {
      title: 'Save voice data',
      defaultPath: path.join(app.getPath('documents'), `Updraft voice data ${stamp}.updraft-voice.json`),
      filters: [{ name: 'Updraft voice data', extensions: ['json'] }],
    };
    const res = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return null;
    const synced = d.syncedBy(path.dirname(res.filePath));
    if (synced) {
      const go = await ask(parent, {
        type: 'warning',
        title: 'This folder syncs to the cloud',
        message: `This folder is copied to ${synced}.`,
        detail: localizeText('The export holds your voice recordings, so saving it here would upload them. Choose a folder that stays on this PC (or a USB drive) instead.', process.platform === 'darwin'),
        buttons: ['Choose another folder', 'Save here anyway'],
        defaultId: 0,
        cancelId: 0,
      });
      if (go !== 1) return null;
    }
    writeExport(service, res.filePath);
    console.log('[improve] exported voice data (file chosen by you)');
    return res.filePath;
  });

  ipcMain.handle(VoiceTestChannel.Import, async (): Promise<ImportSummary | null> => {
    const parent = d.parent();
    const options: Electron.OpenDialogOptions = {
      title: 'Import voice data',
      defaultPath: app.getPath('documents') || os.homedir(),
      filters: [{ name: 'Updraft voice data', extensions: ['json'] }],
      properties: ['openFile'],
    };
    const res = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    if (res.canceled || !res.filePaths[0]) return null;
    const { file, summary } = service.previewImport(readFileSync(res.filePaths[0], 'utf8'));
    const go = await ask(parent, {
      type: 'question',
      title: 'Import voice data',
      message: localizeText('Add this to Updraft on this PC?', process.platform === 'darwin'),
      detail:
        `${summary.samples} Voice Test recordings, ${summary.words} Dictionary words, ${summary.replacements} replacements, ` +
        `${summary.snippets} snippets, ${summary.corrections} approved corrections and ${summary.names} names. ` +
        'Nothing you already have is changed or removed.',
      buttons: ['Cancel', 'Import'],
      defaultId: 1,
      cancelId: 0,
    });
    if (go !== 1) return null;
    const added = service.importFile(file);
    console.log(`[improve] imported voice data: ${added.samples} samples, ${added.words} words, ${added.replacements} replacements`);
    return added;
  });
}
