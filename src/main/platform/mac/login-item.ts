// Open at Login. macOS's own login item can't pass options to a program, and Updraft needs one to know it should stay
// quiet, so this is a small launch agent that starts it with --at-login. It's only there while the setting is on.
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../fs-atomic';

export const LOGIN_LABEL = 'com.tallteezsteez.updraft.login';
/** Tells Updraft it was started at login: no window, and no Dock icon until you open it. */
export const AT_LOGIN_ARG = '--at-login';

export function loginAgentFile(home: string): string {
  return path.join(home, 'Library', 'LaunchAgents', `${LOGIN_LABEL}.plist`);
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function loginAgentPlist(program: string[]): string {
  const args = [...program, AT_LOGIN_ARG].map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LOGIN_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

/** Only ever writes or removes the file. Telling launchd to unload it would quit an Updraft it had started. */
export function setLoginAgent(enabled: boolean, program: string[], home: string): void {
  const file = loginAgentFile(home);
  if (!enabled) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, loginAgentPlist(program));
}
