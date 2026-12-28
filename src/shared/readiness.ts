// Home's ready tiles and the "Finish setup" card, computed in the page from the mic list and AppStatus.
// Pure, so both the page and the tests use it. Explicit .js: the page loads this as a browser ES module.
import type { AppStatus, SettingsSection } from './app.js';

export interface MicDevice {
  deviceId: string;
  label: string;
}

export interface ReadinessInput {
  /** Real microphones from enumerateDevices() (without the "default"/"communications" aliases). */
  devices: MicDevice[];
  savedMicId: string | null;
  status: AppStatus;
  hotkeyLabel: string;
  cleanupOn: boolean;
  notesOn: boolean;
}

type TileStatus = 'ready' | 'attention' | 'starting' | 'optional';

export interface ReadyTile {
  id: 'mic' | 'model' | 'hotkey' | 'claude';
  name: string;
  status: TileStatus;
  value: string;
  fix: SettingsSection;
  /** The item's text in the Finish setup card. */
  setup: string;
}

export interface Readiness {
  tiles: ReadyTile[];
  /** True only when the Microphone, Speech model or Hotkey tile needs attention. The Claude key never does. */
  setupNeeded: boolean;
}

function micTile(input: ReadinessInput): ReadyTile {
  const base = { id: 'mic' as const, name: 'Microphone', fix: 'speaking' as const, setup: 'Pick your mic' };
  // Precedence: a recorder error, then no mic at all, then the saved mic missing.
  if (input.status.micError) return { ...base, status: 'attention', value: "Can't open the microphone" };
  if (input.devices.length === 0) return { ...base, status: 'attention', value: 'None found' };
  if (input.savedMicId) {
    const saved = input.devices.find((d) => d.deviceId === input.savedMicId);
    if (!saved) return { ...base, status: 'attention', value: 'Saved mic unplugged' };
    return { ...base, status: 'ready', value: saved.label || 'Microphone' };
  }
  return { ...base, status: 'ready', value: 'Windows default' };
}

function modelTile(status: AppStatus): ReadyTile {
  const base = { id: 'model' as const, name: 'Speech model', fix: 'speaking' as const, setup: 'Check the speech model' };
  if (status.engine === 'failed') return { ...base, status: 'attention', value: "Engine didn't start" };
  if (status.engine === 'starting') return { ...base, status: 'starting', value: 'Starting…' };
  return { ...base, status: 'ready', value: status.modelName ?? 'Ready' };
}

function hotkeyTile(input: ReadinessInput): ReadyTile {
  const base = { id: 'hotkey' as const, name: 'Hotkey', fix: 'speaking' as const, setup: 'Check your hotkey' };
  if (!input.status.helperRunning) return { ...base, status: 'attention', value: 'Keyboard helper not running' };
  return { ...base, status: 'ready', value: input.hotkeyLabel };
}

function claudeTile(input: ReadinessInput): ReadyTile {
  const base = { id: 'claude' as const, name: 'Claude key', fix: 'writing' as const, setup: 'Add your Claude key' };
  if (input.status.keySource === 'saved') return { ...base, status: 'ready', value: 'Saved' };
  if (input.status.keySource === 'env') return { ...base, status: 'ready', value: 'From ANTHROPIC_API_KEY' };
  // Optional: never "Needs attention", so it never keeps the Finish setup card open.
  return { ...base, status: 'optional', value: input.cleanupOn || input.notesOn ? 'Not set' : 'Not used' };
}

export function computeReadiness(input: ReadinessInput): Readiness {
  const tiles = [micTile(input), modelTile(input.status), hotkeyTile(input), claudeTile(input)];
  return { tiles, setupNeeded: tiles.some((t) => t.id !== 'claude' && t.status === 'attention') };
}

/** Real microphones only: drops the "default" and "communications" aliases, as the Settings list does. */
export function realMics(devices: { kind: string; deviceId: string; label: string }[]): MicDevice[] {
  return devices
    .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
    .map((d) => ({ deviceId: d.deviceId, label: d.label }));
}
