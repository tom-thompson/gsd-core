/**
 * Keep a machine-local file out of `fossil changes` / `fossil extras` without
 * touching any managed file: add its checkout-relative path to the repository's
 * local ignore-glob setting via vcs.ignoreLocal (#5551, ADR-XXXX).
 *
 * Used for files GSD writes under `.planning/` that are per-machine state, not
 * project content (the milestone claim, session records). A managed copy is
 * left alone: an ignore glob never un-manages a file.
 *
 * Best-effort by contract: never throws. Ignoring is optional, so no failure
 * here (no fossil, no checkout, a versioned ignore-glob, odd path) may perturb
 * the caller.
 */

import path from 'node:path';
import { findCheckoutRoot, ignoreLocal } from './vcs.cjs';

/** Characters a single fossil ignore-glob entry cannot hold literally (glob syntax and the list separators). */
const UNSAFE_GLOB_CHARS = /[*?[\],\s]/;

/**
 * Ignore `<dir>/<filename>` in the enclosing checkout. A directory name hides
 * everything beneath it. `dir` must already exist (it is the spawn cwd).
 */
export function excludeFromVcs(dir: string, filename: string): void {
  try {
    const root = findCheckoutRoot(dir);
    if (root === null) return;
    const rel = path.relative(root, path.resolve(dir, filename)).split(path.sep).join('/');
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || UNSAFE_GLOB_CHARS.test(rel)) return;
    ignoreLocal(dir, rel);
  } catch {
    // advisory: see the module header.
  }
}
