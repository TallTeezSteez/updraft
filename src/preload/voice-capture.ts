import { contextBridge, ipcRenderer } from 'electron';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { VoiceCaptureChannel as C, type VoiceCaptureRecorderApi, type VoiceCaptureStartOptions } from '../shared/voice-capture';

const MODEL_NAME = 'wespeaker_en_voxceleb_CAM++.onnx';
const WASM = path.join(__dirname, '..', 'renderer', 'vendor', 'ort', 'ort-wasm-simd-threaded.wasm');

async function bytes(file: string): Promise<ArrayBuffer> {
  const b = await readFile(file);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

const api: VoiceCaptureRecorderApi = {
  onStart: (callback) => ipcRenderer.on(C.Start, (_e, options: VoiceCaptureStartOptions) => callback(options)),
  onStop: (callback) => ipcRenderer.on(C.Stop, () => callback()),
  onPause: (callback) => ipcRenderer.on(C.Pause, (_e, paused: boolean) => callback(paused === true)),
  onEnroll: (callback) => ipcRenderer.on(C.Enroll, (_e, options: VoiceCaptureStartOptions & { seconds: number }) => callback(options)),
  // Only the speaker model can be read this way, never any other file.
  modelBytes: (file) => (path.basename(file) === MODEL_NAME ? bytes(file) : Promise.reject(new Error('not the speaker model'))),
  wasmBytes: () => bytes(WASM),
  started: (info) => ipcRenderer.send(C.Started, info),
  clip: (clip) => ipcRenderer.send(C.Clip, clip),
  take: (take) => ipcRenderer.send(C.Take, take),
  error: (message) => ipcRenderer.send(C.Error, message),
};

contextBridge.exposeInMainWorld('voiceCaptureApi', api);
