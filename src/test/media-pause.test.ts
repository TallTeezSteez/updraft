import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { MainToHelper } from '../shared/helper-protocol';
import { MediaPauser, type MediaControl, type MediaHooks } from '../shared/media-pause';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { DictationController } from '../main/dictation';
import { Helper } from '../main/helper';
import { normalizeSettings } from '../main/settings';
import { captureConsole, dictationRig, drain, holdHotkey } from './helpers';

const repo = path.join(__dirname, '..', '..');
/** A repo file with its line endings as "\n" (a Windows checkout has "\r\n"). */
const read = (...parts: string[]) => readFileSync(path.join(repo, ...parts), 'utf8').replace(/\r\n/g, '\n');

/** Records what would go to the helper, in order. */
function control(): MediaControl & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    pause: (id) => sent.push(`pause ${id}`),
    stop: (id) => sent.push(`stop ${id}`),
    resume: (ids) => sent.push(`resume ${ids.join(',')}`),
  };
}

test('media: off sends nothing and gives no id', () => {
  const c = control();
  const m = new MediaPauser(c, () => false);
  const id = m.keyDown();
  assert.equal(id, null);
  m.keyUp(id);
  m.done(id);
  assert.deepEqual(c.sent, []);
});

test('media: one dictation pauses at key down, stops pausing at key up, plays again when done', () => {
  const c = control();
  const m = new MediaPauser(c, () => true);
  const id = m.keyDown();
  assert.equal(id, 'm1');
  assert.deepEqual(c.sent, ['pause m1']);
  m.keyUp(id);
  assert.deepEqual(c.sent, ['pause m1', 'stop m1']);
  m.done(id);
  assert.deepEqual(c.sent, ['pause m1', 'stop m1', 'resume m1']);
  assert.equal(m.active, 0);
});

test('media: an older dictation finishing never plays media again while a newer one is going', () => {
  const c = control();
  const m = new MediaPauser(c, () => true);
  const a = m.keyDown();
  m.keyUp(a);
  const b = m.keyDown(); // a is still being transcribed
  m.done(a);
  assert.ok(!c.sent.some((s) => s.startsWith('resume')), c.sent.join(' | '));
  m.keyUp(b);
  m.done(b);
  assert.equal(c.sent.at(-1), 'resume m1,m2', 'both are played again together, after the newest is done');
  assert.equal(c.sent.filter((s) => s.startsWith('resume')).length, 1);
});

test('media: the newer one finishing first still waits for the older one', () => {
  const c = control();
  const m = new MediaPauser(c, () => true);
  const a = m.keyDown();
  m.keyUp(a);
  const b = m.keyDown();
  m.keyUp(b);
  m.done(b);
  assert.ok(!c.sent.some((s) => s.startsWith('resume')));
  m.done(a);
  assert.equal(c.sent.at(-1), 'resume m2,m1');
});

test('media: done twice, unknown ids and null ids are ignored', () => {
  const c = control();
  const m = new MediaPauser(c, () => true);
  const id = m.keyDown();
  m.done(id);
  m.done(id);
  m.done('m99');
  m.keyUp('m99');
  m.done(null);
  m.keyUp(null);
  assert.deepEqual(c.sent, ['pause m1', 'resume m1']);
});

test('media: turning the setting off mid-dictation still plays back what was paused', () => {
  const c = control();
  let on = true;
  const m = new MediaPauser(c, () => on);
  const id = m.keyDown();
  on = false;
  m.keyUp(id);
  m.done(id);
  assert.deepEqual(c.sent, ['pause m1', 'stop m1', 'resume m1']);
  assert.equal(m.keyDown(), null);
});

test('media: a helper problem never reaches the dictation', async () => {
  const broken: MediaControl = {
    pause: () => {
      throw new Error('pipe closed');
    },
    stop: () => {
      throw new Error('pipe closed');
    },
    resume: () => {
      throw new Error('pipe closed');
    },
  };
  const m = new MediaPauser(broken, () => true);
  const lines = await captureConsole(async () => {
    const id = m.keyDown();
    m.keyUp(id);
    m.done(id);
  });
  assert.ok(lines.some((l) => l.includes('[media] pipe closed')));
  assert.equal(m.active, 0);
});

test('media: the setting is off by default and needs a real true', () => {
  assert.equal(DEFAULT_SETTINGS.pauseMediaWhileDictating, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, pauseMediaWhileDictating: 'yes' as unknown as boolean }).pauseMediaWhileDictating, false);
  assert.equal(normalizeSettings({ ...DEFAULT_SETTINGS, pauseMediaWhileDictating: true }).pauseMediaWhileDictating, true);
});

/** Media hooks that note what the dictation was doing at each call. */
function spyHooks(rig: ReturnType<typeof dictationRig>, on = true): MediaHooks & { events: string[] } {
  const events: string[] = [];
  const m = new MediaPauser({ pause: (id) => events.push(`pause ${id}`), stop: (id) => events.push(`stop ${id}`), resume: (ids) => events.push(`resume ${ids.join(',')} after ${rig.inserter.pastes.length} paste(s)`) }, () => on);
  return {
    events,
    keyDown: () => {
      events.push('keyDown');
      return m.keyDown();
    },
    keyUp: (id) => m.keyUp(id),
    done: (id) => m.done(id),
  };
}

