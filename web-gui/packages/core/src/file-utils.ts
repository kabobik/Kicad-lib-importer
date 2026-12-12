export const MAX_WORKSPACE_BYTES = 128 * 1024 * 1024;
export const MAX_WORKSPACE_FILES = 4096;

const FORBIDDEN_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const LOCK_FILENAME_RE = /^~.*\.lck$/i;
const CONTROL_OR_BACKSLASH_RE = /[\\\x00-\x1f]/;

/**
 * Runs traversal and prototype-pollution guards before any inclusion or validation checks.
 */
function assertSafeRawPath(rawPath: string): void {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error('Invalid project file path: path must be a non-empty string.');
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`Invalid project file path "${rawPath}": leading slash is not allowed.`);
  }
  if (CONTROL_OR_BACKSLASH_RE.test(rawPath)) {
    throw new Error(`Invalid project file path "${rawPath}": backslash or control characters are not allowed.`);
  }
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new Error(`Unsafe project file path "${rawPath}": forbidden segment "${segment}".`);
    }
  }
}

/**
 * Determines whether a raw project path should be included in the ProjectVFS working copy.
 * Always runs traversal and prototype-pollution guards first.
 * Excludes only `.git` segments and `/^~.*\.lck$/i` lock filenames so `-backups` archives
 * survive ZIP round-trips in ProjectVFS.
 */
export function shouldIncludeProjectPath(rawPath: string): boolean {
  assertSafeRawPath(rawPath);
  const segments = rawPath.split('/');
  return !segments.some((segment) => segment === '.git' || LOCK_FILENAME_RE.test(segment));
}

/**
 * Validates a project-relative POSIX file path.
 * Always runs traversal and prototype-pollution guards first, then rejects `:` and empty segments.
 */
export function validateProjectPath(rawPath: string): string {
  assertSafeRawPath(rawPath);
  if (rawPath.includes(':')) {
    throw new Error(`Invalid project file path "${rawPath}": colon ":" is not allowed.`);
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(`Invalid project file path "${rawPath}": empty path segment is not allowed.`);
  }
  return rawPath;
}

/**
 * Creates a cumulative byte and file-count budget enforcer.
 */
export function createBudget(
  maxBytes: number = MAX_WORKSPACE_BYTES,
  maxFiles: number = MAX_WORKSPACE_FILES,
): (sizeBytes: number) => void {
  let totalBytes = 0;
  let totalFiles = 0;

  return (sizeBytes: number): void => {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw new Error(`Invalid file size ${String(sizeBytes)}: expected non-negative safe integer.`);
    }
    if (totalFiles + 1 > maxFiles) {
      throw new Error(`Workspace file limit exceeded: maximum ${maxFiles} files allowed.`);
    }
    if (totalBytes + sizeBytes > maxBytes) {
      throw new Error(`Workspace size limit exceeded: maximum ${maxBytes} bytes allowed.`);
    }
    totalFiles += 1;
    totalBytes += sizeBytes;
  };
}
