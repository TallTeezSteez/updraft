// Settings › Connectors › Your accounts: the Google and Microsoft rows (sign-in, waiting-for-setup states) and the
// "Name meetings from my calendar" switch. Shared by main, the preload and the page, so the row rules are unit-tested
// in Node. No imports: this file runs in the browser too.

export type AccountId = 'google' | 'microsoft';

/** What an account can be allowed to do. Every one is read-only except Drive save, which only touches its own files. */
export type AccountFeature = 'calendar' | 'mail' | 'drive';

export const ACCOUNT_NAMES: Record<AccountId, string> = { google: 'Google', microsoft: 'Microsoft (Outlook)' };

export const FEATURE_WORDS: Record<AccountFeature, string> = { calendar: 'calendar', mail: 'mail (read only)', drive: 'Drive save' };

/** Which features each account can offer. Microsoft has no Drive save (OneDrive isn't part of this). */
export const ACCOUNT_FEATURES: Record<AccountId, readonly AccountFeature[]> = { google: ['calendar', 'mail', 'drive'], microsoft: ['calendar', 'mail'] };

export interface AccountView {
  id: AccountId;
  /** The client file (Google) or IT's IDs (Microsoft) are in place, so Sign in can work. */
  setUp: boolean;
  signedIn: boolean;
  /** The account's name or address, shown as "Signed in as ...". Never leaves this PC. */
  who: string | null;
  /** Features this sign-in allowed. */
  granted: AccountFeature[];
  /** A sign-in is waiting in the browser. */
  signingIn: boolean;
  /** The last sign-in or lookup that failed, in plain words, or null. */
  error: string | null;
}

export interface AccountsView {
  /** Settings: calendarNamesEnabled. */
  calendarNames: boolean;
  /** Settings: mailSearchEnabled. */
  mailSearch: boolean;
  /** Settings: driveSaveEnabled. */
  driveSave: boolean;
  /** Drive save: the last save that failed, in plain words, or null. */
  driveError: string | null;
  /** Microsoft: the IDs typed in (not secrets), so the boxes can show them. */
  microsoftClientId: string | null;
  microsoftTenantId: string | null;
  accounts: AccountView[];
}

export const ACCOUNT_MESSAGES = {
  mailHint: 'Adds an Emails tab to a meeting: emails about it from around that day (read only). Nothing is sent or changed.',
  driveHint: 'After each meeting is done, its AI notes are saved to "Updraft Meetings" in your Google Drive.',
  mailNeedsTitle: "Give the meeting a name first; emails are found by its name.",
  mailNone: 'No emails found about this meeting.',
  mailNoAccount: 'Sign in to Google or Microsoft in Settings › Connectors › Your accounts and allow mail.',
  calendarHint: "Uses the meeting in your calendar at the time of the recording. Invited people's names are saved; emails never.",
  googleSetup: 'Waiting for setup: pick the Google Cloud client file.',
  microsoftSetup: "Waiting for setup: IT's client ID and tenant ID.",
  notSignedIn: 'Not signed in.',
  signingIn: 'Finish signing in in your browser...',
  badClientFile: "That isn't a Google \"Desktop app\" client file. In Google Cloud, create an OAuth client of type Desktop app and download its JSON.",
  badIds: 'Both IDs are needed. They look like 1a2b3c4d-....',
  signedOut: 'Signed out. Updraft no longer has access.',
} as const;

export interface AccountRowModel {
  status: string;
  buttons: { label: string; action: 'choose-file' | 'set-up' | 'sign-in' | 'cancel' | 'sign-out' }[];
  failed: boolean;
}

/** The features a row needs, from the switches that are on. */
export function wantedFeatures(v: Pick<AccountsView, 'calendarNames' | 'mailSearch' | 'driveSave'>, id: AccountId): AccountFeature[] {
  const on: AccountFeature[] = [];
  if (v.calendarNames) on.push('calendar');
  if (v.mailSearch) on.push('mail');
  if (v.driveSave) on.push('drive');
  return on.filter((f) => ACCOUNT_FEATURES[id].includes(f));
}

