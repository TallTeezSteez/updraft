import { localizeText } from '../../shared/platform-words';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import type http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import type { PhoneUploadState } from '../../shared/meetings';
import { sessionCertificate } from '../phone-tls';

// A small web page on this PC's local network, open only while the user has "From iPhone" open in the
// Meetings window. The phone scans a QR code, picks a recording in Safari, and it uploads straight to
// this PC over Wi-Fi: no cloud, no app, no account. It's encrypted with a one-time certificate (so the phone warns once),
// the link carries a random secret, the server only answers devices on private (local) addresses, and it shuts itself
// off after a while unused.

const MAX_BYTES = 4 * 1024 ** 3;
const IDLE_TIMEOUT_MS = 30 * 60_000;
const PROGRESS_EVERY_MS = 400;

export interface ReceivedFile {
  path: string;
  originalName: string;
  /** The file's date on the phone, when Safari reports it. */
  lastModified: Date | null;
  title: string | null;
}

/** Local-network addresses only: loopback, private ranges, link-local. */
export function isPrivateAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.replace(/^::ffff:/i, '');
  if (a === '::1') return true;
  if (/^(fe80|fc|fd)/i.test(a)) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (!m) return false;
  const [x, y] = [Number(m[1]), Number(m[2])];
  return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
}

/** This PC's local IPv4 addresses, likeliest-to-work first (Wi-Fi and Ethernet before virtual adapters). */
export function localAddresses(): string[] {
  const rank = (name: string) => (/wi-?fi|wlan|wireless/i.test(name) ? 0 : /virtual|vethernet|vmware|vbox|hyper-v|wsl|docker|bluetooth|tailscale|vpn/i.test(name) ? 2 : 1);
  const found: { name: string; address: string }[] = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal && isPrivateAddress(info.address) && !info.address.startsWith('169.254.')) {
        found.push({ name, address: info.address });
      }
    }
  }
  return found.sort((a, b) => rank(a.name) - rank(b.name)).map((f) => f.address);
}

function safeExt(name: string): string {
  return path.extname(name).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
}

function decodeHeader(value: string | string[] | undefined): string {
  if (typeof value !== 'string') return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export class PhoneUpload {
  private server: https.Server | null = null;
  private token = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private current: PhoneUploadState = { active: false, url: null, qrSvg: null, otherUrls: [], status: null, error: null };
  onState: ((state: PhoneUploadState) => void) | null = null;
  onFile: ((file: ReceivedFile) => void) | null = null;

  constructor(
    private readonly stagingDir: string,
    private readonly opts: { addresses?: () => string[]; idleTimeoutMs?: number; maxBytes?: number; host?: string } = {},
  ) {}

  get state(): PhoneUploadState {
    return this.current;
  }

  async start(): Promise<PhoneUploadState> {
    if (this.server) {
      this.touch();
      return this.current;
    }
    const addresses = (this.opts.addresses ?? localAddresses)();
    if (addresses.length === 0) {
      this.update({ active: false, url: null, qrSvg: null, otherUrls: [], status: null, error: "This PC isn't on a local network (Wi-Fi or Ethernet), so the phone can't reach it." });
      return this.current;
    }
    mkdirSync(this.stagingDir, { recursive: true });
    this.token = randomBytes(16).toString('hex');
    const server = https.createServer(sessionCertificate(addresses), (req, res) => this.handle(req, res));
    server.requestTimeout = 0; // big uploads over slow Wi-Fi take a while
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, this.opts.host ?? '0.0.0.0', resolve); // all adapters, so the phone can reach it
    });
    this.server = server;
    const port = (server.address() as AddressInfo).port;
    const urls = addresses.map((a) => `https://${a}:${port}/u/${this.token}`);
    const qrSvg = await QRCode.toString(urls[0], { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    console.log(`[phone] upload page open on port ${port} (${addresses.join(', ')})`);
    this.update({ active: true, url: urls[0], qrSvg, otherUrls: urls.slice(1), status: 'Waiting for your phone...', error: null });
    this.touch();
    return this.current;
  }

  stop(reason?: string): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const server = this.server;
    this.server = null;
    this.token = '';
    if (server) {
      server.close();
      server.closeAllConnections();
      console.log(`[phone] upload page closed${reason ? ` (${reason})` : ''}`);
    }
    this.update({ active: false, url: null, qrSvg: null, otherUrls: [], status: reason ?? null, error: null });
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop('Closed after 30 minutes unused. Click "From iPhone" to open it again.'), this.opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
  }

  private update(patch: Partial<PhoneUploadState>): void {
    this.current = { ...this.current, ...patch };
    this.onState?.(this.current);
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const send = (status: number, body: string, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(body);
    };
    if (!isPrivateAddress(req.socket.remoteAddress)) return send(403, 'Local network only');
    const base = `/u/${this.token}`;
    const url = (req.url ?? '').split('?')[0];
    if (!this.token || (url !== base && url !== `${base}/upload`)) return send(404, 'Not found');
    this.touch();

    if (req.method === 'GET' && url === base) {
      this.update({ status: 'Phone connected. Choose a recording on the phone.' });
      return send(200, localizeText(UPLOAD_PAGE, process.platform === 'darwin'), 'text/html; charset=utf-8');
    }
    if (req.method !== 'POST' || url !== `${base}/upload`) return send(405, 'Method not allowed');

    const size = Number(req.headers['content-length']);
    const max = this.opts.maxBytes ?? MAX_BYTES;
    if (!Number.isFinite(size) || size <= 0) return send(411, 'Missing file size');
    if (size > max) return send(413, 'File too large');
    const name = decodeHeader(req.headers['x-file-name']).slice(0, 200) || 'recording';
    const title = decodeHeader(req.headers['x-title']).slice(0, 120).trim() || null;
    const modified = Number(req.headers['x-last-modified']);
    const file = path.join(this.stagingDir, `${Date.now()}-${randomBytes(4).toString('hex')}${safeExt(name)}`);

    let received = 0;
    let lastReport = 0;
    const out = createWriteStream(file);
    const fail = (message: string) => {
      out.destroy();
      rmSync(file, { force: true });
      this.update({ status: null, error: `Upload of ${name} failed: ${message}` });
    };
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > max) {
        fail('file too large');
        req.destroy();
        return;
      }
      if (Date.now() - lastReport > PROGRESS_EVERY_MS) {
        lastReport = Date.now();
        this.update({ status: `Receiving ${name}: ${Math.round((received / size) * 100)}%`, error: null });
        this.touch();
      }
    });
    req.on('aborted', () => fail('the phone stopped sending'));
    req.pipe(out);
    out.on('error', (err) => {
      fail(err.message);
      send(500, 'Could not save the file');
    });
    out.on('finish', () => {
      if (received !== size) {
        fail(`got ${received} of ${size} bytes`);
        if (!res.headersSent) send(400, 'Incomplete upload');
        return;
      }
      console.log(`[phone] received ${name} (${(size / 1e6).toFixed(1)} MB)`);
      this.update({ status: `Received ${name}. It's being transcribed; see the list below.`, error: null });
      send(200, JSON.stringify({ ok: true }), 'application/json');
      this.onFile?.({
        path: file,
        originalName: name,
        lastModified: Number.isFinite(modified) && modified > 0 ? new Date(modified) : null,
        title,
      });
    });
  }
}

