// Builds Updraft.exe and its installer:   npm.cmd run dist
//
//   release\Updraft-Setup-<version>.exe   a normal Windows installer (per user, no admin): choose the folder,
//                                          Start menu and desktop shortcuts, an Uninstall entry in Apps
//   release\win-unpacked\Updraft.exe       the same app, unpacked (what the installer puts on disk)
//
// Bundled inside: the keyboard/paste helper (updraft-helper.exe), the live dictation engine (updraft-live.exe and
// the ONNX Runtime DLLs it needs), a CPU speech engine with base.en and voice detection (used only for what your
// own %USERPROFILE%\.wisper-clone\whisper install doesn't have), and Microsoft's Visual C++ runtime DLLs for the
// helper programs. Not bundled: speech models you installed (they stay where they are), Nemotron and NVIDIA's
// runtime (npm run setup:live), ffmpeg. Nothing is signed (no paid certificate), so Windows SmartScreen warns on
// first run.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeMcpb } from './build-mcpb.mjs';
import { checkFolder } from './check-installer.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const build = path.join(repo, 'build');
const stage = path.join(build, 'stage');
const MSVC = '+stable-x86_64-pc-windows-msvc';

function step(name) {
  console.log(`\n== ${name}`);
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: repo, shell: false, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})`);
}
function copyInto(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [from, name] of files) copyFileSync(from, path.join(dir, name ?? path.basename(from)));
}

/** Microsoft's Visual C++ runtime DLLs (redistributable), from the installed Build Tools. */
function crtDlls() {
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const vs = execFileSync(vswhere, ['-products', '*', '-latest', '-property', 'installationPath']).toString().trim();
  const redist = path.join(vs, 'VC', 'Redist', 'MSVC');
  for (const ver of readdirSync(redist).sort().reverse()) {
    const x64 = path.join(redist, ver, 'x64');
    if (!existsSync(x64)) continue;
    const crt = readdirSync(x64).find((d) => /^Microsoft\.VC\d+\.CRT$/.test(d));
    if (!crt) continue;
    const dir = path.join(x64, crt);
    const want = ['msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];
    if (want.every((f) => existsSync(path.join(dir, f)))) return want.map((f) => path.join(dir, f));
  }
  throw new Error('Visual C++ runtime DLLs not found in the Build Tools (VC\\Redist\\MSVC)');
}

step('Compile the app');
// Start from an empty dist/, so files from removed features (old tests, old vendor files) never ship.
rmSync(path.join(repo, 'dist'), { recursive: true, force: true });
run(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', '.']);
run(process.execPath, [path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.renderer.json']);
run(process.execPath, [path.join(repo, 'scripts', 'copy-ort.mjs')]);

step('Icon');
run(process.execPath, [path.join(repo, 'scripts', 'make-icons.mjs')]);

step('Helper programs (Rust, MSVC)');
// The path remap keeps this computer's home folder out of the programs' error messages.
const rust = { env: { ...process.env, RUSTFLAGS: `--remap-path-prefix=${process.env.USERPROFILE}=~` } };
run('cargo', [MSVC, 'build', '--manifest-path', 'helper/Cargo.toml', '--release'], rust);
run('cargo', [MSVC, 'build', '--manifest-path', 'live-engine/Cargo.toml', '--release'], rust);

step('Speech engine to bundle (CPU build, base.en, voice detection; SHA-256 checked)');
const whisperDl = path.join(build, 'whisper-download');
run(process.execPath, [path.join(repo, 'scripts', 'setup-whisper.mjs'), '--cpu', '--model', 'base.en', '--no-ffmpeg'], {
  env: { ...process.env, UPDRAFT_WHISPER_DIR: whisperDl },
});

step('Stage the bundled files');
rmSync(stage, { recursive: true, force: true });
const crt = crtDlls().map((f) => [f]);
copyInto(stage, [
  [path.join(repo, 'helper', 'target', 'release', 'updraft-helper.exe'), 'updraft-helper.exe'],
  ...crt,
]);
const live = path.join(repo, 'live-engine', 'target', 'release');
copyInto(path.join(stage, 'live-engine'), [
  [path.join(live, 'live-engine.exe'), 'updraft-live.exe'],
  [path.join(live, 'onnxruntime_providers_shared.dll')],
  [path.join(live, 'onnxruntime_providers_cuda.dll')],
  [path.join(live, 'DirectML.dll')],
  ...crt,
]);
const engine = path.join(whisperDl, 'cpu', 'Release');
copyInto(path.join(stage, 'whisper', 'cpu', 'Release'), [
  [path.join(engine, 'whisper-server.exe')],
  ...readdirSync(engine).filter((f) => f.toLowerCase().endsWith('.dll')).map((f) => [path.join(engine, f)]),
]);
copyInto(path.join(stage, 'whisper', 'models'), [[path.join(whisperDl, 'models', 'ggml-base.en.bin')]]);
copyInto(path.join(stage, 'whisper', 'vad'), readdirSync(path.join(whisperDl, 'vad')).map((f) => [path.join(whisperDl, 'vad', f)]));
writeFileSync(
  path.join(stage, 'THIRD-PARTY.txt'),
  [
    'Updraft bundles:',
    '- whisper.cpp (MIT) and the Whisper base.en model (MIT), with the Silero voice-detection model (MIT): whisper\\',
    '- ONNX Runtime (MIT) via the ort crate (MIT OR Apache-2.0), parakeet-rs (MIT OR Apache-2.0), DirectML (Microsoft, redistributable): live-engine\\',
    "- Microsoft Visual C++ runtime DLLs (Microsoft's redistributable files)",
    'NVIDIA Nemotron Speech Streaming and NVIDIA CUDA/cuDNN are not bundled; setup:live downloads them on your PC',
    '(NVIDIA Open Model License; NVIDIA software license agreements).',
    '',
  ].join('\r\n'),
);

step('Name and icon for the helper programs (shown in Task Manager)');
const pkg = require(path.join(repo, 'package.json'));
// Builds as another version without touching package.json, for testing an update.
const version = process.env.UPDRAFT_BUILD_VERSION ?? pkg.version;
/** Writes Windows version info (description, product, company, version) and the Updraft icon into an exe. */
function stamp(file, description) {
  const ResEdit = require('resedit');
  const exe = ResEdit.NtExecutable.from(readFileSync(file));
  const res = ResEdit.NtExecutableResource.from(exe);
  const [a, b, c] = version.split('.').map(Number);
  const vi = ResEdit.Resource.VersionInfo.createEmpty();
  vi.setFileVersion(a, b, c, 0, 1033);
  vi.setProductVersion(a, b, c, 0, 1033);
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    FileDescription: description,
    ProductName: 'Updraft',
    CompanyName: pkg.author,
    LegalCopyright: `Copyright © ${new Date().getFullYear()} ${pkg.author}`,
    OriginalFilename: path.basename(file),
    FileVersion: version,
    ProductVersion: version,
  });
  vi.outputToResourceEntries(res.entries);
  const ico = ResEdit.Data.IconFile.from(readFileSync(path.join(build, 'icon.ico')));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, ico.icons.map((i) => i.data));
  res.outputResource(exe);
  writeFileSync(file, Buffer.from(exe.generate()));
}
stamp(path.join(stage, 'updraft-helper.exe'), 'Updraft helper (hotkey and paste)');
stamp(path.join(stage, 'live-engine', 'updraft-live.exe'), 'Updraft live dictation');

step('Claude Desktop extension (updraft.mcpb, no key inside; outside app.asar)');
console.log(`  ${writeMcpb(path.join(stage, 'connectors', 'updraft.mcpb'), version)} bytes`);

step('Updraft.exe and the installer (electron-builder)');
const { build: builder, Platform, Arch } = require('electron-builder');
rmSync(path.join(repo, 'release'), { recursive: true, force: true });
await builder({
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  config: {
    appId: 'com.tallteezsteez.updraft',
    productName: 'Updraft',
    executableName: 'Updraft',
    copyright: `Copyright © ${new Date().getFullYear()} ${pkg.author}`,
    directories: { output: 'release', buildResources: 'build' },
    files: ['dist/**/*', '!dist/test/**', '!**/*.map', 'static/**/*', 'theme/**/*', 'package.json'],
    extraResources: [{ from: 'build/stage', to: '.', filter: ['**/*'] }],
    asar: true,
    // No auto-update server: no update files.
    publish: null,
    extraMetadata: { version },
    win: {
      icon: 'build/icon.ico',
      // No code signing: electron-builder still writes the name, version and icon into Updraft.exe.
      signAndEditExecutable: true,
      // Windows shows these in Task Manager, Apps, startup settings and app history.
      legalTrademarks: 'Updraft',
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: 'always',
      createStartMenuShortcut: true,
      shortcutName: 'Updraft',
      uninstallDisplayName: 'Updraft',
      installerIcon: 'build/icon.ico',
      uninstallerIcon: 'build/icon.ico',
      installerHeaderIcon: 'build/icon.ico',
      // Never delete %APPDATA%\wisper-clone (settings, key, history, logs) on uninstall.
      deleteAppDataOnUninstall: false,
      runAfterFinish: true,
      artifactName: 'Updraft-Setup-${version}.${ext}',
    },
  },
});
// Connectors runs an npm install of Claude Code with Updraft.exe as Node (ELECTRON_RUN_AS_NODE), so that fuse must stay on.
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
if ((await getCurrentFuseWire(path.join(repo, 'release', 'win-unpacked', 'Updraft.exe')))[FuseV1Options.RunAsNode] !== 49) throw new Error('RunAsNode is off in Updraft.exe, which Connectors needs for npm installs of Claude Code');
step('Check nothing personal is inside');
const privacy = checkFolder(path.join(repo, 'release', 'win-unpacked'));
for (const p of privacy.problems) console.error(`  FOUND ${p.what}: ${p.where}`);
if (privacy.problems.length) throw new Error("The app has something personal in it. Don't share this installer.");
console.log(`  ${privacy.files} files checked`);
console.log(`\nDone: ${path.join(repo, 'release')}`);
