// Languages other than English: English-only models (.en) get swapped for one that understands the language.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseEngine } from '../main/live/choose';
import type { LiveEngine } from '../main/live/engines';
import { CATALOG } from '../main/models/catalog';
import {
  fastModelFor,
  isEnglishOnlyModel,
  languageNote,
  modelForLanguage,
  modelLabel,
  recommendModelFor,
} from '../shared/models';

const ALL = ['large-v3-turbo-q5_0', 'small.en', 'base.en', 'small', 'base'];

test('English is never changed', () => {
  for (const req of ['base.en', 'small.en', 'large-v3-turbo-q5_0', 'base', null]) {
    const c = modelForLanguage('en', req, ALL);
    assert.equal(c.swapped, false);
    assert.equal(c.missing, false);
    assert.equal(c.id, req ?? 'large-v3-turbo-q5_0');
  }
  // The old best-installed order still wins for English.
  assert.equal(modelForLanguage('en', null, ['base', 'base.en']).id, 'base.en');
});

test('English-only models are spotted, by name or file path', () => {
  assert.equal(isEnglishOnlyModel('base.en'), true);
  assert.equal(isEnglishOnlyModel('C:\\models\\ggml-small.en.bin'), true);
  assert.equal(isEnglishOnlyModel('/x/ggml-base.bin'), false);
  assert.equal(isEnglishOnlyModel('large-v3-turbo-q5_0'), false);
});

test('Spanish swaps an English-only model for its twin, keeping the speed', () => {
  assert.deepEqual(modelForLanguage('es', 'base.en', ALL), { id: 'base', swapped: true, missing: false });
  assert.deepEqual(modelForLanguage('es', 'small.en', ALL), { id: 'small', swapped: true, missing: false });
  // No twin: the next closest that's installed.
  assert.equal(modelForLanguage('es', 'base.en', ['base.en', 'large-v3-turbo-q5_0']).id, 'large-v3-turbo-q5_0');
  assert.equal(modelForLanguage('es', 'small.en', ['small.en', 'base']).id, 'base');
});

test('a model that already knows many languages is kept', () => {
  assert.deepEqual(modelForLanguage('es', 'large-v3-turbo-q5_0', ALL), { id: 'large-v3-turbo-q5_0', swapped: false, missing: false });
  assert.deepEqual(modelForLanguage('fr', '/x/ggml-medium.bin', ALL), { id: '/x/ggml-medium.bin', swapped: false, missing: false });
});

test('best installed picks a many-language model for Spanish and for auto-detect', () => {
  assert.equal(modelForLanguage('es', null, ALL).id, 'large-v3-turbo-q5_0');
  assert.equal(modelForLanguage('auto', null, ['base.en', 'small']).id, 'small');
  assert.equal(modelForLanguage('auto', null, ['base.en', 'small']).swapped, false);
});

test('nothing installed understands Spanish: keep the old model and say so', () => {
  assert.deepEqual(modelForLanguage('es', 'base.en', ['base.en', 'small.en']), { id: 'base.en', swapped: false, missing: true });
  assert.deepEqual(modelForLanguage('es', null, ['base.en']), { id: 'base.en', swapped: false, missing: true });
});

test('the live preview fast model follows the language', () => {
  assert.equal(fastModelFor('en', ALL), 'base.en');
  assert.equal(fastModelFor('es', ALL), 'base');
  assert.equal(fastModelFor('es', ['small', 'base.en']), 'small');
  assert.equal(fastModelFor('es', ['base.en', 'large-v3-turbo-q5_0']), undefined);
});

test('Settings note under Language', () => {
  assert.equal(languageNote('en', 'base.en', ['base.en']), '');
  assert.equal(languageNote('es', 'large-v3-turbo-q5_0', ALL), '');
  assert.match(languageNote('es', 'base.en', ['base.en']), /Spanish needs a model .* "Fast, any language"/);
  assert.match(languageNote('es', 'base.en', ALL), /English only, so Fast, any language \(base\) is used for Spanish/);
  assert.match(languageNote('auto', 'small.en', ALL), /detecting the language/);
});

test('the many-language models are on the Speech Models page, pinned and named', () => {
  for (const [id, name] of [['base', 'Fast, any language'], ['small', 'Balanced, any language']]) {
    const item = CATALOG.find((i) => i.id === id);
    assert.ok(item, id);
    assert.equal(item.name, name);
    assert.equal(item.selectable, true);
    assert.match(item.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.match(item.files[0].url, /\/ggml-(base|small)\.bin$/);
    assert.equal(modelLabel(id), `${name} (${id})`);
  }
  assert.match(CATALOG.find((i) => i.id === 'base.en')!.description, /English only/);
});

test('the suggested model understands the language', () => {
  const pc = { platform: 'win32', arch: 'x64', ramGb: 8, cores: 4, nvidiaMemoryMb: null };
  assert.equal(recommendModelFor(pc, 'en').id, 'base.en');
  assert.equal(recommendModelFor(pc, 'es').id, 'base');
  assert.equal(recommendModelFor({ ...pc, nvidiaMemoryMb: 16000 }, 'es').id, 'large-v3-turbo-q5_0');
});

test('live dictation skips English-only Nemotron for another language', async () => {
  let nemotronStarted = false;
  const pieces = { kind: 'whisper-pieces' } as unknown as LiveEngine;
  const deps = {
    hasNvidiaGpu: () => true,
    exe: () => '/x/live-engine',
    modelDir: () => '/x/model',
    cudaDir: () => '/x/cuda',
    startNemotron: async () => {
      nemotronStarted = true;
      throw new Error('should not start');
    },
    startPieces: async () => pieces,
  };
  const es = await chooseEngine({ ...deps, language: () => 'es' });
  assert.equal(nemotronStarted, false);
  assert.equal(es.engine, pieces);
  assert.match(es.why, /only understands English/);
  // English still tries Nemotron first.
  await chooseEngine({ ...deps, language: () => 'en' });
  assert.equal(nemotronStarted, true);
});
