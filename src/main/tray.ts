import { Menu, nativeImage, Tray } from 'electron';
import { drawIconRgba, encodePng } from './icon';
import type { ConnectorsTray } from './connectors/setup';

/** The Updraft icon drawn at each size Windows may use: 16 px at 100% up to 32 px at 200%, each sharp. */
export function appIcon(sizes: [number, number][] = [[16, 1], [20, 1.25], [24, 1.5], [32, 2]]): Electron.NativeImage {
  const image = nativeImage.createEmpty();
  for (const [px, scaleFactor] of sizes) {
    image.addRepresentation({ scaleFactor, width: px, height: px, buffer: encodePng(drawIconRgba(px), px) });
  }
  return image;
}

export interface TrayHandlers {
  openApp(): void;
  openSettings(): void;
  openMeetings(): void;
  toggleMeeting(): void;
  openLog(): void;
  quit(): void;
  /** Clipboard history: its page, and Pause capture (a check mark while paused). */
  clipboard?: { enabled(): boolean; paused(): boolean; togglePause(): void; open(): void };
  /** Connectors: the on/off check mark, and while on, copying the Claude Code setup and making a new key. */
  connectors?: ConnectorsTray;
  /** "Restart to update": shows only while an automatic update is ready (label null otherwise). */
  updates?: { label(): string | null; click(): void };
}

/** The update item, first in the menu while an automatic update is ready (pure, for tests). */
export function updateItems(handlers: Pick<TrayHandlers, 'updates'>): Electron.MenuItemConstructorOptions[] {
  const label = handlers.updates?.label();
  if (!handlers.updates || !label) return [];
  return [{ label, click: handlers.updates.click }, { type: 'separator' }];
}

/** The Connectors items of the tray menu (pure, for tests). */
export function connectorItems(c: ConnectorsTray): Electron.MenuItemConstructorOptions[] {
  const on = c.enabled();
  const state = c.state();
  return [
    { type: 'separator' },
    { label: 'Connectors (Claude Code)', type: 'checkbox', checked: on, click: c.toggle },
    ...(state.status === 'error' ? [{ label: state.message.length > 90 ? `${state.message.slice(0, 87)}...` : state.message, enabled: false }] : []),
    ...(on && c.notice() ? [{ label: c.notice()!, enabled: false }] : []),
    ...(on && state.status !== 'error'
      ? [
          { label: 'Copy Claude Code setup', click: c.copySetup },
          { label: 'Make a new key', click: c.newKey },
        ]
      : []),
  ];
}

export function createTray(handlers: TrayHandlers, tooltip: string): Tray {
  const tray = new Tray(appIcon());
  tray.setToolTip(tooltip);
  setTrayMenu(tray, handlers, false);
  tray.on('click', handlers.openApp);
  return tray;
}

/** Rebuilds the menu; the meeting item reads Start or Stop depending on `recording`. */
export function setTrayMenu(tray: Tray, handlers: TrayHandlers, recording: boolean): void {
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...updateItems(handlers),
      { label: 'Open Updraft', click: handlers.openApp },
      { label: recording ? 'Stop meeting recording' : 'Record meeting', click: handlers.toggleMeeting },
      { label: 'Meetings...', click: handlers.openMeetings },
      ...(handlers.clipboard?.enabled()
        ? ([
            { type: 'separator' },
            { label: 'Clipboard...', click: handlers.clipboard.open },
            { label: 'Pause clipboard capture', type: 'checkbox', checked: handlers.clipboard.paused(), click: handlers.clipboard.togglePause },
          ] as Electron.MenuItemConstructorOptions[])
        : []),
      ...(handlers.connectors ? connectorItems(handlers.connectors) : []),
      { type: 'separator' },
      { label: 'Settings...', click: handlers.openSettings },
      { label: 'Open log file', click: handlers.openLog },
      { type: 'separator' },
      { label: 'Quit Updraft', click: handlers.quit },
    ]),
  );
}
