import { contextBridge, ipcRenderer } from 'electron';
import { exposePlatform } from './platform';
import { MeetingBarChannel, type MeetingBarApi, type MeetingBarState } from '../shared/meetings';

exposePlatform();

const api: MeetingBarApi = {
  onState: (callback) => ipcRenderer.on(MeetingBarChannel.State, (_event, state: MeetingBarState) => callback(state)),
  answer: (answer) => ipcRenderer.send(MeetingBarChannel.Answer, answer),
  stop: () => ipcRenderer.send(MeetingBarChannel.Stop),
  mistake: (answer) => ipcRenderer.send(MeetingBarChannel.Mistake, answer),
  notes: () => ipcRenderer.send(MeetingBarChannel.Notes),
  open: () => ipcRenderer.send(MeetingBarChannel.Open),
};

contextBridge.exposeInMainWorld('meetingBarApi', api);
