// Mac-only startup: asking for permissions, and the optional microphone-key setting.
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { app, dialog, shell, systemPreferences, type BrowserWindow } from 'electron';
import type { KeyMessage } from '../../../shared/helper-protocol';
import type { Helper } from '../../helper';
import type { SettingsStore } from '../../settings';
import { macPlatform } from './index';
import { DictationKeyRemap, F5_VK, hotkeyToRestore, REMAP_HOTKEY } from './key-remap';

const MIC_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';
const ACCESSIBILITY_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

function runProgram(program: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, args, { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(program)} failed: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

export class MacIntegration {
  readonly remap = new DictationKeyRemap({
    run: runProgram,
    home: os.homedir(),
    stateFile: path.join(app.getPath('userData'), 'mac-dictation-key.json'),
    uid: os.userInfo().uid,
  });
  private f5DownAt: number | null = null;

  constructor(
    private readonly deps: { store: SettingsStore; helper: Helper; parent(): BrowserWindow | null },
  ) {}

  private async ask(options: Electron.MessageBoxOptions): Promise<number> {
    const parent = this.deps.parent();
    return (parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)).response;
  }

  /** Before the mic opens. macOS only ever asks once, so if the answer was no, this explains how to change it. */
  async requestMicrophone(): Promise<void> {
    const status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'not-determined') {
      const allowed = await systemPreferences.askForMediaAccess('microphone');
      console.log(`[mac] microphone permission: ${allowed ? 'allowed' : 'not allowed'}`);
      return;
    }
    if (status === 'granted') return;
    console.warn(`[mac] microphone permission: ${status}`);
    const answer = await this.ask({
      type: 'warning',
      title: 'Updraft needs the microphone',
      message: 'Microphone access is off, so dictation can\'t hear you.',
      detail: 'In System Settings, turn on the switch for this app, then quit and reopen it.',
      buttons: ['Open System Settings', 'Not now'],
      defaultId: 0,
      cancelId: 1,
    });
    if (answer === 0) void shell.openExternal(MIC_SETTINGS);
  }

  /** The helper needs this to see the hotkey and press Command+V. It starts by itself once this is turned on. */
  async requestAccessibility(): Promise<void> {
    if (systemPreferences.isTrustedAccessibilityClient(false)) return;
    console.warn('[mac] Accessibility permission is off');
    const answer = await this.ask({
      type: 'info',
      title: 'Updraft needs Accessibility',
      message: 'Accessibility lets Updraft notice your hotkey and paste your words.',
      detail: 'In System Settings, turn on the switch for this app. There\'s no need to restart it.',
      buttons: ['Open System Settings', 'Not now'],
      defaultId: 0,
      cancelId: 1,
    });
    if (answer !== 0) return;
    // Asking also adds the app to the list in System Settings.
    systemPreferences.isTrustedAccessibilityClient(true);
    void shell.openExternal(ACCESSIBILITY_SETTINGS);
  }

  async start(): Promise<void> {
    await this.remap.ensureApplied().catch((err: Error) => console.error(`[mac] microphone key: ${err.message}`));
    this.syncSwallowedKeys();
  }

  /**
   * A remapped key is a real F5, so other apps would act on it too (VS Code starts debugging, Terminal types junk).
   * While it's the hotkey, the helper keeps it from them. Sent again whenever the helper restarts.
   */
  syncSwallowedKeys(): void {
    const swallow = this.remap.isOn() && this.deps.store.get().hotkey === REMAP_HOTKEY;
    this.deps.helper.swallowKeys(swallow ? [F5_VK] : []);
  }

  /** Press and release times for this one key only, in the log, to show whether holding it works. Never other keys. */
  noteKey(msg: KeyMessage): void {
    if (msg.vk !== F5_VK || !this.remap.isOn()) return;
    if (msg.event === 'down' && this.f5DownAt === null) {
      this.f5DownAt = Date.now();
      console.log(`[mac] microphone key: pressed (from ${msg.injected ? 'a program' : 'the keyboard'})`);
    } else if (msg.event === 'up' && this.f5DownAt !== null) {
      console.log(`[mac] microphone key: released after ${Date.now() - this.f5DownAt} ms`);
      this.f5DownAt = null;
    }
  }

  /** Settings' switch. Says exactly what will change, and how to undo it, before changing anything. */
  async setDictationKey(on: boolean): Promise<void> {
    const { remap } = this;
    const { store } = this.deps;
    if (on === remap.isOn()) return;
    if (on) {
      const answer = await this.ask({
        type: 'question',
        title: 'Use the microphone key to dictate?',
        message: 'This changes a keyboard setting on this Mac.',
        detail:
          'The microphone key on F5 will act as a regular F5, and Updraft will use it as your hotkey. Apple Dictation ' +
          'will no longer open from that key. A login item puts the change back after each restart.\n\n' +
          'To undo it, turn this setting off. If Updraft is gone, paste these into Terminal:\n\n' +
          `${await remap.currentUndoText()}`,
        buttons: ['Turn on', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      });
      if (answer !== 0) return;
      await remap.enable(store.get().hotkey);
      try {
        store.update({ hotkey: REMAP_HOTKEY });
      } catch (err) {
        await remap.disable();
        throw err;
      }
      console.log('[mac] microphone key: on');
    } else {
      const saved = await remap.disable();
      // If you've since picked a different hotkey yourself, that one stays.
      if (store.get().hotkey === REMAP_HOTKEY) store.update({ hotkey: hotkeyToRestore(saved, macPlatform.defaultHotkey ?? 'RAlt') });
      console.log('[mac] microphone key: off, and the key is back with Apple Dictation');
    }
    this.syncSwallowedKeys();
  }
}
