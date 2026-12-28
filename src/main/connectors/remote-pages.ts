// The browser pages web access shows while a web app signs in (the approved design's "Approve" frame, with the
// approval itself moved to the PC: you type the code this page shows into Updraft). Mocha colours, system fonts, no scripts, no images and nothing from anywhere
// else: the page reloads itself every 2 seconds (a meta refresh) until you answer on the PC.
import { randomBytes } from 'node:crypto';
import type http from 'node:http';

const WAIT_REFRESH_S = 2;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px;
  background: #181825; color: #CDD6F4; font: 15px/1.5 "IBM Plex Sans", "Segoe UI", system-ui, -apple-system, sans-serif; }
main { width: 100%; max-width: 440px; padding: 24px; border: 1px solid #45475A; border-radius: 14px; background: #1E1E2E; }
.brand { margin: 0 0 14px; color: #CBA6F7; font-weight: 600; font-size: 13px; letter-spacing: .02em; }
h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
p { margin: 0 0 12px; }
.hint { color: #BAC2DE; font-size: 13px; }
.warn { padding: 8px 10px; border-radius: 8px; background: #3B2F2F; color: #FAB387; font-size: 13px; }
ul { list-style: none; margin: 0 0 16px; padding: 0; }
li { display: flex; gap: 8px; padding: 3px 0; }
.mark { flex: none; width: 18px; font-weight: 600; }
.yes .mark { color: #A6E3A1; }
.no { color: #BAC2DE; }
.no .mark { color: #F38BA8; }
.code { display: flex; align-items: baseline; justify-content: space-between; margin: 0 0 14px; padding: 12px 14px;
  border-radius: 10px; background: #3A3350; }
.code span { color: #BAC2DE; font-size: 13px; }
.code b { font: 600 28px/1 "IBM Plex Mono", Consolas, monospace; letter-spacing: .18em; color: #CDD6F4; }
.pc { padding: 10px 12px; border: 1px solid #CBA6F7; border-radius: 10px; }
form { display: flex; flex-direction: column; gap: 8px; }
label { font-weight: 600; }
input { padding: 10px 12px; border: 1px solid #45475A; border-radius: 8px; background: #181825; color: #CDD6F4;
  font: 600 20px/1.2 "IBM Plex Mono", Consolas, monospace; letter-spacing: .12em; text-transform: uppercase; }
button { padding: 10px 14px; border: 0; border-radius: 8px; background: #CBA6F7; color: #11111B; font: 600 15px/1 inherit; cursor: pointer; }
`;

function send(res: http.ServerResponse, status: number, title: string, body: string, refreshUrl?: string, opts: { form?: boolean; cookie?: string } = {}): void {
  const nonce = randomBytes(16).toString('base64');
  const refresh = refreshUrl ? `<meta http-equiv="refresh" content="${WAIT_REFRESH_S};url=${escapeHtml(refreshUrl)}">` : '';
  // The form page: same-origin, so the browser sends its real Origin with the form (under no-referrer it sends
  // "Origin: null", which the server refuses). Nothing is ever sent to another site either way. Every other page:
  // no-referrer.
  const referrer = opts.form ? 'same-origin' : 'no-referrer';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="${referrer}">${refresh}<title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    // The pairing-word form may only be sent back here ('self'); every other page can't send a form at all.
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; img-src 'none'; form-action ${opts.form ? "'self'" : "'none'"}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': referrer,
    ...(opts.cookie ? { 'Set-Cookie': opts.cookie } : {}),
  });
  res.end(html);
}

/** The OAuth settings the pairing-word form carries back (as hidden fields). */
const AUTHORIZE_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const;

/**
 * The first sign-in page: asks for the pairing word Updraft shows on the PC. It looks exactly the same whether or
 * not Updraft is waiting for a web app, so nobody can tell from outside.
 */
export function pairingWordPage(res: http.ServerResponse, fields: Map<string, string>, wrong: boolean): void {
  const hidden = AUTHORIZE_FIELDS.filter((k) => fields.has(k)).map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(fields.get(k)!.slice(0, 2048))}">`).join('');
  const body = [
    '<p class="brand">Updraft</p>',
    '<h1>Connect to Updraft</h1>',
    '<p class="hint">On your PC: open Updraft › Settings › Connectors and click Connect a web app. Type the pairing word it shows.</p>',
    wrong ? '<p class="warn">That pairing word didn\'t work. Check it on your PC and try again.</p>' : '',
    '<form method="post" action="/authorize">',
    hidden,
    '<label for="pw">Pairing word</label>',
    '<input id="pw" name="pairing_word" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" required>',
    '<button type="submit">Continue</button>',
    '</form>',
  ].join('');
  send(res, 200, 'Connect to Updraft', body, undefined, { form: true });
}

/** A plain message page: something isn't allowed, or the request is over. */
export function messagePage(res: http.ServerResponse, status: number, title: string, text: string, refreshUrl?: string): void {
  send(res, status, title, `<p class="brand">Updraft</p><h1>${escapeHtml(title)}</h1><p class="hint">${escapeHtml(text)}</p>`, refreshUrl);
}

export interface ApprovePageModel {
  clientName: string;
  clientHost: string;
  redirectHost: string;
  code: string;
  unverified: boolean;
  waitUrl: string;
}

/** "Allow Claude to read your meetings?", with the code to type into Updraft on the PC. Reloads itself. */
export function approvePage(res: http.ServerResponse, m: ApprovePageModel, cookie?: string): void {
  const name = escapeHtml(m.clientName);
  const body = [
    '<p class="brand">Updraft</p>',
    `<h1>Allow ${name} to read your meetings?</h1>`,
    `<p class="hint">Asked by ${escapeHtml(m.clientHost)}. Sends you back to ${escapeHtml(m.redirectHost)}.</p>`,
    m.unverified ? `<p class="warn">Updraft hasn't tried this app's sign-in yet.</p>` : '',
    `<p>${name} will be able to:</p>`,
    '<ul>',
    '<li class="yes"><span class="mark" aria-hidden="true">✓</span>Search your meeting titles and dates</li>',
    '<li class="yes"><span class="mark" aria-hidden="true">✓</span>Read meeting transcripts</li>',
    '<li class="yes"><span class="mark" aria-hidden="true">✓</span>Read AI meeting notes</li>',
    '<li class="no"><span class="mark" aria-hidden="true">✕</span>Your own My notes, audio or Claude key</li>',
    '<li class="no"><span class="mark" aria-hidden="true">✕</span>Change or delete anything</li>',
    '</ul>',
    `<p class="pc"><b>Type this code into Updraft on your PC: ${escapeHtml(m.code)}</b><br>Open Updraft › Settings › Connectors, type it under "A web app wants to connect" and click Allow.</p>`,
    `<div class="code"><span>Code</span><b>${escapeHtml(m.code)}</b></div>`,
    '<p class="hint">Updraft never shows this code itself, so only someone who sees this page can approve it. This page moves on by itself once you click Allow. It waits 2 minutes.</p>',
  ].join('');
  send(res, 200, `Allow ${m.clientName}?`, body, m.waitUrl, { cookie });
}
