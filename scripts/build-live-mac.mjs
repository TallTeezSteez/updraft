// Builds the live engine (live dictation's Nemotron and speaker labels) on a Mac. Rust's link step leaves out Apple's
// small compiler runtime, which ONNX Runtime needs, so it's named here. The result needs nothing installed to run.
// macOS 13.4 is as low as it goes: ONNX Runtime's Mac package is built for that version.
// The path remap keeps this computer's home folder out of the program's error messages.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = path.join(execFileSync('clang', ['-print-runtime-dir'], { encoding: 'utf8' }).trim(), 'libclang_rt.osx.a');
if (!existsSync(runtime)) throw new Error(`Apple's compiler runtime wasn't found at ${runtime}`);
execFileSync('cargo', ['build', '--manifest-path', path.join(root, 'live-engine', 'Cargo.toml'), '--release'], {
  stdio: 'inherit',
  env: { ...process.env, MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET ?? '13.4', RUSTFLAGS: `-C link-arg=${runtime} --remap-path-prefix=${os.homedir()}=~` },
});
execFileSync('codesign', ['--force', '--sign', '-', '--identifier', 'com.tallteezsteez.updraft.live', path.join(root, 'live-engine', 'target', 'release', 'live-engine')], { stdio: 'inherit' });