/** The page the phone sees. Static: nothing from the request is ever put into it. */
const UPLOAD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Send to Updraft</title>
<style>
  :root { color-scheme: light dark; --accent: #e11d48; --muted: #71717a; --ok: #059669; --err: #dc2626; }
  body { font: 17px/1.45 -apple-system, system-ui, sans-serif; margin: 0; padding: 20px 16px 40px; max-width: 560px; margin-inline: auto; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  p, li { color: var(--muted); }
  ol { padding-left: 20px; }
  label { display: block; font-weight: 600; margin: 18px 0 6px; }
  input[type=text] { width: 100%; box-sizing: border-box; font: inherit; padding: 10px 12px; border-radius: 10px; border: 1px solid #8884; }
  .pick { display: block; text-align: center; background: var(--accent); color: #fff; font-weight: 600; padding: 16px; border-radius: 12px; margin-top: 18px; }
  .pick input { display: none; }
  .file { margin-top: 14px; padding: 12px; border-radius: 10px; border: 1px solid #8884; }
  .bar { height: 8px; background: #8883; border-radius: 4px; overflow: hidden; margin-top: 8px; }
  .bar div { height: 100%; width: 0; background: var(--accent); transition: width .2s; }
  .ok { color: var(--ok); font-weight: 600; }
  .err { color: var(--err); font-weight: 600; }
</style>
</head>
<body>
<h1>Send to Updraft</h1>
<p>Sends a recording straight to your PC over this Wi-Fi. It's transcribed on the PC; nothing goes to the cloud.</p>
<ol>
  <li>In <b>Voice Memos</b>, tap the recording, tap <b>•••</b>, then <b>Save to Files</b> (On My iPhone).</li>
  <li>Come back here and tap <b>Choose recording</b> → <b>Choose File</b> (or <b>Browse</b>) and pick it.</li>
</ol>
<label for="title">Meeting name (optional)</label>
<input id="title" type="text" placeholder="e.g. Site walk with GC" autocomplete="off">
<label class="pick">Choose recording<input id="files" type="file" accept="audio/*,video/*,.m4a,.mp3,.wav,.aac,.caf,.mp4,.mov" multiple></label>
<div id="list"></div>
<script>
  const list = document.getElementById('list');
  const upload = (file) => new Promise((resolve) => {
    const row = document.createElement('div');
    row.className = 'file';
    const name = document.createElement('div');
    name.textContent = file.name + ' (' + (file.size / 1e6).toFixed(1) + ' MB)';
    const bar = document.createElement('div'); bar.className = 'bar';
    const fill = document.createElement('div'); bar.append(fill);
    const status = document.createElement('div'); status.textContent = 'Sending...';
    row.append(name, bar, status); list.append(row);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', location.pathname.replace(/\\/$/, '') + '/upload');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Last-Modified', String(file.lastModified || 0));
    xhr.setRequestHeader('X-Title', encodeURIComponent(document.getElementById('title').value));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) fill.style.width = (e.loaded / e.total * 100) + '%'; };
    xhr.onload = () => {
      if (xhr.status === 200) { fill.style.width = '100%'; status.className = 'ok'; status.textContent = 'Sent. It will show up in Meetings on your PC.'; }
      else { status.className = 'err'; status.textContent = 'Failed (' + xhr.status + '): ' + xhr.responseText; }
      resolve();
    };
    xhr.onerror = () => { status.className = 'err'; status.textContent = 'Lost connection to the PC. Is it still on this Wi-Fi with "From iPhone" open?'; resolve(); };
    xhr.send(file);
  });
  document.getElementById('files').addEventListener('change', async (e) => {
    for (const file of Array.from(e.target.files)) await upload(file);
    e.target.value = '';
  });
</script>
</body>
</html>`;
