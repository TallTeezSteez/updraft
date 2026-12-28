#!/usr/bin/env node
// Empties dist/ before `npm run build`, so compiled files from removed features (old tests, old vendor files) never
// run in `npm test` or ship in a release. dist/ is build output only; nothing in it is kept.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
rmSync(path.join(repo, 'dist'), { recursive: true, force: true });
