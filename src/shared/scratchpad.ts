// Scratchpad: quick notes, typed or dictated, kept on this PC (encrypted like history). Shared by main and the window.

export interface ScratchNote {
  id: string;
  text: string;
  /** ISO times. */
  createdAt: string;
  updatedAt: string;
}

export interface ScratchpadView {
  /** False when Windows secure storage isn't working: notes can't be saved. */
  available: boolean;
  /** Newest change first. */
  notes: ScratchNote[];
}

export const MAX_NOTE = 100_000;
export const MAX_NOTES = 500;

export const ScratchpadChannel = {
  List: 'scratchpad:list',
  Save: 'scratchpad:save',
  Remove: 'scratchpad:remove',
} as const;

/** Exposed to the main window by its preload script as `window.scratchpadApi`. */
export interface ScratchpadApi {
  list(): Promise<ScratchpadView>;
  /** New note when `id` is null; resolves with the saved note. */
  save(id: string | null, text: string): Promise<ScratchNote>;
  remove(id: string): Promise<ScratchpadView>;
}
