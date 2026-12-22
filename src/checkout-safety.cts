/**
 * Checkout Safety Policy Module (ADR-XXXX §2) — the Fossil successor of
 * worktree-safety.cts. Owns the lifecycle of executor checkouts: separate
 * `fossil open` checkouts of the one repository file, one branch each
 * (`gsd/<plan>`), placed at `<main-parent>/.gsd-checkouts/<main-basename>/<plan>`
 * and marked with vcs.CHECKOUT_MARKER naming the main checkout.
 *
 * Kept: never remove or prune a checkout holding uncommitted or unmanaged work;
 * "could not tell" (an indeterminate VcsResult) is reported apart from "no" and
 * never acts (#3911/#3050); stale isolation state is reaped only on positive
 * evidence. Replaced: `git worktree prune`/gitdir pointers → stale `ckout:`
 * rows (vcs.forgetCheckout); index.lock → none (SQLite locking); `branch -D` →
 * vcs.closeBranch; `merge --abort` → `fossil revert` of the uncommitted merge;
 * `.claude/worktrees` residue → leftover dirs under the placement root.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as vcs from './vcs.cjs';
import { requireProjectContext, resolveProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 io.cts is an `export =` module, which only `import x = require` can name
import ioMod = require('./io.cjs');
import { resolveMergeTarget } from './checkout-base-ref.cjs';

type VcsDeps = vcs.VcsDeps;
type VcsResult<T> = vcs.VcsResult<T>;

/** Directory (a sibling of the main checkout) that holds executor checkouts. */
const CHECKOUTS_DIR_NAME = '.gsd-checkouts';

/** Executor branches live under `gsd/` (ADR-XXXX §2: `gsd/<phase>-<plan>`). */
const EXECUTOR_BRANCH_RE = /^gsd\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const EXECUTOR_BRANCH_PATTERN = EXECUTOR_BRANCH_RE.source;

/** A plan id becomes a directory name and a branch segment. */
const PLAN_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Budget for the merge and its commit: a large merge is slower than the 10 s query default. */
const DEFAULT_MERGE_TIMEOUT_MS = 2 * 60 * 1000;

/** Race guard: a checkout younger than this is never reaped (it may be mid-create). */
const REAP_MTIME_GUARD_MS = 5 * 60 * 1000;

// ─── Deps ─────────────────────────────────────────────────────────────────────

interface CheckoutDeps {
  /** Passed to every vcs.cts call (exec override, timeout). */
  vcs?: VcsDeps;
  existsSync?: (p: string) => boolean;
  statSync?: (p: string) => fs.Stats;
  findSummaryFiles?: (checkoutPath: string) => string[];
  readFileSync?: (p: string) => string;
  mkdirSync?: (d: string, o?: { recursive?: boolean }) => void;
  copyFileSync?: (src: string, dest: string) => void;
  readDirSafe?: (dir: string) => string[] | null;
  removeDir?: (dir: string) => void;
  isPidAlive?: (pid: number) => boolean;
  nowMs?: number;
  reapMtimeGuardMs?: number;
  mergeTimeoutMs?: number;
  /** Login recorded on merge commits and branch closes. */
  user?: string;
  write?: (s: string) => void;
  writeErr?: (s: string) => void;
  readFile?: (p: string) => string;
  writeFile?: (p: string, content: string) => void;
}

function vdeps(deps: CheckoutDeps): VcsDeps {
  return deps.vcs ?? {};
}

function mergeDeps(deps: CheckoutDeps): VcsDeps {
  return { ...vdeps(deps), timeout: deps.mergeTimeoutMs ?? vdeps(deps).timeout ?? DEFAULT_MERGE_TIMEOUT_MS };
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let out = path.resolve(p);
    try { out = fs.realpathSync.native(out); } catch { /* keep lexical */ }
    return process.platform === 'win32' ? out.toLowerCase() : out;
  };
  return norm(a) === norm(b);
}

/** Stat a path into a tri-state: present, gone (ENOENT only), or could not tell. */
function statPresence(p: string, deps: CheckoutDeps): { state: 'present' | 'absent' | 'unverified'; stat: fs.Stats | null } {
  const statSync = deps.statSync || fs.statSync;
  try {
    return { state: 'present', stat: statSync(p) };
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unverified', stat: null };
  }
}

function hasCheckoutDb(dir: string, deps: CheckoutDeps): boolean {
  const existsSync = deps.existsSync || fs.existsSync;
  return vcs.CHECKOUT_DB_NAMES.some((n) => existsSync(path.join(dir, n)));
}

function vcsReason(r: { ok: false; reason: string; indeterminate: boolean }, prefix: string): string {
  return r.indeterminate ? `${prefix}_could_not_tell` : `${prefix}_failed`;
}

// ─── Placement ────────────────────────────────────────────────────────────────

/** `<main-parent>/.gsd-checkouts/<main-basename>`: where executor checkouts of `mainRoot` go. */
function checkoutPlacementRoot(mainRoot: string): string {
  const main = path.resolve(mainRoot);
  return path.join(path.dirname(main), CHECKOUTS_DIR_NAME, path.basename(main));
}

/** Default directory for the executor checkout of `plan`. */
function defaultCheckoutPath(mainRoot: string, plan: string): string {
  return path.join(checkoutPlacementRoot(mainRoot), plan);
}

/** Default executor branch for `plan`. */
function executorBranchFor(plan: string): string {
  return `gsd/${plan}`;
}

// ─── Inventory and health ─────────────────────────────────────────────────────

interface InventoryEntry {
  path: string;
  /**
   * `present`: a checkout database is there and the directory stats. `absent`:
   * no checkout database (the directory is gone, or left over without one).
   * `unverified`: the directory could not be stat'ed — never treat as present.
   */
  exists: 'present' | 'absent' | 'unverified';
  /** True when the directory is confirmed gone (ENOENT), the only state pruning acts on. */
  directoryGone: boolean;
  isStale: boolean;
  ageMinutes: number | null;
  marker: vcs.CheckoutMarker | null;
}

interface InventoryResult {
  ok: boolean;
  /** 'ok' | 'not_a_checkout' | 'vcs_timed_out' | 'vcs_list_failed' */
  reason: string;
  entries: InventoryEntry[];
}

function listFailureReason(r: { ok: false; reason: string; indeterminate: boolean }): string {
  return r.indeterminate ? 'vcs_timed_out' : 'vcs_list_failed';
}

/** Every checkout of `repoRoot`'s repository except `repoRoot`'s own, with presence and age. */
function snapshotCheckoutInventory(repoRoot: string, options: { staleAfterMs?: number; nowMs?: number } = {}, deps: CheckoutDeps = {}): InventoryResult {
  const staleAfterMs = options.staleAfterMs ?? (60 * 60 * 1000);
  const nowMs = options.nowMs ?? deps.nowMs ?? Date.now();
  const own = vcs.findCheckoutRoot(repoRoot);
  if (own === null) return { ok: false, reason: 'not_a_checkout', entries: [] };
  const listed = vcs.listCheckouts(own, vdeps(deps));
  if (!listed.ok) return { ok: false, reason: listFailureReason(listed), entries: [] };
  const entries: InventoryEntry[] = [];
  for (const row of listed.value) {
    if (samePath(row.root, own)) continue;
    const presence = statPresence(row.root, deps);
    const dbThere = presence.state === 'present' && hasCheckoutDb(row.root, deps);
    let exists: InventoryEntry['exists'] = presence.state === 'unverified' ? 'unverified' : (dbThere ? 'present' : 'absent');
    let isStale = false;
    let ageMinutes: number | null = null;
    if (exists === 'present' && presence.stat) {
      const ageMs = nowMs - presence.stat.mtimeMs;
      ageMinutes = Math.round(ageMs / 60000);
      isStale = ageMs > staleAfterMs;
    } else if (exists === 'present') {
      exists = 'unverified';
    }
    entries.push({
      path: row.root,
      exists,
      directoryGone: presence.state === 'absent',
      isStale,
      ageMinutes,
      marker: dbThere ? vcs.readCheckoutMarker(row.root) : null,
    });
  }
  return { ok: true, reason: 'ok', entries };
}

interface CheckoutFinding {
  kind: 'orphan' | 'stale' | 'unverified';
  path: string;
  ageMinutes?: number;
}

/** Health findings over the repository's other checkouts: orphan (no checkout left), stale (old), unverified. */
function inspectCheckoutHealth(repoRoot: string, options: { staleAfterMs?: number; nowMs?: number } = {}, deps: CheckoutDeps = {}): { ok: boolean; reason: string; findings: CheckoutFinding[] } {
  const inventory = snapshotCheckoutInventory(repoRoot, options, deps);
  if (!inventory.ok) return { ok: false, reason: inventory.reason, findings: [] };
  const findings: CheckoutFinding[] = [];
  for (const entry of inventory.entries) {
    if (entry.exists === 'absent') findings.push({ kind: 'orphan', path: entry.path });
    else if (entry.exists === 'unverified') findings.push({ kind: 'unverified', path: entry.path });
    else if (entry.isStale) findings.push({ kind: 'stale', path: entry.path, ageMinutes: entry.ageMinutes ?? undefined });
  }
  return { ok: true, reason: 'ok', findings };
}

/**
 * Forget the repository's stale `ckout:` rows: checkouts whose directory is
 * confirmed gone (ENOENT). A directory that exists, or cannot be stat'ed, is
 * never touched. Returns the roots forgotten. Never throws.
 */
