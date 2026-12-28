// What Clipboard history needs from the operating system. Windows' version is windows.ts; a Mac or Linux version
// would implement this same interface. The test clipboard (fake.ts) is used by tests and the throwaway test copy,
// so automated checks never read or write your real clipboard.

export interface ClipChange {
  /** Updraft itself wrote it (a dictation paste, or putting the clipboard back after one): never kept. */
  own: boolean;
  /** The copying app asked clipboard managers not to keep it (password managers): never kept. */
  private: boolean;
  text: boolean;
  image: boolean;
  files: string[];
  /** The app it was copied from (exe name), when known. */
  source: string | null;
}

export interface ClipImage {
  png: Buffer;
  width: number;
  height: number;
  /** A small preview (data URL) for the list. */
  thumb: string;
}

/** The app you were in (to paste back into it). */
export interface AppTarget {
  exe: string;
  pid: number;
  hwnd?: number;
}

export interface ClipboardPlatform {
  readonly name: string;
  /** Starts telling `onChange` about every copy and cut. */
  watch(onChange: (change: ClipChange) => void): void;
  readText(): Promise<string>;
  /** The image on the clipboard, or null. Size is checked before it's encoded, so a huge one costs little. */
  readImage(limits: { maxPixels: number; maxBytes: number }): Promise<ClipImage | 'too-big' | null>;
  writeText(text: string): Promise<void>;
  writeImage(png: Buffer): Promise<void>;
  writeFiles(paths: string[]): Promise<boolean>;
  /** The app in front right now. */
  foreground(): Promise<AppTarget | null>;
  /** Brings `target` back to the front (if given), then presses Ctrl+V. */
  paste(target: AppTarget | null): Promise<boolean>;
}