async function dictate(s: Partial<Settings>, setup: (rig: ReturnType<typeof dictationRig>) => MediaHooks & { events: string[] }, ms = 350) {
  const rig = dictationRig(s);
  const media = setup(rig);
  rig.deps.media = media;
  const controller = new DictationController(rig.deps);
  await captureConsole(async () => {
    await holdHotkey(controller, rig.deps.settings(), ms);
    await drain(controller);
  });
  return { rig, media, controller };
}

test('dictation: media is paused after the mic is asked to open, and played again after the paste', async () => {
  let micAsked = false;
  const { media } = await dictate({}, (rig) => {
    const start = rig.recorder.start.bind(rig.recorder);
    rig.recorder.start = () => {
      micAsked = true;
      return start();
    };
    const hooks = spyHooks(rig);
    const keyDown = hooks.keyDown;
    hooks.keyDown = () => {
      assert.ok(micAsked, 'the mic is asked to open first');
      return keyDown();
    };
    return hooks;
  });
  assert.deepEqual(media.events, ['keyDown', 'pause m1', 'stop m1', 'resume m1 after 1 paste(s)']);
});

test('dictation: a tap too short to keep still plays media again', async () => {
  const { media, rig } = await dictate({}, (r) => spyHooks(r), 50);
  assert.deepEqual(rig.inserter.pastes, []);
  assert.deepEqual(media.events, ['keyDown', 'pause m1', 'stop m1', 'resume m1 after 0 paste(s)']);
});

test('dictation: a failed transcription still plays media again', async () => {
  const { media } = await dictate({}, (r) => {
    r.stt.results.push(new Error('engine crashed'));
    return spyHooks(r);
  });
  assert.deepEqual(media.events, ['keyDown', 'pause m1', 'stop m1', 'resume m1 after 0 paste(s)']);
});

test('dictation: hooks that throw never stop the dictation', async () => {
  const { rig } = await dictate({}, () => ({
    events: [],
    keyDown: () => {
      throw new Error('boom');
    },
    keyUp: () => {
      throw new Error('boom');
    },
    done: () => {
      throw new Error('boom');
    },
  }));
  assert.equal(rig.inserter.pastes.length, 1);
});

test('dictation: with the setting off, the helper hears nothing', async () => {
  const { media, rig } = await dictate({}, (r) => spyHooks(r, false));
  assert.deepEqual(media.events, ['keyDown']);
  assert.equal(rig.inserter.pastes.length, 1);
});

test('helper: the media messages it sends, and replies are logged as counts only', async () => {
  const h = new Helper('not-started');
  const sent: MainToHelper[] = [];
  h.send = (msg) => {
    sent.push(msg);
    return true;
  };
  h.mediaPause('m1');
  h.mediaStop('m1');
  h.mediaResume(['m1', 'm2']);
  assert.deepEqual(sent, [
    { type: 'mediaPause', id: 'm1' },
    { type: 'mediaStop', id: 'm1' },
    { type: 'mediaResume', ids: ['m1', 'm2'] },
  ]);
  const feed = (h as unknown as { onData(chunk: string): void }).onData.bind(h);
  const lines = await captureConsole(async () => {
    feed('{"type":"mediaPaused","id":"m1","count":2}\n{"type":"mediaResumed","ids":["m1"],"count":0}\n');
  });
  assert.deepEqual(lines.filter((l) => l.includes('[media]')), ['[media] paused 2 player(s)']);
});

test('helpers: Windows and Mac both understand the three media messages', () => {
  const rust = read('helper', 'src', 'main.rs');
  for (const v of ['MediaPause { id: String }', 'MediaStop { id: String }', 'MediaResume { ids: Vec<String> }']) assert.ok(rust.includes(v), v);
  const cargo = read('helper', 'Cargo.toml');
  assert.match(cargo, /windows = \{ version = "0\.62", features = \["Foundation", "Media_Control"\] \}/);
  const lock = read('helper', 'Cargo.lock');
  assert.match(lock, /name = "windows"\nversion = "0\.62\./, 'Cargo.lock has the windows crate');
  const swift = read('helper', 'mac', 'main.swift');
  for (const c of ['case "mediaPause":', 'case "mediaStop":', 'case "mediaResume":']) assert.ok(swift.includes(c), c);
  const mac = read('helper', 'mac', 'Media.swift');
  assert.ok(mac.includes('"com.apple.Music"') && mac.includes('"com.spotify.client"'));
  assert.ok(read('scripts', 'package-mac.mjs').includes('NSAppleEventsUsageDescription'));
});

test('settings: the switch is in Speaking', () => {
  const html = read('static', 'app.html');
  const at = html.indexOf('id="pause-media"');
  assert.ok(at > 0);
  const sections = [...html.slice(0, at).matchAll(/<section class="setgroup[^"]*" data-section="([a-z]+)"/g)];
  assert.equal(sections.at(-1)?.[1], 'speaking');
});