function pruneStaleCheckouts(repoRoot: string, deps: CheckoutDeps = {}): string[] {
  const writeErr = deps.writeErr || ((s: string) => process.stderr.write(s));
  const forgotten: string[] = [];
  try {
    const inventory = snapshotCheckoutInventory(repoRoot, {}, deps);
    if (!inventory.ok) {
      if (inventory.reason === 'vcs_timed_out') {
        writeErr('[gsd-tools] WARNING: checkout health check degraded — listing checkouts timed out. Stale checkout records may remain until the next successful run.\n');
      }
      return forgotten;
    }
    const own = vcs.findCheckoutRoot(repoRoot) as string;
    for (const entry of inventory.entries) {
      if (!entry.directoryGone) continue;
      const r = vcs.forgetCheckout(own, entry.path, vdeps(deps));
      if (r.ok && r.value) forgotten.push(entry.path);
    }
  } catch { /* never crash the caller */ }
  return forgotten;
}

// ─── Wave manifest ────────────────────────────────────────────────────────────

interface CleanupManifestEntry {
  agent_id: string | null;
  checkout_path: string;
  branch: string;
  expected_base: string;
  allowed_bases?: string[];
  /** #2596: the plan's declared `files_modified`. Absent = unknown, never "declares nothing". */
  files_modified?: string[];
  /** #3003: paths the plan declared it deletes; exact match only, never a prefix or glob. */
  declared_deletions?: string[];
}

function stringList(v: unknown): string[] {
  return (Array.isArray(v) ? v : []).filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
}

function normalizeCleanupManifestEntry(entry: unknown): CleanupManifestEntry | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  const checkoutPath = typeof e.checkout_path === 'string' ? e.checkout_path : '';
  const branch = typeof e.branch === 'string' ? e.branch : '';
  const expectedBase = typeof e.expected_base === 'string' ? e.expected_base : '';
  if (!checkoutPath || !branch || !expectedBase) return null;
  if (!EXECUTOR_BRANCH_RE.test(branch)) return null;
  const allowedBases = Array.from(new Set([expectedBase, ...stringList(e.allowed_bases)]));
  const normalized: CleanupManifestEntry = {
    agent_id: typeof e.agent_id === 'string' ? e.agent_id : null,
    checkout_path: checkoutPath,
    branch,
    expected_base: expectedBase,
    allowed_bases: allowedBases,
  };
  const filesModified = stringList(e.files_modified);
  const declaredDeletions = stringList(e.declared_deletions);
  if (filesModified.length > 0) normalized.files_modified = filesModified;
  if (declaredDeletions.length > 0) normalized.declared_deletions = declaredDeletions;
  return normalized;
}

function manifestKey(e: CleanupManifestEntry): string {
  return `${e.checkout_path}\0${e.branch}`;
}

/** Parse a manifest (`{checkouts: [...]}` or a bare array); invalid entries are dropped, duplicates deduped. */
function normalizeCleanupManifest(manifest: unknown): { ok: boolean; reason: string; entries: CleanupManifestEntry[] } {
  let parsed: unknown = manifest;
  if (typeof manifest === 'string') {
    try {
      parsed = JSON.parse(manifest);
    } catch {
      return { ok: false, reason: 'invalid_manifest_json', entries: [] };
    }
  }
  const p = parsed as Record<string, unknown> | unknown[] | null;
  const rawEntries = Array.isArray(p)
    ? p
    : (p && Array.isArray(p.checkouts) ? p.checkouts as unknown[] : []);
  const seen = new Set<string>();
  const entries: CleanupManifestEntry[] = [];
  for (const raw of rawEntries) {
    const entry = normalizeCleanupManifestEntry(raw);
    if (!entry || seen.has(manifestKey(entry))) continue;
    seen.add(manifestKey(entry));
    entries.push(entry);
  }
  return entries.length === 0 ? { ok: false, reason: 'empty_manifest', entries: [] } : { ok: true, reason: 'ok', entries };
}

interface WaveCleanupPlan {
  ok: boolean;
  repoRoot: string;
  action: string;
  discovery: string;
  reason: string;
  entries: CleanupManifestEntry[];
}

function planCheckoutWaveCleanup(repoRoot: string, manifest: unknown): WaveCleanupPlan {
  const normalized = normalizeCleanupManifest(manifest);
  if (!normalized.ok) {
    return { ok: false, repoRoot, action: 'skip', discovery: 'manifest', reason: normalized.reason, entries: [] };
  }
  return { ok: true, repoRoot, action: 'cleanup_wave', discovery: 'manifest', reason: 'manifest_entries_present', entries: normalized.entries };
}

// ─── Scope helpers (pure) ─────────────────────────────────────────────────────

const SUMMARY_ARTIFACT_DIR = '.planning';
const SUMMARY_ARTIFACT_SUFFIX = 'SUMMARY.md';

/**
 * Normalize one path for scope comparison, applied to both sides: backslashes
 * become slashes, a leading `./` and trailing `/` go. Fossil prints paths
 * unquoted, so git's C-quote decoding has no successor here.
 */
function normalizeScopePath(raw: string): string {
  return String(raw || '').trim().replace(/\\/g, '/').trim().replace(/^\.\//, '').replace(/\/+$/, '');
}

/** True when a checkout-relative path is a SUMMARY artifact. */
function isSummaryArtifactRelPath(relPath: string): boolean {
  const normalized = normalizeScopePath(relPath);
  return normalized.startsWith(`${SUMMARY_ARTIFACT_DIR}/`) // allow-handrolled-containment: artifact-type classification by a fixed known subdirectory name, not a filesystem root-confinement gate
    && normalized.endsWith(SUMMARY_ARTIFACT_SUFFIX);
}

/** Advisory codes from the wave-cleanup gauntlet; tests assert on codes, not prose. */
const WAVE_CLEANUP_WARNING = Object.freeze({
  /** A committed path fell outside the plan's declared `files_modified`. */
  SCOPE_OUT_OF_DECLARED: 'scope_out_of_declared',
  /** The scope diff could not be computed, so conformance is unknown. */
  SCOPE_CHECK_UNAVAILABLE: 'scope_check_unavailable',
  /**
   * The entry merged on the evidence that its checkout directory was already
   * gone (ENOENT, with the repository still recording it), not on a clean read
   * of a present checkout. Advisory: GSD removes checkouts itself, so an
   * absence it did not cause is worth an operator's look.
   */
  ACCEPTED_ABSENT_CHECKOUT: 'accepted_absent_checkout',
});

interface WaveCleanupWarning {
  code: string;
  branch: string;
  /** The offending path; null when the check itself could not run. */
  path: string | null;
}

/** Literal directory prefix of a declared path; null for a glob-leading pattern ("matches everything" for an advisory). */
function declaredScopePrefix(declared: string): string | null {
  const globAt = declared.search(/[*?[]/);
  if (globAt < 0) return declared;
  const literal = declared.slice(0, globAt).replace(/\/+$/, '');
  return literal.length > 0 ? literal : null;
}

/** #2596: one warning per changed path outside the declared scope. Pure. [] when nothing usable was declared. */
function planWaveScopeConformance(changedPaths: unknown, declaredFiles: unknown, branch: string): WaveCleanupWarning[] {
  if (!Array.isArray(declaredFiles)) return [];
  const prefixes: Array<string | null> = [];
  for (const declared of declaredFiles) {
    if (typeof declared !== 'string') continue;
    const normalized = normalizeScopePath(declared);
    if (normalized) prefixes.push(declaredScopePrefix(normalized));
  }
  if (prefixes.length === 0) return [];
  const warnings: WaveCleanupWarning[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
    if (typeof raw !== 'string') continue;
    const changed = normalizeScopePath(raw);
    if (!changed || seen.has(changed)) continue;
    seen.add(changed);
    if (isSummaryArtifactRelPath(changed)) continue;
    const covered = prefixes.some((prefix) => (
      prefix === null || changed === prefix || changed.startsWith(`${prefix}/`) // allow-handrolled-containment: advisory scope-coverage match against a caller-declared prefix, not a filesystem root-confinement decision
    ));
    if (!covered) warnings.push({ code: WAVE_CLEANUP_WARNING.SCOPE_OUT_OF_DECLARED, branch, path: changed });
  }
  return warnings;
}

/** #3003: the deletions NOT declared by the plan (exact match after normalizeScopePath). Pure. */
function partitionDeclaredDeletions(deletedPaths: unknown, declared: unknown): string[] {
  const allowed = new Set(stringList(declared).map((p) => normalizeScopePath(p)).filter((p) => p.length > 0));
  const undeclared: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(deletedPaths) ? deletedPaths : []) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeScopePath(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (!allowed.has(normalized)) undeclared.push(normalized);
  }
  return undeclared;
}

function parseDeclaredScopeFlag(raw?: string): string[] {
  return String(raw || '').split(/\s+/).filter((token) => token.length > 0);
}

/** #6510: a whitespace-separated flag value with a comma in a token is a mis-typed list; reject it. */
function commaJoinedScopeRejection(files?: string, deletions?: string): { reason: string; hint: string } | null {
  const flags: Array<[string, string | undefined]> = [['--files', files], ['--deletions', deletions]];
  for (const [flagName, raw] of flags) {
    const offender = String(raw || '').split(/\s+/).find((token) => token.includes(',')) || null;
    if (offender !== null) {
      return {
        reason: 'comma_joined_scope',
        hint: `${flagName} paths are whitespace-separated; "${offender}" contains a comma. Re-run with paths separated by spaces, never commas, e.g. ${flagName} "a b c".`,
      };
    }
  }
  return null;
}

// ─── SUMMARY rescue ───────────────────────────────────────────────────────────

function defaultFindSummaryFiles(checkoutPath: string): string[] {
  const results: string[] = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(SUMMARY_ARTIFACT_SUFFIX)) results.push(full);
    }
  }
  walk(path.join(checkoutPath, SUMMARY_ARTIFACT_DIR));
  return results;
}

/**
 * Copy SUMMARY.md artifacts the executor left uncommitted from its checkout
 * into the main checkout, before the dirty check (#2296/#2070/#2838). A file
 * committed unchanged on the branch is skipped: the merge carries it (#706).
 * When the checkout cannot be asked, the file is rescued anyway: a spurious
 * copy is a no-op, a missed one loses work (#2556). Returns the rescued
 * checkout-relative paths and any copy failures.
 */
