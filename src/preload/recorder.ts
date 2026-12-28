import { contextBridge, ipcRenderer } from 'electron';
import { RecorderChannel, type RecorderApi, type RecorderOptions } from '../shared/recorder-protocol';

const api: RecorderApi = {
  onConfigure: (callback) =>
    ipcRenderer.on(RecorderChannel.Configure, (_event, options: RecorderOptions) => callback(options)),
  onStart: (callback) => ipcRenderer.on(RecorderChannel.Start, (_event, id: string) => callback(id)),
  onStop: (callback) => ipcRenderer.on(RecorderChannel.Stop, (_event, id: string) => callback(id)),
  started: (info) => ipcRenderer.send(RecorderChannel.Started, info),
  chunk: (id, pcm, peak) => ipcRenderer.send(RecorderChannel.Chunk, id, pcm, peak),
  stopped: (id) => ipcRenderer.send(RecorderChannel.Stopped, id),
  error: (id, message) => ipcRenderer.send(RecorderChannel.Error, id, message),
};

contextBridge.exposeInMainWorld('recorderApi', api);
