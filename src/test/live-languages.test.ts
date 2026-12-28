import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeSettings } from '../main/settings';
import { CATALOG, LIVE_LANGUAGES_ITEM_ID } from '../main/models/catalog';
import { chooseEngine, type ChooseDeps, type MultiChoice } from '../main/live/choose';
import { NEMOTRON_FILES, NEMOTRON_MULTI_DIR_NAME, NemotronEngine, nemotronLanguage, type LiveEngine, type ReadyInfo } from '../main/live/engines';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { tempDir } from './helpers';

// Live preview in other languages (livePreviewOtherLanguages, off by default): Nemotron 3.5 multilingual instead of
// Whisper pieces when Language isn't English. English keeps the English Nemotron exactly as before.

test('the setting is off by default, and only a real true turns it on', () => {
  assert.equal(DEFAULT_SETTINGS.livePreviewOtherLanguages, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, livePreviewOtherLanguages: 'yes' as unknown as boolean }).livePreviewOtherLanguages, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, livePreviewOtherLanguages: true }).livePreviewOtherLanguages, true);
});

test("Updraft's languages map to Nemotron 3.5's codes", () => {
  assert.equal(nemotronLanguage('es'), 'es');
  assert.equal(nemotronLanguage('de'), 'de');
  assert.equal(nemotronLanguage('ja'), 'ja-JP');
  assert.equal(nemotronLanguage('zh'), 'zh-CN');
  assert.equal(nemotronLanguage('auto'), 'auto');
  assert.equal(nemotronLanguage(' PT '), 'pt');
  assert.equal(nemotronLanguage('xx'), null);
  // Every language in Settings has a code.
  const html = readFileSync(path.join(__dirname, '..', '..', 'static', 'app.html'), 'utf8');
  const select = html.slice(html.indexOf('<select id="language">'), html.indexOf('</select>', html.indexOf('<select id="language">')));
  for (const [, code] of select.matchAll(/<option value="([a-z]+)">/g)) assert.ok(nemotronLanguage(code), code);
});

const ready: ReadyInfo = { provider: 'cuda', loadMs: 900, chunkMs: 560, computeMs: 30, computeMaxMs: 60 };

function rig(patch: Partial<ChooseDeps> & { gpu?: boolean } = {}) {
  const calls: { provider: string; multi: MultiChoice | undefined; args: number }[] = [];
  const pieces = { kind: 'whisper-pieces', label: 'pieces', begin: () => ({ push() {}, stop() {}, cancel() {} }), close: async () => {} } as LiveEngine;
  const deps: ChooseDeps = {
    hasNvidiaGpu: () => patch.gpu ?? true,
    exe: () => '/x/live-engine',
    modelDir: () => '/x/en',
    multiModelDir: () => '/x/multi',
    otherLanguages: () => true,
    cudaDir: () => '/x/cuda',
    startNemotron: async (...a: [string, string | null, MultiChoice?]) => {
      calls.push({ provider: a[0], multi: a[2], args: a.length });
      return { engine: { kind: a[0] === 'cuda' ? 'nemotron-cuda' : 'nemotron-cpu', label: 'n', begin: pieces.begin, close: async () => {} } as LiveEngine, info: { ...ready, provider: a[0] as 'cuda' | 'cpu' } };
    },
    startPieces: async () => pieces,
    ...patch,
  };
  return { deps, calls, pieces };
}

test('off: other languages use Whisper pieces, exactly as before', async () => {
  const r = rig({ language: () => 'es', otherLanguages: () => false });
  const c = await chooseEngine(r.deps);
  assert.equal(c.engine, r.pieces);
  assert.equal(r.calls.length, 0);
  assert.match(c.why, /Nemotron only understands English and the language is set to "es"/);
});

