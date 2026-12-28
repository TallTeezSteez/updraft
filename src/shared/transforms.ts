// Transforms: Claude rewrites text by your instruction. Run on selected text with a hotkey, or after every
// dictation. Pure parts, shared by the main process, the Transforms page and the tests.

export interface Transform {
  id: string;
  name: string;
  /** What Claude is asked to do with the text. */
  instructions: string;
  /** Press to run it on the text selected in any app (e.g. "Ctrl+Alt+1"), or null for none. */
  hotkey: string | null;
  /** One of the three that come with Updraft (they can be edited, not deleted). */
  builtin?: boolean;
}

export const BUILTIN_TRANSFORMS: Transform[] = [
  {
    id: 'clean',
    name: 'Clean it up',
    instructions: 'Fix the wording, grammar and punctuation and make it clearer. Keep the meaning, the tone and anything specific (names, numbers, dates).',
    hotkey: 'Ctrl+Alt+1',
    builtin: true,
  },
  {
    id: 'shorten',
    name: 'Shorten it',
    instructions: 'Cut it down to the main point. Keep names, numbers, dates and anything the reader has to act on.',
    hotkey: 'Ctrl+Alt+2',
    builtin: true,
  },
  {
    id: 'prompt',
    name: 'Make it a prompt',
    instructions: 'Turn these rough notes into a clear prompt for an AI assistant: say what the goal is, give the context from the notes, and say what a good answer looks like.',
    hotkey: 'Ctrl+Alt+3',
    builtin: true,
  },
];

const MAX_NAME = 60;
const MAX_INSTRUCTIONS = 2000;

/** Repairs the saved list: the three built-ins always there (once each), bad or duplicate entries dropped. */
export function normalizeTransforms(raw: unknown, validHotkey: (spec: string) => boolean = () => true): Transform[] {
  const list = Array.isArray(raw) ? (raw as Partial<Transform>[]) : [];
  const out: Transform[] = [];
  const ids = new Set<string>();
  const hotkeys = new Set<string>();
  const keyOf = (h: string) => h.split('+').map((p) => p.trim().toLowerCase()).sort().join('+');
  const add = (t: Partial<Transform>, fallback?: Transform) => {
    const id = typeof t.id === 'string' && /^[a-z0-9-]{1,40}$/.test(t.id) ? t.id : null;
    if (!id || ids.has(id)) return;
    const name = (typeof t.name === 'string' ? t.name.replace(/\s+/g, ' ').trim() : '').slice(0, MAX_NAME) || fallback?.name;
    const instructions = (typeof t.instructions === 'string' ? t.instructions.trim() : '').slice(0, MAX_INSTRUCTIONS) || fallback?.instructions;
    if (!name || !instructions) return;
    let hotkey = typeof t.hotkey === 'string' && t.hotkey.trim() ? t.hotkey.trim() : null;
    if (hotkey && (!validHotkey(hotkey) || hotkeys.has(keyOf(hotkey)))) hotkey = null;
    if (hotkey) hotkeys.add(keyOf(hotkey));
    ids.add(id);
    out.push({ id, name, instructions, hotkey, ...(fallback ? { builtin: true } : {}) });
  };
  for (const b of BUILTIN_TRANSFORMS) add(list.find((t) => t?.id === b.id) ?? b, b);
  for (const t of list) if (!BUILTIN_TRANSFORMS.some((b) => b.id === t?.id)) add(t ?? {});
  return out;
}

/** A new id for a transform you create. */
export function newTransformId(existing: readonly Transform[]): string {
  for (let i = 1; ; i++) if (!existing.some((t) => t.id === `custom-${i}`)) return `custom-${i}`;
}
