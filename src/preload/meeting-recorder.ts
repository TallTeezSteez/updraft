import { contextBridge, ipcRenderer } from 'electron';
import { MeetingRecorderChannel, type MeetingRecorderApi, type MeetingRecorderOptions } from '../shared/meetings';

const api: MeetingRecorderApi = {
  onStart: (callback) => ipcRenderer.on(MeetingRecorderChannel.Start, (_event, options: MeetingRecorderOptions) => callback(options)),
  onStop: (callback) => ipcRenderer.on(MeetingRecorderChannel.Stop, () => callback()),
  started: (info) => ipcRenderer.send(MeetingRecorderChannel.Started, info),
  chunk: (track, pcm, peak) => ipcRenderer.send(MeetingRecorderChannel.Chunk, track, pcm, peak),
  stopped: () => ipcRenderer.send(MeetingRecorderChannel.Stopped),
  error: (message) => ipcRenderer.send(MeetingRecorderChannel.Error, message),
};

contextBridge.exposeInMainWorld('meetingRecorderApi', api);
