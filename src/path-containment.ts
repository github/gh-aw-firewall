import * as path from 'path';

/**
 * Lexical containment: true when `child` equals `parent` or lies beneath it.
 * Callers needing symlink-aware containment must canonicalize both paths first.
 * Only a leading `..` component leaves `parent`; a name such as `..logs` stays inside.
 */
export function isPathWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
