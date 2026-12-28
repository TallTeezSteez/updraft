// Style: how AI cleanup should sound in each kind of app. Works only through Claude cleanup (when it's on).
// Pure, shared by the main process (cleanup), the Style page and the tests.

export const APP_KINDS = ['personal', 'work', 'email', 'other'] as const;
export type AppKind = (typeof APP_KINDS)[number];

export const TONES = ['formal', 'clear', 'casual'] as const;
export type Tone = (typeof TONES)[number];

export type Styles = Record<AppKind, Tone>;

export const DEFAULT_STYLES: Styles = { personal: 'casual', work: 'clear', email: 'formal', other: 'clear' };

export const APP_KIND_INFO: Record<AppKind, { label: string; apps: string }> = {
  personal: { label: 'Personal messages', apps: 'Applies in apps like WhatsApp, Messenger, Telegram and Signal' },
  work: { label: 'Work messages', apps: 'Applies in apps like Teams, Slack, Zoom and Webex' },
  email: { label: 'Email', apps: 'Applies in email apps like Outlook, Thunderbird and Mail (not email in a web browser)' },
  other: { label: 'Other', apps: 'Applies everywhere else, including web browsers' },
};

export const TONE_INFO: Record<Tone, { name: string; desc: string; sample: string; instruction: string }> = {
  formal: {
    name: 'Formal',
    desc: 'Full sentences and punctuation',
    sample: 'Thanks for the update. I will send the start time this afternoon.',
    instruction: 'Formal: complete sentences with full punctuation and capitalization; no slang, and avoid contractions.',
  },
  clear: {
    name: 'Clear',
    desc: 'Plain and easy to read',
    sample: "Thanks for the update. I'll send the start time this afternoon.",
    instruction: 'Clear: plain, easy-to-read sentences with normal punctuation; contractions are fine.',
  },
  casual: {
    name: 'Casual',
    desc: 'Light punctuation, relaxed',
    sample: "thanks for the update, I'll send the start time this afternoon",
    instruction: 'Casual: relaxed and conversational; light punctuation, a lowercase start is fine, and no full stop at the end of a short message.',
  },
};

/** Desktop apps by kind, matched on the exe name (without ".exe", any capitals). */
const APP_EXES: Record<Exclude<AppKind, 'other'>, string[]> = {
  personal: ['messages', 'whatsapp', 'whatsapp.root', 'messenger', 'telegram', 'signal', 'viber', 'discord', 'phoneexperiencehost', 'skype'],
  work: ['microsoft teams', 'zoom.us', 'teams', 'ms-teams', 'msteams', 'slack', 'zoom', 'webex', 'ciscowebex', 'mattermost', 'element', 'googlechat', 'lync'],
  email: ['mail', 'microsoft outlook', 'outlook', 'olk', 'thunderbird', 'hxoutlook', 'mailbird', 'em client', 'mailclient', 'spark', 'postbox'],
};

/** Which kind of app a dictation goes into, from its exe name. Unknown apps and browsers are "other". */
export function appKind(exe: string | null | undefined): AppKind {
  if (!exe) return 'other';
  const name = exe.toLowerCase().replace(/\.exe$/, '');
  for (const kind of ['personal', 'work', 'email'] as const) if (APP_EXES[kind].includes(name)) return kind;
  return 'other';
}

/** The instruction cleanup gets for this app. */
export function toneFor(exe: string | null | undefined, styles: Styles): string {
  return TONE_INFO[styles[appKind(exe)] ?? DEFAULT_STYLES[appKind(exe)]].instruction;
}

/** Repairs a saved value: unknown kinds dropped, missing or bad tones get the default. */
export function normalizeStyles(raw: unknown): Styles {
  const out = { ...DEFAULT_STYLES };
  if (!raw || typeof raw !== 'object') return out;
  for (const kind of APP_KINDS) {
    const v = (raw as Record<string, unknown>)[kind];
    if (typeof v === 'string' && (TONES as readonly string[]).includes(v)) out[kind] = v as Tone;
  }
  return out;
}
