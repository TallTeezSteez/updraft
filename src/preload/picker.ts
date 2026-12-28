import { contextBridge, ipcRenderer } from 'electron';
import { exposePlatform } from './platform';
import { ClipboardChannel, type ClipRow, type PickerApi } from '../shared/clipboard';

exposePlatform();

const api: PickerApi = {
  onShow: (callback) =>
    ipcRenderer.on(ClipboardChannel.PickerShow, (_e, rows: ClipRow[], theme: string) => callback(rows, theme)),
  pick: (id, how) => ipcRenderer.send(ClipboardChannel.PickerPick, id, how),
  pin: (id, pinned) => ipcRenderer.invoke(ClipboardChannel.Pin, id, pinned, true),
  close: () => ipcRenderer.send(ClipboardChannel.PickerClose),
};

contextBridge.exposeInMainWorld('pickerApi', api);
