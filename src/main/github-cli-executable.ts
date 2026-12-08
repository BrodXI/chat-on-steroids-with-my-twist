import os from 'node:os';
import path from 'node:path';
import { accessSync, constants, statSync } from 'node:fs';

const executableName = process.platform === 'win32' ? 'gh.exe' : 'gh';

/**
 * Where gh is. An app started from the Dock or the Start menu does not get the PATH a terminal
 * has, so the places gh's own installers use are searched too. Only absolute directories count
 * (on Windows a bare name would be looked up in the project folder first).
 */
export function ghExecutable(): string | null {
  const home = os.homedir();
  const separator = process.platform === 'win32' ? ';' : ':';
  const listed = (process.env['PATH'] ?? process.env['Path'] ?? '').split(separator).map(entry => entry.trim().replace(/^"|"$/g, ''));
  const usual = process.platform === 'win32'
    ? [path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'GitHub CLI'), path.join(process.env['LOCALAPPDATA'] ?? path.join(home, 'AppData', 'Local'), 'Programs', 'GitHub CLI')]
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', path.join(home, '.local', 'bin'), path.join(home, 'bin')];
  for (const directory of [...listed, ...usual]) {
    if (!directory || !path.isAbsolute(directory) || (process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(directory))) continue;
    const candidate = path.join(directory, executableName);
    try {
      if (!statSync(candidate).isFile()) continue;
      if (process.platform !== 'win32') accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* Not here or not executable. */ }
  }
  return null;
}

