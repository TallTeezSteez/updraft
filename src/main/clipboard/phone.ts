// Clipboard to and from your phone, over your own Wi-Fi only: a small page on this PC's local network, open only
// while you have "Phone" open on the Clipboard page. Scan the QR code and the phone can copy what the PC offers, or
// send text or a photo back into your clipboard history. It's encrypted with a one-time certificate (so the phone warns
// once), the link carries a random secret, the server answers only devices on private (local) addresses, and it closes
// after 15 minutes unused or an hour at most. No cloud, no app, no account.
import { localizeText } from '../../shared/platform-words';
import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import QRCode from 'qrcode';
import type { PhoneTransferState } from '../../shared/clipboard';
import { isPrivateAddress, localAddresses } from '../meetings/phone-upload';
import { sessionCertificate } from '../phone-tls';

const IDLE_TIMEOUT_MS = 15 * 60_000;
const MAX_LIFETIME_MS = 60 * 60_000;
const MAX_BODY = 25 * 1024 * 1024;

export interface PhoneOffer {
  title: string;
  text?: string;
  /** A data URL. */
  image?: string;
}

export interface PhoneTransferDeps {
  /** What the PC offers now (the item you picked), or null. */
  offer(): PhoneOffer | null;
  received(content: { text?: string; image?: Buffer }): void;
  addresses?: () => string[];
  idleTimeoutMs?: number;
  maxLifetimeMs?: number;
  host?: string;
}

const EMPTY: PhoneTransferState = { active: false, url: null, qrSvg: null, otherUrls: [], offered: null, status: null, error: null };

export class PhoneTransfer {
  private server: https.Server | null = null;
  private token = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private lifetimeTimer: NodeJS.Timeout | null = null;
  private current: PhoneTransferState = { ...EMPTY };
  onState: ((s: PhoneTransferState) => void) | null = null;

  constructor(private readonly deps: PhoneTransferDeps) {}

  get state(): PhoneTransferState {
    return this.current;
  }

  async start(): Promise<PhoneTransferState> {
    if (this.server) {
      this.touch();
      this.update({ offered: this.deps.offer()?.title ?? null });
      return this.current;
    }
    const addresses = (this.deps.addresses ?? localAddresses)();
    if (!addresses.length) {
      this.update({ ...EMPTY, error: "This PC isn't on a local network (Wi-Fi or Ethernet), so the phone can't reach it." });
      return this.current;
    }
    this.token = randomBytes(16).toString('hex');
    const server = https.createServer(sessionCertificate(addresses), (req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, this.deps.host ?? '0.0.0.0', resolve);
    });
    this.server = server;
    const port = (server.address() as AddressInfo).port;
    const urls = addresses.map((a) => `https://${a}:${port}/c/${this.token}`);
    const qrSvg = await QRCode.toString(urls[0], { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    console.log(`[clipboard] phone page open on port ${port}`);
    this.update({ active: true, url: urls[0], qrSvg, otherUrls: urls.slice(1), offered: this.deps.offer()?.title ?? null, status: 'Scan the code with your phone.', error: null });
    this.touch();
    // Unlike the idle timer, using the page can't extend this.
    this.lifetimeTimer = setTimeout(() => this.stop('Closed after an hour. Click Phone to open it again.'), this.deps.maxLifetimeMs ?? MAX_LIFETIME_MS);
    this.lifetimeTimer.unref?.();
    return this.current;
  }

  stop(reason?: string): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.lifetimeTimer = null;
    const server = this.server;
    this.server = null;
    this.token = '';
    if (server) {
      server.close();
      server.closeAllConnections();
      console.log(`[clipboard] phone page closed${reason ? ` (${reason})` : ''}`);
    }
    this.update({ ...EMPTY, status: reason ?? null });
  }

