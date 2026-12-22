/**
 * Tool-owned `.gsd/` directory owner (#5757).
 *
 * gsd-core keeps small tool state under `<project>/.gsd/` (the dispatch
 * isolation sentinel, the harness fork-probe cache). The project may contain a
 * `.gsd` symlink, so every writer needs the same two guarantees before it
 * writes anything there:
 *
 *   1. the directory is a real directory that resolves inside the project
 *      (never write through a project-supplied symlink or ancestor redirect);
 *   2. the directory is kept out of `fossil extras` / `fossil changes`: the
 *      glob `.gsd/*` is added to the repository's local (unversioned)
 *      ignore-glob setting (src/vcs.cts `ignoreLocal`), so no managed file
 *      changes. Fossil has no per-directory ignore file.
 *
 * This module is the single owner of both. The ignore glob is seeded once per
 * `.gsd` directory: a stamp file (`.gsd/.ignore-seeded`) records that it was
 * done, so later writers do not spawn fossil. A project that versions
 * `.fossil-settings/ignore-glob` owns its ignores; the owner then stamps and
 * leaves it alone. Outside a Fossil checkout nothing is seeded (and no stamp is
 * written, so a later `fossil open` still gets the glob).
 */

import fs from 'node:fs';
import path from 'node:path';

import * as vcs from './vcs.cjs';

export interface ToolOwnedGsdDirOptions {
  /** Fossil seam overrides (tests). */
  deps?: vcs.VcsDeps;
  /** Replace the ignore seeding call (tests). */
  ignoreLocal?: (cwd: string, glob: string, deps: vcs.VcsDeps) => vcs.VcsResult<void>;
}

/** The ignore-glob entry that keeps tool state out of Fossil's view of the checkout. */
export const GSD_IGNORE_GLOB = '.gsd/*';

/** Stamp written inside `.gsd` once the ignore glob is in place (or the project owns its ignores). */
export const IGNORE_SEEDED_STAMP = '.ignore-seeded';

/** Stable `code` value on the refusal error; callers translate by code, never by message. */
export const GSD_DIR_UNSAFE = 'GSD_DIR_UNSAFE';

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Add GSD_IGNORE_GLOB to the checkout's local ignore-glob once per `.gsd`.
 * Best-effort: any failure leaves the caller's write unaffected.
 */
function seedIgnore(cwd: string, dir: string, options: ToolOwnedGsdDirOptions): void {
  const stamp = path.join(dir, IGNORE_SEEDED_STAMP);
  try {
    if (fs.existsSync(stamp)) return;
    const deps = options.deps ?? {};
    const r = (options.ignoreLocal ?? vcs.ignoreLocal)(cwd, GSD_IGNORE_GLOB, deps);
    // A refusal (versioned ignore-glob) is final for this project; a failure
    // (not a checkout, fossil missing or slow) is retried by the next writer.
    if (r.ok || (!r.indeterminate && fs.existsSync(path.join(cwd, '.fossil-settings', 'ignore-glob')))) {
      fs.writeFileSync(stamp, `${GSD_IGNORE_GLOB}\n`, { flag: 'wx' });
    }
  } catch {
    // Ignore seeding is best-effort; the caller's state is still useful.
  }
}

/**
 * Ensure `<cwd>/.gsd` exists as a real, project-contained directory kept out
 * of Fossil's view of the checkout, and return its path. Throws (code
 * GSD_DIR_UNSAFE) when `.gsd` is a symlink or resolves outside the project.
 */
export function ensureToolOwnedGsdDir(cwd: string, options: ToolOwnedGsdDirOptions = {}): string {
  const dir = path.join(cwd, '.gsd');
  fs.mkdirSync(dir, { recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink() ||
      path.relative(fs.realpathSync(cwd), fs.realpathSync(dir)) !== '.gsd') {
    throw codedError('.gsd directory is a symlink or resolves outside the project', GSD_DIR_UNSAFE);
  }
  seedIgnore(cwd, dir, options);
  return dir;
}
