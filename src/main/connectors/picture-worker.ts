// Clipboard pictures for AI apps: the worker thread that decodes and shrinks one picture, off Updraft's main thread
// (see picture-shrink.ts). Started by shrinkOffMain, answers once, then main ends it.
import { parentPort, workerData } from 'node:worker_threads';
import { PICTURE_WORKER_KIND, shrinkDataUrl } from './picture-shrink';

const data = workerData as { kind?: string; dataUrl?: unknown; side?: unknown; bytes?: unknown } | null;
if (parentPort && data?.kind === PICTURE_WORKER_KIND) {
  try {
    const ok = typeof data.dataUrl === 'string' && typeof data.side === 'number' && typeof data.bytes === 'number';
    parentPort.postMessage({ ok, picture: ok ? shrinkDataUrl(data.dataUrl as string, data.side as number, data.bytes as number) : null });
  } catch {
    parentPort.postMessage({ ok: false });
  }
}
