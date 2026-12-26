import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/**
 * The full path of an installed program, from the absolute folders in PATH only. A bare name is not enough: Windows looks
 * in the current folder first, and that may be a clone of somebody else's repository with a git.exe of its own.
 */
export function program(name: string, path = process.env['PATH'] ?? '', windows = process.platform === 'win32'): string {
  const file = windows ? `${name}.exe` : name;
  for (const folder of path.split(delimiter)) {
    if (!isAbsolute(folder)) continue;
    const full = join(folder, file);
    try {
      accessSync(full, constants.X_OK);
      if (statSync(full).isFile()) return full;
    } catch {
      // Not in this folder.
    }
  }
  throw new Error(`${name} is not installed, or not in a folder that PATH names in full.`);
}
