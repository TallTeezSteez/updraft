import { appendFileSync, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, truncateSync, type WriteStream } from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';
import { app } from 'electron';

const MAX_BYTES = 2 * 1024 * 1024;
const LEVELS = ['log', 'info', 'warn', 'error'] as const;

let stream: WriteStream | null = null;
let streamFile: string | null = null;
let originals: Partial<Record<(typeof LEVELS)[number], (...args: unknown[]) => void>> = {};

function line(level: string, text: string): string {
  return `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${text}\n`;
}

/**
 * Mirror console output to %APPDATA%\updraft\logs\main.log. Started from a shortcut or at
 * sign-in there's no terminal, so this is the only place errors show up. Keeps one old file.
 * `dir` lets tests use a temporary folder without Electron.
 */
export function startFileLog(dir = path.join(app.getPath('userData'), 'logs')): { file: string; dir: string } {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'main.log');
  // Rotation: the only other way log content is lost. Unchanged.
  if (existsSync(file) && statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);

  stream = createWriteStream(file, { flags: 'a' });
  streamFile = file;
  stream.on('error', () => {}); // never let logging take the app down
  for (const level of LEVELS) {
    const original = console[level];
    originals[level] = original;
    console[level] = (...args: unknown[]) => {
      original.apply(console, args);
      stream?.write(line(level, format(...args)));
    };
  }
  return { file, dir };
}

/** Restores console and closes the log (tests only). */
export function stopFileLog(): Promise<void> {
  for (const level of LEVELS) {
    const original = originals[level];
    if (original) console[level] = original;
  }
  originals = {};
  const closing = stream;
  stream = null;
  streamFile = null;
  return new Promise((resolve) => (closing ? closing.end(() => resolve()) : resolve()));
}

/**
 * Empties the log after the user confirmed "Clear log file": main.log is emptied in place (so the open
 * stream keeps working) and main.log.1 is deleted. Then one line records that it was cleared.
 */
export function clearLogs(dir: string): void {
  const file = path.join(dir, 'main.log');
  if (existsSync(file)) truncateSync(file, 0);
  const old = `${file}.1`;
  if (existsSync(old)) rmSync(old);
  const text = line('info', 'log cleared by user');
  if (stream && streamFile === file) stream.write(text);
  else appendFileSync(file, text);
}