function rescueSummaryArtifacts(checkoutPath: string, mainRoot: string, deps: CheckoutDeps): { rescuedRelPaths: Set<string>; failures: Array<{ relPath: string; error: string }> } {
  const findSummaryFiles = deps.findSummaryFiles || defaultFindSummaryFiles;
  const existsSync = deps.existsSync || fs.existsSync;
  const readFileSync = deps.readFileSync || ((p: string) => fs.readFileSync(p, 'utf8'));
  const mkdirSync = deps.mkdirSync || ((d: string, o?: { recursive?: boolean }) => fs.mkdirSync(d, o));
  const copyFileSync = deps.copyFileSync || fs.copyFileSync;
  const resolved = path.resolve(mainRoot, checkoutPath);
  const rescuedRelPaths = new Set<string>();
  const failures: Array<{ relPath: string; error: string }> = [];
  const summaryPaths = findSummaryFiles(resolved);
  if (summaryPaths.length === 0) return { rescuedRelPaths, failures };

  const tracked = vcs.trackedFiles(resolved, vdeps(deps));
  const changed = vcs.changedFiles(resolved, vdeps(deps));
  const committed = (rel: string): boolean => tracked.ok && changed.ok && tracked.value.includes(rel) && !changed.value.includes(rel);

  for (const absPath of summaryPaths) {
    const relPath = absPath.slice(resolved.length).replace(/^[/\\]/, '').replace(/\\/g, '/');
    if (committed(relPath)) continue;
    const dest = path.join(mainRoot, relPath);
    let needsCopy = !existsSync(dest);
    if (!needsCopy) {
      try {
        needsCopy = readFileSync(absPath) !== readFileSync(dest);
      } catch {
        needsCopy = true;
      }
    }
    if (!needsCopy) {
      rescuedRelPaths.add(relPath);
      continue;
    }
    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(absPath, dest);
      rescuedRelPaths.add(relPath);
    } catch (err) {
      failures.push({ relPath, error: (err as Error).message });
    }
  }
  return { rescuedRelPaths, failures };
}

// ─── Merging an executor branch ───────────────────────────────────────────────

interface MergeOutcome {
  ok: boolean;
  /** 'merged' | 'merge_conflict' | 'merge_failed' | 'merge_commit_failed' | 'main_checkout_dirty' | 'main_state_unknown' | 'update_failed' */
  reason: string;
  conflicts: string[];
  checkin: string | null;
  detail: string;
  /** True when the main checkout could not be verified clean after an abort: stop all further merges. */
  halt: boolean;
}

/** Managed-file changes in the main checkout; null when that could not be told. */
function mainChanges(mainRoot: string, deps: CheckoutDeps): string[] | null {
  const r = vcs.changedFiles(mainRoot, vdeps(deps));
  return r.ok ? r.value : null;
}

/** Throw away an uncommitted merge and confirm the checkout is back to clean. */
function abortMerge(mainRoot: string, deps: CheckoutDeps): boolean {
  vcs.revertFiles(mainRoot, [], vdeps(deps));
  const after = mainChanges(mainRoot, deps);
  return after !== null && after.length === 0;
}

/**
 * Merge `branch` into the main checkout's current branch and commit it.
 * Refused while the main checkout has uncommitted managed changes: aborting a
 * Fossil merge is `fossil revert`, which would discard them. A conflict or a
 * failure reverts the merge; `halt` says the checkout could not be confirmed
 * clean afterwards.
 */
function mergeExecutorBranch(mainRoot: string, branch: string, opts: { message?: string } = {}, deps: CheckoutDeps = {}): MergeOutcome {
  const outcome = (reason: string, extra: Partial<MergeOutcome> = {}): MergeOutcome => ({
    ok: false, reason, conflicts: [], checkin: null, detail: '', halt: false, ...extra,
  });
  const before = mainChanges(mainRoot, deps);
  if (before === null) return outcome('main_state_unknown', { detail: 'could not read the main checkout state' });
  if (before.length > 0) return outcome('main_checkout_dirty', { detail: before.join('\n') });

  const merged = vcs.merge(mainRoot, branch, mergeDeps(deps));
  if (!merged.ok) {
    const clean = abortMerge(mainRoot, deps);
    return outcome(merged.indeterminate ? 'merge_could_not_tell' : 'merge_failed', { detail: merged.reason, halt: !clean });
  }
  if (merged.value.conflicts.length > 0) {
    const clean = abortMerge(mainRoot, deps);
    return outcome('merge_conflict', { conflicts: merged.value.conflicts, detail: merged.value.conflicts.join('\n'), halt: !clean });
  }
  const message = opts.message || `chore: merge executor checkout (${branch})`;
  const committed = vcs.commitMerge(mainRoot, { message, ...(deps.user ? { user: deps.user } : {}) }, mergeDeps(deps));
  if (!committed.ok) {
    const clean = abortMerge(mainRoot, deps);
    return outcome('merge_commit_failed', { detail: committed.reason, halt: !clean });
  }
  return { ok: true, reason: 'merged', conflicts: [], checkin: committed.value, detail: '', halt: false };
}

// ─── Wave cleanup ─────────────────────────────────────────────────────────────

interface WaveCleanupEntryResult extends CleanupManifestEntry {
  status: string;
  reason: string | null;
  stderr: string;
  warnings: WaveCleanupWarning[];
  checkin?: string | null;
}

interface WaveCleanupResult {
  ok: boolean;
  action: string;
  reason: string;
  entries: WaveCleanupEntryResult[];
  pending: CleanupManifestEntry[];
  warnings: WaveCleanupWarning[];
}

/** Whether `full` is one of the allowed bases, which may be abbreviated hashes or names. */
function baseAllowed(mainRoot: string, full: string, allowed: string[], deps: CheckoutDeps): boolean {
  return allowed.some((base) => {
    if (/^[0-9a-f]{4,}$/i.test(base) && full.toLowerCase().startsWith(base.toLowerCase())) return true;
    const resolved = vcs.resolveCheckin(mainRoot, base, vdeps(deps));
    return resolved.ok && resolved.value === full;
  });
}

/**
 * Merge every manifest entry's branch into the main checkout, then close the
 * checkout and the branch. Per entry, in order: identity (the checkout at the
 * path is on the named branch), base, undeclared deletions (block), scope
 * (advisory), SUMMARY rescue, dirty check, merge, teardown. An entry's own
 * problem blocks only that entry; a main checkout that cannot be confirmed
 * clean after an aborted merge halts the wave and lists the rest as pending.
 */
