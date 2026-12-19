import fs from 'node:fs';
import path from 'node:path';
import { MAX_PATH_LENGTH, MAX_URL_DECODE_PASSES } from '../../shared/constants.js';
import { NotFoundError, PathSecurityError } from '../../shared/errors.js';

export interface SafeResolveOptions {
  /** When true, the final path may not exist yet (uploads, mkdir). */
  forCreate?: boolean;
  /** When false, missing targets throw NotFoundError. Default true. */
  mustExist?: boolean;
  /** When true, any path that resolves to the share root itself is rejected. */
  disallowRoot?: boolean;
}

export interface ShareRootRef {
  shareId: string;
  canonicalRoot: string;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function iterativeUrlDecode(input: string, maxPasses = MAX_URL_DECODE_PASSES): string {
  if (typeof input !== 'string') {
    throw new PathSecurityError('Path must be a string.');
  }
  if (input.length > MAX_PATH_LENGTH) {
    throw new PathSecurityError('Path exceeds maximum length.');
  }

  let current = input;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      throw new PathSecurityError('Malformed URL encoding in path.');
    }
    if (next === current) {
      return current;
    }
    current = next;
    if (current.length > MAX_PATH_LENGTH) {
      throw new PathSecurityError('Path exceeds maximum length.');
    }
  }

  try {
    const extra = decodeURIComponent(current);
    if (extra !== current) {
      throw new PathSecurityError('URL encoding depth exceeds the allowed limit.');
    }
  } catch (error) {
    if (error instanceof PathSecurityError) {
      throw error;
    }
    throw new PathSecurityError('Malformed URL encoding in path.');
  }

  return current;
}

function stripTrailingSeparators(value: string): string {
  if (value.length <= 3) {
    return value;
  }
  return value.replace(/[\\/]+$/, '');
}

export function normalizeForContainment(value: string): string {
  const normalized = stripTrailingSeparators(path.normalize(value));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isPathInsideRoot(canonicalRoot: string, candidate: string): boolean {
  const root = normalizeForContainment(canonicalRoot);
  const target = normalizeForContainment(candidate);
  if (target === root) {
    return true;
  }
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

function realpathNative(target: string): string {
  return fs.realpathSync.native(target);
}

export function canonicalizeShareRoot(rootPath: string): string {
  if (!rootPath || typeof rootPath !== 'string') {
    throw new PathSecurityError('Share root is required.');
  }
  if (rootPath.includes('\0')) {
    throw new PathSecurityError('Null byte in share root.');
  }

  const resolved = path.resolve(rootPath);
  let canonical: string;
  try {
    canonical = realpathNative(resolved);
  } catch {
    throw new PathSecurityError('Share root does not exist or cannot be resolved.');
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(canonical);
  } catch {
    throw new PathSecurityError('Share root cannot be inspected.');
  }
  if (!stat.isDirectory()) {
    throw new PathSecurityError('Share root must be a directory.');
  }
  return stripTrailingSeparators(canonical);
}

function assertSafeDecodedPath(decoded: string): void {
  if (decoded.includes('\0')) {
    throw new PathSecurityError('Null byte in path.');
  }
  if (decoded.includes(':')) {
    throw new PathSecurityError('Drive letters and NTFS alternate data streams are not allowed.');
  }

  const windowsForm = decoded.replace(/\//g, '\\');
  if (windowsForm.startsWith('\\\\') || decoded.startsWith('//')) {
    throw new PathSecurityError('UNC paths are not allowed.');
  }
  if (windowsForm.startsWith('\\') || decoded.startsWith('/')) {
    throw new PathSecurityError('Absolute paths are not allowed.');
  }
  if (path.win32.isAbsolute(decoded) || path.posix.isAbsolute(decoded) || path.isAbsolute(decoded)) {
    throw new PathSecurityError('Absolute paths are not allowed.');
  }
  if (/^[a-zA-Z]:/.test(decoded) || /^[a-zA-Z]:/.test(windowsForm)) {
    throw new PathSecurityError('Drive letters are not allowed.');
  }
  if (decoded.startsWith('\\\\?\\') || decoded.startsWith('//?/')) {
    throw new PathSecurityError('Windows device paths are not allowed.');
  }
}

function assertSafeSegment(segment: string): void {
  if (!segment || segment === '.' || segment === '..') {
    throw new PathSecurityError('Invalid path segment.');
  }
  if (segment.includes('\0') || segment.includes(':') || segment.includes('/') || segment.includes('\\')) {
    throw new PathSecurityError('Invalid path segment.');
  }
  if (segment.endsWith(' ') || segment.endsWith('.')) {
    throw new PathSecurityError('Path segments may not end with a space or dot.');
  }
  if (WINDOWS_RESERVED.test(segment)) {
    throw new PathSecurityError('Windows reserved device names are not allowed.');
  }
}

function splitRelativeSegments(decoded: string): string[] {
  const unified = decoded.replace(/\\/g, '/');
  const rawSegments = unified.split('/');
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length === 0) {
        throw new PathSecurityError('Path escapes share sandbox.');
      }
      segments.pop();
      continue;
    }
    assertSafeSegment(segment);
    segments.push(segment);
  }
  return segments;
}

