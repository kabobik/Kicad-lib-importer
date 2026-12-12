const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

const UNSAFE_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class VfsValidationError extends Error {
  readonly path?: string;

  constructor(message: string, path?: string) {
    super(message);
    this.name = 'VfsValidationError';
    this.path = path;
  }
}

export class VfsMergeConflictError extends Error {
  readonly path: string;
  readonly conflictingKeys: string[];

  constructor(path: string, conflictingKeys: string[] = [path], message?: string) {
    const details = conflictingKeys.length > 0 ? ` (${conflictingKeys.join(', ')})` : '';
    super(message ?? `Merge conflict on "${path}"${details}.`);
    this.name = 'VfsMergeConflictError';
    this.path = path;
    this.conflictingKeys = conflictingKeys;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function cloneJsonValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (UNSAFE_JSON_KEYS.has(key)) {
        continue;
      }
      out[key] = cloneJsonValue(value[key]);
    }
    return out as T;
  }
  return value;
}

function assertSafeJsonObject(obj: Record<string, unknown>, path: string): void {
  const stack: unknown[] = [obj];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (const item of current) {
        if (typeof item === 'object' && item !== null) {
          stack.push(item);
        }
      }
    } else if (isPlainObject(current)) {
      for (const key of Object.keys(current)) {
        if (UNSAFE_JSON_KEYS.has(key)) {
          throw new VfsValidationError(
            `Forbidden JSON key "${key}" in "${path}".`,
            path,
          );
        }
        const val = current[key];
        if (typeof val === 'object' && val !== null) {
          stack.push(val);
        }
      }
    }
  }
}

/**
 * Decodes UTF-8 and parses a `.kicad_pro` JSON object, rejecting invalid UTF-8,
 * malformed JSON, non-object roots, or prototype-polluting keys.
 */
export function parseKiCadProJson(path: string, bytes: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch (err) {
    throw new VfsValidationError(
      `Invalid UTF-8 in "${path}": ${err instanceof Error ? err.message : String(err)}`,
      path,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new VfsValidationError(
      `Invalid JSON in "${path}": ${err instanceof Error ? err.message : String(err)}`,
      path,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new VfsValidationError(`"${path}" JSON root must be an object.`, path);
  }

  assertSafeJsonObject(parsed, path);
  return parsed;
}

interface JsonLeafOp {
  pathSegments: string[];
  pathId: string;
  keyPath: string;
  type: 'set' | 'delete';
  value?: unknown;
}

function collectLeafOps(
  base: Record<string, unknown>,
  next: Record<string, unknown>,
  prefix: string[],
  out: JsonLeafOp[],
): void {
  const keys = new Set<string>([...Object.keys(base), ...Object.keys(next)]);

  for (const key of keys) {
    if (UNSAFE_JSON_KEYS.has(key)) {
      continue;
    }
    const pathSegments = [...prefix, key];
    const pathId = JSON.stringify(pathSegments);
    const keyPath = pathSegments.join('.');
    const hasBase = Object.hasOwn(base, key);
    const hasNext = Object.hasOwn(next, key);

    if (!hasNext) {
      if (hasBase) {
        out.push({ pathSegments, pathId, keyPath, type: 'delete' });
      }
      continue;
    }

    const nextVal = next[key];
    const baseVal = hasBase ? base[key] : undefined;

    if (hasBase && deepEqual(baseVal, nextVal)) {
      continue;
    }

    if (isPlainObject(nextVal)) {
      const baseChild = isPlainObject(baseVal) ? baseVal : {};
      const nextKeys = Object.keys(nextVal);
      if (nextKeys.length === 0 && !hasBase) {
        out.push({ pathSegments, pathId, keyPath, type: 'set', value: {} });
      } else if (hasBase && !isPlainObject(baseVal)) {
        // Replaced primitive/array with an object: treat as leaf change at this key
        out.push({ pathSegments, pathId, keyPath, type: 'set', value: cloneJsonValue(nextVal) });
      } else {
        collectLeafOps(baseChild, nextVal, pathSegments, out);
      }
    } else {
      out.push({ pathSegments, pathId, keyPath, type: 'set', value: cloneJsonValue(nextVal) });
    }
  }
}

function setNestedValue(
  root: Record<string, unknown>,
  segments: string[],
  value: unknown,
): void {
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const existing = cursor[seg];
    if (!isPlainObject(existing)) {
      const child: Record<string, unknown> = {};
      cursor[seg] = child;
      cursor = child;
    } else {
      cursor = existing;
    }
  }
  cursor[segments[segments.length - 1]] = cloneJsonValue(value);
}

function deleteNestedValue(root: Record<string, unknown>, segments: string[]): void {
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const next = cursor[seg];
    if (!isPlainObject(next)) {
      return;
    }
    cursor = next;
  }
  delete cursor[segments[segments.length - 1]];
}

function segmentsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isPrefixSegments(a: readonly string[], b: readonly string[]): boolean {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Performs a 3-way structural JSON merge for `.kicad_pro` files across one or more `sourceId`s
 * relative to `baseBytes`.
 *
 * - Disjoint top-level sections and disjoint nested keys merge cleanly.
 * - Identical leaf edits across distinct `sourceId`s merge idempotently.
 * - Distinct `sourceId`s modifying the same leaf key (or conflicting parent/child paths)
 *   to different values throw `VfsMergeConflictError`.
 */
export function mergeKiCadProSources(
  path: string,
  baseBytes: Uint8Array | undefined,
  sourceObjects: ReadonlyMap<string, Record<string, unknown>>,
): { mergedObject: Record<string, unknown>; mergedBytes: Uint8Array; hasChanges: boolean } {
  const baseObject = baseBytes ? parseKiCadProJson(path, baseBytes) : {};
  const allOps: Array<JsonLeafOp & { sourceId: string }> = [];

  for (const [sourceId, sourceObject] of sourceObjects) {
    const ops: JsonLeafOp[] = [];
    collectLeafOps(baseObject, sourceObject, [], ops);
    for (const op of ops) {
      allOps.push({ ...op, sourceId });
    }
  }

  if (allOps.length === 0) {
    return {
      mergedObject: cloneJsonValue(baseObject),
      mergedBytes: baseBytes ?? utf8Encoder.encode(`${JSON.stringify(baseObject, null, 2)}\n`),
      hasChanges: false,
    };
  }

  const conflicts = new Set<string>();

  for (let i = 0; i < allOps.length; i += 1) {
    const opA = allOps[i];
    for (let j = i + 1; j < allOps.length; j += 1) {
      const opB = allOps[j];
      if (opA.sourceId === opB.sourceId) {
        continue;
      }
      if (!isPrefixSegments(opA.pathSegments, opB.pathSegments)) {
        continue;
      }
      if (segmentsEqual(opA.pathSegments, opB.pathSegments)) {
        if (opA.type === 'delete' && opB.type === 'delete') {
          continue;
        }
        if (opA.type === 'set' && opB.type === 'set' && deepEqual(opA.value, opB.value)) {
          continue;
        }
        conflicts.add(opA.keyPath);
      } else {
        // One source changed/deleted an ancestor while another modified a descendant.
        conflicts.add(
          opA.pathSegments.length <= opB.pathSegments.length ? opB.keyPath : opA.keyPath,
        );
      }
    }
  }

  if (conflicts.size > 0) {
    throw new VfsMergeConflictError(path, [...conflicts].sort());
  }

  const mergedObject = cloneJsonValue(baseObject);
  const appliedPathIds = new Set<string>();

  for (const op of allOps) {
    if (appliedPathIds.has(op.pathId)) {
      continue;
    }
    appliedPathIds.add(op.pathId);
    if (op.type === 'delete') {
      deleteNestedValue(mergedObject, op.pathSegments);
    } else {
      setNestedValue(mergedObject, op.pathSegments, op.value);
    }
  }

  const mergedBytes = utf8Encoder.encode(`${JSON.stringify(mergedObject, null, 2)}\n`);
  return { mergedObject, mergedBytes, hasChanges: true };
}
