// Copying the Claude Code setup puts a secret key on the clipboard, so the copy is marked as private and as
// Updraft's own: Updraft's clipboard history (and so its phone page) skips it, and so do other clipboard managers.
// - Windows: ExcludeClipboardContentFromMonitorProcessing, plus CanIncludeInClipboardHistory = 0 and
//   CanUploadToCloudClipboard = 0 (kept out of Win+V history and cloud clipboard sync).
// - Mac: org.nspasteboard.ConcealedType (the convention clipboard managers follow for passwords).
// The text and these markers go in one clipboard write, so there is never a moment with the key unmarked.

/** Electron's name for a raw, system-specific clipboard format. */
export const rawFormat = (format: string) => `electron application/osclipboard;format="${format}"`;

/** The markers for this system: clipboard format name -> its bytes. */
export function privateMarkers(platform: NodeJS.Platform): Record<string, Uint8Array> {
  const no = new Uint8Array(4); // a DWORD 0
  if (platform === 'win32') {
    return {
      ExcludeClipboardContentFromMonitorProcessing: new Uint8Array(4),
      CanIncludeInClipboardHistory: no,
      CanUploadToCloudClipboard: new Uint8Array(4),
    };
  }
  if (platform === 'darwin') return { 'org.nspasteboard.ConcealedType': new Uint8Array(0) };
  return {};
}

export interface CopyDeps {
  platform: NodeJS.Platform;
  /** Electron's clipboard.write with one ClipboardItem made from these entries. */
  write(entries: Record<string, string | Blob>): Promise<void>;
  /** Tells Updraft's clipboard history this exact text is its own (ClipboardService.ignoreText). */
  markOwn(text: string): void;
}

export const PRIVATE_COPY_FAILED = "Couldn't copy privately. Try again.";

/**
 * Copies `text` marked as private and as Updraft's own. Returns false if that failed; then nothing is copied at all
 * (the key is never put on the clipboard unmarked).
 */
export async function copyPrivately(text: string, deps: CopyDeps): Promise<boolean> {
  deps.markOwn(text);
  const entries: Record<string, string | Blob> = { 'text/plain': text };
  for (const [format, bytes] of Object.entries(privateMarkers(deps.platform))) entries[rawFormat(format)] = new Blob([bytes as Uint8Array<ArrayBuffer>]);
  try {
    await deps.write(entries);
    return true;
  } catch (err) {
    console.warn(`[connectors] private copy failed; nothing copied: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
