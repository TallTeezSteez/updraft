// Windows' side of Clipboard history. Copies are reported by the helper (it listens with
// AddClipboardFormatListener, so nothing is polled and idle costs nothing). Text and images are read with Electron's
// clipboard only when an item is kept; file lists come from the helper (CF_HDROP). Mac and Linux would get their own
// module implementing ClipboardPlatform.
import { clipboard, ClipboardItem, nativeImage } from 'electron';
import type { ClipboardMessage } from '../../shared/helper-protocol';
import type { Helper } from '../helper';
import type { AppTarget, ClipboardPlatform, ClipChange, ClipImage } from './platform';

const THUMB_WIDTH = 160;

/** Width and height from a PNG's header (no decoding), or null if it isn't a PNG. */
export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export class WindowsClipboard implements ClipboardPlatform {
  readonly name: string = 'Windows clipboard';

  constructor(private readonly helper: Helper) {}

  protected get helperProcess(): Helper {
    return this.helper;
  }

  watch(onChange: (change: ClipChange) => void): void {
    this.helper.on('clipboard', (m: ClipboardMessage) =>
      onChange({ own: m.own, private: m.private, text: m.text, image: m.image, files: m.files ?? [], source: m.source?.exe ?? null }),
    );
  }

  readText(): Promise<string> {
    return clipboard.readText();
  }

  async readImage(limits: { maxPixels: number; maxBytes: number }): Promise<ClipImage | 'too-big' | null> {
    const items = await clipboard.read();
    const item = items.find((i) => i.types.includes('image/png'));
    if (!item) return null;
    const blob = (await item.getType('image/png')) as Blob;
    if (blob.size > limits.maxBytes) return 'too-big';
    const png = Buffer.from(await blob.arrayBuffer());
    const size = pngSize(png);
    if (!size) return null;
    if (size.width * size.height > limits.maxPixels) return 'too-big';
    const img = nativeImage.createFromBuffer(png);
    const thumb = (size.width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH, quality: 'good' }) : img).toDataURL();
    return { png, width: size.width, height: size.height, thumb };
  }

  writeText(text: string): Promise<void> {
    return clipboard.writeText(text);
  }

  writeImage(png: Buffer): Promise<void> {
    return clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
  }

  writeFiles(paths: string[]): Promise<boolean> {
    return this.helper.setFiles(paths);
  }

  async foreground(): Promise<AppTarget | null> {
    const t = await this.helper.foreground();
    return t ? { exe: t.exe, pid: t.pid, hwnd: t.hwnd } : null;
  }

  async paste(target: AppTarget | null): Promise<boolean> {
    if (target?.hwnd) {
      await this.helper.focus(target.hwnd);
      // Let the app take focus before the keys arrive.
      await new Promise((r) => setTimeout(r, 60));
    }
    const r = await this.helper.sendPaste();
    return r.ok;
  }
}
