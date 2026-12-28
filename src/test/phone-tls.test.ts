import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import tls from 'node:tls';
import { PhoneTransfer } from '../main/clipboard/phone';
import { PhoneUpload } from '../main/meetings/phone-upload';
import { sessionCertificate } from '../main/phone-tls';

test('the one-time certificate names these addresses, is short-lived, and each one is different', () => {
  const now = new Date();
  const { cert, key } = sessionCertificate(['192.168.1.20', '10.0.0.5'], now);
  const x = new X509Certificate(cert);
  assert.equal(x.checkIP('192.168.1.20'), '192.168.1.20');
  assert.equal(x.checkIP('10.0.0.5'), '10.0.0.5');
  assert.equal(x.checkIP('192.168.1.21'), undefined);
  assert.ok(x.verify(x.publicKey), 'it signed itself correctly');
  assert.equal(x.ca, false);
  assert.ok(new Date(x.validTo).getTime() - new Date(x.validFrom).getTime() <= 2 * 24 * 60 * 60_000 + 1000);
  assert.ok(new Date(x.validFrom) < now && new Date(x.validTo) > now);
  assert.match(key, /PRIVATE KEY/);
  assert.notEqual(new X509Certificate(sessionCertificate(['192.168.1.20']).cert).fingerprint256, x.fingerprint256);
});

test('openssl, a separate implementation, reads the certificate as well-formed', { skip: process.platform === 'win32' ? 'no openssl to compare with' : false }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-tls-'));
  try {
    const file = path.join(dir, 'cert.pem');
    writeFileSync(file, sessionCertificate(['192.168.1.20']).cert);
    const r = spawnSync('/usr/bin/openssl', ['x509', '-in', file, '-noout', '-text'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /IP Address:192\.168\.1\.20/);
    assert.match(r.stdout, /TLS Web Server Authentication/);
    assert.match(r.stdout, /ecdsa-with-SHA256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The certificate a page actually presents, and that the connection is encrypted with it. */
function presented(url: URL): Promise<{ cert: tls.PeerCertificate; protocol: string | null }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: false }, () => {
      resolve({ cert: socket.getPeerCertificate(), protocol: socket.getProtocol() });
      socket.end();
    });
    socket.on('error', reject);
  });
}

/** Trying the old unencrypted way gets no page, and so nothing with the secret in it comes back. */
function plainRequest(url: URL): Promise<number | 'refused'> {
  return new Promise((resolve) => {
    const req = http.get({ host: url.hostname, port: Number(url.port), path: url.pathname }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.setTimeout(1500, () => req.destroy());
    req.on('error', () => resolve('refused'));
  });
}

for (const [name, open] of [
  ['clipboard', async () => {
    const page = new PhoneTransfer({ offer: () => null, received: () => {}, addresses: () => ['127.0.0.1'], host: '127.0.0.1' });
    return { url: (await page.start()).url!, stop: () => page.stop() };
  }],
  ['meetings', async () => {
    const page = new PhoneUpload(mkdtempSync(path.join(os.tmpdir(), 'updraft-tls-')), { addresses: () => ['127.0.0.1'], host: '127.0.0.1' });
    return { url: (await page.start()).url!, stop: () => page.stop() };
  }],
] as const) {
  test(`${name} phone page: an https link, encrypted with a modern protocol, and no unencrypted way in`, async (t) => {
    const { url, stop } = await open();
    t.after(stop);
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'https:');
    const { cert, protocol } = await presented(parsed);
    assert.match(protocol ?? '', /^TLSv1\.[23]$/);
    assert.match(String(cert.subject.CN), /Updraft/);
    assert.equal(await plainRequest(parsed), 'refused');
  });
}
