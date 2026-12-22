/**
 * vcs.cts — the single owner of version control for GSD-managed (Fossil)
 * projects. The only module that knows fossil's argv and output formats;
 * everything else calls these typed operations. See docs/adr/XXXX-fossil-vcs-port.md
 * for the git-to-fossil mapping and the spike evidence behind each choice.
 *
 * Contract (I/O injectable via deps.exec):
 *  - Never throws; every operation returns a VcsResult<T>.
 *  - A failure carries indeterminate: true for timeout / spawn failure / signal
 *    ('could not tell'), false when fossil ran and said no (#3911 rule).
 *  - Hashes have no fixed length (SHA1 and SHA3 mix). fossil info truncates,
 *    so full ids come from fossil whatis or %H.
 *  - Local ops pass --nosync (only sync() touches the network) and --hash: mtime+size
 *    misses a same-length rewrite within one second, which agents do routinely.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFossil as execFossilSeam, type SpawnResultOutput } from './shell-command-projection.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

export type VcsResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; indeterminate: boolean };

export type ExecFossilFn = (args: string[], opts?: { cwd?: string; env?: Record<string, string>; timeout?: number; maxBuffer?: number }) => SpawnResultOutput;

export interface VcsDeps {
  /** Override the fossil runner (default: execFossil from shell-command-projection). */
  exec?: ExecFossilFn;
  /** Per-call timeout in ms (default: the seam's 10s). */
  timeout?: number;
}

/** A path's state in the working checkout, as reported by `fossil changes --classify`. */
export interface FileStatus {
  /** Fossil's classification, e.g. EDITED, ADDED, DELETED, MISSING, EXTRA, RENAMED, CONFLICT. */
  status: string;
  /** Path relative to the checkout root, forward slashes. */
  path: string;
}

export interface CheckoutInfo {
  /** Absolute checkout root, no trailing separator. */
  root: string;
  /** Absolute path of the repository file this checkout opens. */
  repository: string;
  /** Project code shared by every clone of the repository. */
  projectCode: string;
}

export interface TimelineEntry {
  id: string;
  branch: string;
  user: string;
  date: string;
  comment: string;
}

export interface CheckoutListing {
  /** Absolute checkout root, no trailing separator. */
  root: string;
  /** False when the directory is gone but the repository still lists it (a stale entry). */
  exists: boolean;
}

/** The default branch when the repository has no `main-branch` setting. */
export const DEFAULT_BRANCH = 'trunk';

/** File names of a Fossil checkout database: `_FOSSIL_` on Windows builds, `.fslckout` elsewhere. */
export const CHECKOUT_DB_NAMES: readonly string[] = Object.freeze(['.fslckout', '_FOSSIL_']);

// ─── Internals ────────────────────────────────────────────────────────────────

function run(args: string[], cwd: string | undefined, deps: VcsDeps): SpawnResultOutput {
  const exec = deps.exec ?? execFossilSeam;
  const opts: { cwd?: string; timeout?: number } = {};
  if (cwd !== undefined) opts.cwd = cwd;
  if (deps.timeout !== undefined) opts.timeout = deps.timeout;
  return exec(args, opts);
}

function isIndeterminate(r: SpawnResultOutput): boolean {
  return r.timedOut || r.signal !== null || r.exitCode === 127 || (r.error !== null && r.exitCode !== 0);
}

function fail<T>(r: SpawnResultOutput, what: string): VcsResult<T> {
  const indeterminate = isIndeterminate(r);
  const signalled = r.signal !== null ? `killed by ${r.signal}` : '';
  const detail = r.timedOut ? 'timed out' : (r.stderr || r.stdout || (r.error ? r.error.message : '') || signalled || `exit ${r.exitCode}`);
  return { ok: false, reason: `${what}: ${detail}`, indeterminate };
}

function ok<T>(value: T): VcsResult<T> {
  return { ok: true, value };
}

function refuse<T>(reason: string): VcsResult<T> {
  return { ok: false, reason, indeterminate: false };
}

/** Parse `key:   value` lines (fossil info / whatis) into a map. First occurrence wins. */
function parseKeyValues(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^([a-z][a-z0-9-]*):\s*(.*)$/i.exec(line);
    if (m && !out.has(m[1].toLowerCase())) out.set(m[1].toLowerCase(), m[2].trim());
  }
  return out;
}

function stripTrailingSep(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
}

/** Fossil reports paths with forward slashes; hand back the platform form. */
function nativePath(p: string): string {
  return path.normalize(stripTrailingSep(p));
}

function nonEmptyLines(stdout: string): string[] {
  return stdout.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.length > 0);
}

// ─── Checkout discovery ───────────────────────────────────────────────────────

/** Facts about the checkout containing `cwd`. Fails (not indeterminate) when `cwd` is not inside a checkout. */
export function checkoutInfo(cwd: string, deps: VcsDeps = {}): VcsResult<CheckoutInfo> {
  const r = run(['info'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil info');
  const kv = parseKeyValues(r.stdout);
  const root = kv.get('local-root');
  const repository = kv.get('repository');
  if (!root || !repository) return refuse(`not inside a fossil checkout: ${cwd}`);
  return ok({ root: nativePath(root), repository: nativePath(repository), projectCode: kv.get('project-code') ?? '' });
}

/** Absolute root of the checkout containing `cwd`. */
export function repoRoot(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  const info = checkoutInfo(cwd, deps);
  return info.ok ? ok(info.value.root) : info;
}

/**
 * `cwd` relative to its checkout root, forward slashes, with a trailing `/`
 * unless it is the root itself ('' then). git's `rev-parse --show-prefix`.
 */
export function relativePrefix(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  const root = repoRoot(cwd, deps);
  if (!root.ok) return root;
  let here = path.resolve(cwd);
  let top = root.value;
  try {
    here = fs.realpathSync.native(here);
    top = fs.realpathSync.native(top);
  } catch {
    // keep the lexical forms
  }
  const rel = path.relative(top, here).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return refuse(`${cwd} is outside its checkout root ${root.value}`);
  return ok(rel === '' ? '' : `${rel}/`);
}

/** `fossil version` line, e.g. "This is fossil version 2.29 [f3c2b9a29e] …". */
export function version(deps: VcsDeps = {}): VcsResult<string> {
  const r = run(['version'], undefined, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil version');
  const line = r.stdout.trim().split(/\r?\n/)[0] ?? '';
  return line ? ok(line) : refuse('fossil version printed nothing');
}

// ─── GSD executor checkouts: the marker (no spawn) ────────────────────────────

/**
 * An executor checkout made by GSD holds this file at its root, naming the
 * main checkout. Fossil records no "main" among the checkouts of one
 * repository file, so GSD records it. The name is in the repo's ignore-glob.
 */
export const CHECKOUT_MARKER = '.gsd-checkout.json';

export interface CheckoutMarker {
  /** Absolute root of the main checkout this one was created from. */
  main: string;
  branch?: string;
  plan?: string;
}

/** The marker at `root`, or null when there is none or it does not parse. */
export function readCheckoutMarker(root: string): CheckoutMarker | null {
  try {
    const raw = fs.readFileSync(path.join(root, CHECKOUT_MARKER), 'utf8');
    if (raw.length > 64 * 1024) return null;
    const v = JSON.parse(raw) as Partial<CheckoutMarker>;
    if (typeof v.main !== 'string' || !path.isAbsolute(v.main)) return null;
    const out: CheckoutMarker = { main: path.normalize(v.main) };
    if (typeof v.branch === 'string') out.branch = v.branch;
    if (typeof v.plan === 'string') out.plan = v.plan;
    return out;
  } catch {
    return null;
  }
}

export interface CheckoutLayout {
  /** Root of the checkout containing the start directory. */
  worktreeRoot: string;
  /** Root of the main checkout: the marker's `main` when it names a live checkout, else `worktreeRoot`. */
  repoRoot: string;
}

/**
 * Where the start directory's checkout and its main checkout are, read from
 * the filesystem with no process started. Null when no checkout encloses `start`.
 */
export function checkoutLayout(start: string): CheckoutLayout | null {
  const worktreeRoot = findCheckoutRoot(start);
  if (worktreeRoot === null) return null;
  const marker = readCheckoutMarker(worktreeRoot);
  const main = marker && findCheckoutRoot(marker.main) === marker.main ? marker.main : worktreeRoot;
  return { worktreeRoot, repoRoot: main };
}

// ─── Ignore globs (no spawn for matching) ─────────────────────────────────────

/** Fossil glob: `*` matches anything (including `/`), `?` one char, `[...]` a class. */
export function fossilGlobToRegExp(glob: string, caseInsensitive = process.platform === 'win32'): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close === -1) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, close);
      if (cls.startsWith('^') || cls.startsWith('!')) cls = '^' + cls.slice(1);
      re += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = close;
    } else re += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', caseInsensitive ? 'i' : '');
}

/**
 * The repository's ignore globs: the versioned `.fossil-settings/ignore-glob`
 * when present (it overrides the setting), else the local setting.
 */
