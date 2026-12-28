import { contextBridge, ipcRenderer } from 'electron';
import { LiveChannel, type LiveOverlayApi, type LiveText } from '../shared/live-protocol';

const api: LiveOverlayApi = {
  onText: (callback) => ipcRenderer.on(LiveChannel.Text, (_event, state: LiveText) => callback(state)),
  size: (width, height) => ipcRenderer.send(LiveChannel.Size, width, height),
};

contextBridge.exposeInMainWorld('liveApi', api);