  /** The offered item changed: an open page picks it up when the phone refreshes. */
  refresh(): void {
    if (this.server) this.update({ offered: this.deps.offer()?.title ?? null });
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop('Closed after 15 minutes unused.'), this.deps.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private update(patch: Partial<PhoneTransferState>): void {
    this.current = { ...this.current, ...patch };
    this.onState?.(this.current);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const send = (status: number, body: string, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(body);
    };
    if (!isPrivateAddress(req.socket.remoteAddress)) return send(403, 'Local network only');
    const base = `/c/${this.token}`;
    const url = (req.url ?? '').split('?')[0];
    if (!this.token || !url.startsWith(base)) return send(404, 'Not found');
    this.touch();
    const rest = url.slice(base.length);
    if (req.method === 'GET' && (rest === '' || rest === '/')) return send(200, localizeText(PAGE, process.platform === 'darwin'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && rest === '/offer') {
      this.update({ status: 'Your phone is connected.' });
      return send(200, JSON.stringify(this.deps.offer()), 'application/json');
    }
    if (req.method === 'POST' && rest === '/send') {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          send(413, 'Too big');
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        if (size > MAX_BODY) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text?: unknown; image?: unknown };
          if (typeof body.text === 'string' && body.text.trim()) this.deps.received({ text: body.text });
          else if (typeof body.image === 'string') {
            const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(body.image);
            if (!m) return send(400, 'Send a JPEG or PNG photo');
            this.deps.received({ image: Buffer.from(m[2], 'base64') });
          } else return send(400, 'Nothing to send');
          this.update({ status: 'Received from your phone. It is on your clipboard now.' });
          send(200, 'ok');
        } catch (err) {
          send(400, err instanceof Error ? err.message : 'Bad request');
        }
      });
      return;
    }
    send(404, 'Not found');
  }
}

/** The phone's page (Safari or Chrome): copy what the PC offers; send text or a photo to the PC. */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Updraft clipboard</title>
<style>
body{font:16px -apple-system,system-ui,sans-serif;margin:0;padding:18px;background:#1e1e2e;color:#cdd6f4}
h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:22px 0 8px;color:#cba6f7}
.box{background:#313244;border-radius:12px;padding:14px}textarea{width:100%;box-sizing:border-box;min-height:110px;font:inherit;border-radius:10px;border:1px solid #45475a;background:#181825;color:#cdd6f4;padding:10px}
button{font:inherit;font-weight:600;border:0;border-radius:10px;padding:12px 16px;background:#cba6f7;color:#1e1e2e;margin-top:10px;width:100%}
img{max-width:100%;border-radius:8px}.meta{color:#a6adc8;font-size:13px}#status{margin-top:10px;color:#a6e3a1}
</style></head><body>
<h1>Updraft clipboard</h1>
<p class="meta">Only on your Wi-Fi. Nothing goes through the cloud.</p>
<h2>From your PC</h2>
<div class="box" id="offer"><span class="meta">Loading…</span></div>
<h2>Send to your PC</h2>
<div class="box">
<textarea id="text" placeholder="Type or paste text here"></textarea>
<button id="sendText">Send text to my PC</button>
<input id="photo" type="file" accept="image/jpeg,image/png" hidden>
<button id="sendPhoto">Send a photo</button>
<div id="status"></div>
</div>
<script>
const base = location.pathname.replace(/\\/$/, '');
const status = (t) => (document.getElementById('status').textContent = t);
async function load() {
  const r = await fetch(base + '/offer', { cache: 'no-store' });
  const o = await r.json();
  const box = document.getElementById('offer');
  box.innerHTML = '';
  if (!o) { box.innerHTML = '<span class="meta">Nothing offered. On your PC, click Phone on an item.</span>'; return; }
  const t = document.createElement('div'); t.className = 'meta'; t.textContent = o.title; box.append(t);
  if (o.image) { const i = document.createElement('img'); i.src = o.image; box.append(i); const m = document.createElement('div'); m.className = 'meta'; m.textContent = 'Press and hold the picture to save or copy it.'; box.append(m); }
  if (o.text !== undefined) {
    const ta = document.createElement('textarea'); ta.value = o.text; ta.readOnly = true; box.append(ta);
    const b = document.createElement('button'); b.textContent = 'Copy'; box.append(b);
    b.onclick = async () => { try { await navigator.clipboard.writeText(o.text); } catch { ta.select(); ta.setSelectionRange(0, o.text.length); document.execCommand('copy'); } b.textContent = 'Copied'; };
  }
}
async function send(body) {
  status('Sending…');
  const r = await fetch(base + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  status(r.ok ? 'Sent. It is on your PC clipboard now.' : 'Not sent: ' + (await r.text()));
}
document.getElementById('sendText').onclick = () => { const v = document.getElementById('text').value; if (v.trim()) send({ text: v }); };
document.getElementById('sendPhoto').onclick = () => document.getElementById('photo').click();
document.getElementById('photo').onchange = (e) => { const f = e.target.files[0]; if (!f) return; const rd = new FileReader(); rd.onload = () => send({ image: rd.result }); rd.readAsDataURL(f); };
load();
</script></body></html>`;