/** What one account row shows. */
export function accountRow(a: AccountView, wanted: AccountFeature[]): AccountRowModel {
  if (a.signingIn) return { status: ACCOUNT_MESSAGES.signingIn, buttons: [{ label: 'Cancel', action: 'cancel' }], failed: false };
  if (!a.setUp) {
    return a.id === 'google'
      ? { status: ACCOUNT_MESSAGES.googleSetup, buttons: [{ label: 'Choose client file', action: 'choose-file' }], failed: false }
      : { status: ACCOUNT_MESSAGES.microsoftSetup, buttons: [{ label: 'Set up', action: 'set-up' }], failed: false };
  }
  const change = a.id === 'google' ? { label: 'Change file', action: 'choose-file' as const } : { label: 'Change IDs', action: 'set-up' as const };
  if (!a.signedIn) {
    if (a.error) return { status: `Sign-in didn't finish: ${a.error}`, buttons: [{ label: 'Sign in', action: 'sign-in' }, change], failed: true };
    return { status: ACCOUNT_MESSAGES.notSignedIn, buttons: [{ label: 'Sign in', action: 'sign-in' }, change], failed: false };
  }
  const missing = wanted.filter((f) => !a.granted.includes(f));
  const can = a.granted.length ? a.granted.map((f) => FEATURE_WORDS[f]).join(', ') : 'nothing yet';
  const who = a.who ? `Signed in as ${a.who}.` : 'Signed in.';
  if (missing.length) {
    return {
      status: `${who} Sign in again to allow ${missing.map((f) => FEATURE_WORDS[f]).join(' and ')}.`,
      buttons: [{ label: 'Sign in again', action: 'sign-in' }, { label: 'Sign out', action: 'sign-out' }],
      failed: false,
    };
  }
  if (a.error) return { status: `${who} Last try failed: ${a.error}`, buttons: [{ label: 'Sign out', action: 'sign-out' }], failed: true };
  return { status: `${who} Can read: ${can}.`, buttons: [{ label: 'Sign out', action: 'sign-out' }], failed: false };
}

/** A Microsoft client or tenant ID: a GUID, or (tenant only) a domain like contoso.onmicrosoft.com. */
export function cleanMicrosoftId(v: unknown, kind: 'client' | 'tenant'): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return t.toLowerCase();
  if (kind === 'tenant' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(t) && t.length <= 120) return t.toLowerCase();
  return null;
}

export const AccountsChannel = {
  View: 'accounts:view',
  SetSwitch: 'accounts:set-switch',
  SignIn: 'accounts:sign-in',
  Cancel: 'accounts:cancel',
  SignOut: 'accounts:sign-out',
  ChooseGoogleFile: 'accounts:choose-google-file',
  SetMicrosoftIds: 'accounts:set-microsoft-ids',
  SearchMail: 'accounts:search-mail',
  OpenMail: 'accounts:open-mail',
  Changed: 'accounts:changed',
} as const;

export type AccountSwitch = 'calendarNames' | 'mailSearch' | 'driveSave';

export type AccountResult = { ok: true; view: AccountsView } | { ok: false; message: string; view: AccountsView };

/** Exposed to the main window by its preload script as `window.accountsApi`. */
export interface AccountsApi {
  view(): Promise<AccountsView>;
  setSwitch(which: AccountSwitch, on: boolean): Promise<AccountsView>;
  /** Opens the browser to sign in; resolves when the sign-in finishes, fails or is cancelled. */
  signIn(id: AccountId): Promise<AccountResult>;
  cancel(id: AccountId): Promise<AccountsView>;
  signOut(id: AccountId): Promise<AccountsView>;
  chooseGoogleFile(): Promise<AccountResult>;
  setMicrosoftIds(clientId: string, tenantId: string): Promise<AccountResult>;
  /** Mail search: emails about a meeting (by its name, around its day). Read-only. */
  searchMail(meetingId: string): Promise<MailSearchResult>;
  /** Opens one email in the browser (Gmail or Outlook on the web only). */
  openMail(url: string): Promise<void>;
  onChanged(callback: () => void): void;
}

/** One email found for a meeting. Only what the list shows; never the body beyond the provider's short preview. */
export interface MailHit {
  source: AccountId;
  subject: string;
  /** The sender's name (not the address). */
  from: string;
  /** ISO time it arrived. */
  at: string;
  /** The provider's short preview, at most 200 characters. */
  preview: string;
  /** Opens the email in Gmail or Outlook on the web. */
  link: string;
}

export type MailSearchResult = { ok: true; hits: MailHit[]; failed: AccountId[] } | { ok: false; message: string };

/** Only these addresses may be opened from the Emails tab. */
export function isMailLink(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && ['mail.google.com', 'outlook.office.com', 'outlook.office365.com', 'outlook.live.com'].includes(u.hostname);
  } catch {
    return false;
  }
}
