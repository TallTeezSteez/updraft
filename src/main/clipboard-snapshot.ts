import { clipboard, ClipboardItem } from 'electron';

/**
 * Saves everything on the clipboard (every format, including Windows' own) and returns a function that puts it
 * back. Electron 45 can't write back the items it read, so each is rebuilt from its parts. If a raw Windows format
 * can't be written back, the ordinary ones (text, HTML, images...) still are.
 */
export async function snapshotClipboard(): Promise<() => Promise<void>> {
  const saved: Record<string, string | Blob>[] = [];
  for (const item of await clipboard.read()) {
    const parts: Record<string, string | Blob> = {};
    for (const type of item.types) {
      try {
        parts[type] = (await item.getType(type)) as string | Blob;
      } catch {
        // a format that disappeared while reading; skip it
      }
    }
    if (Object.keys(parts).length) saved.push(parts);
  }
  return async () => {
    try {
      await clipboard.write(saved.map((p) => new ClipboardItem(p)));
    } catch {
      const plain = saved
        .map((p) => Object.fromEntries(Object.entries(p).filter(([t]) => !t.startsWith('electron application/osclipboard'))))
        .filter((p) => Object.keys(p).length);
      if (plain.length) await clipboard.write(plain.map((p) => new ClipboardItem(p)));
      else clipboard.clear();
    }
  };
}