function executeCheckoutWaveCleanupPlan(plan: WaveCleanupPlan | null, deps: CheckoutDeps = {}): WaveCleanupResult {
  const entries = Array.isArray(plan?.entries) ? plan.entries : [];
  if (!plan || plan.action !== 'cleanup_wave' || entries.length === 0) {
    return { ok: false, action: plan ? plan.action : 'skip', reason: plan ? (plan.reason || 'missing_entries') : 'missing_plan', entries: [], pending: entries, warnings: [] };
  }
  const mainRoot = plan.repoRoot;
  const results: WaveCleanupEntryResult[] = [];
  const pending: CleanupManifestEntry[] = [];
  const allWarnings: WaveCleanupWarning[] = [];
  let ok = true;

  // Registration evidence for an absent checkout: read once, before any teardown in this wave forgets rows.
  let listingSnapshot: VcsResult<vcs.CheckoutListing[]> | null = null;
  const listedStale = (abs: string): boolean => {
    if (!listingSnapshot) listingSnapshot = vcs.listCheckouts(mainRoot, vdeps(deps));
    return listingSnapshot.ok && listingSnapshot.value.some((row) => !row.exists && samePath(row.root, abs));
  };

  function block(result: WaveCleanupEntryResult, reason: string, stderr: string): void {
    result.status = 'blocked';
    result.reason = reason;
    result.stderr = stderr;
    results.push(result);
    ok = false;
  }
  const warn = (result: WaveCleanupEntryResult, w: WaveCleanupWarning[]): void => {
    result.warnings.push(...w);
    allWarnings.push(...w);
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const result: WaveCleanupEntryResult = { ...entry, status: 'pending', reason: null, stderr: '', warnings: [] };
    const abs = path.resolve(mainRoot, entry.checkout_path);

    // 1. Identity.
    let absent = false;
    const presence = statPresence(abs, deps);
    if (presence.state === 'unverified') { block(result, 'checkout_unreadable', `cannot stat ${abs}`); continue; }
    if (presence.state === 'absent') {
      const branchThere = vcs.isCheckin(mainRoot, entry.branch, vdeps(deps));
      if (!branchThere.ok || !branchThere.value || !listedStale(abs)) {
        block(result, 'branch_mismatch', `no checkout at ${abs}, and the repository does not record one there on ${entry.branch}`);
        continue;
      }
      absent = true;
      warn(result, [{ code: WAVE_CLEANUP_WARNING.ACCEPTED_ABSENT_CHECKOUT, branch: entry.branch, path: entry.checkout_path }]);
    } else {
      const onBranch = vcs.currentBranch(abs, vdeps(deps));
      if (!onBranch.ok) { block(result, onBranch.indeterminate ? 'identity_could_not_tell' : 'branch_mismatch', onBranch.reason); continue; }
      if (onBranch.value !== entry.branch) { block(result, 'branch_mismatch', `checkout is on ${onBranch.value}`); continue; }
    }

    // 2. Base.
    const base = vcs.mergeBase(mainRoot, 'current', entry.branch, vdeps(deps));
    const allowed = entry.allowed_bases && entry.allowed_bases.length > 0 ? entry.allowed_bases : [entry.expected_base];
    if (!base.ok || !baseAllowed(mainRoot, base.value, allowed, deps)) {
      block(result, 'base_mismatch', base.ok ? `fork point ${base.value}` : base.reason);
      continue;
    }

    // 3. Deletions (gate) and 4. scope (advisory), from one diff.
    const diff = vcs.diffRange(mainRoot, base.value, entry.branch, vdeps(deps));
    if (!diff.ok) { block(result, 'deletion_check_failed', diff.reason); continue; }
    const deleted = diff.value.filter((f) => f.status === 'DELETED').map((f) => f.path);
    const undeclared = partitionDeclaredDeletions(deleted, entry.declared_deletions);
    if (undeclared.length > 0) { block(result, 'branch_contains_deletions', undeclared.join('\n')); continue; }
    const declaredFiles = Array.isArray(entry.files_modified) ? entry.files_modified : [];
    if (declaredFiles.length > 0) {
      warn(result, planWaveScopeConformance(diff.value.map((f) => f.path), declaredFiles, entry.branch)
        .filter((w) => w.path === null || partitionDeclaredDeletions([w.path], entry.declared_deletions).length > 0));
    }

    // 5. Rescue and 6. dirty check (a present checkout only).
    let rescued = new Set<string>();
    if (!absent) {
      const rescue = rescueSummaryArtifacts(abs, mainRoot, deps);
      if (rescue.failures.length > 0) {
        block(result, 'summary_rescue_failed', rescue.failures.map((f) => `${f.relPath}: ${f.error}`).join('; '));
        continue;
      }
      rescued = rescue.rescuedRelPaths;
      const st = vcs.status(abs, vdeps(deps));
      if (!st.ok) { block(result, st.indeterminate ? 'dirty_check_could_not_tell' : 'checkout_dirty', st.reason); continue; }
      const dirty = st.value.filter((f) => !rescued.has(f.path)).map((f) => `${f.status} ${f.path}`);
      if (dirty.length > 0) { block(result, 'checkout_dirty', dirty.join('\n')); continue; }
    }

    // 7. Merge.
    const merged = mergeExecutorBranch(mainRoot, entry.branch, {}, deps);
    if (!merged.ok) {
      block(result, merged.reason, merged.detail);
      if (merged.halt || merged.reason === 'main_checkout_dirty' || merged.reason === 'main_state_unknown') {
        pending.push(...entries.slice(i + 1));
        break;
      }
      continue;
    }
    result.checkin = merged.checkin;

    // 8. Teardown. The merge has landed; a failure here blocks only this entry's cleanup.
    if (absent) {
      if (statPresence(abs, deps).state !== 'absent') {
        block(result, 'checkout_remove_failed', `${abs} reappeared after being accepted as absent; refusing to forget it`);
        continue;
      }
      const forgot = vcs.forgetCheckout(mainRoot, abs, vdeps(deps));
      if (!forgot.ok) { block(result, 'checkout_remove_failed', forgot.reason); continue; }
    } else {
      const st = vcs.status(abs, vdeps(deps));
      const leftover = st.ok ? st.value.filter((f) => !rescued.has(f.path)) : null;
      if (leftover === null || leftover.length > 0) {
        block(result, 'checkout_remove_failed', leftover === null ? 'could not re-check the checkout before removal' : leftover.map((f) => `${f.status} ${f.path}`).join('\n'));
        continue;
      }
      // Only rescued SUMMARY copies remain unmanaged, and those now live in the main checkout.
      const removed = vcs.removeCheckout(abs, { force: true }, vdeps(deps));
      if (!removed.ok) { block(result, 'checkout_remove_failed', removed.reason); continue; }
    }
    const closed = vcs.closeBranch(mainRoot, entry.branch, deps.user ? { user: deps.user } : {}, vdeps(deps));
    if (!closed.ok) {
      result.status = 'warning';
      result.reason = 'branch_close_failed';
      result.stderr = closed.reason;
      ok = false;
    } else {
      result.status = 'merged_removed';
      result.reason = 'ok';
    }
    results.push(result);
  }

  return { ok, action: plan.action, reason: ok ? 'ok' : 'cleanup_blocked', entries: results, pending, warnings: allWarnings };
}

// ─── CLI plumbing ─────────────────────────────────────────────────────────────

function flagReader(args: string[]): { value: (name: string) => string; has: (name: string) => boolean } {
  return {
    value: (name: string): string => {
      const i = args.indexOf(name);
      return i < 0 || i + 1 >= args.length ? '' : args[i + 1];
    },
    has: (name: string): boolean => args.includes(name),
  };
}

function writers(deps: CheckoutDeps): { write: (s: string) => void; writeErr: (s: string) => void } {
  return {
    write: deps.write || writeStdout,
    writeErr: deps.writeErr || ((s: string) => process.stderr.write(s)),
  };
}

/** Write fd 1 with fs.writeSync, the channel io's `--pick` capture intercepts. */
function writeStdout(s: string): void {
  const buf = Buffer.from(s, 'utf8');
  let offset = 0;
  while (offset < buf.length) offset += fs.writeSync(1, buf, offset, buf.length - offset);
}

/**
 * Put the main checkout on the wave's merge target (`--into`, else the
 * branching strategy's target, see resolveMergeTarget), creating a missing
 * phase/milestone branch from the default branch. Refuses a dirty checkout.
 */
function moveToMergeTarget(
  ctx: ProjectContext,
  mainRoot: string,
  opts: { into?: string | null; phase?: string | null },
  deps: CheckoutDeps
): { ok: true; into: string; created: boolean } | { ok: false; reason: string; detail: string; into?: string } {
  const target = resolveMergeTarget(ctx, opts, vdeps(deps));
  if (!target.ok) return { ok: false, reason: vcsReason(target, 'merge_target'), detail: target.reason };
  const into = target.value.branch;
  const dirty = mainChanges(mainRoot, deps);
  if (dirty === null) return { ok: false, reason: 'main_state_unknown', detail: 'could not read the main checkout state', into };
  if (dirty.length > 0) return { ok: false, reason: 'main_checkout_dirty', detail: dirty.join('\n'), into };
  let created = false;
  if (!target.value.exists) {
    const made = vcs.createBranch(mainRoot, into, target.value.defaultBranch, vdeps(deps));
    if (!made.ok) return { ok: false, reason: vcsReason(made, 'create_branch'), detail: made.reason, into };
    created = true;
  }
  const moved = vcs.update(mainRoot, into, vdeps(deps));
  if (!moved.ok) return { ok: false, reason: 'update_failed', detail: moved.reason, into };
  return { ok: true, into, created };
}

/**
 * The branches executor work counts as "merged" into, with their tips: the
 * strategy merge target (resolveMergeTarget) when it exists, plus the default
 * branch. Fails only when the default branch itself cannot be resolved.
 */
function mergeTargetTips(root: string, ctx: ProjectContext | null, deps: CheckoutDeps): vcs.VcsResult<{ branches: string[]; tips: string[] }> {
  const dflt = vcs.defaultBranch(root, vdeps(deps));
  if (!dflt.ok) return dflt;
  const branches = [dflt.value];
  try {
    const target = resolveMergeTarget(ctx ?? resolveProjectContext(root), {}, vdeps(deps));
    if (target.ok && target.value.exists && target.value.branch !== dflt.value) branches.unshift(target.value.branch);
  } catch { /* no project context: the default branch alone decides */ }
  const tips: string[] = [];
  for (const b of branches) {
    const tip = vcs.resolveCheckin(root, b, vdeps(deps));
    if (!tip.ok) return tip;
    tips.push(tip.value);
  }
  return { ok: true, value: { branches, tips } };
}

/** Whether `checkin` is an ancestor of any of `tips`; a could-not-tell answer is returned as-is. */
function mergedIntoAny(root: string, checkin: string, tips: string[], deps: CheckoutDeps): vcs.VcsResult<boolean> {
  for (const tip of tips) {
    const r = vcs.isAncestor(root, checkin, tip, vdeps(deps));
    if (!r.ok) return r;
    if (r.value) return r;
  }
  return { ok: true, value: false };
}

function emit(write: (s: string) => void, payload: unknown): void {
  write(`${JSON.stringify(payload, null, 2)}\n`);
}

