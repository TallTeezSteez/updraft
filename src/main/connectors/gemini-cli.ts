// Gemini CLI's `gemini` command for Connect and Disconnect: found and run exactly like Claude Code's (claude-cli.ts),
// so never through a shell, hidden, 15 s, below-normal priority, and the key never in a message or a log line.
// Updraft never opens Gemini CLI's settings (~/.gemini/settings.json); it only runs `gemini mcp add` and
// `gemini mcp remove` for its own entry, `updraft`.
//
// Checked against Gemini CLI 0.67.0 (npm @google/gemini-cli, Apache-2.0) in a throwaway home folder:
// - npm puts gemini.cmd next to node_modules\@google\gemini-cli, whose package.json "bin" is bundle/gemini.js
//   (an ES module that starts with #!/usr/bin/env node). It needs Node 20 or newer ("engines"). It is run with a
//   found node.exe, never with Updraft as Node: under Electron its argument reader (yargs hideBin) keeps one
//   argument too many, takes its own file name as a prompt and refuses `mcp add` ("Unknown arguments").
// - `mcp add` and `mcp remove` print to stderr and exit 0. Adding again replaces the entry ("updated").
// - `mcp remove` of an entry that isn't there also exits 0, with `Server "updraft" not found in user settings.`
// - A broken settings file: exit code 52.
import { CONNECTORS_PATH, CONNECTORS_PORT, CLAUDE_SERVER_NAME } from './protocol';
import { findCli, realFindDeps, type ClaudeLaunch, type CliSpec, type FindDeps, type RunResult } from './claude-cli';

/** Never Updraft-as-Node: under Electron, Gemini CLI 0.67.0 misreads its arguments ("Unknown arguments: scope, ..."). */
const GEMINI_SPEC: CliSpec = { command: 'gemini', winExeDirs: [], npmPackage: ['@google', 'gemini-cli'], binName: 'gemini', defaultEntry: 'bundle/gemini.js', minNode: 20, electronNode: false };

/** What Gemini CLI sends as its User-Agent once this header is set (the read log shows it as "Gemini CLI"). */
const GEMINI_USER_AGENT = 'gemini-cli';

/** How to run Gemini CLI here, or null if it isn't found (then the page offers Copy setup). */
export function findGemini(deps: FindDeps = realFindDeps()): Promise<ClaudeLaunch | null> {
  return findCli(GEMINI_SPEC, deps);
}

/** `gemini mcp add` for every folder, HTTP, the key and a User-Agent: the arguments after `gemini`, one per item. */
export function geminiSetupArgs(key: string, port = CONNECTORS_PORT): string[] {
  return [
    'mcp',
    'add',
    '--scope',
    'user',
    '--transport',
    'http',
    CLAUDE_SERVER_NAME,
    `http://127.0.0.1:${port}${CONNECTORS_PATH}`,
    '--header',
    `Authorization: Bearer ${key}`,
    '--header',
    `User-Agent: ${GEMINI_USER_AGENT}`,
  ];
}

/** `gemini mcp remove` for Updraft's own entry only. */
export function geminiRemoveArgs(): string[] {
  return ['mcp', 'remove', '--scope', 'user', CLAUDE_SERVER_NAME];
}

/** The same command, to paste into a terminal. */
export function geminiSetupCommand(key: string, port = CONNECTORS_PORT): string {
  return `gemini ${geminiSetupArgs(key, port).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
}

/** Colour codes off, so the exact texts below match. */
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

/** Gemini CLI 0.67.0's exact lines (on stderr) for a removal and for an entry that wasn't there. */
export const GEMINI_REMOVED = `Server "${CLAUDE_SERVER_NAME}" removed from user settings.`;
export const GEMINI_NOT_IN_LIST = `Server "${CLAUDE_SERVER_NAME}" not found in user settings.`;

/**
 * Updraft's entry is gone only if Gemini CLI exited 0 AND said so in its exact words (removed, or not there).
 * Anything else (another exit code, other text) is a failure, and the record is kept.
 */
export function geminiRemoved(r: RunResult): boolean {
  if (!r.ok || r.code !== 0) return false;
  const lines = plain(r.output).split(/\r?\n/).map((l) => l.trim());
  return lines.includes(GEMINI_REMOVED) || lines.includes(GEMINI_NOT_IN_LIST);
}
