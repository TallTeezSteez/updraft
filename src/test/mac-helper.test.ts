import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseHotkey } from '../main/keys';

// Only where the Mac helper exists (npm run build:helper:mac). None of these press keys or touch the clipboard.
const HELPER = path.join(__dirname, '..', '..', 'helper', 'target', 'release', 'updraft-helper');
const skip = process.platform !== 'darwin' || !existsSync(HELPER) ? 'needs the Mac helper' : false;

test('Mac keys report the same numbers as the hotkeys that name them', { skip }, () => {
  const map = new Map((JSON.parse(execFileSync(HELPER, ['--print-keymap'], { encoding: 'utf8' })) as { mac: number; vk: number }[]).map((k) => [k.mac, k.vk]));
  const cases: [string, number][] = [['RAlt', 61], ['LAlt', 58], ['F5', 96], ['RCtrl', 62], ['LCtrl', 59], ['RShift', 60], ['LShift', 56], ['Escape', 53], ['Space', 49], ['V', 9], ['M', 46], ['F13', 105], ['1', 18], ['LWin', 55], ['RWin', 54]];
  for (const [name, mac] of cases) assert.equal(map.get(mac), parseHotkey(name).groups[0][0], name);
  assert.equal(new Set(map.keys()).size, map.size);
});

test('the helper answers on its pipes and exits when told to', { skip }, async () => {
  const proc = spawn(HELPER, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  proc.stdout.setEncoding('utf8');
  const lines = (type: string) => out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>).filter((m) => m.type === type);
  proc.stdout.on('data', (c: string) => { out += c; });
  const until = async (test: () => boolean) => {
    for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(test(), `no reply; got: ${out}`);
  };
  proc.stdin.write('{"type":"ping","id":"a"}\n');
  await until(() => lines('pong').length === 1);
  assert.equal(lines('pong')[0].id, 'a');
  proc.stdin.write('this is not json\n{"type":"getForeground","id":"b"}\n');
  await until(() => lines('foreground').length === 1);
  const exited = new Promise<number | null>((resolve) => proc.on('exit', resolve));
  proc.stdin.write('{"type":"shutdown"}\n');
  assert.equal(await exited, 0);
});
