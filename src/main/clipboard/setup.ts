// Builds Clipboard history: the platform (Windows, or the test clipboard), the store, the service, the quick picker,
// the phone page, and the window's IPC.
import path from 'node:path';
import { app, ipcMain, nativeImage } from 'electron';
import { ClipboardChannel } from '../../shared/clipboard';
import type { Settings } from '../../shared/settings';
import type { Helper } from '../helper';
import type { Cipher } from '../history/cipher';
import { FakeClipboard } from './fake';
import { PhoneTransfer } from './phone';
import { ClipboardPicker } from './picker';
import type { ClipboardPlatform } from './platform';
import { ClipboardService } from './service';
import { ClipStore } from './store';
import { WindowsClipboard } from './windows';

export interface ClipboardSetup {
  service: ClipboardService;
  picker: ClipboardPicker;
  phone: PhoneTransfer;
  platform: ClipboardPlatform;
}

/** The real clipboard for this system. Tests of the app itself use the fake one, so this has a test of its own. */
export function realClipboard(helper: Helper, system: NodeJS.Platform = process.platform): ClipboardPlatform {
  if (system !== 'darwin') return new WindowsClipboard(helper);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { MacClipboard } = require('./mac') as typeof import('./mac');
  return new MacClipboard(helper);
}

export function setupClipboard(opts: {
  helper: Helper;
  cipher: Cipher;
  settings: { get(): Settings; update(patch: Partial<Settings>): unknown };
  otherShortcuts(): { label: string; spec: string }[];
  hideWindows(): void;
  /** Macs only: brings an app back to the front when the picker closes. */
  returnFocus?(hwnd: number): void;
  /** Sends to the main window. */
  send(channel: string, ...args: unknown[]): void;
  /** Items, pins or shortcuts changed (the app updates its shortcuts and tray). */
  onChanged?(): void;
  /** Testing only: the in-memory test clipboard instead of Windows' (never your real clipboard). */
  testClipboard: boolean;
}): ClipboardSetup {
  const platform: ClipboardPlatform = opts.testClipboard ? new FakeClipboard() : realClipboard(opts.helper);
  const store = new ClipStore({ dir: path.join(app.getPath('userData'), 'clipboard'), cipher: opts.cipher });
  let offered: string | null = null;
  // Assigned below; the phone page only calls it once it's running.
  let service: ClipboardService;
  const phone = new PhoneTransfer({
    offer: () => {
      if (!offered) return null;
      try {
        return service.offerFor(offered);
      } catch {
        return null;
      }
    },
    received: (content) => {
      if (content.text !== undefined) service.fromPhone({ text: content.text });
      else if (content.image) {
        const img = nativeImage.createFromBuffer(content.image);
        if (img.isEmpty()) throw new Error("That picture couldn't be read");
        const { width, height } = img.getSize();
        service.fromPhone({ image: { png: img.toPNG(), width, height, thumb: (width > 160 ? img.resize({ width: 160 }) : img).toDataURL() } });
      }
    },
  });
  phone.onState = (s) => opts.send(ClipboardChannel.PhoneState, s);
  service = new ClipboardService({
    platform,
    store,
    settings: opts.settings,
    otherShortcuts: opts.otherShortcuts,
    hideWindows: () => {
      picker.hide();
      opts.hideWindows();
    },
    notify: () => {
      opts.send(ClipboardChannel.Changed);
      phone.refresh();
      opts.onChanged?.();
    },
    phone: () => phone.state,
  });
  const picker = new ClipboardPicker({
    rows: () => service.rows(),
    theme: () => opts.settings.get().theme,
    foreground: () => platform.foreground(),
    paste: (id, plain, target) => service.paste(id, { plain, target }),
    returnFocus: opts.returnFocus,
  });

  const h = ipcMain.handle.bind(ipcMain);
  h(ClipboardChannel.View, () => service.view());
  h(ClipboardChannel.Paste, (_e, id: string, plain: boolean) => service.paste(String(id), { plain: Boolean(plain) }).then(() => undefined));
  h(ClipboardChannel.Copy, (_e, id: string) => service.copy(String(id)));
  h(ClipboardChannel.Pin, (_e, id: string, pinned: boolean, forPicker?: boolean) => {
    const view = service.pin(String(id), Boolean(pinned));
    return forPicker ? view.items : view;
  });
  h(ClipboardChannel.Rename, (_e, id: string, name: string) => service.rename(String(id), String(name ?? '')));
  h(ClipboardChannel.Reorder, (_e, ids: unknown) => service.reorder(Array.isArray(ids) ? ids.map(String) : []));
  h(ClipboardChannel.Remove, (_e, id: string) => service.remove(String(id)));
  h(ClipboardChannel.Clear, () => service.clear());
  h(ClipboardChannel.SetPaused, (_e, paused: boolean) => service.setPaused(Boolean(paused)));
  h(ClipboardChannel.SetShortcut, (_e, id: string, spec: string | null) => service.setShortcut(String(id), spec ? String(spec) : null));
  h(ClipboardChannel.CheckShortcut, (_e, id: string, spec: string) => (id ? service.checkShortcut(String(id), String(spec)) : service.checkPickerShortcut(String(spec))));
  h(ClipboardChannel.Image, (_e, id: string) => service.image(String(id)));
  h(ClipboardChannel.PhoneStart, (_e, offer: string | null) => {
    offered = typeof offer === 'string' ? offer : null;
    return phone.start();
  });
  h(ClipboardChannel.PhoneStop, () => {
    offered = null;
    phone.stop();
  });
  return { service, picker, phone, platform };
}
