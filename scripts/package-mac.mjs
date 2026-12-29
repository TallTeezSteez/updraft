// Builds Updraft.app and the .dmg:   npm run dist:mac
//
//   release/mac-arm64/Updraft.app      the app
//   release/Updraft-<version>-arm64.dmg  drag it into Applications
//
// Bundled inside, so it runs on any Apple Silicon Mac with no developer tools or Homebrew: the keyboard helper, the speech
// engine (Metal), the Fast model (base.en), voice detection, ffmpeg, and the live engine program. Everything else downloads
// on the Speech Models page. It isn't signed by Apple. It's signed with Updraft's own certificate if ~/.updraft-signing has
// one (see mac-signing.mjs), which should let macOS keep its permissions across updates, and ad-hoc if not.
//
// UPDRAFT_BUILD_VERSION builds as another version without touching package.json, for testing an update.
// UPDRAFT_REUSE_ENGINE=1 reuses the speech engine and ffmpeg already built here, to save time on a test build.
// UPDRAFT_TEST_BUILD=1 keeps the debugging switches, so the page checks can drive a packaged copy. Never for release.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { dotPiece } from './data-folders.mjs';
import { fileURLToPath } from 'node:url';
import { writeMcpb } from './build-mcpb.mjs';
import { checkFolder } from './check-installer.mjs';
import { signingIdentity } from './mac-signing.mjs';

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('Build this on an Apple Silicon Mac');

// The speech engine sets this: see setup-whisper-mac.mjs. Electron itself would run on 13.0.
const MINIMUM_MACOS = '13.3';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = require(path.join(repo, 'package.json'));
const version = process.env.UPDRAFT_BUILD_VERSION ?? pkg.version;
const work = path.join(repo, 'build', 'mac');
const stage = path.join(work, 'stage');
const vendor = path.join(work, 'vendor', 'whisper');
const release = path.join(repo, 'release');
const testBuild = process.env.UPDRAFT_TEST_BUILD === '1';

