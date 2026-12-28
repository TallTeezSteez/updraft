import { contextBridge, ipcRenderer } from 'electron';
import { OverlayChannel, type OverlayApi, type OverlayState } from '../shared/overlay-protocol';
import './overlay-perf';
import './overlay-experiment';

const api: OverlayApi = {
  onState: (callback) => ipcRenderer.on(OverlayChannel.State, (_event, state: OverlayState) => callback(state)),
  onLevel: (callback) => ipcRenderer.on(OverlayChannel.Level, (_event, peak: number) => callback(peak)),
  onMode: (callback) => ipcRenderer.on(OverlayChannel.Mode, (_event, slim: boolean) => callback(slim === true)),
  onHover: (callback) => ipcRenderer.on(OverlayChannel.Hover, (_event, open: boolean) => callback(open === true)),
  click: (action) => ipcRenderer.send(OverlayChannel.Click, action),
  size: (width, height) => ipcRenderer.send(OverlayChannel.Size, width, height),
};

contextBridge.exposeInMainWorld('overlayApi', api);
