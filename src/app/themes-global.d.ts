// theme/themes.js (the shared theme's list and picker) loads as a plain script before the app and sets window.Themes.
interface ThemeInfo {
  id: string;
  name: string;
  mode: 'dark' | 'light';
  about: string;
}

interface Window {
  Themes?: {
    list: readonly ThemeInfo[];
    find(id: string): ThemeInfo;
    picker(host: HTMLElement, opts: { value?: string; filter?: 'all' | 'dark' | 'light'; onPick?(id: string, look: ThemeInfo): void }): { set(id: string): void };
  };
}
