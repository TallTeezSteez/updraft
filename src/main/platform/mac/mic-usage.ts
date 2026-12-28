import { execFile } from 'node:child_process';
import type { MicUser } from '../index';

/** Reads the apps using the mic from the helper, which sees only that list and never any sound. */
export function readMacMicUsers(helperPath: string): Promise<MicUser[]> {
  return new Promise((resolve, reject) => {
    execFile(helperPath, ['--mic-users'], { timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
      if (err) return reject(err);
      try {
        resolve(JSON.parse(stdout) as MicUser[]);
      } catch (parseError) {
        reject(parseError as Error);
      }
    });
  });
}