export function ignoreGlobs(cwd: string, deps: VcsDeps = {}): VcsResult<string[]> {
  const root = repoRoot(cwd, deps);
  if (!root.ok) return root;
  const split = (s: string): string[] => s.split(/[,\s]+/).map(g => g.trim()).filter(Boolean);
  try {
    return ok(split(fs.readFileSync(path.join(root.value, '.fossil-settings', 'ignore-glob'), 'utf8')));
  } catch {
    // not versioned: fall through to the setting
  }
  const r = run(['settings', 'ignore-glob'], root.value, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil settings ignore-glob');
  const m = /^ignore-glob\s+\([a-z]+\)\s+(\S.*)$/m.exec(r.stdout);
  return ok(m ? split(m[1]) : []);
}

/**
 * Whether `relPath` (relative to the checkout root, either slash) is ignored:
 * a glob matches the path or one of its parent directories, as fossil does.
 */
export function matchesIgnoreGlobs(relPath: string, globs: readonly string[]): boolean {
  const parts = relPath.replace(/\\/g, '/').replace(/^\.\/+/, '').split('/').filter(Boolean);
  const res = globs.map(g => fossilGlobToRegExp(g));
  for (let i = 1; i <= parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    if (res.some(re => re.test(prefix))) return true;
  }
  return false;
}

/** git's `check-ignore`: whether a checkout-relative path is ignored. */
export function isIgnored(cwd: string, relPath: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const globs = ignoreGlobs(cwd, deps);
  return globs.ok ? ok(matchesIgnoreGlobs(relPath, globs.value)) : globs;
}

/**
 * Walk up from `start` looking for a checkout database, without spawning
 * fossil. For hot paths (hooks, statusline) that only need "is this a
 * checkout, and where is its root". Returns null when none is found.
 */
export function findCheckoutRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    for (const name of CHECKOUT_DB_NAMES) {
      try {
        if (fs.statSync(path.join(dir, name)).isFile()) return dir;
      } catch {
        // not here
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// ─── Names and history ────────────────────────────────────────────────────────

/** Full hash of a check-in name (branch, tag, hash prefix, `current`, `tip`). */
export function resolveCheckin(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<string> {
  const r = run(['whatis', name], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `fossil whatis ${name}`);
  // `whatis` may describe several artifacts separated by blank lines; take the check-in.
  for (const block of r.stdout.split(/\r?\n\s*\r?\n/)) {
    const kv = parseKeyValues(block);
    const artifact = kv.get('artifact');
    if (artifact && /^check-in\b/i.test(kv.get('type') ?? '')) return ok(artifact.split(/\s+/)[0]);
  }
  return refuse(`no check-in named ${name}`);
}

/**
 * Whether `name` resolves to a check-in. A clean "no such check-in" is
 * `ok(false)`; only a fossil that could not answer is a failure.
 */
export function isCheckin(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const r = resolveCheckin(cwd, name, deps);
  if (r.ok) return ok(true);
  return r.indeterminate ? r : ok(false);
}

/** Full hash of the check-in the working checkout is on. */
export function headId(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  return resolveCheckin(cwd, 'current', deps);
}

/** Branch the working checkout is on. */
export function currentBranch(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  const r = run(['branch', 'current'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil branch current');
  const name = r.stdout.trim();
  return name ? ok(name) : refuse('fossil branch current printed nothing');
}

/** The repository's main branch: the `main-branch` setting, else `trunk`. */
export function defaultBranch(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  const r = run(['settings', 'main-branch'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil settings main-branch');
  // Set:   "main-branch   (local)  develop"   Unset: "main-branch"
  const m = /^main-branch\s+\([a-z]+\)\s+(\S.*)$/m.exec(r.stdout);
  return ok(m ? m[1].trim() : DEFAULT_BRANCH);
}

/** Common ancestor of two check-ins, as a full hash. */
export function mergeBase(cwd: string, a: string, b: string, deps: VcsDeps = {}): VcsResult<string> {
  const r = run(['merge-base', a, b], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `fossil merge-base ${a} ${b}`);
  const m = /pivot=([0-9a-f]+)/i.exec(r.stdout);
  return m ? ok(m[1]) : refuse(`fossil merge-base ${a} ${b}: no pivot in output`);
}

/** True when `ancestor` is an ancestor of (or the same check-in as) `descendant`. */
export function isAncestor(cwd: string, ancestor: string, descendant: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const full = resolveCheckin(cwd, ancestor, deps);
  if (!full.ok) return full;
  // `fossil merge-base X X` answers X's parent, not X: the same check-in is settled here.
  const desc = resolveCheckin(cwd, descendant, deps);
  if (!desc.ok) return desc;
  if (desc.value === full.value) return ok(true);
  const base = mergeBase(cwd, ancestor, descendant, deps);
  if (!base.ok) return base;
  return ok(base.value === full.value);
}

/**
 * Number of check-ins reachable from `to` but not from `from` (git's
 * `rev-list --count from..to`). Walks the plink graph in the repository.
 */
export function checkinCount(cwd: string, from: string, to: string, deps: VcsDeps = {}): VcsResult<number> {
  const a = resolveCheckin(cwd, from, deps);
  if (!a.ok) return a;
  const b = resolveCheckin(cwd, to, deps);
  if (!b.ok) return b;
  if (!/^[0-9a-f]+$/i.test(a.value) || !/^[0-9a-f]+$/i.test(b.value)) return refuse('unexpected hash form');
  const sql =
    'WITH RECURSIVE ' +
    `fa(rid) AS (SELECT rid FROM blob WHERE uuid='${a.value}' UNION SELECT pid FROM plink JOIN fa ON plink.cid=fa.rid), ` +
    `tb(rid) AS (SELECT rid FROM blob WHERE uuid='${b.value}' UNION SELECT pid FROM plink JOIN tb ON plink.cid=tb.rid) ` +
    'SELECT count(*) FROM tb WHERE rid NOT IN (SELECT rid FROM fa)';
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'count check-ins');
  const n = Number.parseInt(r.stdout.trim(), 10);
  return Number.isFinite(n) ? ok(n) : refuse(`count check-ins: unexpected output ${r.stdout.trim()}`);
}

/** Most recent check-ins, newest first. `branch` limits to one branch. */
export function timeline(cwd: string, opts: { limit?: number; branch?: string } = {}, deps: VcsDeps = {}): VcsResult<TimelineEntry[]> {
  const args = ['timeline', '-n', String(opts.limit ?? 20), '-t', 'ci', '-F', '%H\t%b\t%a\t%d\t%c'];
  if (opts.branch) args.push('-b', opts.branch);
  const r = run(args, cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil timeline');
  const entries: TimelineEntry[] = [];
  for (const line of nonEmptyLines(r.stdout)) {
    const parts = line.split('\t');
    if (parts.length < 5 || !/^[0-9a-f]{16,}$/i.test(parts[0])) continue; // skips "--- entry limit ---"
    entries.push({ id: parts[0], branch: parts[1], user: parts[2], date: parts[3], comment: parts.slice(4).join('\t') });
  }
  return ok(entries);
}

/** Files that differ between two check-ins, with fossil's classification (ADDED, DELETED, CHANGED, …). */
export function diffRange(cwd: string, from: string, to: string, deps: VcsDeps = {}): VcsResult<FileStatus[]> {
  const r = run(['diff', '--from', from, '--to', to, '--brief'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `fossil diff --from ${from} --to ${to}`);
  const out: FileStatus[] = [];
  for (const line of nonEmptyLines(r.stdout)) {
    const m = /^([A-Z_]+)\s+(.+)$/.exec(line);
    if (m) out.push({ status: m[1], path: m[2].replace(/\\/g, '/') });
  }
  return ok(out);
}

/** Unified diff text between two check-ins, optionally limited to some paths. */
export function diffText(cwd: string, from: string, to: string, paths: string[] = [], deps: VcsDeps = {}): VcsResult<string> {
  const args = ['diff', '--from', from, '--to', to];
  if (paths.length) args.push('--', ...paths);
  const exec = deps.exec ?? execFossilSeam;
  const r = exec(args, { cwd, timeout: deps.timeout ?? 30_000, maxBuffer: 64 * 1024 * 1024 });
  return r.exitCode === 0 ? ok(r.stdout) : fail(r, `fossil diff --from ${from} --to ${to}`);
}

// ─── Working-checkout state ───────────────────────────────────────────────────

/**
 * Every path that differs from the checked-out version, plus unmanaged files,
 * relative to the checkout root. Dotfiles are included.
 */
export function status(cwd: string, deps: VcsDeps = {}): VcsResult<FileStatus[]> {
  const root = repoRoot(cwd, deps);
  if (!root.ok) return root;
  const r = run(['changes', '--differ', '--dotfiles', '--classify', '--hash'], root.value, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil changes');
  const out: FileStatus[] = [];
  for (const line of nonEmptyLines(r.stdout)) {
    const m = /^([A-Z_]+)\s+(.+)$/.exec(line);
    // GSD's own executor marker is never project work, even when a versioned ignore-glob omits it.
    if (m && !(m[1] === 'EXTRA' && m[2] === CHECKOUT_MARKER)) out.push({ status: m[1], path: m[2].replace(/\\/g, '/') });
  }
  return ok(out);
}

/** Managed files with uncommitted changes (everything `status` reports except EXTRA). */
export function changedFiles(cwd: string, deps: VcsDeps = {}): VcsResult<string[]> {
  const s = status(cwd, deps);
  return s.ok ? ok(s.value.filter(f => f.status !== 'EXTRA').map(f => f.path)) : s;
}

/** Unmanaged files that are not ignored. */
export function untrackedFiles(cwd: string, deps: VcsDeps = {}): VcsResult<string[]> {
  const s = status(cwd, deps);
  return s.ok ? ok(s.value.filter(f => f.status === 'EXTRA').map(f => f.path)) : s;
}

/** True when the checkout has no uncommitted changes to managed files and no unmanaged files. */
export function isClean(cwd: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const s = status(cwd, deps);
  return s.ok ? ok(s.value.length === 0) : s;
}

/** Every managed file in the checked-out version, relative to the checkout root. */
export function trackedFiles(cwd: string, deps: VcsDeps = {}): VcsResult<string[]> {
  const root = repoRoot(cwd, deps);
  if (!root.ok) return root;
  const r = run(['ls'], root.value, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil ls');
  return ok(nonEmptyLines(r.stdout).map(l => l.replace(/\\/g, '/')));
}

// ─── Writing ──────────────────────────────────────────────────────────────────

/** Put files under version control. Paths are relative to `cwd` or absolute. */
export function addFiles(cwd: string, files: string[], deps: VcsDeps = {}): VcsResult<void> {
  if (files.length === 0) return ok(undefined);
  const r = run(['add', '--', ...files], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil add');
}

export interface CommitOptions {
  message: string;
  /** Commit only these files (Fossil has no staging index). Required: GSD never commits the whole checkout implicitly. */
  files: string[];
  /** Commit onto a new branch with this name. */
  branch?: string;
  /** Record this login as the author (e.g. the agent user). */
  user?: string;
  /** Also `fossil add` any of `files` that are not yet managed. */
  addNew?: boolean;
  allowEmpty?: boolean;
  /** Skip before-commit hooks (fossil `--no-verify`), for `workflow.worktree_skip_hooks`. */
  noVerify?: boolean;
}

/** Commit the named files and return the new check-in's full hash. */
export function commitFiles(cwd: string, opts: CommitOptions, deps: VcsDeps = {}): VcsResult<string> {
  if (!opts.message.trim()) return refuse('commit message is empty');
  if (opts.files.length === 0 && !opts.allowEmpty) return refuse('no files named; GSD commits an explicit file list');
  if (opts.addNew) {
    const added = addFiles(cwd, opts.files, deps);
    if (!added.ok) return added;
  }
  const args = ['commit', '-m', opts.message, '--no-warnings', '--nosync', '--hash'];
  if (opts.branch) args.push('--branch', opts.branch);
  if (opts.user) args.push('--user-override', opts.user);
  if (opts.allowEmpty) args.push('--allow-empty');
  if (opts.noVerify) args.push('--no-verify');
  if (opts.files.length > 0) args.push('--', ...opts.files);
  const r = run(args, cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil commit');
  const m = /New_Version:\s*([0-9a-f]+)/i.exec(r.stdout);
  return m ? ok(m[1]) : refuse('fossil commit: no New_Version in output');
}

/**
 * Commit a pending merge (after `merge` reported no conflicts). Fossil commits
 * a merge whole, so this takes no file list. Refused while conflicts remain.
 */
export function commitMerge(cwd: string, opts: { message: string; user?: string; noVerify?: boolean }, deps: VcsDeps = {}): VcsResult<string> {
  if (!opts.message.trim()) return refuse('commit message is empty');
  const args = ['commit', '-m', opts.message, '--no-warnings', '--nosync', '--hash'];
  if (opts.user) args.push('--user-override', opts.user);
  if (opts.noVerify) args.push('--no-verify');
  const r = run(args, cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil commit (merge)');
  const m = /New_Version:\s*([0-9a-f]+)/i.exec(r.stdout);
  return m ? ok(m[1]) : refuse('fossil commit: no New_Version in output');
}

/** Discard uncommitted changes to the named files (all files when none are named). */
export function revertFiles(cwd: string, files: string[] = [], deps: VcsDeps = {}): VcsResult<void> {
  const r = run(files.length ? ['revert', '--', ...files] : ['revert'], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil revert');
}

/** Save uncommitted changes to the stash and revert the checkout. */
export function stash(cwd: string, message: string, deps: VcsDeps = {}): VcsResult<void> {
  const r = run(['stash', 'save', '-m', message], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil stash save');
}

/** Move the checkout to another check-in or branch tip. */
export function update(cwd: string, to: string, deps: VcsDeps = {}): VcsResult<void> {
  const r = run(['update', to, '--nosync'], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, `fossil update ${to}`);
}

/** Create branch `name` starting at check-in `from` (does not move the checkout). */
export function createBranch(cwd: string, name: string, from: string, deps: VcsDeps = {}): VcsResult<void> {
  const r = run(['branch', 'new', name, from, '--nosync'], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, `fossil branch new ${name}`);
}

/** Merge `from` into the checkout. The merge is left uncommitted; call `commitFiles` (or abort with `revertFiles`). */
export function merge(cwd: string, from: string, deps: VcsDeps = {}): VcsResult<{ conflicts: string[] }> {
  const r = run(['merge', from, '--nosync'], cwd, deps);
  if (r.exitCode !== 0 && !/conflict/i.test(r.stdout + r.stderr)) return fail(r, `fossil merge ${from}`);
  const conflicts = nonEmptyLines(r.stdout)
    .map(l => /^\*{3,}\s*\d*\s*merge conflicts? in (.+)$/i.exec(l) ?? /^CONFLICT\s+(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(m => m[1].trim().replace(/\\/g, '/'));
  return ok({ conflicts });
}

/** Tag a check-in. */
export function tag(cwd: string, name: string, checkin: string, deps: VcsDeps = {}): VcsResult<void> {
  const r = run(['tag', 'add', name, checkin], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, `fossil tag add ${name}`);
}

/** Push and pull with the default remote. The only operation here that touches the network. */
export function sync(cwd: string, deps: VcsDeps = {}): VcsResult<void> {
  const r = run(['sync'], cwd, { timeout: 120_000, ...deps });
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil sync');
}

// ─── Ignores ──────────────────────────────────────────────────────────────────

/**
 * Keep a machine-local path out of `status` without changing any managed
 * file, by adding a glob to the repository's local (unversioned) ignore-glob
 * setting. Refused when the project versions `.fossil-settings/ignore-glob`,
 * because the versioned file overrides the local setting.
 */
export function ignoreLocal(cwd: string, glob: string, deps: VcsDeps = {}): VcsResult<void> {
  const root = repoRoot(cwd, deps);
  if (!root.ok) return root;
  if (fs.existsSync(path.join(root.value, '.fossil-settings', 'ignore-glob'))) {
    return refuse('.fossil-settings/ignore-glob is versioned and overrides the local setting; add the glob there instead');
  }
  const cur = run(['settings', 'ignore-glob'], root.value, deps);
  if (cur.exitCode !== 0) return fail(cur, 'fossil settings ignore-glob');
  const m = /^ignore-glob\s+\([a-z]+\)\s+(\S.*)$/m.exec(cur.stdout);
  const globs = m ? m[1].split(/[,\s]+/).filter(Boolean) : [];
  if (globs.includes(glob)) return ok(undefined);
  // The trailing comma is an empty list entry Fossil skips. It stops the Windows
  // build's argv wildcard expansion (the C runtime globs any argument holding
  // `*`), which otherwise stores the matching file names instead of the glob.
  const r = run(['settings', 'ignore-glob', `${[...globs, glob].join(',')},`], root.value, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil settings ignore-glob (set)');
}

// ─── Checkouts (executor isolation, ADR-XXXX §2) ──────────────────────────────

export interface CreateCheckoutOptions {
  /** Absolute path of the repository file (CheckoutInfo.repository of the main checkout). */
  repository: string;
  /** Directory to open the checkout in. Created if missing; must be empty. */
  dir: string;
  /** Check-in or branch to start from (default: the main branch). */
  from?: string;
  /** Create this new branch at `from` and move the checkout onto it. */
  branch?: string;
  /** Root of the main checkout; when set, the new checkout gets a CHECKOUT_MARKER naming it. */
  mainRoot?: string;
  /** Plan id recorded in the marker. */
  plan?: string;
}

/** Open another checkout of the same repository file in `dir`. */
export function createCheckout(opts: CreateCheckoutOptions, deps: VcsDeps = {}): VcsResult<CheckoutInfo> {
  try {
    fs.mkdirSync(opts.dir, { recursive: true });
    if (fs.readdirSync(opts.dir).length > 0) return refuse(`checkout directory is not empty: ${opts.dir}`);
  } catch (e) {
    return { ok: false, reason: `cannot create ${opts.dir}: ${(e as Error).message}`, indeterminate: true };
  }
  const args = ['open', opts.repository, '--nosync'];
  if (opts.from) args.splice(2, 0, opts.from);
  const opened = run(args, opts.dir, deps);
  if (opened.exitCode !== 0) return fail(opened, `fossil open ${opts.repository}`);
  if (opts.branch) {
    const base = opts.from ?? 'current';
    const made = createBranch(opts.dir, opts.branch, base, deps);
    if (!made.ok) return made;
    const moved = update(opts.dir, opts.branch, deps);
    if (!moved.ok) return moved;
  }
  if (opts.mainRoot) {
    const marker: CheckoutMarker = { main: path.resolve(opts.mainRoot) };
    if (opts.branch) marker.branch = opts.branch;
    if (opts.plan) marker.plan = opts.plan;
    try {
      fs.writeFileSync(path.join(opts.dir, CHECKOUT_MARKER), JSON.stringify(marker, null, 2) + '\n');
    } catch (e) {
      return { ok: false, reason: `cannot write ${CHECKOUT_MARKER}: ${(e as Error).message}`, indeterminate: true };
    }
    // The repository's ignore-glob is shared by every checkout; a versioned one is the project's to edit.
    ignoreLocal(opts.dir, CHECKOUT_MARKER, deps);
  }
  return checkoutInfo(opts.dir, deps);
}

/**
 * Close the checkout in `dir` and delete the directory. Refused when the
 * checkout has uncommitted or unmanaged files, unless `force` is set: GSD never
 * silently discards work.
 */
export function removeCheckout(dir: string, opts: { force?: boolean } = {}, deps: VcsDeps = {}): VcsResult<void> {
  if (!opts.force) {
    const clean = isClean(dir, deps);
    if (!clean.ok) return clean;
    if (!clean.value) return refuse(`checkout has uncommitted or unmanaged files: ${dir}`);
  }
  const closed = run(opts.force ? ['close', '--force'] : ['close'], dir, deps);
  if (closed.exitCode !== 0) return fail(closed, 'fossil close');
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, reason: `closed, but could not delete ${dir}: ${(e as Error).message}`, indeterminate: true };
  }
  return ok(undefined);
}

/**
 * Every checkout the repository knows about. A directory deleted without
 * `fossil close` stays listed; it comes back with `exists: false`.
 */
export function listCheckouts(cwd: string, deps: VcsDeps = {}): VcsResult<CheckoutListing[]> {
  const r = run(['sql', "SELECT substr(name, 7) FROM config WHERE name GLOB 'ckout:*' ORDER BY name"], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'list checkouts');
  return ok(nonEmptyLines(r.stdout).map(line => {
    const root = nativePath(line);
    let exists = false;
    try {
      exists = CHECKOUT_DB_NAMES.some(n => fs.existsSync(path.join(root, n)));
    } catch {
      exists = false;
    }
    return { root, exists };
  }));
}

/**
 * Drop the repository's record (`ckout:` row) of the checkout at `root`, the
 * cleanup for a directory deleted without `fossil close`. Refused while a
 * checkout database still exists at `root`: that checkout is live, so close it
 * with `removeCheckout` instead. `ok(false)` when no row named `root`.
 */
export function forgetCheckout(cwd: string, root: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const target = nativePath(root);
  if (CHECKOUT_DB_NAMES.some(n => fs.existsSync(path.join(target, n)))) return refuse(`checkout is still open at ${target}; close it instead`);
  const r = run(['sql', "SELECT name FROM config WHERE name GLOB 'ckout:*' ORDER BY name"], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'list checkouts');
  const same = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  const names = nonEmptyLines(r.stdout).filter(n => n.startsWith('ckout:') && same(nativePath(n.slice(6)), target));
  if (names.length === 0) return ok(false);
  const list = names.map(n => `'${n.replace(/'/g, "''")}'`).join(',');
  const del = run(['sql', `DELETE FROM config WHERE name IN (${list})`], cwd, deps);
  return del.exitCode === 0 ? ok(true) : fail(del, 'forget checkout');
}

/**
 * Close branch `name` (fossil's closed tag on its leaf), the end of an
 * executor branch once it is merged. Fossil never deletes a branch; a closed
 * one drops out of the open-leaf list. A branch with no open leaf is a no-op.
 */
export function closeBranch(cwd: string, name: string, opts: { user?: string } = {}, deps: VcsDeps = {}): VcsResult<void> {
  const args = ['branch', 'close', name];
  if (opts.user) args.push('--user-override', opts.user);
  const r = run(args, cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, `fossil branch close ${name}`);
}

// ─── Tags (milestone release tags) ────────────────────────────────────────────

/** A safe Fossil symbolic tag name: no leading `-`, no whitespace, quotes or control characters, no internal prefix. */
export function isValidTagName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._+/@-]{0,127}$/.test(name) && !/^(wiki|tkt|event|sym)-/.test(name);
}

/**
 * Full hashes of every check-in carrying the symbolic tag `name` (fossil
 * lets one tag sit on several check-ins), newest first. Empty when no
 * check-in has it. Refused for a name `isValidTagName` rejects.
 */
export function checkinsWithTag(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<string[]> {
  if (!isValidTagName(name)) return refuse(`invalid tag name: ${name}`);
  const sql =
    'SELECT blob.uuid FROM tagxref JOIN tag ON tag.tagid=tagxref.tagid JOIN blob ON blob.rid=tagxref.rid ' +
    `JOIN event ON event.objid=tagxref.rid AND event.type='ci' WHERE tag.tagname='sym-${name}' AND tagxref.tagtype>0 ` +
    'ORDER BY event.mtime DESC';
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `find check-ins tagged ${name}`);
  return ok(nonEmptyLines(r.stdout).map(l => l.trim()).filter(l => /^[0-9a-f]+$/i.test(l)));
}

/**
 * Add the non-propagating symbolic tag `name` to `checkin`, with an optional
 * value (a release message). Local only: the tag reaches a remote with the
 * next `sync`. Refused for a name `isValidTagName` rejects.
 */
export function tagCheckin(cwd: string, name: string, checkin: string, value?: string, deps: VcsDeps = {}): VcsResult<void> {
  if (!isValidTagName(name)) return refuse(`invalid tag name: ${name}`);
  if (checkin.startsWith('-')) return refuse(`invalid check-in name: ${checkin}`);
  // fossil's option scan has no `--` terminator for `tag add`; a leading `-` would read as a flag.
  if (value !== undefined && value.startsWith('-')) return refuse('tag value must not start with "-"');
  const args = ['tag', 'add', name, checkin];
  if (value !== undefined && value !== '') args.push(value);
  const r = run(args, cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, `fossil tag add ${name}`);
}

// ─── Commit verbs (gsd-tools commit / commit-to-subrepo / pr-subrepo) ─────────

/** True when a failed VcsResult is a spawn timeout (the commit may or may not have landed). */
export function isTimeout(r: VcsResult<unknown>): boolean {
  return !r.ok && r.indeterminate && /\btimed out\b/i.test(r.reason);
}

export interface CommitPathsOptions {
  message: string;
  /** Commit only these paths (files or directories, relative to `cwd`). Must be managed already. */
  files: string[];
  /** Put the check-in on this new branch (fossil `commit --branch`); the checkout moves onto it. */
  branch?: string;
  user?: string;
  /** Skip before-commit hooks (fossil `--no-verify`). */
  noVerify?: boolean;
}

/**
 * Commit the named paths. Unlike `commitFiles`, fossil's "nothing has changed"
 * is an answer, not a failure: `ok({ id: null })`. Never adds files.
 */
export function commitPaths(cwd: string, opts: CommitPathsOptions, deps: VcsDeps = {}): VcsResult<{ id: string | null }> {
  if (!opts.message.trim()) return refuse('commit message is empty');
  if (opts.files.length === 0) return refuse('no files named; GSD commits an explicit file list');
  const args = ['commit', '-m', opts.message, '--no-warnings', '--nosync', '--hash', '--no-prompt'];
  if (opts.branch) args.push('--branch', opts.branch);
  if (opts.user) args.push('--user-override', opts.user);
  if (opts.noVerify) args.push('--no-verify');
  args.push('--', ...opts.files);
  const r = run(args, cwd, deps);
  if (r.exitCode !== 0) {
    if (!isIndeterminate(r) && /nothing has changed/i.test(r.stdout + r.stderr)) return ok({ id: null });
    return fail(r, 'fossil commit');
  }
  const m = /New_Version:\s*([0-9a-f]+)/i.exec(r.stdout);
  return m ? ok({ id: m[1] }) : refuse('fossil commit: no New_Version in output');
}

/** Stop managing the named files without touching the disk (`fossil forget`); the removal lands with the next commit naming them. */
export function forgetFiles(cwd: string, files: string[], deps: VcsDeps = {}): VcsResult<void> {
  if (files.length === 0) return ok(undefined);
  const r = run(['forget', '--', ...files], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil forget');
}

/** The check-in comment of `name` (default: the checked-out version). */
export function checkinComment(cwd: string, name = 'current', deps: VcsDeps = {}): VcsResult<string> {
  const id = resolveCheckin(cwd, name, deps);
  if (!id.ok) return id;
  if (!/^[0-9a-f]+$/i.test(id.value)) return refuse('unexpected hash form');
  const sql = `SELECT coalesce(ecomment, comment) FROM event WHERE objid=(SELECT rid FROM blob WHERE uuid='${id.value}')`;
  const r = run(['sql', sql], cwd, deps);
  return r.exitCode === 0 ? ok(r.stdout.trim()) : fail(r, 'read check-in comment');
}

/**
 * git's `rev-list --count HEAD` plus the root commit's date: the number of
 * check-ins in `name`'s ancestry (itself included) and the earliest one's date (YYYY-MM-DD).
 */
export function historySummary(cwd: string, name = 'current', deps: VcsDeps = {}): VcsResult<{ count: number; firstDate: string | null }> {
  const id = resolveCheckin(cwd, name, deps);
  if (!id.ok) return id;
  if (!/^[0-9a-f]+$/i.test(id.value)) return refuse('unexpected hash form');
  const sql =
    'WITH RECURSIVE anc(rid) AS (SELECT rid FROM blob WHERE uuid=' + `'${id.value}'` +
    ' UNION SELECT pid FROM plink JOIN anc ON plink.cid=anc.rid) ' +
    "SELECT count(*) || '|' || coalesce(date(min(event.mtime)), '') FROM anc JOIN event ON event.objid=anc.rid AND event.type='ci'";
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'summarize history');
  const m = /^(\d+)\|(\S*)$/.exec(r.stdout.trim());
  return m ? ok({ count: Number(m[1]), firstDate: m[2] || null }) : refuse(`summarize history: unexpected output ${r.stdout.trim()}`);
}

/** Whether a branch named `name` exists, open or closed. Fossil branches are never deleted, only closed. */
export function branchExists(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const r = run(['branch', 'list', '-a'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil branch list');
  return ok(nonEmptyLines(r.stdout).some(l => l.replace(/^\s*\*?\s*/, '').trim() === name));
}

/** Whether any check-in in the checked-out version's ancestry touched `relPath` (a file or a directory). */
export function pathHasHistory(cwd: string, relPath: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const r = run(['timeline', 'ancestors', 'current', '-p', relPath, '-n', '1', '-t', 'ci', '-F', '%H'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `fossil timeline -p ${relPath}`);
  return ok(nonEmptyLines(r.stdout).some(l => /^[0-9a-f]{16,}$/i.test(l.trim())));
}

/** The default remote URL, or null when none is set (`fossil remote` prints `off`). */
export function remoteUrl(cwd: string, deps: VcsDeps = {}): VcsResult<string | null> {
  const r = run(['remote'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil remote');
  const url = r.stdout.trim();
  return ok(url === '' || url === 'off' ? null : url);
}

export interface FossilHook {
  id: number;
  type: string;
  command: string;
  sequence: number;
}

/** The repository's hooks (`fossil hook list`). Hooks live in the repository, so every checkout shares them. */
export function listHooks(cwd: string, deps: VcsDeps = {}): VcsResult<FossilHook[]> {
  const r = run(['hook', 'list'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil hook list');
  const hooks: FossilHook[] = [];
  let cur: FossilHook | null = null;
  for (const line of nonEmptyLines(r.stdout)) {
    const head = /^\s*(\d+):\s*type\s*=\s*(.*)$/.exec(line);
    if (head) { cur = { id: Number(head[1]), type: head[2].trim(), command: '', sequence: 0 }; hooks.push(cur); continue; }
    const kv = /^\s*(command|sequence)\s*=\s*(.*)$/.exec(line);
    if (kv && cur) {
      if (kv[1] === 'command') cur.command = kv[2];
      else cur.sequence = Number(kv[2]) || 0;
    }
  }
  return ok(hooks);
}

/** Register a hook. `type` is fossil's (e.g. `before-commit`); `command` may use %A / %R substitutions. */
export function addHook(cwd: string, opts: { type: string; command: string; sequence?: number }, deps: VcsDeps = {}): VcsResult<void> {
  const args = ['hook', 'add', '--type', opts.type, '--command', opts.command];
  if (opts.sequence !== undefined) args.push('--sequence', String(opts.sequence));
  const r = run(args, cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil hook add');
}

/** Delete hooks by id. */
export function deleteHooks(cwd: string, ids: number[], deps: VcsDeps = {}): VcsResult<void> {
  if (ids.length === 0) return ok(undefined);
  const r = run(['hook', 'delete', ...ids.map(String)], cwd, deps);
  return r.exitCode === 0 ? ok(undefined) : fail(r, 'fossil hook delete');
}

/**
 * Full hash of the most recent check-in that added a file whose
 * checkout-relative path matches the fossil glob `glob` (`*` crosses `/`);
 * git's `log --diff-filter=A -1 -- <pathspec>`. `ok(null)` when none did.
 */
export function lastCheckinAdding(cwd: string, glob: string, deps: VcsDeps = {}): VcsResult<string | null> {
  if (glob === '' || /[\x00-\x1f]/.test(glob)) return refuse(`invalid path glob: ${JSON.stringify(glob)}`);
  const sql =
    'SELECT blob.uuid FROM mlink JOIN filename ON filename.fnid=mlink.fnid JOIN blob ON blob.rid=mlink.mid ' +
    'JOIN event ON event.objid=mlink.mid AND event.type=\'ci\' ' +
    `WHERE mlink.pid=0 AND mlink.fid>0 AND filename.name GLOB '${glob.replace(/'/g, "''")}' ` +
    'ORDER BY event.mtime DESC LIMIT 1';
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `find the check-in adding ${glob}`);
  const id = r.stdout.trim();
  return ok(/^[0-9a-f]+$/i.test(id) ? id : null);
}

// ─── History queries over the repository tables (evaluation scope) ───────────

/** A check-in: full hash, parents (primary first), time (unix seconds) and its whole comment. */
export interface CheckinMeta {
  id: string;
  parents: string[];
  time: number;
  comment: string;
}

const HASH_ARG_RE = /^[0-9a-f]{4,64}$/i;

/**
 * `hex(a) || '.' || hex(b) …`: one output line per row whose fields survive any
 * content (fossil's sql shell rewrites control characters, so no raw separator works).
 */
function hexRow(...exprs: string[]): string {
  return exprs.map(e => `hex(${e})`).join(" || '.' || ");
}

/** Run a query built with hexRow and decode its rows. Output can be large (a whole history). */
function sqlRecords(cwd: string, sql: string, what: string, deps: VcsDeps): VcsResult<string[][]> {
  const exec = deps.exec ?? execFossilSeam;
  const r = exec(['sql', sql], { cwd, timeout: deps.timeout ?? 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.exitCode !== 0) return fail(r, what);
  const rows: string[][] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) rows.push(trimmed.split('.').map(h => Buffer.from(h, 'hex').toString('utf8')));
  }
  return ok(rows);
}

/** `('h1'),('h2')` for a VALUES list; null when any entry is not a hex hash or prefix. */
function hashValues(ids: readonly string[]): string | null {
  if (ids.length === 0 || ids.some(id => !HASH_ARG_RE.test(id))) return null;
  return ids.map(id => `('${id.toLowerCase()}')`).join(',');
}

const META_COLUMNS = hexRow(
  'b.uuid',
  "coalesce((SELECT group_concat(u, ' ') FROM (SELECT pb.uuid AS u FROM plink JOIN blob pb ON pb.rid=plink.pid " +
  "WHERE plink.cid=b.rid ORDER BY plink.isprim DESC, plink.pid)), '')",
  'CAST(round((e.mtime-2440587.5)*86400) AS INTEGER)',
  "coalesce(e.ecomment, e.comment, '')",
);

function toMeta(row: string[]): CheckinMeta | null {
  const [id = '', parents = '', time = '', comment = ''] = row;
  if (!HASH_ARG_RE.test(id)) return null;
  return { id, parents: parents.split(' ').filter(Boolean), time: Number(time), comment: comment.replace(/\r\n/g, '\n') };
}

/**
 * Full hashes of the check-ins each hex prefix names (4-64 chars). An empty
 * list means no check-in has that prefix; more than one means it is ambiguous.
 */
export function matchCheckinPrefixes(cwd: string, prefixes: string[], deps: VcsDeps = {}): VcsResult<Map<string, string[]>> {
  const out = new Map<string, string[]>(prefixes.map(p => [p, []]));
  if (prefixes.length === 0) return ok(out);
  const values = hashValues(prefixes);
  if (values === null) return refuse('a check-in prefix is not 4-64 hex characters');
  const sql = `WITH p(v) AS (VALUES ${values}) SELECT ${hexRow('p.v', 'b.uuid')} FROM p ` +
    "JOIN blob b ON b.uuid GLOB p.v || '*' JOIN event e ON e.objid=b.rid AND e.type='ci'";
  const rows = sqlRecords(cwd, sql, 'match check-in prefixes', deps);
  if (!rows.ok) return rows;
  const byLower = new Map(prefixes.map(p => [p.toLowerCase(), p]));
  for (const [prefix = '', id = ''] of rows.value) {
    const key = byLower.get(prefix);
    if (key !== undefined) out.get(key)?.push(id);
  }
  return ok(out);
}

/** Parents, time and comment of each named check-in (full hashes), in input order; unknown ids are omitted. */
export function checkinMeta(cwd: string, ids: string[], deps: VcsDeps = {}): VcsResult<CheckinMeta[]> {
  if (ids.length === 0) return ok([]);
  const values = hashValues(ids);
  if (values === null) return refuse('a check-in id is not 4-64 hex characters');
  const sql = `WITH want(v) AS (VALUES ${values}) SELECT ${META_COLUMNS} FROM want JOIN blob b ON b.uuid=want.v ` +
    "JOIN event e ON e.objid=b.rid AND e.type='ci'";
  const rows = sqlRecords(cwd, sql, 'read check-ins', deps);
  if (!rows.ok) return rows;
  const byId = new Map<string, CheckinMeta>();
  for (const row of rows.value) {
    const meta = toMeta(row);
    if (meta) byId.set(meta.id, meta);
  }
  return ok(ids.map(id => byId.get(id.toLowerCase())).filter((m): m is CheckinMeta => m !== undefined));
}

function ancestorsCte(name: string, values: string): string {
  return `${name}(rid) AS (SELECT rid FROM blob WHERE uuid IN (SELECT column1 FROM (VALUES ${values})) ` +
    `UNION SELECT plink.pid FROM plink JOIN ${name} ON plink.cid=${name}.rid)`;
}

export interface ReachableOptions {
  /** Full hashes to walk back from (inclusive), or 'all' for every check-in in the repository. */
  from: string[] | 'all';
  /** Drop check-ins reachable from these (inclusive): git's `^<id>`. */
  exclude?: string[];
  /** Only check-ins made at or after this unix time. */
  since?: number;
  limit?: number;
}

/**
 * Check-ins reachable from `from` through every parent (merges included) and
 * not reachable from `exclude`, newest first: git's `rev-list`/`log a ^b`.
 */
export function reachableCheckins(cwd: string, opts: ReachableOptions, deps: VcsDeps = {}): VcsResult<CheckinMeta[]> {
  const ctes: string[] = [];
  let source = "(SELECT objid AS rid FROM event WHERE type='ci')";
  if (opts.from !== 'all') {
    if (opts.from.length === 0) return ok([]);
    const values = hashValues(opts.from);
    if (values === null) return refuse('a check-in id is not 4-64 hex characters');
    ctes.push(ancestorsCte('anc', values));
    source = 'anc';
  }
  const where: string[] = [];
  if (opts.exclude && opts.exclude.length > 0) {
    const values = hashValues(opts.exclude);
    if (values === null) return refuse('an excluded check-in id is not 4-64 hex characters');
    ctes.push(ancestorsCte('excl', values));
    where.push('b.rid NOT IN (SELECT rid FROM excl)');
  }
  if (opts.since !== undefined && Number.isFinite(opts.since)) where.push(`e.mtime >= ${opts.since / 86400 + 2440587.5}`);
  const sql = `${ctes.length ? 'WITH RECURSIVE ' + ctes.join(', ') + ' ' : ''}SELECT ${META_COLUMNS} FROM ${source} s ` +
    "JOIN blob b ON b.rid=s.rid JOIN event e ON e.objid=b.rid AND e.type='ci'" +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') + ' ORDER BY e.mtime DESC, b.rid DESC' +
    (opts.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(opts.limit))}` : '');
  const rows = sqlRecords(cwd, sql, 'walk check-ins', deps);
  if (!rows.ok) return rows;
  return ok(rows.value.map(toMeta).filter((m): m is CheckinMeta => m !== null));
}

/** The named check-ins that are not an ancestor of another named one, newest first. */
export function tipCheckins(cwd: string, ids: string[], deps: VcsDeps = {}): VcsResult<string[]> {
  if (ids.length === 0) return ok([]);
  const values = hashValues(ids);
  if (values === null) return refuse('a check-in id is not 4-64 hex characters');
  const sql = `WITH RECURSIVE want(rid) AS (SELECT rid FROM blob WHERE uuid IN (SELECT column1 FROM (VALUES ${values}))), ` +
    'strict(rid) AS (SELECT pid FROM plink WHERE cid IN (SELECT rid FROM want) UNION SELECT plink.pid FROM plink JOIN strict ON plink.cid=strict.rid) ' +
    `SELECT ${hexRow('b.uuid')} FROM want JOIN blob b ON b.rid=want.rid JOIN event e ON e.objid=b.rid ` +
    'WHERE want.rid NOT IN (SELECT rid FROM strict) ORDER BY e.mtime DESC, b.rid DESC';
  const rows = sqlRecords(cwd, sql, 'find tip check-ins', deps);
  return rows.ok ? ok(rows.value.map(r => r[0] ?? '').filter(Boolean)) : rows;
}

/**
 * Every checkout-relative path any of the named check-ins changed against any
 * of its parents (merge parents and rename sources included). Over-inclusive by design.
 */
export function filesTouched(cwd: string, ids: string[], deps: VcsDeps = {}): VcsResult<string[]> {
  if (ids.length === 0) return ok([]);
  const values = hashValues(ids);
  if (values === null) return refuse('a check-in id is not 4-64 hex characters');
  const sql = `WITH want(rid) AS (SELECT rid FROM blob WHERE uuid IN (SELECT column1 FROM (VALUES ${values}))) ` +
    `SELECT DISTINCT ${hexRow('f.name')} FROM mlink m JOIN filename f ON f.fnid=m.fnid OR f.fnid=m.pfnid ` +
    'WHERE m.mid IN (SELECT rid FROM want)';
  const rows = sqlRecords(cwd, sql, 'list touched files', deps);
  return rows.ok ? ok(rows.value.map(r => r[0] ?? '').filter(Boolean)) : rows;
}

/**
 * The oldest check-in reachable from `ref` (a full hash) that added a file under
 * the checkout-relative directory `dirPrefix` (forward slashes, trailing `/`).
 */
export function firstCheckinAddingUnder(cwd: string, ref: string, dirPrefix: string, deps: VcsDeps = {}): VcsResult<string | null> {
  const values = hashValues([ref]);
  if (values === null) return refuse('ref is not a 4-64 hex check-in id');
  if (!dirPrefix.endsWith('/') || /[\x00-\x1f]/.test(dirPrefix)) return refuse(`invalid directory prefix: ${JSON.stringify(dirPrefix)}`);
  const quoted = dirPrefix.replace(/'/g, "''");
  const sql = `WITH RECURSIVE ${ancestorsCte('anc', values)} SELECT ${hexRow('b.uuid')} FROM mlink m ` +
    'JOIN filename f ON f.fnid=m.fnid JOIN blob b ON b.rid=m.mid JOIN event e ON e.objid=m.mid ' +
    `WHERE m.pid=0 AND m.fid>0 AND m.mid IN (SELECT rid FROM anc) AND substr(f.name, 1, ${dirPrefix.length})='${quoted}' ` +
    'ORDER BY e.mtime ASC, b.rid ASC LIMIT 1';
  const rows = sqlRecords(cwd, sql, `find the first check-in adding under ${dirPrefix}`, deps);
  return rows.ok ? ok(rows.value[0]?.[0] || null) : rows;
}

/** The newest check-in reachable from `ref` (a full hash) carrying a plain (non-branch) tag: git's `describe --tags --abbrev=0`. */
export function nearestTaggedAncestor(cwd: string, ref: string, deps: VcsDeps = {}): VcsResult<{ tag: string; id: string } | null> {
  const values = hashValues([ref]);
  if (values === null) return refuse('ref is not a 4-64 hex check-in id');
  const sql = `WITH RECURSIVE ${ancestorsCte('anc', values)} SELECT ${hexRow('substr(t.tagname, 5)', 'b.uuid')} ` +
    "FROM tagxref x JOIN tag t ON t.tagid=x.tagid JOIN blob b ON b.rid=x.rid JOIN event e ON e.objid=x.rid " +
    "WHERE x.tagtype=1 AND t.tagname GLOB 'sym-*' AND x.rid IN (SELECT rid FROM anc) ORDER BY e.mtime DESC, b.rid DESC LIMIT 1";
  const rows = sqlRecords(cwd, sql, 'find the nearest tag', deps);
  if (!rows.ok) return rows;
  const [tag = '', id = ''] = rows.value[0] ?? [];
  return ok(tag && id ? { tag, id } : null);
}

// ─── Remote state ─────────────────────────────────────────────────────────────

/**
 * Whether the repository holds artifacts not yet pushed to its remote (git's
 * `log @{u}..HEAD` non-empty): a remote is recorded and the `unsent` table is
 * non-empty. A repository with no remote has nothing to push: `ok(false)`.
 */
export function hasUnpushed(cwd: string, deps: VcsDeps = {}): VcsResult<boolean> {
  const sql = "SELECT (SELECT count(*) FROM unsent) || ' ' || " +
    "(SELECT count(*) FROM config WHERE name='last-sync-url' AND length(value)>0)";
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'count unsent artifacts');
  const m = /^(\d+) (\d+)$/.exec(r.stdout.trim());
  if (!m) return refuse(`count unsent artifacts: unexpected output ${r.stdout.trim()}`);
  return ok(Number(m[1]) > 0 && Number(m[2]) > 0);
}

// ─── File history (pristine-baseline recovery, UAT baselines) ─────────────────

/**
 * Artifact ids of the distinct versions a managed file has had, newest
 * first, at most `limit` (git's `log --format=%H -- <path>` + `show`).
 * `relPath` is relative to `cwd`, forward slashes. Empty when the file was
 * never managed.
 */
export function fileVersions(cwd: string, relPath: string, limit = 100, deps: VcsDeps = {}): VcsResult<string[]> {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/')) return refuse(`invalid path: ${relPath}`);
  const prefix = relativePrefix(cwd, deps);
  if (!prefix.ok) return prefix;
  const name = (prefix.value + relPath.replace(/\\/g, '/')).replace(/'/g, "''");
  const n = Math.max(1, Math.floor(limit));
  const sql = 'SELECT b.uuid FROM mlink m JOIN filename f ON f.fnid=m.fnid JOIN blob b ON b.rid=m.fid ' +
    `JOIN event e ON e.objid=m.mid WHERE f.name='${name}' AND m.fid>0 ` +
    `GROUP BY b.uuid ORDER BY max(e.mtime) DESC LIMIT ${n}`;
  const r = run(['sql', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `file versions of ${relPath}`);
  return ok(nonEmptyLines(r.stdout).map(l => l.trim()).filter(l => /^[0-9a-f]{40,64}$/i.test(l)));
}

/**
 * Run a fossil command that writes its output to a file it is handed, and
 * return that file's exact bytes. The seam trims stdout, which would change
 * the bytes; going through a file keeps them intact.
 */
function runToFile(args: (out: string) => string[], cwd: string, what: string, deps: VcsDeps): VcsResult<Buffer> {
  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-vcs-'));
  } catch (e) {
    return { ok: false, reason: `${what}: cannot create a temp dir: ${(e as Error).message}`, indeterminate: true };
  }
  const out = path.join(dir, 'out');
  try {
    const r = run(args(out), cwd, deps);
    if (r.exitCode !== 0) return fail(r, what);
    return ok(fs.readFileSync(out));
  } catch (e) {
    return refuse(`${what}: ${(e as Error).message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The exact bytes of one artifact (a file version from `fileVersions`). */
export function artifactContent(cwd: string, id: string, deps: VcsDeps = {}): VcsResult<Buffer> {
  if (!/^[0-9a-f]{4,64}$/i.test(id)) return refuse(`not an artifact id: ${id}`);
  return runToFile(out => ['artifact', id, out], cwd, `fossil artifact ${id}`, deps);
}

/**
 * The exact bytes of a managed file as of `checkin` (default: the checked-out
 * version): git's `show <rev>:<path>`. `file` is relative to `cwd` or
 * absolute. Fails (not indeterminate) when the file is not in that check-in.
 */
export function fileAtCheckin(cwd: string, file: string, checkin = 'current', deps: VcsDeps = {}): VcsResult<Buffer> {
  if (file.startsWith('-') || checkin.startsWith('-')) return refuse('path and check-in must not start with "-"');
  return runToFile(out => ['cat', file, '-r', checkin, '-o', out], cwd, `fossil cat ${file} -r ${checkin}`, deps);
}

/** A check-in in a range listing: a timeline entry plus its parent count (more than 1 is a merge). */
export interface RangeEntry extends TimelineEntry {
  parents: number;
}

/**
 * Check-ins that are ancestors of (or are) `to` and descendants of (or are)
 * `from`, newest first: git's `from^..to`, with `from` INCLUDED. Comments are
 * whole (multi-line) and the branch is the check-in's `branch` tag.
 */
export function checkinsInRange(cwd: string, from: string, to = 'current', deps: VcsDeps = {}): VcsResult<RangeEntry[]> {
  const a = resolveCheckin(cwd, from, deps);
  if (!a.ok) return a;
  const b = resolveCheckin(cwd, to, deps);
  if (!b.ok) return b;
  if (!/^[0-9a-f]+$/i.test(a.value) || !/^[0-9a-f]+$/i.test(b.value)) return refuse('unexpected hash form');
  const sql =
    'WITH RECURSIVE ' +
    `ta(rid) AS (SELECT rid FROM blob WHERE uuid='${b.value}' UNION SELECT pid FROM plink JOIN ta ON plink.cid=ta.rid), ` +
    `fa(rid) AS (SELECT pid FROM plink WHERE cid=(SELECT rid FROM blob WHERE uuid='${a.value}') UNION SELECT pid FROM plink JOIN fa ON plink.cid=fa.rid) ` +
    "SELECT json_group_array(json_object('id', blob.uuid, 'user', coalesce(e.euser, e.user), 'date', datetime(e.mtime), " +
    "'comment', coalesce(e.ecomment, e.comment), 'parents', (SELECT count(*) FROM plink WHERE plink.cid=e.objid), " +
    "'branch', coalesce((SELECT value FROM tagxref WHERE tagxref.rid=e.objid AND tagxref.tagtype>0 AND tagxref.tagid=(SELECT tagid FROM tag WHERE tagname='branch')), ''))) " +
    "FROM (SELECT * FROM event WHERE type='ci' AND objid IN (SELECT rid FROM ta) AND objid NOT IN (SELECT rid FROM fa) ORDER BY mtime DESC) e " +
    'JOIN blob ON blob.rid=e.objid';
  const r = run(['sql', sql], cwd, { timeout: 15_000, ...deps });
  if (r.exitCode !== 0) return fail(r, `list check-ins ${from}..${to}`);
  try {
    const rows = JSON.parse(r.stdout.trim() || '[]') as Array<Record<string, unknown>>;
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    return ok(rows.map(row => ({
      id: str(row.id), branch: str(row.branch), user: str(row.user),
      date: str(row.date), comment: str(row.comment), parents: Number(row.parents) || 0,
    })));
  } catch (e) {
    return refuse(`list check-ins ${from}..${to}: unparseable output (${(e as Error).message})`);
  }
}

// ─── Hook reads (Phase 4) ─────────────────────────────────────────────────────
//
// Hooks run on every tool call, so these answer from the checkout database
// with no process started where they can (node:sqlite, read-only), and with
// one bounded spawn where fossil must look at the working files.

/** The checkout database file at a checkout root, or null when there is none. */
export function checkoutDbPath(root: string): string | null {
  for (const name of CHECKOUT_DB_NAMES) {
    const p = path.join(root, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // not this name
    }
  }
  return null;
}

interface SqliteStatement { get(...params: unknown[]): Record<string, unknown> | undefined }
interface SqliteDb { prepare(sql: string): SqliteStatement; close(): void }

/**
 * Run `fn` against an SQLite file opened read-only through node:sqlite. Any
 * failure (module missing, file locked, busy or corrupt) is null, never a throw.
 * node:sqlite prints an ExperimentalWarning on some Node versions; it is
 * swallowed for the duration of the read (same as src/opencode-version.cts).
 */
function withReadOnlyDb<T>(file: string, fn: (db: SqliteDb) => T): T | null {
  const emit = process.emitWarning.bind(process);
  try {
    process.emitWarning = () => undefined;
    // Node >= 24 (package engines) has process.getBuiltinModule: a lazy load with no require().
    const sqlite = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => SqliteDb };
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

export interface CommittedFile {
  executable: boolean;
  symlink: boolean;
}

/**
 * Whether the version the checkout at `root` is on holds `relPath` (relative to
 * the root, forward or back slashes) as a committed file: git's "HEAD's tree
 * has this path". Read from the checkout database (`vfile` rows of the checked-
 * out version whose `rid` is non-zero, i.e. not merely ADDED), with no process
 * and no timer, so the answer depends only on the database's bytes. A file
 * scheduled for removal (`fossil rm`) is still committed until the next check-in.
 * Null on any problem: no checkout database at `root`, no such row, or an
 * unreadable database. The match is exact (case-sensitive).
 */
export function committedFile(root: string, relPath: string): CommittedFile | null {
  const db = checkoutDbPath(root);
  if (db === null) return null;
  const rel = relPath.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) return null;
  return withReadOnlyDb(db, d => {
    const row = d.prepare(
      "SELECT isexe, islink FROM vfile WHERE pathname = ? AND rid > 0 AND vid = (SELECT CAST(value AS INTEGER) FROM vvar WHERE name = 'checkout')",
    ).get(rel);
    return row ? { executable: Number(row.isexe) === 1, symlink: Number(row.islink) === 1 } : null;
  });
}

/**
 * The branch of the version the checkout at `root` is on, read from the
 * checkout database and the repository it names, with no process started.
 * Null when it cannot be read (no checkout database, a moved repository,
 * a locked or unreadable file).
 */
export function checkoutBranch(root: string): string | null {
  const db = checkoutDbPath(root);
  if (db === null) return null;
  const ckout = withReadOnlyDb(db, d => {
    const repo = d.prepare("SELECT value FROM vvar WHERE name = 'repository'").get();
    const rid = d.prepare("SELECT CAST(value AS INTEGER) AS rid FROM vvar WHERE name = 'checkout'").get();
    return repo && rid ? { repository: String(repo.value), rid: Number(rid.rid) } : null;
  });
  if (!ckout || !Number.isInteger(ckout.rid) || ckout.rid <= 0) return null;
  const repository = path.isAbsolute(ckout.repository) ? ckout.repository : path.join(root, ckout.repository);
  const branch = withReadOnlyDb(repository, d => {
    const row = d.prepare(
      "SELECT value FROM tagxref WHERE rid = ? AND tagtype > 0 AND tagid = (SELECT tagid FROM tag WHERE tagname = 'branch')",
    ).get(ckout.rid);
    return row && typeof row.value === 'string' && row.value !== '' ? row.value : null;
  });
  return branch ?? null;
}

/**
 * The working checkout's changes from one `fossil changes --differ` spawn in
 * `cwd`, for display (statusline). Unlike `status`, no root lookup and no
 * `--hash`: fossil compares mtime and size, so a same-length rewrite within one
 * second can be missed. Never use this to decide what to commit.
 */
export function quickStatus(cwd: string, deps: VcsDeps = {}): VcsResult<FileStatus[]> {
  const r = run(['changes', '--differ', '--classify', '--dotfiles'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil changes');
  const out: FileStatus[] = [];
  for (const line of nonEmptyLines(r.stdout)) {
    const m = /^([A-Z_]+)\s+(.+)$/.exec(line);
    if (m && !(m[1] === 'EXTRA' && path.basename(m[2]) === CHECKOUT_MARKER)) out.push({ status: m[1], path: m[2].replace(/\\/g, '/') });
  }
  return ok(out);
}

export interface StampDivergence {
  /** Check-ins reachable from the stamp but not from the current check-in (> 0: the stamp is not an ancestor). */
  left: number;
  /** Check-ins reachable from the current check-in but not from the stamp (how far the checkout moved on). */
  right: number;
}

/**
 * git's `rev-list --left-right --count <stamp>...HEAD` for a recorded hash
 * prefix (4 to 64 hex digits) against the version the checkout in `cwd` is on,
 * in one `fossil sql` spawn. Refused (not indeterminate) when the prefix is
 * malformed or does not name exactly one check-in.
 */
export function stampDivergence(cwd: string, stamp: string, deps: VcsDeps = {}): VcsResult<StampDivergence> {
  const s = stamp.trim().toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(s)) return refuse(`not a check-in hash prefix: ${stamp}`);
  const sql =
    'WITH RECURSIVE ' +
    `st(rid) AS (SELECT rid FROM blob WHERE uuid >= '${s}' AND uuid < '${s}g' AND rid IN (SELECT objid FROM event WHERE type='ci')), ` +
    "cur(rid) AS (SELECT CAST(value AS INTEGER) FROM localdb.vvar WHERE name='checkout'), " +
    'sa(rid) AS (SELECT rid FROM st UNION SELECT pid FROM plink JOIN sa ON plink.cid=sa.rid), ' +
    'ca(rid) AS (SELECT rid FROM cur UNION SELECT pid FROM plink JOIN ca ON plink.cid=ca.rid) ' +
    "SELECT (SELECT count(*) FROM st) || ' ' || (SELECT count(*) FROM sa WHERE rid NOT IN (SELECT rid FROM ca)) || ' ' || " +
    '(SELECT count(*) FROM ca WHERE rid NOT IN (SELECT rid FROM sa))';
  const r = run(['sql', '--readonly', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `compare ${s} with the current check-in`);
  const m = /^(\d+) (\d+) (\d+)$/.exec(r.stdout.trim());
  if (!m) return refuse(`compare ${s} with the current check-in: unexpected output ${r.stdout.trim()}`);
  if (m[1] !== '1') return refuse(`${s} names ${m[1]} check-ins, not one`);
  return ok({ left: Number(m[2]), right: Number(m[3]) });
}

/**
 * When each file last changed along the current check-in's primary-parent line,
 * in ms since the epoch, from one `fossil sql` call. The git equivalent was
 * `log --first-parent --format=%ct --name-only -- <files>`. A merge counts
 * only for what it changed against its primary parent. `names` are relative
 * to the checkout root, forward slashes; `cwd` is anywhere inside the
 * checkout. A file with no history along that line is absent from the map.
 */
export function lastChangeTimes(cwd: string, names: string[], deps: VcsDeps = {}): VcsResult<Map<string, number>> {
  if (names.length === 0) return ok(new Map());
  for (const n of names) {
    if (n === '' || /[\x00-\x1f]/.test(n) || n.startsWith('/')) return refuse(`invalid path: ${JSON.stringify(n)}`);
  }
  const list = names.map(n => `'${n.replace(/'/g, "''")}'`).join(',');
  const sql =
    'WITH RECURSIVE ' +
    "anc(rid) AS (SELECT CAST(value AS INTEGER) FROM localdb.vvar WHERE name='checkout' " +
    'UNION SELECT plink.pid FROM plink JOIN anc ON plink.cid=anc.rid WHERE plink.isprim) ' +
    "SELECT json_group_object(name, ms) FROM (SELECT f.name AS name, CAST(round((max(e.mtime)-2440587.5)*86400000) AS INTEGER) AS ms " +
    'FROM mlink m JOIN anc ON m.mid=anc.rid JOIN filename f ON f.fnid=m.fnid JOIN event e ON e.objid=m.mid ' +
    `WHERE f.name IN (${list}) AND m.fid>0 ` +
    'AND (m.pmid=0 OR m.pmid=(SELECT pid FROM plink WHERE cid=m.mid AND isprim)) GROUP BY f.name)';
  const r = run(['sql', '--readonly', sql], cwd, { timeout: 15_000, ...deps });
  if (r.exitCode !== 0) return fail(r, 'last change times');
  try {
    const obj = JSON.parse(r.stdout.trim() || '{}') as Record<string, unknown>;
    const out = new Map<string, number>();
    for (const [name, ms] of Object.entries(obj)) if (typeof ms === 'number' && Number.isFinite(ms)) out.set(name, ms);
    return ok(out);
  } catch (e) {
    return refuse(`last change times: unparseable output (${(e as Error).message})`);
  }
}

// ─── Wiki (ADR-XXXX §3, Phase 7b: planning docs live in the wiki) ─────────────

/** Valid wiki page name for GSD: no control characters, no leading/trailing space, bounded. */
export function isValidWikiPageName(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && !/[\x00-\x1f]/.test(name) && name.trim() === name;
}

/**
 * Wiki content as GSD compares it: LF line ends, trailing whitespace dropped,
 * one final newline (empty stays empty). `fossil wiki export` normalizes the
 * same way, so a mirror file and its page compare equal after a round trip.
 */
export function normalizeWikiContent(text: string): string {
  const t = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  return t === '' ? '' : `${t}\n`;
}

/** A page's text, or null when the page does not exist (or was emptied, which is how fossil deletes one). */
export function wikiExport(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<string | null> {
  if (!isValidWikiPageName(name)) return refuse(`invalid wiki page name: ${JSON.stringify(name)}`);
  const r = run(['wiki', 'export', name], cwd, deps);
  if (r.exitCode !== 0) {
    if (!isIndeterminate(r) && /not found|no such wiki page/i.test(`${r.stderr}\n${r.stdout}`)) return ok(null);
    return fail(r, `fossil wiki export ${name}`);
  }
  const text = normalizeWikiContent(r.stdout);
  return ok(text === '' ? null : text);
}

/**
 * The current version id (artifact hash) of a page, or null when it has never
 * existed. Changes on every commit; `wiki commit` does no parent check, so a
 * caller compares this id itself to refuse a stale write (ADR spike row).
 */
export function wikiArtifactId(cwd: string, name: string, deps: VcsDeps = {}): VcsResult<string | null> {
  if (!isValidWikiPageName(name)) return refuse(`invalid wiki page name: ${JSON.stringify(name)}`);
  const q = `wiki-${name}`.replace(/'/g, "''");
  const sql = "SELECT b.uuid FROM tagxref x JOIN tag t USING(tagid) JOIN blob b ON b.rid=x.rid " +
    `WHERE t.tagname='${q}' ORDER BY x.mtime DESC, x.rid DESC LIMIT 1`;
  const r = run(['sql', '--readonly', sql], cwd, deps);
  if (r.exitCode !== 0) return fail(r, `wiki artifact id ${name}`);
  const m = /[0-9a-f]{40,64}/i.exec(r.stdout);
  return ok(m ? m[0].toLowerCase() : null);
}

/** Page names. `all` adds pages attached to branches, check-ins and tags. Emptied (deleted) pages are not listed. */
export function wikiList(cwd: string, opts: { all?: boolean } = {}, deps: VcsDeps = {}): VcsResult<string[]> {
  const r = run(opts.all ? ['wiki', 'ls', '-a'] : ['wiki', 'ls'], cwd, deps);
  if (r.exitCode !== 0) return fail(r, 'fossil wiki ls');
  return ok(nonEmptyLines(r.stdout).map(l => l.trim()));
}

/**
 * Create or update a page as text/x-markdown and return its new version id.
 * `exists` picks `create` or `commit` (each fails on the wrong case); pass it
 * when the caller already looked, else it is read here. Writing '' deletes the page.
 */
export function wikiWrite(cwd: string, name: string, content: string, opts: { exists?: boolean } = {}, deps: VcsDeps = {}): VcsResult<string> {
  if (!isValidWikiPageName(name)) return refuse(`invalid wiki page name: ${JSON.stringify(name)}`);
  let exists = opts.exists;
  if (exists === undefined) {
    const id = wikiArtifactId(cwd, name, deps);
    if (!id.ok) return id;
    exists = id.value !== null;
  }
  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-wiki-'));
  } catch (e) {
    return { ok: false, reason: `temp file: ${(e as Error).message}`, indeterminate: true };
  }
  const file = path.join(dir, 'page.md');
  try {
    fs.writeFileSync(file, normalizeWikiContent(content));
    const r = run(['wiki', exists ? 'commit' : 'create', name, file, '--mimetype', 'text/x-markdown'], cwd, deps);
    if (r.exitCode !== 0) return fail(r, `fossil wiki ${exists ? 'commit' : 'create'} ${name}`);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp residue only */ }
  }
  const id = wikiArtifactId(cwd, name, deps);
  if (!id.ok) return id;
  return id.value === null ? refuse(`wiki write ${name}: no version recorded`) : ok(id.value);
}
