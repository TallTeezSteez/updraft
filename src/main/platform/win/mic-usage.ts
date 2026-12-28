import { execFile } from 'node:child_process';
import type { MicUser } from '../index';

// Windows keeps a per-app record of microphone use (it drives the mic icon in the taskbar):
//   HKCU\...\CapabilityAccessManager\ConsentStore\microphone\<package family name>           Store apps (new Teams)
//   HKCU\...\CapabilityAccessManager\ConsentStore\microphone\NonPackaged\C:#Path#To#App.exe  desktop apps (Zoom)
// Each key has LastUsedTimeStart and LastUsedTimeStop (FILETIME). Stop is 0 while the app is using the mic.
// Reading it needs no permissions and sees only which apps use the mic, never the audio.

const MIC_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';
const FILETIME_UNIX_EPOCH = 116444736000000000n;

export function filetimeToMs(ft: bigint): number {
  return Number((ft - FILETIME_UNIX_EPOCH) / 10000n);
}

/** Parses `reg query <MIC_KEY> /s` output. */
export function parseRegQuery(output: string): MicUser[] {
  const users: MicUser[] = [];
  let current: { key: string; start: bigint; stop: bigint | null } | null = null;
  const finish = () => {
    if (current && current.start > 0n && current.stop !== null) {
      users.push({ app: current.key, inUse: current.stop === 0n, since: filetimeToMs(current.start) });
    }
  };
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('HKEY_')) {
      finish();
      current = { key: line.slice(line.lastIndexOf('\\') + 1), start: 0n, stop: null };
      continue;
    }
    const m = /^\s+(LastUsedTimeStart|LastUsedTimeStop)\s+REG_QWORD\s+(0x[0-9a-f]+)/i.exec(line);
    if (!m || !current) continue;
    if (m[1] === 'LastUsedTimeStart') current.start = BigInt(m[2]);
    else current.stop = BigInt(m[2]);
  }
  finish();
  return users;
}

export function readMicUsers(): Promise<MicUser[]> {
  return new Promise((resolve, reject) => {
    execFile('reg.exe', ['query', MIC_KEY, '/s'], { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(parseRegQuery(stdout));
    });
  });
}
