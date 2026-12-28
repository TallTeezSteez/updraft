// Is there an NVIDIA card this PC can use for speed? The driver minimums come from NVIDIA's CUDA Toolkit release notes:
// the speech engine is built on CUDA 12.4 (driver 551.61) and Nemotron's runtime on CUDA 13 (driver 580).
import { execFile } from 'node:child_process';

export const ENGINE_MIN_DRIVER = 551.61;
export const RUNTIME_MIN_DRIVER = 580;

export type NvidiaStatus =
  | { state: 'none' }
  | { state: 'no-driver'; card: string }
  | { state: 'too-old'; card: string; driver: string }
  | { state: 'engine-only'; card: string; driver: string; memoryMb: number }
  | { state: 'ready'; card: string; driver: string; memoryMb: number };

/** Reads `nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(output: string): { card: string; driver: string; memoryMb: number } | null {
  const [card, driver, memory] = (output.split(/\r?\n/).find((l) => l.trim()) ?? '').split(',').map((p) => p.trim());
  if (!card || !driver || !Number.isFinite(Number(driver))) return null;
  return { card, driver, memoryMb: Number(memory) || 0 };
}

export function judgeNvidia(smi: { card: string; driver: string; memoryMb: number } | null, otherCard: string | null): NvidiaStatus {
  if (!smi) return otherCard ? { state: 'no-driver', card: otherCard } : { state: 'none' };
  const driver = Number(smi.driver);
  if (driver < ENGINE_MIN_DRIVER) return { state: 'too-old', card: smi.card, driver: smi.driver };
  return { state: driver < RUNTIME_MIN_DRIVER ? 'engine-only' : 'ready', ...smi };
}

/** What to tell you about the card, in plain words. */
export function nvidiaMessage(s: NvidiaStatus): string | null {
  switch (s.state) {
    case 'none':
      return null;
    case 'no-driver':
      return `${s.card} needs NVIDIA's driver before the speed files can work, and it wasn't found. Updraft will use the processor until it's installed. You can get it from nvidia.com/drivers.`;
    case 'too-old':
      return `${s.card} has driver ${s.driver}, which is too old for the speed files (they need ${ENGINE_MIN_DRIVER} or newer). Updraft will use the processor until it's updated. You can update it from nvidia.com/drivers.`;
    case 'engine-only':
      return `${s.card} has driver ${s.driver}. Dictation can use the card, but Live Preview needs driver ${RUNTIME_MIN_DRIVER} or newer, so it will use the processor until the driver is updated.`;
    case 'ready':
      return `${s.card} is ready for the speed files (driver ${s.driver}).`;
  }
}

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(err ? null : stdout));
  });
}

export async function readNvidia(): Promise<NvidiaStatus> {
  const smi = await run('nvidia-smi', ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader,nounits']);
  const parsed = smi ? parseNvidiaSmi(smi) : null;
  if (parsed) return judgeNvidia(parsed, null);
  // No nvidia-smi: is there a card without its driver? Windows can still name the hardware.
  const list = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name']);
  const card = list?.split(/\r?\n/).map((l) => l.trim()).find((l) => /nvidia/i.test(l)) ?? null;
  return judgeNvidia(null, card);
}