/** `checkout cleanup-wave --manifest <path> [--into <branch>] [--phase <N>]`: merge the wave into its target branch. */
function cmdCheckoutCleanupWave(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutCleanupWave');
  const { write, writeErr } = writers(deps);
  const flags = flagReader(args);
  const manifestPath = flags.value('--manifest');
  if (!manifestPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: checkout cleanup-wave --manifest <path> [--into <branch>] [--phase <N>]\n');
    process.exitCode = 2;
    return;
  }
  let manifest: string;
  try {
    manifest = (deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8')))(path.resolve(ctx.projectRoot, manifestPath));
  } catch (err) {
    emit(write, { ok: false, reason: 'manifest_read_failed', error: (err as Error).message });
    process.exitCode = 1;
    return;
  }
  const plan = planCheckoutWaveCleanup(ctx.worktreeRoot, manifest);
  const planSummary = { action: plan.action, discovery: plan.discovery, reason: plan.reason, entries: plan.entries.length };
  let into: string | null = null;
  if (plan.action === 'cleanup_wave' && plan.entries.length > 0) {
    const moved = moveToMergeTarget(ctx, plan.repoRoot, { into: flags.value('--into') || null, phase: flags.value('--phase') || null }, deps);
    if (!moved.ok) {
      emit(write, { ok: false, reason: moved.reason, detail: moved.detail, into: moved.into ?? null, plan: planSummary });
      process.exitCode = 1;
      return;
    }
    into = moved.into;
  }
  const result = executeCheckoutWaveCleanupPlan(plan, deps);
  emit(write, { ok: result.ok, into, plan: planSummary, result });
  if (!result.ok) process.exitCode = 1;
}

interface RecordAgentFields {
  agentId: string;
  checkoutPath: string;
  branch: string;
  base: string;
  files?: string;
  deletions?: string;
}

interface RecordAgentPlan {
  ok: boolean;
  reason: string;
  hint?: string;
  entry: CleanupManifestEntry | null;
  /** Serialized manifest to write back; null when ok === false. */
  manifest: string | null;
}

function validateEntryFields(fields: RecordAgentFields, verb: string): { ok: true; entry: CleanupManifestEntry } | { ok: false; reason: string; hint: string } {
  const agentId = (fields.agentId || '').trim();
  const checkoutPath = (fields.checkoutPath || '').trim();
  const branch = (fields.branch || '').trim();
  const base = (fields.base || '').trim();
  const missing: string[] = [];
  if (!agentId) missing.push('--agent-id');
  if (!checkoutPath) missing.push('--path');
  if (!branch) missing.push('--branch');
  if (!base) missing.push('--base');
  if (missing.length > 0) {
    return { ok: false, reason: 'missing_field', hint: `${verb} requires ${missing.join(', ')}. Re-run with all of --agent-id, --path, --branch, --base set to non-empty values.` };
  }
  const comma = commaJoinedScopeRejection(fields.files, fields.deletions);
  if (comma) return { ok: false, ...comma };
  const declaredScope = parseDeclaredScopeFlag(fields.files);
  const declaredDeletions = parseDeclaredScopeFlag(fields.deletions);
  const entry = normalizeCleanupManifestEntry({
    agent_id: agentId,
    checkout_path: checkoutPath,
    branch,
    expected_base: base,
    ...(declaredScope.length > 0 ? { files_modified: declaredScope } : {}),
    ...(declaredDeletions.length > 0 ? { declared_deletions: declaredDeletions } : {}),
  });
  if (!entry) {
    return { ok: false, reason: 'invalid_entry', hint: `Entry failed cleanup-manifest validation: --branch must match ${EXECUTOR_BRANCH_PATTERN} (got branch="${branch}").` };
  }
  return { ok: true, entry };
}

/** The manifest's entry list and the container to write back; refuses a malformed manifest. */
function manifestContainer(manifestRaw: string): { ok: true; list: unknown[]; writeBack: unknown } | { ok: false; reason: string; hint: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return { ok: false, reason: 'invalid_manifest_json', hint: 'Manifest is not valid JSON. Initialize it as {"orchestrator_root": "...", "checkouts": []} before recording agents.' };
  }
  if (Array.isArray(parsed)) return { ok: true, list: parsed, writeBack: parsed };
  if (parsed && typeof parsed === 'object') {
    const container = parsed as Record<string, unknown>;
    if (container.checkouts === undefined) container.checkouts = [];
    if (!Array.isArray(container.checkouts)) {
      return { ok: false, reason: 'manifest_shape_invalid', hint: 'Manifest "checkouts" must be an array.' };
    }
    return { ok: true, list: container.checkouts, writeBack: container };
  }
  return { ok: false, reason: 'manifest_shape_invalid', hint: 'Manifest must be a JSON object {"checkouts": []} or a top-level array.' };
}

function recordedShape(entry: CleanupManifestEntry): CleanupManifestEntry {
  const recorded: CleanupManifestEntry = { agent_id: entry.agent_id, checkout_path: entry.checkout_path, branch: entry.branch, expected_base: entry.expected_base };
  if (entry.files_modified && entry.files_modified.length > 0) recorded.files_modified = entry.files_modified;
  if (entry.declared_deletions && entry.declared_deletions.length > 0) recorded.declared_deletions = entry.declared_deletions;
  return recorded;
}

/**
 * Pure planner for the per-agent manifest append. Validates with the reader's
 * own normalizer, so an entry recorded here survives cleanup-wave's read, and
 * refuses a duplicate (checkout_path, branch), which the reader would drop.
 */
function planCheckoutRecordAgent(manifestRaw: string, fields: RecordAgentFields): RecordAgentPlan {
  const valid = validateEntryFields(fields, 'record-agent');
  if (!valid.ok) return { ok: false, reason: valid.reason, hint: valid.hint, entry: null, manifest: null };
  const container = manifestContainer(manifestRaw);
  if (!container.ok) return { ok: false, reason: container.reason, hint: container.hint, entry: null, manifest: null };
  const key = manifestKey(valid.entry);
  const duplicate = container.list.some((existing) => {
    const n = normalizeCleanupManifestEntry(existing);
    return n !== null && manifestKey(n) === key;
  });
  if (duplicate) {
    return { ok: false, reason: 'duplicate_entry', hint: `The manifest already records checkout_path="${valid.entry.checkout_path}" branch="${valid.entry.branch}"; this usually signals an upstream double-spawn.`, entry: null, manifest: null };
  }
  const recorded = recordedShape(valid.entry);
  container.list.push(recorded);
  return { ok: true, reason: 'ok', entry: recorded, manifest: `${JSON.stringify(container.writeBack, null, 2)}\n` };
}

const RECORD_AGENT_USAGE = 'Usage: checkout record-agent --manifest <path> --agent-id <id> --path <checkout> --branch <branch> --base <checkin> [--files "<space-separated paths>"] [--deletions "<space-separated paths>"]\n';

