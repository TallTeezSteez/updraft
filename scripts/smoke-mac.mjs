// The page checks are written for Windows. On a Mac the same behavior goes by different names, so each check's
// expectations are translated here before it runs. The checks themselves stay shared.
const REPLACEMENTS = [
  ['ctrlKey: true', 'metaKey: true'],
  ['unencrypted on this PC', 'unencrypted on this Mac'],
  ['Ctrl\\+Alt\\+Shift\\+F14', 'Control\\+Option\\+Shift\\+F14'],
  ['Ctrl\\+Alt\\+Shift\\+F15', 'Control\\+Option\\+Shift\\+F15'],
  ['Ctrl\\+Alt\\+1Clean', 'Control\\+Option\\+1Clean'],
  ['Start a meeting (Ctrl+Alt+Shift+F14)', 'Start a meeting (Control+Option+Shift+F14)'],
  ["ui.key !== 'Ctrl+Alt+C'", "ui.key !== 'Control+Option+C'"],
  ['KeePass.exe', 'KeePassXC'],
  ['Signal\\.exe', 'Signal'],
  ['Signal.exe', 'Signal'],
  ['/Win key/', '/nearly every app/'],
];

export function forThisSystem(run) {
  if (process.platform !== 'darwin') return run;
  return REPLACEMENTS.reduce((text, [from, to]) => text.replaceAll(from, to), run);
}
