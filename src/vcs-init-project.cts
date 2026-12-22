/**
 * vcs-init-project.cts — `gsd-tools vcs init-project`: give a project directory a Fossil checkout
 * when it has none (ADR-XXXX Phase 7), so new-project/onboard never spell out raw fossil argv.
 *
 * Outcomes (`action`):
 *  - existing          `dir` is already a checkout root; machine-local ignores are (re)applied.
 *  - nested            `dir` is inside another checkout; nothing is created (#3491).
 *  - git_project       `dir` holds `.git`, no checkout; nothing created, the report carries the migration command (never run). `--ignore-git` starts empty.
 *  - repository_exists the repository file exists; nothing created. `--use-existing` opens it with --keep.
 *  - created           `fossil init` + `fossil open --force --keep` ran; no project file was changed.
 *  - opened            an existing repository file was opened (--use-existing).
 *
 * Repository file: `<parent>/<name>.fossil` by default (Fossil keeps it outside the checkout);
 * `--repo-dir` moves it, `--repository` names it. Never throws; returns a VcsResult.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as vcs from './vcs.cjs';
import { execFossil as execFossilSeam } from './shell-command-projection.cjs';

/** Machine-local GSD files kept out of `fossil changes` in every GSD checkout. */
export const LOCAL_IGNORE_GLOBS: readonly string[] = Object.freeze([vcs.CHECKOUT_MARKER, '.planning/sessions', '.planning/sessions/*']);

export interface InitProjectOptions {
  /** Project directory (the checkout root to be). */
  dir: string;
  /** Repository/project name (default: the directory's basename). */
  name?: string;
  /** Directory for the repository file (default: the project's parent). */
  repoDir?: string;
  /** Full path of the repository file; wins over name/repoDir. */
  repository?: string;
  /** Start an empty repository even though `.git` is present. */
  ignoreGit?: boolean;
  /** Open the repository file when it already exists instead of refusing. */
  useExisting?: boolean;
  /** Extra ignore globs on top of LOCAL_IGNORE_GLOBS. */
  ignore?: string[];
}

export type InitProjectAction = 'existing' | 'nested' | 'git_project' | 'repository_exists' | 'created' | 'opened';

export interface InitProjectReport {
  action: InitProjectAction;
  /** True when this call created or opened a checkout. */
  created: boolean;
  /** The checkout root (enclosing one for `nested`), or null when none exists. */
  checkout_root: string | null;
  /** Repository file opened or proposed. */
  repository: string | null;
  /** `.git` is present in `dir`. */
  git_present: boolean;
  /** For git_project: the history-migration command for the user to run (GSD never runs git). */
  migration_hint: string | null;
  /** Globs added to the local ignore-glob (empty when none could be applied). */
  ignored: string[];
  /** Non-fatal problems (e.g. a versioned ignore-glob refused the local setting). */
  warnings: string[];
}

/** A file name fossil and every shell accept: letters, digits, dot, dash, underscore. */
export function repositoryNameFor(name: string): string {
  const cleaned = name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || 'project';
}

export function resolveRepositoryPath(opts: InitProjectOptions): string {
  const dir = path.resolve(opts.dir);
  if (opts.repository) return path.resolve(dir, opts.repository);
  const base = repositoryNameFor(opts.name ?? path.basename(dir));
  const repoDir = opts.repoDir ? path.resolve(dir, opts.repoDir) : path.dirname(dir);
  return path.join(repoDir, `${base}.fossil`);
}

export function migrationHint(repository: string): string {
  return `git fast-export --all | fossil import --git "${repository}" && fossil open --keep "${repository}"`;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let r = path.resolve(p);
    try { r = fs.realpathSync.native(r); } catch { /* keep resolved */ }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

function applyIgnores(root: string, globs: readonly string[], deps: vcs.VcsDeps, report: InitProjectReport): void {
  for (const g of globs) {
    const r = vcs.ignoreLocal(root, g, deps);
    if (r.ok) report.ignored.push(g);
    else { report.warnings.push(`ignore-glob ${g}: ${r.reason}`); break; }
  }
}

export function initProject(opts: InitProjectOptions, deps: vcs.VcsDeps = {}): vcs.VcsResult<InitProjectReport> {
  const dir = path.resolve(opts.dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { ok: false, reason: `not a directory: ${dir}`, indeterminate: false };
  }
  const repository = resolveRepositoryPath(opts);
  const gitPresent = fs.existsSync(path.join(dir, '.git'));
  const globs = [...LOCAL_IGNORE_GLOBS, ...(opts.ignore ?? [])];
  const report: InitProjectReport = {
    action: 'existing', created: false, checkout_root: null, repository: null,
    git_present: gitPresent, migration_hint: null, ignored: [], warnings: [],
  };

  const root = vcs.findCheckoutRoot(dir);
  if (root !== null) {
    report.checkout_root = root;
    const info = vcs.checkoutInfo(root, deps);
    if (info.ok) report.repository = info.value.repository;
    if (!samePath(root, dir)) {
      report.action = 'nested';
      return { ok: true, value: report };
    }
    applyIgnores(root, globs, deps, report);
    return { ok: true, value: report };
  }

  report.repository = repository;
  if (gitPresent && !opts.ignoreGit) {
    report.action = 'git_project';
    report.migration_hint = migrationHint(repository);
    return { ok: true, value: report };
  }

  const exists = fs.existsSync(repository);
  if (exists && !opts.useExisting) {
    report.action = 'repository_exists';
    return { ok: true, value: report };
  }

  const exec = deps.exec ?? execFossilSeam;
  const runOpts = (cwd: string): { cwd: string; timeout?: number } => (deps.timeout !== undefined ? { cwd, timeout: deps.timeout } : { cwd });
  if (!exists) {
    try { fs.mkdirSync(path.dirname(repository), { recursive: true }); } catch (e) {
      return { ok: false, reason: `cannot create ${path.dirname(repository)}: ${(e as Error).message}`, indeterminate: true };
    }
    const name = opts.name ?? path.basename(dir);
    const made = exec(['init', repository, '--project-name', name], runOpts(path.dirname(repository)));
    if (made.exitCode !== 0) {
      return { ok: false, reason: `fossil init ${repository}: ${(made.stderr || made.stdout || (made.error ? made.error.message : '') || `exit ${made.exitCode}`).trim()}`, indeterminate: made.timedOut || made.exitCode === 127 };
    }
  }
  // --force: open in a non-empty directory; --keep: never overwrite a project file.
  const opened = exec(['open', repository, '--force', '--keep', '--nosync'], runOpts(dir));
  if (opened.exitCode !== 0) {
    return { ok: false, reason: `fossil open ${repository}: ${(opened.stderr || opened.stdout || (opened.error ? opened.error.message : '') || `exit ${opened.exitCode}`).trim()}`, indeterminate: opened.timedOut || opened.exitCode === 127 };
  }
  report.action = exists ? 'opened' : 'created';
  report.created = true;
  report.checkout_root = vcs.findCheckoutRoot(dir) ?? dir;
  applyIgnores(report.checkout_root, globs, deps, report);
  return { ok: true, value: report };
}