/** `checkout record-agent`: append a validated entry to a wave manifest. */
function cmdCheckoutRecordAgent(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): { ok: boolean; reason: string; hint?: string; entry: CleanupManifestEntry | null; manifest_path?: string } {
  requireProjectContext(ctx, 'cmdCheckoutRecordAgent');
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const manifestPath = flag('--manifest');
  if (!manifestPath) {
    ioMod.writeUsageRefusal(writeErr, RECORD_AGENT_USAGE);
    process.exitCode = 2;
    return { ok: false, reason: 'usage', entry: null };
  }
  const resolved = path.resolve(ctx.projectRoot, manifestPath);
  let raw: string;
  try {
    raw = (deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8')))(resolved);
  } catch (err) {
    const hint = `Manifest not found or unreadable at ${manifestPath}. Initialize it ({"orchestrator_root": "...", "checkouts": []}) before recording agents.`;
    writeErr(`[gsd] checkout.record-agent: manifest_read_failed — ${hint}\n`);
    emit(write, { ok: false, reason: 'manifest_read_failed', hint, error: (err as Error).message });
    process.exitCode = 1;
    return { ok: false, reason: 'manifest_read_failed', hint, entry: null };
  }
  const plan = planCheckoutRecordAgent(raw, {
    agentId: flag('--agent-id'), checkoutPath: flag('--path'), branch: flag('--branch'), base: flag('--base'), files: flag('--files'), deletions: flag('--deletions'),
  });
  if (!plan.ok || plan.manifest === null) {
    writeErr(`[gsd] checkout.record-agent: ${plan.reason} — ${plan.hint || ''}\n`);
    emit(write, { ok: false, reason: plan.reason, hint: plan.hint });
    process.exitCode = 1;
    return { ok: false, reason: plan.reason, hint: plan.hint, entry: null };
  }
  (deps.writeFile || ((p: string, c: string) => fs.writeFileSync(p, c, 'utf8')))(resolved, plan.manifest);
  emit(write, { ok: true, reason: 'ok', entry: plan.entry, manifest_path: resolved });
  return { ok: true, reason: 'ok', entry: plan.entry, manifest_path: resolved };
}

// ─── checkout create ──────────────────────────────────────────────────────────

interface CheckoutCreateFields {
  plan: string;
  checkoutPath?: string;
  branch?: string;
  base?: string;
}

interface CheckoutCreatePlan {
  ok: boolean;
  reason: string;
  hint?: string;
  plan?: string;
  checkoutPath?: string;
  branch?: string;
  base?: string;
}

/** Pure planner for `checkout create`: fills defaults and refuses unsafe values before fossil runs. */
function planCheckoutCreate(mainRoot: string, fields: CheckoutCreateFields): CheckoutCreatePlan {
  const plan = (fields.plan || '').trim();
  if (!plan) return { ok: false, reason: 'missing_field', hint: 'checkout create requires --plan <id>.' };
  if (!PLAN_ID_RE.test(plan) || plan === '.' || plan === '..') {
    return { ok: false, reason: 'invalid_plan', hint: `--plan must match ${PLAN_ID_RE.source} (got "${plan}").` };
  }
  const branch = (fields.branch || '').trim() || executorBranchFor(plan);
  const base = (fields.base || '').trim() || 'current';
  const rawPath = (fields.checkoutPath || '').trim();
  if (branch.startsWith('-') || base.startsWith('-') || rawPath.startsWith('-')) {
    return { ok: false, reason: 'unsafe_leading_dash', hint: `--branch/--base/--path must not start with "-" (got branch="${branch}" base="${base}" path="${rawPath}").` };
  }
  if (!EXECUTOR_BRANCH_RE.test(branch)) {
    return { ok: false, reason: 'invalid_branch', hint: `--branch must match ${EXECUTOR_BRANCH_PATTERN} (got "${branch}").` };
  }
  if (rawPath.split(/[/\\]/).includes('..')) {
    return { ok: false, reason: 'unsafe_path_traversal', hint: `--path must not contain a ".." segment (got "${rawPath}").` };
  }
  const checkoutPath = rawPath ? path.resolve(mainRoot, rawPath) : defaultCheckoutPath(mainRoot, plan);
  if (samePath(checkoutPath, mainRoot) || vcs.findCheckoutRoot(checkoutPath) !== null) {
    return { ok: false, reason: 'path_inside_checkout', hint: `--path must not be inside an existing checkout (got "${checkoutPath}").` };
  }
  return { ok: true, reason: 'ok', plan, checkoutPath, branch, base };
}

interface CheckoutCreateResult {
  ok: boolean;
  reason: string;
  detail?: string;
  /** What to do about a refusal (the CLI's field name, shared with record-agent). */
  hint?: string;
  checkout_path?: string;
  branch?: string;
  base?: string;
  plan?: string;
}

/**
 * Open the executor checkout a plan describes: base resolved to a full hash
 * first (no checkout on a bad base), then `createCheckout` with a new branch
 * and the marker. A failure after `fossil open` removes what this call made.
 */
function executeCheckoutCreate(mainRoot: string, plan: CheckoutCreatePlan, deps: CheckoutDeps = {}): CheckoutCreateResult {
  if (!plan.ok || !plan.checkoutPath || !plan.branch || !plan.base || !plan.plan) return { ok: false, reason: plan.reason || 'invalid_plan', detail: plan.hint };
  const info = vcs.checkoutInfo(mainRoot, vdeps(deps));
  if (!info.ok) return { ok: false, reason: vcsReason(info, 'main_checkout'), detail: info.reason };
  const base = vcs.resolveCheckin(mainRoot, plan.base, vdeps(deps));
  if (!base.ok) return { ok: false, reason: vcsReason(base, 'base_resolve'), detail: base.reason };
  const exists = vcs.isCheckin(mainRoot, plan.branch, vdeps(deps));
  if (!exists.ok) return { ok: false, reason: 'branch_check_could_not_tell', detail: exists.reason };
  if (exists.value) return { ok: false, reason: 'branch_exists', detail: `branch ${plan.branch} already exists` };
  const preexisting = statPresence(plan.checkoutPath, deps).state !== 'absent';
  const created = vcs.createCheckout({
    repository: info.value.repository,
    dir: plan.checkoutPath,
    from: base.value,
    branch: plan.branch,
    mainRoot: info.value.root,
    plan: plan.plan,
  }, vdeps(deps));
  if (!created.ok) {
    if (!preexisting && hasCheckoutDb(plan.checkoutPath, deps)) vcs.removeCheckout(plan.checkoutPath, { force: true }, vdeps(deps));
    return { ok: false, reason: vcsReason(created, 'create'), detail: created.reason };
  }
  return { ok: true, reason: 'created', checkout_path: created.value.root, branch: plan.branch, base: base.value, plan: plan.plan };
}

const CREATE_USAGE = 'Usage: checkout create --plan <id> [--path <dir>] [--branch gsd/<name>] [--base <checkin>] [--manifest <path> --agent-id <id> [--files "<paths>"] [--deletions "<paths>"]]\n';

/**
 * `checkout create`. With `--manifest`, the entry is validated before any
 * fossil side effect and written after it; a write failure removes the new
 * checkout, so a checkout never exists without its manifest entry.
 */
function cmdCheckoutCreate(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): CheckoutCreateResult {
  requireProjectContext(ctx, 'cmdCheckoutCreate');
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const fail = (reason: string, detail?: string, code = 1): CheckoutCreateResult => {
    writeErr(`[gsd] checkout.create: ${reason}${detail ? ` — ${detail}` : ''}\n`);
    emit(write, { ok: false, reason, hint: detail });
    process.exitCode = code;
    return { ok: false, reason, hint: detail };
  };
  if (!flag('--plan')) {
    ioMod.writeUsageRefusal(writeErr, CREATE_USAGE);
    process.exitCode = 2;
    return { ok: false, reason: 'usage' };
  }
  const mainRoot = ctx.repoRoot;
  const plan = planCheckoutCreate(mainRoot, { plan: flag('--plan'), checkoutPath: flag('--path'), branch: flag('--branch'), base: flag('--base') });
  if (!plan.ok) return fail(plan.reason, plan.hint);

  const manifestPath = flag('--manifest');
  let manifestResolved = '';
  let manifestRaw = '';
  if (manifestPath) {
    manifestResolved = path.resolve(ctx.projectRoot, manifestPath);
    try {
      manifestRaw = (deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8')))(manifestResolved);
    } catch (err) {
      return fail('manifest_read_failed', (err as Error).message);
    }
    const dry = planCheckoutRecordAgent(manifestRaw, {
      agentId: flag('--agent-id'), checkoutPath: plan.checkoutPath as string, branch: plan.branch as string, base: plan.base as string, files: flag('--files'), deletions: flag('--deletions'),
    });
    if (!dry.ok) return fail(dry.reason, dry.hint);
  }

  const created = executeCheckoutCreate(mainRoot, plan, deps);
  if (!created.ok) return fail(created.reason, created.detail);

  let entry: CleanupManifestEntry | null = null;
  if (manifestPath) {
    const recorded = planCheckoutRecordAgent(manifestRaw, {
      agentId: flag('--agent-id'), checkoutPath: created.checkout_path as string, branch: created.branch as string, base: created.base as string, files: flag('--files'), deletions: flag('--deletions'),
    });
    try {
      if (!recorded.ok || recorded.manifest === null) throw new Error(recorded.hint || recorded.reason);
      (deps.writeFile || ((p: string, c: string) => fs.writeFileSync(p, c, 'utf8')))(manifestResolved, recorded.manifest);
      entry = recorded.entry;
    } catch (err) {
      vcs.removeCheckout(created.checkout_path as string, { force: true }, vdeps(deps));
      return fail('manifest_write_failed', `the checkout was created but the manifest write failed (${(err as Error).message}); the checkout was removed`);
    }
  }
  const out = { ...created, ...(entry ? { entry, manifest_path: manifestResolved } : {}) };
  emit(write, out);
  return out;
}

// ─── checkout merge / remove / list ───────────────────────────────────────────

/** The executor checkout named by --path or --plan, if any (absolute path). */
function targetCheckoutPath(mainRoot: string, flag: (n: string) => string): string {
  if (flag('--path')) return path.resolve(mainRoot, flag('--path'));
  if (flag('--plan')) return defaultCheckoutPath(mainRoot, flag('--plan'));
  return '';
}

const MERGE_USAGE = 'Usage: checkout merge (--branch <branch> | --plan <id> | --path <checkout>) [--into <branch>] [--phase <N>] [--message <text>]\n';

/**
 * `checkout merge`: in the main checkout, move to the merge target (`--into`,
 * else the branching strategy's target), merge the executor branch and commit.
 * A conflict is reverted and reported.
 */
function cmdCheckoutMerge(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): MergeOutcome & { branch?: string; into?: string } {
  requireProjectContext(ctx, 'cmdCheckoutMerge');
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const mainRoot = ctx.repoRoot;
  const finish = (o: MergeOutcome & { branch?: string; into?: string }): MergeOutcome & { branch?: string; into?: string } => {
    emit(write, o);
    if (!o.ok) process.exitCode = 1;
    return o;
  };
  const bare = (reason: string, detail: string): MergeOutcome => ({ ok: false, reason, conflicts: [], checkin: null, detail, halt: false });
  let branch = flag('--branch');
  if (!branch) {
    const target = targetCheckoutPath(mainRoot, flag);
    if (!target) {
      ioMod.writeUsageRefusal(writeErr, MERGE_USAGE);
      process.exitCode = 2;
      return bare('usage', '');
    }
    const marker = vcs.readCheckoutMarker(target);
    if (!marker || !marker.branch) return finish(bare('no_marker', `no ${vcs.CHECKOUT_MARKER} naming a branch at ${target}`));
    branch = marker.branch;
  }
  if (!EXECUTOR_BRANCH_RE.test(branch)) return finish(bare('invalid_branch', `branch must match ${EXECUTOR_BRANCH_PATTERN} (got "${branch}")`));
  const moved = moveToMergeTarget(ctx, mainRoot, { into: flag('--into') || null, phase: flag('--phase') || null }, deps);
  if (!moved.ok) return finish({ ...bare(moved.reason, moved.detail), branch, ...(moved.into ? { into: moved.into } : {}) });
  const outcome = mergeExecutorBranch(mainRoot, branch, { message: flag('--message') || undefined }, deps);
  return finish({ ...outcome, branch, into: moved.into });
}

/** Whether the checkout at `dir` is an executor checkout of `mainRoot` (its marker names it). */
function isExecutorCheckoutOf(dir: string, mainRoot: string): vcs.CheckoutMarker | null {
  const marker = vcs.readCheckoutMarker(dir);
  return marker && samePath(marker.main, mainRoot) ? marker : null;
}

/**
 * `checkout remove`: close an executor checkout and delete its directory.
 * Refused for the main checkout, for a checkout whose marker does not name
 * this main checkout, and (without --force) for one holding work. A
 * directory already gone has its stale record forgotten instead. With
 * --close-branch, the branch is closed once merged into the default branch.
 */
function cmdCheckoutRemove(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): Record<string, unknown> {
  requireProjectContext(ctx, 'cmdCheckoutRemove');
  const flags = flagReader(args);
  const { write, writeErr } = writers(deps);
  const mainRoot = ctx.repoRoot;
  const finish = (o: Record<string, unknown>): Record<string, unknown> => {
    emit(write, o);
    if (!o.ok) process.exitCode = 1;
    return o;
  };
  const target = targetCheckoutPath(mainRoot, flags.value);
  if (!target) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: checkout remove (--path <checkout> | --plan <id>) [--force] [--close-branch]\n');
    process.exitCode = 2;
    return { ok: false, reason: 'usage' };
  }
  if (samePath(target, mainRoot)) return finish({ ok: false, reason: 'refused_main_checkout', path: target });
  const presence = statPresence(target, deps);
  if (presence.state === 'unverified') return finish({ ok: false, reason: 'checkout_unreadable', path: target });
  if (presence.state === 'absent') {
    const forgot = vcs.forgetCheckout(mainRoot, target, vdeps(deps));
    if (!forgot.ok) return finish({ ok: false, reason: vcsReason(forgot, 'forget'), detail: forgot.reason, path: target });
    return finish({ ok: true, reason: forgot.value ? 'stale_entry_forgotten' : 'already_gone', path: target });
  }
  const marker = isExecutorCheckoutOf(target, mainRoot);
  if (!marker) return finish({ ok: false, reason: 'not_an_executor_checkout', path: target });
  const removed = vcs.removeCheckout(target, { force: flags.has('--force') }, vdeps(deps));
  if (!removed.ok) {
    const reason = removed.indeterminate ? 'could_not_tell' : (/uncommitted|unmanaged/.test(removed.reason) ? 'uncommitted_work' : 'remove_failed');
    return finish({ ok: false, reason, detail: removed.reason, path: target });
  }
  const out: Record<string, unknown> = { ok: true, reason: 'removed', path: target, branch: marker.branch ?? null };
  if (flags.has('--close-branch') && marker.branch) {
    const targets = mergeTargetTips(mainRoot, ctx, deps);
    const merged = targets.ok ? mergedIntoAny(mainRoot, marker.branch, targets.value.tips, deps) : targets;
    if (merged.ok && merged.value) {
      const closed = vcs.closeBranch(mainRoot, marker.branch, deps.user ? { user: deps.user } : {}, vdeps(deps));
      out.branch_closed = closed.ok;
      if (!closed.ok) out.branch_close_detail = closed.reason;
    } else {
      out.branch_closed = false;
      out.branch_close_detail = merged.ok ? `branch not merged into ${targets.ok ? targets.value.branches.join(' or ') : 'the merge target'}` : merged.reason;
    }
  }
  return finish(out);
}

interface CheckoutListEntry {
  root: string;
  exists: boolean;
  main: boolean;
  /** False for a directory under the placement root the repository does not record. */
  listed: boolean;
  branch: string | null;
  marker: vcs.CheckoutMarker | null;
}

/** Every checkout of the repository plus unlisted directories under the placement root. */
function listExecutorCheckouts(mainRoot: string, deps: CheckoutDeps = {}): VcsResult<CheckoutListEntry[]> {
  const listed = vcs.listCheckouts(mainRoot, vdeps(deps));
  if (!listed.ok) return listed;
  const out: CheckoutListEntry[] = listed.value.map((row) => {
    const branch = row.exists ? vcs.currentBranch(row.root, vdeps(deps)) : null;
    return {
      root: row.root,
      exists: row.exists,
      main: samePath(row.root, mainRoot),
      listed: true,
      branch: branch && branch.ok ? branch.value : null,
      marker: row.exists ? vcs.readCheckoutMarker(row.root) : null,
    };
  });
  const placement = checkoutPlacementRoot(mainRoot);
  for (const name of (deps.readDirSafe || defaultReadDirSafe)(placement) ?? []) {
    const dir = path.join(placement, name);
    if (out.some((e) => samePath(e.root, dir))) continue;
    const db = hasCheckoutDb(dir, deps);
    out.push({ root: dir, exists: db, main: false, listed: false, branch: null, marker: db ? vcs.readCheckoutMarker(dir) : null });
  }
  return { ok: true, value: out };
}

/** `checkout list`: JSON inventory of the repository's checkouts. */
function cmdCheckoutList(ctx: ProjectContext, _args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutList');
  const { write } = writers(deps);
  const r = listExecutorCheckouts(ctx.repoRoot, deps);
  if (!r.ok) {
    emit(write, { ok: false, reason: r.indeterminate ? 'could_not_tell' : 'list_failed', detail: r.reason });
    process.exitCode = 1;
    return;
  }
  emit(write, { ok: true, main: ctx.repoRoot, placement_root: checkoutPlacementRoot(ctx.repoRoot), checkouts: r.value });
}

// ─── Reaping orphaned executor checkouts ──────────────────────────────────────

interface ReapResult {
  path: string;
  status: 'reaped' | 'skipped';
  reason: string;
}

type ReapScan = 'scanned' | 'not_a_checkout' | 'list_timed_out' | 'list_failed';

/** Only ESRCH proves a process gone; anything else reads as alive (fails closed, #3057). */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null | undefined)?.code !== 'ESRCH';
  }
}

