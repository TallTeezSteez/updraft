// The Claude key lives in the macOS Keychain, not in settings.json. The helper reads and writes it, over private pipes,
// so the key never appears in a command line or a file.
import { execFile, spawn } from 'node:child_process';

const NOT_FOUND = 44;

export class KeychainKey {
  constructor(private readonly helperPath: string) {}

  get(): Promise<string | null> {
    return new Promise((resolve, reject) => {
      execFile(this.helperPath, ['--keychain', 'get'], { encoding: 'utf8' }, (err, stdout, stderr) => {
        if (!err) resolve(stdout.trim() || null);
        else if (err.code === NOT_FOUND) resolve(null);
        else reject(new Error(stderr.trim() || err.message));
      });
    });
  }

  set(key: string | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.helperPath, ['--keychain', key ? 'set' : 'delete'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (c: string) => (stderr += c));
      proc.on('error', reject);
      proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `Keychain exit ${code}`))));
      proc.stdin.end(key ?? '');
    });
  }
}
