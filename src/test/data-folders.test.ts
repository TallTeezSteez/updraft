import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync as readdirSyncReal, readFileSync, renameSync as renameSyncReal, rmdirSync as rmdirSyncReal, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { describeMoves, folderPairs, moveAppData, moveDataFolders, moveDot, moveOnce, otherCopyRunning, type MoveFs } from '../main/data-folders';
import { APP_DATA_MARKERS, dotPiece, followMove, holdsAppData, pickAppData, pickFolder } from '../main/folder-rule';
import { dataFolder } from '../bench/args';

function tmp(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'updraft-folders-'));
}

/** A pretend file system for the cases that need a rename to fail. */
function fakeFs(over: Partial<MoveFs>): MoveFs {
  return { existsSync: () => false, renameSync: () => {}, readdirSync: () => [], rmdirSync: () => {}, ...over };
}

function paths(root: string) {
  return { appData: path.join(root, 'AppData'), home: root, documents: path.join(root, 'Documents') };
}

test('first start after the update: every old folder moves, with its files, and nothing is copied', () => {
  const root = tmp();
  try {
    const p = paths(root);
    mkdirSync(path.join(p.appData, 'wisper-clone', 'history'), { recursive: true });
    writeFileSync(path.join(p.appData, 'wisper-clone', 'settings.json'), '{"hotkey":"RightAlt"}');
    mkdirSync(path.join(root, '.wisper-clone', 'whisper', 'models'), { recursive: true });
    writeFileSync(path.join(root, '.wisper-clone', 'whisper', 'models', 'ggml-base.en.bin'), 'model');
    mkdirSync(path.join(root, 'Wisper Clone Meetings', '2026-11-11 Teams'), { recursive: true });

    const r = moveDataFolders(p, { move: true });
    assert.equal(r.userData, path.join(p.appData, 'updraft'));
    assert.deepEqual(
      r.moves.map((m) => m.result),
      ['moved', 'moved', 'moved', 'none'],
    );
    assert.equal(readFileSync(path.join(p.appData, 'updraft', 'settings.json'), 'utf8'), '{"hotkey":"RightAlt"}');
    assert.ok(existsSync(path.join(root, '.updraft', 'whisper', 'models', 'ggml-base.en.bin')));
    assert.ok(existsSync(path.join(root, 'Updraft Meetings', '2026-11-11 Teams')));
    for (const old of [path.join(p.appData, 'wisper-clone'), path.join(root, '.wisper-clone'), path.join(root, 'Wisper Clone Meetings')]) {
      assert.ok(!existsSync(old), `${old} is gone (renamed, not copied)`);
    }
    assert.equal(describeMoves(r.moves).length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('every start after that: nothing to do, nothing logged', () => {
  const root = tmp();
  try {
    const p = paths(root);
    mkdirSync(path.join(p.appData, 'updraft'), { recursive: true });
    mkdirSync(path.join(root, '.updraft'));
    const r = moveDataFolders(p, { move: true });
    assert.equal(r.userData, path.join(p.appData, 'updraft'));
    assert.deepEqual(
      r.moves.map((m) => m.result),
      ['already', 'already', 'none', 'none'],
    );
    assert.deepEqual(describeMoves(r.moves), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a brand-new install (a fresh Mac, say) just uses the new names', () => {
  const root = tmp();
  try {
    const r = moveDataFolders(paths(root), { move: true });
    assert.equal(r.userData, path.join(root, 'AppData', 'updraft'));
    assert.ok(r.moves.every((m) => m.result === 'none'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a move that fails (a file is open) keeps using the old folder and logs why', () => {
  const fs = fakeFs({
    existsSync: (p) => p.includes('wisper-clone'),
    renameSync: () => {
      throw new Error('EBUSY: resource busy or locked');
    },
  });
  const m = moveOnce('/h/.wisper-clone', '/h/.updraft', fs);
  assert.equal(m.result, 'failed');
  assert.equal(m.use, '/h/.wisper-clone');
  assert.match(describeMoves([m])[0], /couldn't move .*EBUSY.*try again next start/);
});

test('a meetings folder under both names: the new one wins, the old one is never touched or merged', () => {
  let renamed = false;
  const fs = fakeFs({ existsSync: () => true, renameSync: () => (renamed = true) });
  const m = moveOnce('/h/.wisper-clone', '/h/.updraft', fs);
  assert.equal(m.result, 'both');
  assert.equal(m.use, '/h/.updraft');
  assert.equal(renamed, false);
});

test('a test copy never moves anything, but still finds the right folder', () => {
  let renamed = false;
  const fs = fakeFs({ existsSync: (p) => p.includes('wisper-clone'), renameSync: () => (renamed = true) });
  const r = moveDataFolders({ appData: '/a', home: '/h', documents: '/h/Documents' }, { move: false }, fs);
  assert.equal(renamed, false);
  assert.equal(r.userData, path.join('/a', 'wisper-clone'));
});

test('meetings in Documents (early versions) move where they are', () => {
  const pairs = folderPairs({ appData: '/a', home: '/h', documents: '/h/Docs' });
  assert.deepEqual(
    pairs.meetings.map((m) => [m.from, m.to]),
    [
      [path.join('/h', 'Wisper Clone Meetings'), path.join('/h', 'Updraft Meetings')],
      [path.join('/h/Docs', 'Wisper Clone Meetings'), path.join('/h/Docs', 'Updraft Meetings')],
    ],
  );
});

test('Mac: an older copy still running holds the move until it quits', () => {
  const dir = '/Users/w/Library/Application Support/wisper-clone';
  const readlink = () => 'Jamies-Mac-4242';
  assert.equal(otherCopyRunning(dir, { readlink, alive: (pid) => pid === 4242 }), true);
  assert.equal(otherCopyRunning(dir, { readlink, alive: () => false }), false, 'a stale lock from a crash does not block');
  const noLock = () => {
    throw new Error('ENOENT');
  };
  assert.equal(otherCopyRunning(dir, { readlink: noLock, alive: () => true }), false);
});

test('picking a folder goes by where the data is, not by which name is there', () => {
  assert.equal(pickFolder('/new', '/old', () => false), '/new');
  assert.equal(pickFolder('/new', '/old', (p) => p === '/old'), '/old');
  assert.equal(pickFolder('/new', '/old', () => true), '/new');
  // App data: a new folder with only caches in it is not the data folder.
  const has = (...there: string[]) => (p: string) => there.includes(p);
  assert.equal(pickAppData('/a/updraft', '/a/wisper-clone', has('/a/updraft', '/a/updraft/GPUCache', '/a/updraft/Local State', '/a/wisper-clone'), path.posix.join), '/a/wisper-clone');
  assert.equal(pickAppData('/a/updraft', '/a/wisper-clone', has('/a/updraft', '/a/updraft/settings.json', '/a/wisper-clone'), path.posix.join), '/a/updraft');
  assert.equal(pickAppData('/a/updraft', '/a/wisper-clone', has('/a/updraft'), path.posix.join), '/a/updraft', 'moved, or a new install that has saved nothing yet');
  assert.equal(pickAppData('/a/updraft', '/a/wisper-clone', () => false, path.posix.join), '/a/updraft');
  assert.equal(holdsAppData('/a/updraft', has('/a/updraft/history'), path.posix.join), true);
  // ~/.updraft: each piece on its own, because the folder itself is there on every computer that makes releases.
  const h = (...there: string[]) => (p: string) => there.map((x) => path.join('/h', x)).includes(p);
  assert.equal(dotPiece('whisper', '/h', h('.updraft', '.updraft/release-keys', '.wisper-clone', '.wisper-clone/whisper')), path.join('/h', '.wisper-clone', 'whisper'));
  assert.equal(dotPiece('whisper', '/h', h('.updraft', '.updraft/whisper', '.wisper-clone', '.wisper-clone/live')), path.join('/h', '.updraft', 'whisper'));
  assert.equal(dotPiece('live', '/h', h('.updraft', '.updraft/whisper', '.wisper-clone', '.wisper-clone/live')), path.join('/h', '.wisper-clone', 'live'));
  assert.equal(dotPiece('capture', '/h', () => false), path.join('/h', '.updraft', 'capture'));
});

/** The gaming PC on Nov 12, 2026: both names there, and the new ones nearly empty. */
function gamingPc(root: string) {
  const p = paths(root);
  mkdirSync(path.join(root, '.updraft', 'release-keys'), { recursive: true });
  writeFileSync(path.join(root, '.updraft', 'release-keys', 'daily.pem'), 'key');
  mkdirSync(path.join(root, '.wisper-clone', 'whisper', 'models'), { recursive: true });
  writeFileSync(path.join(root, '.wisper-clone', 'whisper', 'whisper-server.exe'), 'engine');
  mkdirSync(path.join(root, '.wisper-clone', 'live'), { recursive: true });
  mkdirSync(path.join(root, '.wisper-clone', 'capture', 'clips'), { recursive: true });
  mkdirSync(path.join(p.appData, 'updraft', 'GPUCache'), { recursive: true });
  writeFileSync(path.join(p.appData, 'updraft', 'Local State'), 'stray key');
  mkdirSync(path.join(p.appData, 'wisper-clone', 'history'), { recursive: true });
  mkdirSync(path.join(p.appData, 'wisper-clone', 'voice-test'), { recursive: true });
  writeFileSync(path.join(p.appData, 'wisper-clone', 'settings.json'), '{"hotkey":"RightAlt"}');
  writeFileSync(path.join(p.appData, 'wisper-clone', 'Local State'), 'real key');
  return p;
}

test('gaming PC layout, development or test copy: nothing moves and every piece is found where the data is', () => {
  const root = tmp();
  try {
    const p = gamingPc(root);
    const r = moveDataFolders(p, { move: false });
    assert.equal(r.userData, path.join(p.appData, 'wisper-clone'), 'settings come from the folder that has them');
    assert.equal(dotPiece('whisper', root), path.join(root, '.wisper-clone', 'whisper'), 'the speech engine is found');
    assert.equal(dotPiece('live', root), path.join(root, '.wisper-clone', 'live'));
    assert.equal(dotPiece('capture', root), path.join(root, '.wisper-clone', 'capture'));
    // The bench reads the same settings folder as the app.
    const win = process.platform === 'win32';
    assert.equal(dataFolder(win ? { APPDATA: p.appData } : { XDG_CONFIG_HOME: p.appData }, win ? 'win32' : 'linux', root), path.join(p.appData, 'wisper-clone'));
    assert.ok(existsSync(path.join(p.appData, 'updraft', 'GPUCache')), 'nothing was touched');
    assert.deepEqual(describeMoves(r.moves), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gaming PC layout, installed app: the data moves, the stray is set aside, the release key stays put', () => {
  const root = tmp();
  try {
    const p = gamingPc(root);
    const r = moveDataFolders(p, { move: true });
    // App data: moved whole, with its own Local State; the stray is kept under another name.
    assert.equal(r.userData, path.join(p.appData, 'updraft'));
    assert.equal(readFileSync(path.join(p.appData, 'updraft', 'settings.json'), 'utf8'), '{"hotkey":"RightAlt"}');
    assert.equal(readFileSync(path.join(p.appData, 'updraft', 'Local State'), 'utf8'), 'real key', 'saved keys keep their own Local State');
    assert.ok(existsSync(path.join(p.appData, 'updraft', 'history')));
    assert.equal(readFileSync(path.join(p.appData, 'updraft-set-aside', 'Local State'), 'utf8'), 'stray key', 'the stray is renamed, not deleted');
    assert.ok(!existsSync(path.join(p.appData, 'wisper-clone')));
    // ~/.updraft: each piece moved in next to the release key.
    assert.equal(readFileSync(path.join(root, '.updraft', 'release-keys', 'daily.pem'), 'utf8'), 'key');
    assert.ok(existsSync(path.join(root, '.updraft', 'whisper', 'whisper-server.exe')));
    assert.ok(existsSync(path.join(root, '.updraft', 'live')));
    assert.ok(existsSync(path.join(root, '.updraft', 'capture', 'clips')));
    assert.ok(!existsSync(path.join(root, '.wisper-clone')), 'the emptied old folder is gone');
    assert.equal(dotPiece('whisper', root), path.join(root, '.updraft', 'whisper'));
    assert.deepEqual(r.moves[1].pieces, { moved: ['capture', 'live', 'whisper'], kept: [], failed: [] });
    const lines = describeMoves(r.moves);
    assert.ok(lines.some((l) => /renamed to .*updraft-set-aside \(safe to delete\)/.test(l)));
    assert.ok(lines.some((l) => /moved capture, live, whisper from/.test(l)));
    // The next start has nothing left to do.
    const again = moveDataFolders(p, { move: true });
    assert.deepEqual(
      again.moves.map((m) => m.result),
      ['already', 'already', 'none', 'none'],
    );
    assert.equal(again.userData, path.join(p.appData, 'updraft'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('app data: an empty leftover folder is just removed; real data under both names is never merged', () => {
  const root = tmp();
  try {
    const from = path.join(root, 'wisper-clone');
    const to = path.join(root, 'updraft');
    mkdirSync(from);
    writeFileSync(path.join(from, 'settings.json'), 'old');
    mkdirSync(to);
    const m = moveAppData(from, to);
    assert.equal(m.result, 'moved');
    assert.equal(m.setAside, undefined);
    assert.equal(readFileSync(path.join(to, 'settings.json'), 'utf8'), 'old');
    // Both hold data (an older version was run again after the move): the new one is used, nothing is touched.
    mkdirSync(from);
    writeFileSync(path.join(from, 'settings.json'), 'from a downgrade');
    const both = moveAppData(from, to);
    assert.equal(both.result, 'both');
    assert.equal(both.use, to);
    assert.equal(readFileSync(path.join(to, 'settings.json'), 'utf8'), 'old');
    assert.equal(readFileSync(path.join(from, 'settings.json'), 'utf8'), 'from a downgrade');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('app data: a second stray gets its own name, and a stray that can\'t be set aside leaves the old folder in use', () => {
  const root = tmp();
  try {
    const from = path.join(root, 'wisper-clone');
    const to = path.join(root, 'updraft');
    mkdirSync(path.join(from, 'history'), { recursive: true });
    mkdirSync(path.join(to, 'GPUCache'), { recursive: true });
    mkdirSync(path.join(root, 'updraft-set-aside'));
    const m = moveAppData(from, to);
    assert.equal(m.result, 'moved');
    assert.equal(m.setAside, path.join(root, 'updraft-set-aside-2'));
    assert.ok(existsSync(path.join(root, 'updraft-set-aside-2', 'GPUCache')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const locked = fakeFs({
    existsSync: (p) => p === '/a/wisper-clone' || p === '/a/updraft',
    rmdirSync: () => {
      throw new Error('ENOTEMPTY');
    },
    renameSync: () => {
      throw new Error('EBUSY: locked');
    },
  });
  const m = moveAppData('/a/wisper-clone', '/a/updraft', locked);
  assert.equal(m.result, 'failed');
  assert.equal(m.use, '/a/wisper-clone');
  assert.match(describeMoves([m])[0], /couldn't move .*couldn't be set aside.*try again next start/);
});

test('~/.updraft piece by piece: a piece that is in use stays, is still found, and moves next start', () => {
  const root = tmp();
  try {
    const from = path.join(root, '.wisper-clone');
    const to = path.join(root, '.updraft');
    mkdirSync(path.join(to, 'release-keys'), { recursive: true });
    mkdirSync(path.join(from, 'whisper'), { recursive: true });
    mkdirSync(path.join(from, 'live'), { recursive: true });
    const real: MoveFs = { existsSync, renameSync: (a, b) => renameSyncReal(a, b), readdirSync: (d) => readdirSyncReal(d), rmdirSync: (d) => rmdirSyncReal(d) };
    const busy: MoveFs = {
      ...real,
      renameSync: (a, b) => {
        if (a.endsWith('whisper')) throw new Error('EBUSY: whisper-server.exe is running');
        real.renameSync(a, b);
      },
    };
    const first = moveDot(from, to, busy);
    assert.equal(first.result, 'failed');
    assert.deepEqual(first.pieces, { moved: ['live'], kept: [], failed: ['whisper'] });
    assert.equal(dotPiece('whisper', root), path.join(from, 'whisper'), 'dictation still finds its engine');
    assert.equal(dotPiece('live', root), path.join(to, 'live'));
    assert.match(describeMoves([first]).join('\n'), /couldn't move whisper out of .*EBUSY.*try again next start/);
    const second = moveDot(from, to, real);
    assert.equal(second.result, 'moved');
    assert.ok(!existsSync(from));
    assert.equal(dotPiece('whisper', root), path.join(to, 'whisper'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('~/.updraft piece by piece: a piece already at the new place is left alone in the old one', () => {
  const root = tmp();
  try {
    const from = path.join(root, '.wisper-clone');
    const to = path.join(root, '.updraft');
    mkdirSync(path.join(to, 'whisper', 'models'), { recursive: true });
    mkdirSync(path.join(from, 'whisper', 'models'), { recursive: true });
    mkdirSync(path.join(from, 'capture'), { recursive: true });
    const m = moveDot(from, to);
    assert.equal(m.result, 'both');
    assert.deepEqual(m.pieces, { moved: ['capture'], kept: ['whisper'], failed: [] });
    assert.ok(existsSync(path.join(from, 'whisper', 'models')), 'never merged, never deleted');
    assert.match(describeMoves([m]).join('\n'), /whisper already in .*left alone/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an empty piece already in ~/.updraft (a setup script made it) doesn\'t hide the real one, and gets replaced', () => {
  const root = tmp();
  try {
    const from = path.join(root, '.wisper-clone');
    const to = path.join(root, '.updraft');
    mkdirSync(path.join(to, 'whisper'), { recursive: true });
    mkdirSync(path.join(from, 'whisper'), { recursive: true });
    writeFileSync(path.join(from, 'whisper', 'whisper-server.exe'), 'engine');
    assert.equal(dotPiece('whisper', root), path.join(from, 'whisper'), 'before the move: the one with the engine');
    const m = moveDot(from, to);
    assert.equal(m.result, 'moved');
    assert.ok(existsSync(path.join(to, 'whisper', 'whisper-server.exe')));
    assert.equal(dotPiece('whisper', root), path.join(to, 'whisper'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a stray app data folder with only logs in it (a newer build ran once) is still a stray', () => {
  const root = tmp();
  try {
    const p = gamingPc(root);
    mkdirSync(path.join(p.appData, 'updraft', 'logs'));
    writeFileSync(path.join(p.appData, 'updraft', 'logs', 'main.log'), 'x');
    assert.equal(moveDataFolders(p, { move: false }).userData, path.join(p.appData, 'wisper-clone'));
    const r = moveDataFolders(p, { move: true });
    assert.equal(r.moves[0].result, 'moved');
    assert.equal(readFileSync(path.join(p.appData, 'updraft', 'settings.json'), 'utf8'), '{"hotkey":"RightAlt"}');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the training scripts\' copy of the rule lists the same marker files as the app', () => {
  const py = readFileSync(path.join(__dirname, '..', '..', 'training', 'common.py'), 'utf8');
  const list = /APP_DATA_MARKERS = \(([^)]*)\)/.exec(py)?.[1] ?? '';
  assert.deepEqual([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]), APP_DATA_MARKERS);
});

test('the scripts\' copy of the rule gives the same answers as the app\'s', async () => {
  const scripts = (await import(path.join(__dirname, '..', '..', 'scripts', 'data-folders.mjs'))) as {
    APP_DATA_MARKERS: string[];
    pickAppData(n: string, o: string, exists: (p: string) => boolean): string;
    dotPiece(piece: string, home: string, exists: (p: string) => boolean): string;
    appDataFolder(platform: string, env: Record<string, string>, home: string, exists: (p: string) => boolean): string;
  };
  assert.deepEqual(scripts.APP_DATA_MARKERS, APP_DATA_MARKERS);
  const root = tmp();
  try {
    const p = gamingPc(root);
    assert.equal(scripts.dotPiece('whisper', root, existsSync), dotPiece('whisper', root));
    assert.equal(scripts.dotPiece('capture', root, existsSync), dotPiece('capture', root));
    assert.equal(scripts.appDataFolder('linux', { XDG_CONFIG_HOME: p.appData }, root, existsSync), path.join(p.appData, 'wisper-clone'));
    assert.equal(scripts.pickAppData(path.join(p.appData, 'updraft'), path.join(p.appData, 'wisper-clone'), existsSync), pickAppData(path.join(p.appData, 'updraft'), path.join(p.appData, 'wisper-clone')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('paths saved before the move (voice capture clips, a chosen meetings folder) follow it', () => {
  const pairs = [{ from: '/h/.wisper-clone', to: '/h/.updraft' }];
  const moved = (p: string) => p === '/h/.updraft';
  assert.equal(followMove('/h/.wisper-clone/capture/clips/2026-11-11/a.wav', pairs, moved), path.join('/h/.updraft', 'capture/clips/2026-11-11/a.wav'));
  assert.equal(followMove('/h/.wisper-clone', pairs, moved), '/h/.updraft');
  // Not moved yet: unchanged.
  assert.equal(followMove('/h/.wisper-clone/capture/a.wav', pairs, () => true), '/h/.wisper-clone/capture/a.wav');
  // Half moved (one piece went, another was in use): each path goes where its file is.
  const half = (p: string) => ['/h/.wisper-clone', '/h/.updraft', '/h/.wisper-clone/whisper/x.bin', path.join('/h/.updraft', 'capture/a.wav')].includes(p);
  assert.equal(followMove('/h/.wisper-clone/capture/a.wav', pairs, half), path.join('/h/.updraft', 'capture/a.wav'));
  assert.equal(followMove('/h/.wisper-clone/whisper/x.bin', pairs, half), '/h/.wisper-clone/whisper/x.bin');
  // Somewhere else, or only a look-alike name: unchanged.
  assert.equal(followMove('/h/Music/a.wav', pairs, moved), '/h/Music/a.wav');
  assert.equal(followMove('/h/.wisper-clone-backup/a.wav', pairs, moved), '/h/.wisper-clone-backup/a.wav');
  // Windows: any letter case.
  const win = [{ from: 'C:\\Users\\w\\.wisper-clone', to: 'C:\\Users\\w\\.updraft' }];
  const winMoved = (p: string) => p === 'C:\\Users\\w\\.updraft';
  assert.equal(followMove('c:\\users\\w\\.wisper-clone\\capture\\a.wav', win, winMoved), path.join('C:\\Users\\w\\.updraft', 'capture\\a.wav'));
});
