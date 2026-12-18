// Shared validation for project method declarations referenced by methodSourceRef.

export interface ProjectMethodSource {
  path: string;
  anchor: string;
  kind: 'script' | 'method';
  name: string;
}

function safeRelativeJsonPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;
  if (path.includes('#') || !path.endsWith('.json')) return false;
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/**
 * Parse a methodSourceRef into its declaration file and anchor.
 *
 * Two forms are supported without language assumptions:
 * - package.json#scripts.<test-script> (legacy package scripts)
 * - <safe relative>.json#methods.<name> (language-neutral argv declaration)
 */
export function parseProjectMethodSourceRef(value: unknown): ProjectMethodSource | null {
  if (typeof value !== 'string' || value.trim() !== value) return null;
  const script = /^(.+)#scripts\.([A-Za-z0-9:_-]+)$/.exec(value);
  if (script) {
    if (script[1] !== 'package.json' || !/(^|:)test($|:)/i.test(script[2]!)) return null;
    return { path: script[1], anchor: 'scripts.' + script[2], kind: 'script', name: script[2]! };
  }
  const method = /^(.+)#methods\.([A-Za-z0-9:_-]+)$/.exec(value);
  if (!method) return null;
  const path = method[1]!;
  if (!safeRelativeJsonPath(path)) return null;
  return { path, anchor: 'methods.' + method[2], kind: 'method', name: method[2]! };
}

export function validProjectMethodSourceRef(value: unknown): value is string {
  return parseProjectMethodSourceRef(value) !== null;
}

/** Read a declared method argv array, validating shape only (no shell interpretation). */
export function readProjectMethodArgv(root: Record<string, unknown>, name: string): string[] | null {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  const methods = root['methods'];
  if (!methods || typeof methods !== 'object' || Array.isArray(methods)) return null;
  const value = (methods as Record<string, unknown>)[name];
  if (!Array.isArray(value) || value.length === 0) return null;
  const argv: string[] = [];
  for (const token of value) {
    if (typeof token !== 'string') return null;
    if (token.includes('\0') || /[\n\r]/.test(token) || !token.trim()) return null;
    argv.push(token);
  }
  if (argv[0]!.startsWith('-') || /[{}]/.test(argv[0]!) || argv.some(token =>
    token.trim() !== token || /^(?:--watch(?:=.*)?|watch|serve|dev)$/i.test(token)
    || (/[{}]/.test(token) && !/^\{testFiles?\}$/.test(token)))) return null;
  return argv;
}
