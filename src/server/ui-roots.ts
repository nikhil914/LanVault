import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveProjectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // The app's own folder comes first; the working directory is only a last
  // resort for dev tools, so a packaged build never serves another project.
  const candidates = [
    path.resolve(here, '..', '..'),
    path.resolve(here, '..', '..', '..'),
    process.cwd()
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return process.cwd();
}

export function resolveMobileUiRoot(): string | null {
  const root = resolveProjectRoot();
  return firstExisting([
    path.join(root, 'dist', 'mobile'),
    path.join(root, 'src', 'mobile', 'dist')
  ]);
}

export function resolveDesktopUiRoot(): string | null {
  const root = resolveProjectRoot();
  return firstExisting([
    path.join(root, 'dist', 'desktop'),
    path.join(root, 'src', 'desktop', 'dist')
  ]);
}