function defaultReadDirSafe(dir: string): string[] | null {
  try { return fs.readdirSync(dir); } catch { return null; }
}

function defaultRemoveDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 50 });
}

/** A worker record says the executor process is still running. */
function workerStillRunning(dir: string, deps: CheckoutDeps): boolean {
  try {
    const record = JSON.parse(fs.readFileSync(workerRecordPath(dir), 'utf8')) as WorkerRecord;
    return record.state === 'running' && (deps.isPidAlive || defaultIsPidAlive)(record.pid);
  } catch {
    return false;
  }
}

/** Decide one live executor checkout: reap it only when old, idle, clean, and merged into a merge target. */
function reapLiveCheckout(dir: string, mainRoot: string, mainTips: string[], deps: CheckoutDeps): ReapResult {
  const skip = (reason: string): ReapResult => ({ path: dir, status: 'skipped', reason });
  if (!isExecutorCheckoutOf(dir, mainRoot)) return skip('not_an_executor_checkout');
  const presence = statPresence(path.join(dir, vcs.CHECKOUT_MARKER), deps);
  if (!presence.stat) return skip('age_unknown');
  const guard = deps.reapMtimeGuardMs ?? REAP_MTIME_GUARD_MS;
  if ((deps.nowMs ?? Date.now()) - presence.stat.mtimeMs < guard) return skip('too_fresh');
  if (workerStillRunning(dir, deps)) return skip('worker_alive');
  const clean = vcs.isClean(dir, vdeps(deps));
  if (!clean.ok) return skip('could_not_tell');
  if (!clean.value) return skip('uncommitted_work');
  const head = vcs.headId(dir, vdeps(deps));
  if (!head.ok) return skip(head.indeterminate ? 'could_not_tell' : 'cannot_resolve_branch_tip');
  const merged = mergedIntoAny(mainRoot, head.value, mainTips, deps);
  if (!merged.ok) return skip('could_not_tell');
  if (!merged.value) return skip('branch_not_merged');
  const removed = vcs.removeCheckout(dir, {}, vdeps(deps));
  if (!removed.ok) return skip(removed.indeterminate ? 'could_not_tell' : 'remove_failed');
  return { path: dir, status: 'reaped', reason: 'merged_and_clean' };
}

/**
 * Reap orphaned isolation state of the main checkout `mainRoot`:
 *  - stale `ckout:` rows whose directory is confirmed gone are forgotten;
 *  - executor checkouts (marker naming this main) that are past the race
 *    guard, have no running worker, are clean and merged are removed;
 *  - directories under the placement root with no checkout database are
 *    deleted only when empty; anything else is kept with a reason.
 */
function reapOrphanCheckoutsDetailed(mainRoot: string, deps: CheckoutDeps = {}): { results: ReapResult[]; scan: ReapScan } {
  const own = vcs.findCheckoutRoot(mainRoot);
  if (own === null) return { results: [], scan: 'not_a_checkout' };
  const listed = vcs.listCheckouts(own, vdeps(deps));
  if (!listed.ok) return { results: [], scan: listed.indeterminate ? 'list_timed_out' : 'list_failed' };
  const results: ReapResult[] = [];
  const tips = mergeTargetTips(own, null, deps);
  const seen: string[] = [own];

  const decideLive = (dir: string): ReapResult => (tips.ok
    ? reapLiveCheckout(dir, own, tips.value.tips, deps)
    : { path: dir, status: 'skipped', reason: 'default_branch_unresolved' });

  for (const row of listed.value) {
    if (samePath(row.root, own)) continue;
    seen.push(row.root);
    const presence = statPresence(row.root, deps);
    if (presence.state === 'unverified') { results.push({ path: row.root, status: 'skipped', reason: 'could_not_tell' }); continue; }
    if (presence.state === 'absent') {
      const forgot = vcs.forgetCheckout(own, row.root, vdeps(deps));
      results.push(forgot.ok
        ? { path: row.root, status: 'reaped', reason: 'stale_entry_forgotten' }
        : { path: row.root, status: 'skipped', reason: forgot.indeterminate ? 'could_not_tell' : 'forget_failed' });
      continue;
    }
    if (!hasCheckoutDb(row.root, deps)) continue; // a leftover directory; the placement pass below decides it
    results.push(decideLive(row.root));
  }

  const placement = checkoutPlacementRoot(own);
  const readDir = deps.readDirSafe || defaultReadDirSafe;
  const names = readDir(placement);
  for (const name of names ?? []) {
    const dir = path.join(placement, name);
    if (seen.some((s) => samePath(s, dir)) && hasCheckoutDb(dir, deps)) continue;
    if (hasCheckoutDb(dir, deps)) { results.push(decideLive(dir)); continue; }
    if (name.endsWith('.worker.json')) continue;
    const inside = readDir(dir);
    if (inside === null) { results.push({ path: dir, status: 'skipped', reason: 'residue_unreadable' }); continue; }
    if (inside.length > 0) { results.push({ path: dir, status: 'skipped', reason: 'residue_holds_files' }); continue; }
    try {
      (deps.removeDir || defaultRemoveDir)(dir);
      results.push({ path: dir, status: 'reaped', reason: 'empty_residue' });
    } catch {
      results.push({ path: dir, status: 'skipped', reason: 'residue_remove_failed' });
    }
  }
  return { results, scan: 'scanned' };
}

function reapOrphanCheckouts(mainRoot: string, deps: CheckoutDeps = {}): ReapResult[] {
  return reapOrphanCheckoutsDetailed(mainRoot, deps).results;
}

/** `checkout reap-orphans`: JSON report; never fails the workflow (exit 0), skips counted on stderr. */
function cmdCheckoutReapOrphans(ctx: ProjectContext, _args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutReapOrphans');
  const { write, writeErr } = writers(deps);
  let results: ReapResult[] = [];
  let scan: ReapScan | null = null;
  try {
    ({ results, scan } = reapOrphanCheckoutsDetailed(ctx.repoRoot, deps));
  } catch (err) {
    writeErr(`[gsd] checkout.reap-orphans failed: ${(err as Error)?.message ?? String(err)}\n`);
  }
  if (scan !== null && scan !== 'scanned') writeErr(`[gsd] checkout.reap-orphans: checkouts were not scanned (${scan})\n`);
  const skipped = results.filter((r) => r.status === 'skipped').length;
  if (skipped > 0) writeErr(`[gsd] checkout.reap-orphans: ${skipped} checkout(s) kept\n`);
  emit(write, { ok: true, reaped: results.filter((r) => r.status === 'reaped').length, entries: results, scan });
}