const step = (name) => console.log(`\n== ${name}`);
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: repo, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})`);
}
function copyInto(dir, from, name) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(from, path.join(dir, name ?? path.basename(from)));
}

step('Compile the app');
// Start from an empty dist/, so files from removed features (old tests, old vendor files) never ship.
rmSync(path.join(repo, 'dist'), { recursive: true, force: true });
run(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', '.']);
run(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.renderer.json']);
run(process.execPath, [path.join(repo, 'scripts', 'copy-ort.mjs')]);

step('Icon');
const { drawIconRgba, encodePng } = require(path.join(repo, 'dist', 'main', 'icon.js'));
const iconset = path.join(work, 'Updraft.iconset');
rmSync(iconset, { recursive: true, force: true });
mkdirSync(iconset, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  writeFileSync(path.join(iconset, `icon_${size}x${size}.png`), encodePng(drawIconRgba(size), size));
  writeFileSync(path.join(iconset, `icon_${size}x${size}@2x.png`), encodePng(drawIconRgba(size * 2), size * 2));
}
const icon = path.join(work, 'Updraft.icns');
run('iconutil', ['-c', 'icns', iconset, '-o', icon]);

step('Helper programs');
run(process.execPath, [path.join(repo, 'scripts', 'build-helper-mac.mjs')]);
run(process.execPath, [path.join(repo, 'scripts', 'build-live-mac.mjs')]);

step('Speech engine, ffmpeg and models (built fresh; every download SHA-256 checked)');
// Models you already have are copied in to save a download. Setup checks their hashes either way.
const yourModels = path.join(dotPiece('whisper'), 'models');
const modelsDir = path.join(vendor, 'models');
mkdirSync(modelsDir, { recursive: true });
const BUNDLED_MODEL = 'ggml-base.en.bin';
const from = path.join(yourModels, BUNDLED_MODEL);
if (existsSync(from) && !existsSync(path.join(modelsDir, BUNDLED_MODEL))) copyFileSync(from, path.join(modelsDir, BUNDLED_MODEL));
if (process.env.UPDRAFT_REUSE_ENGINE === '1' && existsSync(path.join(vendor, 'metal', 'Release', 'whisper-server'))) console.log('  reusing what was built before');
else run(process.execPath, [path.join(repo, 'scripts', 'setup-whisper.mjs'), '--model', 'base.en'], { env: { ...process.env, UPDRAFT_WHISPER_DIR: vendor } });

step('Stage the bundled files');
rmSync(stage, { recursive: true, force: true });
copyInto(stage, path.join(repo, 'helper', 'target', 'release', 'updraft-helper'), 'updraft-helper');
copyInto(path.join(stage, 'live-engine'), path.join(repo, 'live-engine', 'target', 'release', 'live-engine'), 'updraft-live');
copyInto(path.join(stage, 'whisper', 'metal', 'Release'), path.join(vendor, 'metal', 'Release', 'whisper-server'));
copyInto(path.join(stage, 'whisper', 'models'), path.join(modelsDir, BUNDLED_MODEL));
for (const name of readdirSync(path.join(vendor, 'vad'))) copyInto(path.join(stage, 'whisper', 'vad'), path.join(vendor, 'vad', name));
copyInto(path.join(stage, 'ffmpeg'), path.join(work, 'vendor', 'ffmpeg', 'ffmpeg'));
writeFileSync(
  path.join(stage, 'THIRD-PARTY.txt'),
  [
    'Updraft bundles:',
    '- whisper.cpp v1.9.5 (MIT), the Whisper base.en model (MIT), and the Silero voice-detection model (MIT): whisper/',
    '- FFmpeg 9.0.2 (LGPL 2.1 or later), built without GPL parts, as a separate program: ffmpeg/. Source: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz',
    '- ONNX Runtime (MIT) via the ort crate (MIT OR Apache-2.0), and parakeet-rs (MIT OR Apache-2.0): live-engine/',
    'Other speech models, NVIDIA Nemotron Speech Streaming and Nemotron-3 Diarization are not bundled. The Speech Models page downloads them.',
    '',
  ].join('\n'),
);

step('Claude Desktop extension (updraft.mcpb, no key inside; outside app.asar)');
console.log(`  ${writeMcpb(path.join(stage, 'connectors', 'updraft.mcpb'), version)} bytes`);

step('Updraft.app');
const { build: builder, Platform, Arch } = require('electron-builder');
rmSync(release, { recursive: true, force: true });
await builder({
  targets: Platform.MAC.createTarget(['dir'], Arch.arm64),
  config: {
    appId: 'com.tallteezsteez.updraft',
    productName: 'Updraft',
    executableName: 'Updraft',
    copyright: `Copyright © ${new Date().getFullYear()} ${pkg.author}`,
    directories: { output: 'release', buildResources: 'build/mac' },
    electronDist: path.join(repo, 'node_modules', 'electron', 'dist'),
    files: ['dist/**/*', '!dist/test/**', '!**/*.map', 'static/**/*', 'theme/**/*', 'package.json'],
    extraResources: [{ from: 'build/mac/stage', to: '.', filter: ['**/*'] }],
    asar: true,
    publish: null,
    extraMetadata: { version },
    electronLanguages: ['en'],
    // Other programs can't start Updraft as a general-purpose tool and borrow its Microphone and Accessibility permissions.
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: testBuild,
      enableNodeCliInspectArguments: testBuild,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
    },
    mac: {
      icon,
      category: 'public.app-category.productivity',
      minimumSystemVersion: MINIMUM_MACOS,
      // Signed below: there's no Apple certificate.
      identity: null,
      hardenedRuntime: false,
      gatekeeperAssess: false,
      extendInfo: {
        NSMicrophoneUsageDescription: 'Updraft listens only while you dictate or record a meeting. Audio stays on this Mac.',
        NSAudioCaptureUsageDescription: 'Updraft records computer audio only while you record a meeting. Audio stays on this Mac.',
        // Pause music and videos while I dictate (off by default): Music and Spotify, through AppleScript.
        NSAppleEventsUsageDescription: 'Updraft pauses Music or Spotify while you dictate, and plays them again after, only if you turn that on.',
        // AirPods gestures (off by default): head motion is read only while that switch is on.
        NSMotionUsageDescription: 'With AirPods gestures on, Updraft reads your head movement to start, paste or scrap a dictation. Nothing is saved.',
      },
    },
  },
});
const app = path.join(release, 'mac-arm64', 'Updraft.app');
if (!existsSync(app)) throw new Error(`${app} wasn't built`);

const identity = signingIdentity();
step(identity ? 'Sign it (Updraft certificate)' : 'Sign it (ad-hoc: macOS may forget permissions after an update)');
const signing = identity ? ['--sign', identity.hash, '--keychain', identity.keychain, '--timestamp=none'] : ['--sign', '-'];
const resources = path.join(app, 'Contents', 'Resources');
const ownPrograms = [
  ['updraft-helper', 'com.tallteezsteez.updraft.helper'],
  ['live-engine/updraft-live', 'com.tallteezsteez.updraft.live'],
  ['whisper/metal/Release/whisper-server', 'com.tallteezsteez.updraft.whisper'],
  ['ffmpeg/ffmpeg', 'com.tallteezsteez.updraft.ffmpeg'],
];
// The programs that never touch the Keychain get the hardened runtime, which makes macOS ignore library-injection settings.
// The app and the keyboard helper don't. Without an Apple team ID the app couldn't load its own framework unless library
// checks were turned off, and the one setup proven to keep Keychain approval across a real update is this one (0.5.90 to
// 0.5.91). So a library injected into Updraft itself stays possible until there's an Apple certificate.
const noKeychain = new Set(['live-engine/updraft-live', 'whisper/metal/Release/whisper-server', 'ffmpeg/ffmpeg']);
for (const [file, id] of ownPrograms) run('codesign', ['--force', ...signing, ...(noKeychain.has(file) ? ['--options', 'runtime'] : []), '--identifier', id, path.join(resources, file)]);
run('codesign', ['--force', '--deep', ...signing, app]);
run('codesign', ['--verify', '--deep', '--strict', app]);

