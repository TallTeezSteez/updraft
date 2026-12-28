// The app's wording is written for Windows. On a Mac, this swaps the words that don't apply. It's only ever used on
// Updraft's own messages, never on your dictations, notes or transcripts, so your words are always shown as you said them.

const MAC_PHRASES: [RegExp, string][] = [
  [/Stored encrypted with your Windows account\./g, 'Stored in the macOS Keychain.'],
  [/encrypted with your Windows account/g, "protected by your Mac's Keychain"],
  [/Windows secure storage/g, 'The macOS Keychain'],
  [/Computer audio capture is not supported on this system/g, 'Recording computer audio needs macOS 14.2 or newer'],
  [/Start with Windows/g, 'Open at Login'],
  [/Opens quietly in the tray when you sign in\./g, 'Starts quietly in the menu bar when you log in.'],
  [/Follow Windows/g, 'Follow macOS'],
  [/match Windows/g, 'match macOS'],
  [/Windows default/g, 'System default'],
  [/the Windows mic indicator/g, "macOS's orange mic dot"],
  [/in the tray menu/g, 'in the menu bar menu'],
  [/\(tray menu\)/g, '(menu bar menu)'],
  [/\bthe tray\b/g, 'the menu bar'],
  [/by program name, e\.g\. KeePass\.exe/g, 'by app name, e.g. KeePassXC'],
  [/e\.g\. KeePass\.exe/g, 'e.g. KeePassXC'],
  [/npm\.cmd/g, 'npm'],
  [/\(Ctrl\+(\d)\)/g, '(Cmd+$1)'],
  [/Ctrl\+1–9/g, 'Cmd+1–9'],
  [/Ctrl\+P\b/g, 'Cmd+P'],
  [/Ctrl\+Enter/g, 'Cmd+Enter'],
  [/\bPC\b/g, 'Mac'],
];

export function localizeText(text: string, mac: boolean): string {
  return mac ? MAC_PHRASES.reduce((out, [from, to]) => out.replace(from, to), text) : text;
}

const MAC_KEYS: Record<string, string> = {
  RAlt: 'Right Option', LAlt: 'Left Option', Alt: 'Option',
  RCtrl: 'Right Control', LCtrl: 'Left Control', Ctrl: 'Control',
  RWin: 'Right Command', LWin: 'Left Command', Win: 'Command',
  RShift: 'Right Shift', LShift: 'Left Shift',
  Escape: 'Esc', Backspace: 'Delete',
};

/** A saved hotkey as you'd read it on this keyboard. The saved value itself never changes. */
export function hotkeyName(spec: string, mac: boolean): string {
  return mac ? spec.split('+').map((part) => MAC_KEYS[part.trim()] ?? part.trim()).join('+') : spec;
}
