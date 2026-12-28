import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { matchHotkey, parseHotkey, type Hotkey } from './keys';

/**
 * Transform hotkeys fire when the combo is let go (all keys up), not when it's pressed, so the Ctrl+C that follows
 * isn't mixed with keys you're still holding. Pressing another key while holding cancels, as with dictation.
 */
export class ReleaseHotkeys<T> {
  private combos: { hotkey: Hotkey; value: T }[] = [];
  private armed: { hotkey: Hotkey; value: T } | null = null;

  set(list: { spec: string; value: T }[]): void {
    this.combos = [];
    for (const { spec, value } of list) {
      try {
        this.combos.push({ hotkey: parseHotkey(spec), value });
      } catch {
        // an invalid combo is skipped (settings repair these on load)
      }
    }
    this.armed = null;
  }

  /** Call after every key transition. Returns the value whose combo was just pressed and let go, if any. */
  onKeysChanged(held: ReadonlySet<number>): T | null {
    for (const c of this.combos) {
      const { satisfied, extra } = matchHotkey(c.hotkey, held);
      if (satisfied && !extra) {
        this.armed = c;
        return null;
      }
    }
    if (this.armed) {
      const still = matchHotkey(this.armed.hotkey, held);
      if (still.extra) this.armed = null; // another key joined in: a different shortcut
      else if (held.size === 0) {
        const fired = this.armed.value;
        this.armed = null;
        return fired;
      }
    }
    return null;
  }
}

