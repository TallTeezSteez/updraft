// A test clipboard: in memory only. Tests and the throwaway test copy (UPDRAFT_TEST_CLIPBOARD=1) use it, so they never
// read or write your real clipboard, and "pasting" records what would have been pasted instead of pressing keys.
import type { AppTarget, ClipboardPlatform, ClipChange, ClipImage } from './platform';

export interface FakeContent {
  text?: string;
  image?: { png: Buffer; width: number; height: number };
  files?: string[];
}

export class FakeClipboard implements ClipboardPlatform {
  readonly name = 'test clipboard';
  content: FakeContent = {};
  front: AppTarget | null = { exe: 'notepad.exe', pid: 1234, hwnd: 42 };
  /** What each paste would have put into the app in front. */
  pastes: { target: AppTarget | null; content: FakeContent }[] = [];
  private listener: ((c: ClipChange) => void) | null = null;

  watch(onChange: (change: ClipChange) => void): void {
    this.listener = onChange;
  }

  /** Something was copied in another app. */
  copy(content: FakeContent, opts: { source?: string | null; private?: boolean; own?: boolean } = {}): void {
    this.content = content;
    this.listener?.({
      own: Boolean(opts.own),
      private: Boolean(opts.private),
      text: content.text !== undefined,
      image: Boolean(content.image),
      files: content.files ?? [],
      source: opts.source === undefined ? 'notepad.exe' : opts.source,
    });
  }

  async readText(): Promise<string> {
    return this.content.text ?? '';
  }

  async readImage(limits: { maxPixels: number; maxBytes: number }): Promise<ClipImage | 'too-big' | null> {
    const img = this.content.image;
    if (!img) return null;
    if (img.width * img.height > limits.maxPixels || img.png.length > limits.maxBytes) return 'too-big';
    return { ...img, thumb: `data:image/png;base64,${img.png.subarray(0, 16).toString('base64')}` };
  }

  async writeText(text: string): Promise<void> {
    this.content = { text };
    this.listener?.({ own: false, private: false, text: true, image: false, files: [], source: 'Updraft.exe' });
  }

  async writeImage(png: Buffer): Promise<void> {
    const old = this.content.image;
    this.content = { image: { png, width: old?.width ?? 1, height: old?.height ?? 1 } };
    this.listener?.({ own: false, private: false, text: false, image: true, files: [], source: 'Updraft.exe' });
  }

  async writeFiles(paths: string[]): Promise<boolean> {
    this.content = { files: paths };
    this.listener?.({ own: false, private: false, text: false, image: false, files: paths, source: 'Updraft.exe' });
    return true;
  }

  async foreground(): Promise<AppTarget | null> {
    return this.front;
  }

  async paste(target: AppTarget | null): Promise<boolean> {
    this.pastes.push({ target, content: { ...this.content } });
    return true;
  }
}