step('Check the protections are on');
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
const wire = await getCurrentFuseWire(app);
const wanted = { RunAsNode: false, EnableNodeOptionsEnvironmentVariable: testBuild, EnableNodeCliInspectArguments: testBuild, EnableEmbeddedAsarIntegrityValidation: true, OnlyLoadAppFromAsar: true };
for (const [name, on] of Object.entries(wanted)) {
  // The file stores each switch as the character 0 (off) or 1 (on).
  if (wire[FuseV1Options[name]] !== (on ? 49 : 48)) throw new Error(`${name} should be ${on ? 'on' : 'off'} in this build`);
}
const signature = (target) => spawnSync('codesign', ['-dvv', target], { encoding: 'utf8' }).stderr;
for (const file of noKeychain) if (!/flags=.*runtime/.test(signature(path.join(resources, file)))) throw new Error(`${file} isn't signed with the hardened runtime`);
for (const target of [app, path.join(resources, 'updraft-helper')]) if (/flags=.*runtime/.test(signature(target))) throw new Error(`${target} has the hardened runtime, which hasn't been proven to keep Keychain approval across updates`);
const helperProgram = path.join(resources, 'updraft-helper');
if (!execFileSync('otool', ['-l', helperProgram], { encoding: 'utf8' }).includes('__RESTRICT')) throw new Error("The helper isn't protected from library injection");
if (identity) {
  // Run from here, this isn't Updraft, so it must refuse before touching the Keychain.
  const refused = spawnSync(helperProgram, ['--keychain', 'get'], { encoding: 'utf8', timeout: 10_000 });
  if (refused.status !== 3) throw new Error(`The helper should refuse other programs, but exited ${refused.status}`);
}
console.log(testBuild ? '  TEST BUILD: debugging is left on. Do not release this.' : '  debugging switches off');

step('Check it needs nothing from this Mac');
function programsUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    const info = statSync(full, { throwIfNoEntry: false });
    if (!info) return [];
    if (info.isDirectory()) return programsUnder(full);
    if (!info.isFile() || full.endsWith('.bin') || full.endsWith('.asar')) return [];
    const kind = execFileSync('file', ['-b', full], { encoding: 'utf8' });
    return kind.includes('Mach-O') ? [full] : [];
  });
}
const programs = programsUnder(path.join(app, 'Contents'));
// otool reads parentheses in a path, like "Updraft Helper (GPU)", as a part of an archive, so it gets a plain name.
const plainName = path.join(work, 'program-being-checked');
for (const program of programs) {
  rmSync(plainName, { force: true });
  symlinkSync(program, plainName);
  const libs = execFileSync('otool', ['-L', plainName], { encoding: 'utf8' }).split('\n').slice(1).map((l) => l.trim().split(' ')[0]).filter(Boolean);
  const foreign = libs.filter((l) => !l.startsWith('/usr/lib/') && !l.startsWith('/System/Library/') && !l.startsWith('@'));
  if (foreign.length) throw new Error(`${program} needs files other Macs won't have: ${foreign.join(', ')}`);
  const arch = execFileSync('lipo', ['-archs', program], { encoding: 'utf8' }).trim();
  if (!arch.includes('arm64')) throw new Error(`${program} isn't built for Apple Silicon (${arch})`);
}
rmSync(plainName, { force: true });
console.log(`  ${programs.length} programs and libraries checked: Apple Silicon, nothing from Homebrew or developer tools`);
for (const [file] of ownPrograms) {
  const minos = /minos (\S+)/.exec(execFileSync('vtool', ['-show-build', path.join(resources, file)], { encoding: 'utf8' }))?.[1];
  console.log(`  ${file}: needs macOS ${minos}`);
}

step('Check nothing personal is inside');
const privacy = checkFolder(app);
for (const p of privacy.problems) console.error(`  FOUND ${p.what}: ${p.where}`);
if (privacy.problems.length) throw new Error('The app has something personal in it, so no .dmg was made.');
console.log(`  ${privacy.files} files checked`);

step('Updraft.dmg');
const dmgFolder = path.join(work, 'dmg');
rmSync(dmgFolder, { recursive: true, force: true });
mkdirSync(dmgFolder, { recursive: true });
run('ditto', [app, path.join(dmgFolder, 'Updraft.app')]);
symlinkSync('/Applications', path.join(dmgFolder, 'Applications'));
const dmg = path.join(release, `Updraft-${version}-arm64.dmg`);
run('hdiutil', ['create', '-volname', 'Updraft', '-srcfolder', dmgFolder, '-fs', 'APFS', '-format', 'ULFO', '-ov', dmg]);
rmSync(dmgFolder, { recursive: true, force: true });
run('hdiutil', ['verify', dmg]);
console.log(`\nDone:\n  ${app}\n  ${dmg}`);