// ─── Worker lifecycle records (#4624) ────────────────────────────────────────
// Durable launch/terminal state for an executor process, kept as a JSON file
// beside the checkout (not inside it: removal deletes the checkout, the record
// must survive it), so `worker-status` can answer on resume who was
// dispatched, whether it still runs, and whether it needs reconciliation.

/** Path of the lifecycle record for a checkout: a sibling of the checkout dir. */
function workerRecordPath(checkoutPath: string): string {
  return `${checkoutPath}.worker.json`;
}

interface WorkerRecord {
  agentId: string;
  pid: number;
  plan: string;
  checkoutPath: string;
  summaryPath: string;
  logFile: string;
  startedAt: string;
  state: 'running' | 'complete';
  exitCode: number | null;
  note: string;
  completedAt: string | null;
  /** #6303: the foreign runtime this worker was spawned on; absent on a host-runtime worker. */
  executorRuntime?: string;
}

const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);

// local/require-fs-op-fallback: a reader or scanner can briefly hold the target open on Windows.
function renameWithRetry(tmp: string, target: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code && RENAME_RETRY_ERRNOS.has(code) && attempt < 3) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) { /* bounded spin: transient locks clear in <100ms */ }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function writeWorkerRecord(recordPath: string, record: WorkerRecord, deps: CheckoutDeps = {}): void {
  const writeFile = deps.writeFile || ((p: string, d: string) => fs.writeFileSync(p, d));
  const tmp = `${recordPath}.tmp-${process.pid}`;
  writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameWithRetry(tmp, recordPath);
}

/** `checkout worker-record`: record a launched worker; refused while one is recorded running. */
function cmdCheckoutWorkerRecord(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutWorkerRecord');
  const cwd = ctx.projectRoot;
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const checkoutPath = flag('--path');
  const pidText = flag('--pid');
  const plan = flag('--plan');
  const summaryPath = flag('--summary-path');
  const logFile = flag('--log-file');
  const executorRuntime = flag('--executor-runtime');
  if (!checkoutPath || !pidText || !plan || !summaryPath) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: checkout worker-record --path <checkout> --pid <pid> --plan <plan_number> --summary-path <path> [--log-file <path>] [--executor-runtime <runtime>]\n');
    process.exitCode = 2;
    return;
  }
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) {
    writeErr(`[gsd] checkout.worker-record: invalid --pid: ${pidText}\n`);
    process.exitCode = 2;
    return;
  }
  const resolved = path.resolve(cwd, checkoutPath);
  const recordPath = workerRecordPath(resolved);
  let existing: WorkerRecord | null = null;
  try {
    existing = JSON.parse((deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8')))(recordPath)) as WorkerRecord;
  } catch { /* first dispatch for this checkout */ }
  if (existing && existing.state === 'running') {
    const hint = 'A worker is already recorded RUNNING for this checkout. Reconcile it (checkout worker-status) before any new dispatch; never re-dispatch a recorded plan.';
    writeErr(`[gsd] checkout.worker-record: already_running — ${hint}\n`);
    emit(write, { ok: false, reason: 'already_running', hint, record: existing });
    process.exitCode = 1;
    return;
  }
  const record: WorkerRecord = {
    agentId: path.basename(resolved),
    pid,
    plan,
    checkoutPath: resolved,
    summaryPath: path.resolve(cwd, summaryPath),
    logFile: logFile ? path.resolve(cwd, logFile) : '',
    startedAt: new Date().toISOString(),
    state: 'running',
    exitCode: null,
    note: '',
    completedAt: null,
    ...(executorRuntime ? { executorRuntime } : {}),
  };
  try {
    writeWorkerRecord(recordPath, record, deps);
  } catch (err) {
    writeErr(`[gsd] checkout.worker-record: write_failed — ${(err as Error).message}\n`);
    emit(write, { ok: false, reason: 'write_failed', error: (err as Error).message });
    process.exitCode = 1;
    return;
  }
  emit(write, { ok: true, record });
}

function workerStatusView(record: WorkerRecord, deps: CheckoutDeps = {}): Record<string, unknown> {
  const pidAlive = deps.isPidAlive || defaultIsPidAlive;
  const exists = deps.existsSync || fs.existsSync;
  const alive = record.state === 'running' && pidAlive(record.pid);
  return {
    agentId: record.agentId,
    pid: record.pid,
    plan: record.plan,
    checkoutPath: record.checkoutPath,
    summaryPath: record.summaryPath,
    logFile: record.logFile,
    state: record.state,
    exitCode: record.exitCode,
    note: record.note,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    pidAlive: record.state === 'running' ? alive : null,
    summaryExists: exists(record.summaryPath),
    needsReconciliation: record.state === 'running' && !alive,
  };
}

/** `checkout worker-status (--path <checkout> | --root <dir>)`. */
function cmdCheckoutWorkerStatus(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutWorkerStatus');
  const cwd = ctx.projectRoot;
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const checkoutPath = flag('--path');
  const root = flag('--root');
  if (!checkoutPath === !root) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: checkout worker-status (--path <checkout> | --root <checkouts-dir>)\n');
    process.exitCode = 2;
    return;
  }
  const readFile = deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8'));
  const views: Record<string, unknown>[] = [];
  if (checkoutPath) {
    const recordPath = workerRecordPath(path.resolve(cwd, checkoutPath));
    let record: WorkerRecord | null = null;
    try {
      record = JSON.parse(readFile(recordPath)) as WorkerRecord;
    } catch {
      // A record that exists but does not parse is not "never dispatched": surface it.
      if ((deps.existsSync || fs.existsSync)(recordPath)) views.push({ state: 'unreadable', needsReconciliation: true, recordPath });
    }
    if (record) views.push(workerStatusView(record, deps));
    if (views.length === 0) {
      emit(write, { ok: true, found: false, workers: [] });
      return;
    }
  } else {
    const dir = path.resolve(cwd, root);
    for (const name of ((deps.readDirSafe || defaultReadDirSafe)(dir) ?? []).filter((f) => f.endsWith('.worker.json'))) {
      try {
        views.push(workerStatusView(JSON.parse(readFile(path.join(dir, name))) as WorkerRecord, deps));
      } catch {
        views.push({ state: 'unreadable', needsReconciliation: true });
      }
    }
  }
  emit(write, { ok: true, found: true, workers: views });
}

/** `checkout worker-complete --path <checkout> --exit-code <n> [--note <text>]`. */
function cmdCheckoutWorkerComplete(ctx: ProjectContext, args: string[] = [], deps: CheckoutDeps = {}): void {
  requireProjectContext(ctx, 'cmdCheckoutWorkerComplete');
  const cwd = ctx.projectRoot;
  const flag = flagReader(args).value;
  const { write, writeErr } = writers(deps);
  const checkoutPath = flag('--path');
  const exitText = flag('--exit-code');
  const note = flag('--note');
  if (!checkoutPath || !exitText) {
    ioMod.writeUsageRefusal(writeErr, 'Usage: checkout worker-complete --path <checkout> --exit-code <n> [--note <recovery info>]\n');
    process.exitCode = 2;
    return;
  }
  const exitCode = Number(exitText);
  if (!Number.isInteger(exitCode)) {
    writeErr(`[gsd] checkout.worker-complete: invalid --exit-code: ${exitText}\n`);
    process.exitCode = 2;
    return;
  }
  const recordPath = workerRecordPath(path.resolve(cwd, checkoutPath));
  let record: WorkerRecord;
  try {
    record = JSON.parse((deps.readFile || ((p: string) => fs.readFileSync(p, 'utf8')))(recordPath)) as WorkerRecord;
  } catch (err) {
    writeErr(`[gsd] checkout.worker-complete: no_record — ${(err as Error).message}\n`);
    emit(write, { ok: false, reason: 'no_record', error: (err as Error).message });
    process.exitCode = 1;
    return;
  }
  const alreadyComplete = record.state === 'complete';
  record.state = 'complete';
  record.exitCode = exitCode;
  record.note = note || record.note || '';
  record.completedAt = record.completedAt || new Date().toISOString();
  try {
    writeWorkerRecord(recordPath, record, deps);
  } catch (err) {
    writeErr(`[gsd] checkout.worker-complete: write_failed — ${(err as Error).message}\n`);
    emit(write, { ok: false, reason: 'write_failed', error: (err as Error).message });
    process.exitCode = 1;
    return;
  }
  emit(write, { ok: true, alreadyComplete, record });
}

export = {
  CHECKOUTS_DIR_NAME,
  EXECUTOR_BRANCH_PATTERN,
  DEFAULT_MERGE_TIMEOUT_MS,
  REAP_MTIME_GUARD_MS,
  WAVE_CLEANUP_WARNING,
  checkoutPlacementRoot,
  defaultCheckoutPath,
  executorBranchFor,
  snapshotCheckoutInventory,
  inspectCheckoutHealth,
  pruneStaleCheckouts,
  normalizeCleanupManifest,
  planCheckoutWaveCleanup,
  executeCheckoutWaveCleanupPlan,
  normalizeScopePath,
  isSummaryArtifactRelPath,
  planWaveScopeConformance,
  partitionDeclaredDeletions,
  rescueSummaryArtifacts,
  mergeExecutorBranch,
  planCheckoutRecordAgent,
  planCheckoutCreate,
  executeCheckoutCreate,
  listExecutorCheckouts,
  reapOrphanCheckouts,
  reapOrphanCheckoutsDetailed,
  workerRecordPath,
  cmdCheckoutCleanupWave,
  cmdCheckoutRecordAgent,
  cmdCheckoutCreate,
  cmdCheckoutMerge,
  cmdCheckoutRemove,
  cmdCheckoutList,
  cmdCheckoutReapOrphans,
  cmdCheckoutWorkerRecord,
  cmdCheckoutWorkerStatus,
  cmdCheckoutWorkerComplete,
};
