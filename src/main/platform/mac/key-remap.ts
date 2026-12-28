// The optional "use the microphone key to dictate" setting on Macs. Apps can't read the microphone key on F5, so
// this asks macOS (hidutil) to report it as a regular F5. The change lasts until restart, so a login item applies
// it again. Off by default. Turning it off puts everything back, and the key returns to Apple Dictation.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../fs-atomic';

/** The microphone key (HID consumer page 0x0C, usage 0xCF). */
export const MIC_KEY = 0xc000000cf;
/** A regular F5 (HID keyboard page 0x07, usage 0x3E). */
export const F5_KEY = 0x70000003e;
export const REMAP_HOTKEY = 'F5';
/** The Windows-numbered key the helper reports for F5. */
export const F5_VK = 0x74;
export const AGENT_LABEL = 'com.tallteezsteez.updraft.dictation-key';
const HIDUTIL = '/usr/bin/hidutil';
const LAUNCHCTL = '/bin/launchctl';

export interface KeyMapping {
  src: number;
  dst: number;
}

/** Reads `hidutil property --get UserKeyMapping`, which lists the same mappings once per keyboard device. */
export function parseMappings(output: string): KeyMapping[] {
  const found = new Map<number, KeyMapping>();
  for (const block of output.match(/\{[^{}]*\}/g) ?? []) {
    const src = /HIDKeyboardModifierMappingSrc\s*=\s*(0x[0-9a-f]+|\d+)/i.exec(block)?.[1];
    const dst = /HIDKeyboardModifierMappingDst\s*=\s*(0x[0-9a-f]+|\d+)/i.exec(block)?.[1];
    if (src && dst) found.set(Number(src), { src: Number(src), dst: Number(dst) });
  }
  return [...found.values()];
}

export function isRemapped(mappings: KeyMapping[]): boolean {
  return mappings.some((m) => m.src === MIC_KEY && m.dst === F5_KEY);
}

/** Your other remaps stay: hidutil replaces the whole list, so ours is added to or taken out of what's there. */
export function withRemap(mappings: KeyMapping[]): KeyMapping[] {
  return [...withoutRemap(mappings), { src: MIC_KEY, dst: F5_KEY }];
}

export function withoutRemap(mappings: KeyMapping[]): KeyMapping[] {
  return mappings.filter((m) => m.src !== MIC_KEY);
}

export function mappingJson(mappings: KeyMapping[]): string {
  return JSON.stringify({
    UserKeyMapping: mappings.map((m) => ({ HIDKeyboardModifierMappingSrc: m.src, HIDKeyboardModifierMappingDst: m.dst })),
  });
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Runs hidutil once at each login. It needs nothing from Updraft, so the key works before Updraft has started. */
export function agentPlist(mappings: KeyMapping[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${HIDUTIL}</string>
    <string>property</string>
    <string>--set</string>
    <string>${escapeXml(mappingJson(mappings))}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

export function hotkeyToRestore(saved: string | null, defaultHotkey: string): string {
  return saved && saved !== REMAP_HOTKEY ? saved : defaultHotkey;
}

/** Shown before anything changes, and the same steps work by hand if Updraft is ever gone. */
export function undoCommands(mappings: KeyMapping[], home: string): string {
  const rest = withoutRemap(mappings);
  return [
    `hidutil property --set '${mappingJson(rest)}'`,
    `launchctl bootout gui/$(id -u)/${AGENT_LABEL}`,
    `rm "${home}/Library/LaunchAgents/${AGENT_LABEL}.plist"`,
  ].join('\n');
}

export interface RemapDeps {
  /** Runs a system program with these arguments, never through a shell. Resolves with what it printed. */
  run(program: string, args: string[]): Promise<string>;
  home: string;
  /** Where to remember the hotkey you had, so turning this off gives it back. */
  stateFile: string;
  uid: number;
}

export class DictationKeyRemap {
  constructor(private readonly deps: RemapDeps) {}

  get agentFile(): string {
    return path.join(this.deps.home, 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`);
  }

  /** On means the login item exists: that survives restarts, and it's what turning this on creates. */
  isOn(): boolean {
    return existsSync(this.agentFile);
  }

  private async current(): Promise<KeyMapping[]> {
    return parseMappings(await this.deps.run(HIDUTIL, ['property', '--get', 'UserKeyMapping']));
  }

  private async apply(mappings: KeyMapping[]): Promise<void> {
    await this.deps.run(HIDUTIL, ['property', '--set', mappingJson(mappings)]);
  }

  undoText(mappings: KeyMapping[] = []): string {
    return undoCommands(mappings, this.deps.home);
  }

  async currentUndoText(): Promise<string> {
    return this.undoText(await this.current());
  }

  /** Turns it on, remembering `currentHotkey`. If any step fails, what was already done is put back. */
  async enable(currentHotkey: string): Promise<void> {
    const before = await this.current();
    const after = withRemap(before);
    await this.apply(after);
    try {
      if (!isRemapped(await this.current())) throw new Error('macOS did not accept the key change');
      mkdirSync(path.dirname(this.agentFile), { recursive: true });
      writeFileAtomic(this.agentFile, agentPlist(after));
      mkdirSync(path.dirname(this.deps.stateFile), { recursive: true });
      writeFileAtomic(this.deps.stateFile, JSON.stringify({ previousHotkey: currentHotkey }));
    } catch (err) {
      rmSync(this.agentFile, { force: true });
      await this.apply(before).catch(() => {});
      throw err;
    }
  }

  /**
   * Fully undoes it and resolves with the hotkey to go back to (null if none was remembered). Checks the key
   * really is back before removing anything, so a failure leaves it clearly still on rather than half undone.
   */
  async disable(): Promise<string | null> {
    await this.apply(withoutRemap(await this.current()));
    if (isRemapped(await this.current())) throw new Error('macOS did not undo the key change');
    // Only loaded if you've logged in since turning it on, so "not loaded" here is normal.
    await this.deps.run(LAUNCHCTL, ['bootout', `gui/${this.deps.uid}/${AGENT_LABEL}`]).catch(() => {});
    rmSync(this.agentFile, { force: true });
    const saved = this.readSavedHotkey();
    rmSync(this.deps.stateFile, { force: true });
    return saved;
  }

  /** Called at each start while it's on, in case something else cleared the remap. */
  async ensureApplied(): Promise<void> {
    if (!this.isOn()) return;
    const mappings = await this.current();
    if (!isRemapped(mappings)) await this.apply(withRemap(mappings));
  }

  private readSavedHotkey(): string | null {
    try {
      const saved = (JSON.parse(readFileSync(this.deps.stateFile, 'utf8')) as { previousHotkey?: unknown }).previousHotkey;
      return typeof saved === 'string' ? saved : null;
    } catch {
      return null;
    }
  }
}