function resolveExisting(canonicalRoot: string, joined: string): string {
  let real: string;
  try {
    real = realpathNative(joined);
  } catch {
    throw new NotFoundError('The requested path does not exist.');
  }
  if (!isPathInsideRoot(canonicalRoot, real)) {
    throw new PathSecurityError('Path escapes share sandbox.');
  }
  return real;
}

function resolveForCreate(canonicalRoot: string, joined: string): string {
  if (fs.existsSync(joined)) {
    return resolveExisting(canonicalRoot, joined);
  }

  const missing: string[] = [];
  let current = joined;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      throw new PathSecurityError('Unable to resolve an existing parent directory.');
    }
    missing.unshift(path.basename(current));
    current = parent;
  }

  const realExisting = realpathNative(current);
  if (!isPathInsideRoot(canonicalRoot, realExisting)) {
    throw new PathSecurityError('Path escapes share sandbox.');
  }

  const existingStat = fs.statSync(realExisting);
  if (!existingStat.isDirectory()) {
    throw new PathSecurityError('Parent path is not a directory.');
  }

  let rebuilt = realExisting;
  for (const segment of missing) {
    assertSafeSegment(segment);
    rebuilt = path.join(rebuilt, segment);
  }

  if (!isPathInsideRoot(canonicalRoot, rebuilt)) {
    throw new PathSecurityError('Path escapes share sandbox.');
  }
  return rebuilt;
}

/**
 * Central sandbox resolver.
 *
 * Every mobile file operation must pass through this function. It never returns
 * a path outside the canonical share root, including after symlink/junction
 * resolution.
 */
export function safeResolvePath(
  share: ShareRootRef,
  relativeSubpath: string | undefined | null,
  options: SafeResolveOptions = {}
): string {
  const resolved = resolveInsideShare(share, relativeSubpath, options);
  if (options.disallowRoot && normalizeForContainment(resolved) === normalizeForContainment(share.canonicalRoot)) {
    throw new PathSecurityError('The share root itself cannot be changed.');
  }
  return resolved;
}

function resolveInsideShare(
  share: ShareRootRef,
  relativeSubpath: string | undefined | null,
  options: SafeResolveOptions
): string {
  const canonicalRoot = share.canonicalRoot;
  if (!canonicalRoot) {
    throw new PathSecurityError('Share is missing a canonical root.');
  }

  const decoded = iterativeUrlDecode(relativeSubpath ?? '');
  if (decoded === '' || decoded === '.' || decoded === './' || decoded === '.\\') {
    return canonicalRoot;
  }

  assertSafeDecodedPath(decoded);
  const segments = splitRelativeSegments(decoded);
  if (segments.length === 0) {
    return canonicalRoot;
  }

  const joined = path.resolve(canonicalRoot, ...segments);
  if (!isPathInsideRoot(canonicalRoot, joined) && !options.forCreate) {
    // Lexical check before touching the filesystem. Create paths may not exist
    // yet, but they still must be lexically inside the root.
    throw new PathSecurityError('Path escapes share sandbox.');
  }
  if (!isPathInsideRoot(canonicalRoot, joined)) {
    throw new PathSecurityError('Path escapes share sandbox.');
  }

  const mustExist = options.mustExist ?? !options.forCreate;
  if (options.forCreate || mustExist === false) {
    if (fs.existsSync(joined)) {
      return resolveExisting(canonicalRoot, joined);
    }
    if (options.forCreate) {
      return resolveForCreate(canonicalRoot, joined);
    }
    throw new NotFoundError('The requested path does not exist.');
  }

  return resolveExisting(canonicalRoot, joined);
}

export function toPosixRelative(canonicalRoot: string, absolutePath: string): string {
  const relative = path.relative(canonicalRoot, absolutePath);
  if (!relative || relative === '') {
    return '';
  }
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PathSecurityError('Path escapes share sandbox.');
  }
  return relative.split(path.sep).join('/');
}

export function sanitizeFileName(name: string): string {
  const decoded = iterativeUrlDecode(name);
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0') || decoded.includes(':')) {
    throw new PathSecurityError('File name must not contain path separators.');
  }
  assertSafeSegment(decoded);
  if (decoded.length > 240) {
    throw new PathSecurityError('File name is too long.');
  }
  return decoded;
}