// A tiny long-lived PowerShell helper that presses Ctrl+C in the app in front (SendInput). Started on first use,
// only while Transforms is on. Updraft's own helper can't do this without a rebuild.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class UpdraftKeys {
  [StructLayout(LayoutKind.Sequential)] public struct KI { public ushort vk; public ushort scan; public uint flags; public uint time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct IN { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KI ki; [FieldOffset(8)] public long pad1; [FieldOffset(16)] public long pad2; [FieldOffset(24)] public long pad3; [FieldOffset(32)] public long pad4; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, IN[] i, int size);
  static IN K(ushort vk, bool up) { var x = new IN(); x.type = 1; x.ki.vk = vk; x.ki.flags = up ? 2u : 0u; return x; }
  public static uint CtrlC() { var a = new[] { K(0x11, false), K(0x43, false), K(0x43, true), K(0x11, true) }; return SendInput(4, a, Marshal.SizeOf(typeof(IN))); }
}
"@
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq 'copy') { [Console]::Out.WriteLine('sent ' + [UpdraftKeys]::CtrlC()) }
}
`;

/** Presses Ctrl+C in the app in front. */
export class CopyKeys {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private waiting: ((line: string) => void)[] = [];

  async copy(): Promise<void> {
    await this.start();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the key helper did not answer')), 3000);
      this.waiting.push((line) => {
        clearTimeout(timer);
        if (line === 'sent 4') resolve();
        else reject(new Error(`Windows refused the key presses (${line})`));
      });
      this.proc!.stdin.write('copy\n');
    });
  }

  stop(): void {
    this.proc?.kill();
    this.proc = null;
    this.ready = null;
  }

  private start(): Promise<void> {
    if (this.ready && this.proc && this.proc.exitCode === null) return this.ready;
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    this.proc = proc;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the key helper did not start')), 15_000);
      let buffer = '';
      proc.stdout.on('data', (d: Buffer) => {
        buffer += d.toString('utf8');
        let i: number;
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i).trim();
          buffer = buffer.slice(i + 1);
          if (line === 'ready') {
            clearTimeout(timer);
            resolve();
          } else if (line) this.waiting.shift()?.(line);
        }
      });
      proc.on('exit', () => {
        clearTimeout(timer);
        reject(new Error('the key helper stopped'));
        for (const w of this.waiting.splice(0)) w('stopped');
        if (this.proc === proc) {
          this.proc = null;
          this.ready = null;
        }
      });
    });
    this.ready.catch(() => {});
    return this.ready;
  }
}

/** Terminals, where Ctrl+C stops the running program instead of copying: transforms never run there. */
const TERMINALS = ['terminal', 'iterm2', 'iterm', 'ghostty', 'warp', 'windowsterminal', 'wt', 'cmd', 'powershell', 'pwsh', 'conhost', 'openconsole', 'mintty', 'alacritty', 'wezterm-gui', 'putty', 'kitty', 'tabby', 'hyper', 'conemu64', 'conemu'];

export function isTerminal(exe: string | null | undefined): boolean {
  return Boolean(exe) && TERMINALS.includes(exe!.toLowerCase().replace(/\.exe$/, ''));
}

/** What runOnSelection needs, so it's tested without Electron, Windows or Claude. */
export interface SelectionDeps {
  /** The paste shortcut named in messages; Ctrl+V unless given. */
  pasteKey?: string;
  /** Copies the selection (presses Ctrl+C). */
  pressCopy(): Promise<void>;
  clipboard: {
    /** Saves everything on the clipboard; the function puts it back. */
    snapshot(): Promise<() => Promise<void>>;
    clear(): void;
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
  };
  foreground(): Promise<{ exe: string; pid: number } | null>;
  paste(text: string): Promise<{ ok: boolean; blocked?: 'elevated' | 'permission' }>;
  transform(text: string, app: string | undefined): Promise<string>;
  notify(state: { kind: 'polishing' } | { kind: 'done'; text: string } | { kind: 'info'; text: string } | { kind: 'error'; text: string }): void;
  wait(ms: number): Promise<void>;
}

export type SelectionOutcome = 'replaced' | 'no-selection' | 'copied' | 'admin' | 'failed';

/**
 * Runs a transform on the text selected in the app in front: copy it (your clipboard is saved first), rewrite it
 * with Claude, paste the result over the selection, then put your clipboard back. If you switch apps while Claude
 * works, the result is left on the clipboard instead of being pasted somewhere else.
 */
export async function runOnSelection(deps: SelectionDeps, name: string): Promise<SelectionOutcome> {
  const before = await deps.foreground();
  if (isTerminal(before?.exe)) {
    deps.notify({ kind: 'info', text: "Transforms don't run in terminals" });
    return 'failed';
  }
  const restore = await deps.clipboard.snapshot();
  let keepClipboard = false;
  try {
    deps.clipboard.clear();
    await deps.pressCopy();
    let text = '';
    for (let i = 0; i < 12 && !text; i++) {
      await deps.wait(50);
      text = await deps.clipboard.readText();
    }
    if (!text.trim()) {
      deps.notify({ kind: 'info', text: `${name}: select some text first` });
      return 'no-selection';
    }
    deps.notify({ kind: 'polishing' });
    const result = await deps.transform(text, before?.exe);
    const now = await deps.foreground();
    if (!before || !now || before.pid !== now.pid) {
      await deps.clipboard.writeText(result);
      keepClipboard = true;
      deps.notify({ kind: 'info', text: `You switched apps: press ${deps.pasteKey ?? 'Ctrl+V'} to paste` });
      return 'copied';
    }
    const pasted = await deps.paste(result);
    if (pasted.ok) {
      deps.notify({ kind: 'done', text: name });
      return 'replaced';
    }
    if (pasted.blocked === 'permission') {
      // The helper left the result on the clipboard; keep it there.
      keepClipboard = true;
      deps.notify({ kind: 'info', text: `Turn on Accessibility, then press ${deps.pasteKey ?? 'Ctrl+V'}` });
      return 'admin';
    }
    if (pasted.blocked === 'elevated') {
      // The helper left the result on the clipboard; keep it there.
      keepClipboard = true;
      deps.notify({ kind: 'info', text: 'Admin app: press Ctrl+V to paste' });
      return 'admin';
    }
    await deps.clipboard.writeText(result);
    keepClipboard = true;
    deps.notify({ kind: 'error', text: "Couldn't paste: the result is on the clipboard" });
    return 'failed';
  } catch (err) {
    deps.notify({ kind: 'error', text: `${name} failed` });
    console.warn(`[transforms] ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  } finally {
    if (!keepClipboard) await restore().catch((err) => console.warn(`[transforms] couldn't put the clipboard back: ${err instanceof Error ? err.message : String(err)}`));
  }
}
