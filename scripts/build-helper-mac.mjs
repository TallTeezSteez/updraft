// Builds the macOS keyboard/paste helper from helper/mac/ with Apple's Swift compiler.
// The result is a plain program that needs nothing installed to run, so it works on a Mac without developer tools.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'helper', 'mac');
const out = path.join(root, 'helper', 'target', 'release', 'updraft-helper');

mkdirSync(path.dirname(out), { recursive: true });
const files = readdirSync(source).filter((f) => f.endsWith('.swift')).map((f) => path.join(source, f));
// The __RESTRICT section makes macOS ignore library-injection settings for this program, so nothing can run inside it and
// skip its Keychain check.
const restrict = ['-Xlinker', '-sectcreate', '-Xlinker', '__RESTRICT', '-Xlinker', '__restrict', '-Xlinker', '/dev/null'];
execFileSync('swiftc', ['-O', '-swift-version', '5', '-target', 'arm64-apple-macos13.0', ...restrict, ...files, '-o', out], { stdio: 'inherit' });
// A fixed name helps macOS recognize the helper as the same program between builds.
execFileSync('codesign', ['--force', '--sign', '-', '--identifier', 'com.tallteezsteez.updraft.helper', out], { stdio: 'inherit' });
console.log(`Built ${out}`);