test('on: Spanish gets Nemotron 3.5 in Spanish, on the GPU first', async () => {
  const r = rig({ language: () => 'es' });
  const c = await chooseEngine(r.deps);
  assert.equal(c.engine.kind, 'nemotron-cuda');
  assert.deepEqual(r.calls, [{ provider: 'cuda', multi: { modelDir: '/x/multi', language: 'es' }, args: 3 }]);
  assert.match(c.why, /Nemotron 3\.5 \(es\), NVIDIA GPU/);
});

test('on, no NVIDIA GPU: Nemotron 3.5 on the CPU if it keeps up', async () => {
  const r = rig({ language: () => 'ja', gpu: false });
  const c = await chooseEngine(r.deps);
  assert.equal(c.engine.kind, 'nemotron-cpu');
  assert.deepEqual(r.calls.map((x) => [x.provider, x.multi?.language]), [['cpu', 'ja-JP']]);
});

test('on, but not downloaded or an unknown language: Whisper pieces, and it says why', async () => {
  const missing = rig({ language: () => 'es', multiModelDir: () => null });
  const a = await chooseEngine(missing.deps);
  assert.equal(a.engine, missing.pieces);
  assert.match(a.why, /Nemotron 3\.5 is not installed \(download Live Preview, other languages/);
  const unknown = rig({ language: () => 'xx' });
  const b = await chooseEngine(unknown.deps);
  assert.equal(b.engine, unknown.pieces);
  assert.match(b.why, /doesn't know the language "xx"/);
  assert.equal(missing.calls.length + unknown.calls.length, 0);
});

test('English always starts the English model the old way, with the setting on or off', async () => {
  for (const on of [true, false]) {
    const r = rig({ language: () => 'en', otherLanguages: () => on });
    const c = await chooseEngine(r.deps);
    assert.equal(c.engine.kind, 'nemotron-cuda');
    assert.deepEqual(r.calls, [{ provider: 'cuda', multi: undefined, args: 2 }]);
    assert.match(c.why, /^NVIDIA GPU:/);
  }
});

test('the engine is started with --lang only for the multilingual model', { skip: process.platform === 'win32' ? 'uses a script as the engine' : false }, async (t) => {
  const dir = tempDir(t);
  const argsFile = path.join(dir, 'args.json');
  const exe = path.join(dir, 'live-engine');
  writeFileSync(
    exe,
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'ready', provider: 'cpu', loadMs: 1, chunkMs: 560, computeMs: 5, computeMaxMs: 9 }));
setInterval(() => {}, 1000);
`,
  );
  chmodSync(exe, 0o755);
  const multi = new NemotronEngine({ exe, modelDir: '/m', provider: 'cpu', threads: 2, language: 'es' });
  t.after(() => multi.close());
  await multi.start();
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['--model', '/m', '--provider', 'cpu', '--threads', '2', '--lang', 'es']);
  assert.equal(multi.label, 'Nemotron 3.5 (es) on the CPU');
  await multi.close();
  const english = new NemotronEngine({ exe, modelDir: '/e', provider: 'cpu', threads: 2 });
  t.after(() => english.close());
  await english.start();
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['--model', '/e', '--provider', 'cpu', '--threads', '2']);
  assert.equal(english.label, 'Nemotron on the CPU');
});

test('the catalog item is the folder the engine looks in, pinned, with the OpenMDW notice', () => {
  const item = CATALOG.find((i) => i.id === LIVE_LANGUAGES_ITEM_ID)!;
  assert.ok(item);
  assert.deepEqual(item.platforms.sort(), ['darwin', 'win32']);
  assert.deepEqual(item.present.map((p) => p.path), NEMOTRON_FILES.map((f) => `${NEMOTRON_MULTI_DIR_NAME}/${f}`));
  assert.ok(item.files.every((f) => f.to.startsWith(`${NEMOTRON_MULTI_DIR_NAME}/`) && /\/resolve\/664cc742197053fa11afd12f5100749fb8000181\//.test(f.url)));
  assert.match(item.notice!.text, /OpenMDW License 1\.1/);
});
