/**
 * Milestone Release Tags — #5705 (epic #3628, Phase 1).
 *
 * `gsd-tools milestone release-tags --map <file> [--dry-run]`: preflight and
 * create Fossil tags across the checkouts listed in `sub_repos` from a
 * caller-supplied map `[{ repo, tag, ref?, message?, skip? }]`.
 *
 * Contract (the result shape is read by Phases 2-3 of the epic, so it is fixed
 * here and pinned by tests):
 *
 *   { ok, phase: 'preflight' | 'apply' | 'dry_run',
 *     repos: { [key]: { status, tag?, commit?, reason?, error?,
 *                       existing_commit?, requested_commit? } },
 *     created: string[],            // "repo:tag" for every tag written
 *     errors: [{ repo?, tag?, reason, error? }] }
 *
 * `key` is the normalized repo path. When one repo receives more than one
 * non-skipped entry (two tags), every entry of that repo is keyed `repo:tag`
 * instead, so no result is overwritten.
 *
 * Every entry is preflighted before the first write, so a predictable failure
 * (unknown repo, bad tag name, unresolved ref, conflicting tag) writes nothing
 * anywhere. Tag creation itself is not transactional across repositories: a
 * failure after the first write is reported with the list of tags already
 * written (`created`), never rolled back, and a re-run with the same map
 * reports those tags as `already_tagged` and retries only the failed ones.
 *
 * Nothing is synced, no existing tag is ever moved or added to a second
 * check-in, and every fossil call goes through vcs.cts with the target checkout
 * as cwd under a 15 s bound. The message is stored as the tag's value.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as vcs from './vcs.cjs';
import { tryWithinRoot, safeJsonParse } from './security.cjs';
import { parseNamedArgsOrExit } from './command-arg-projection.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { output, ERROR_REASON } = ioMod;
const error: typeof ioMod.error = ioMod.error;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderMod = require('./config-loader.cjs');
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
const { loadConfig } = configLoaderMod;

// ─── Constants ────────────────────────────────────────────────────────────

/** Maximum entries accepted in one request. Exactly this many are accepted. */
export const MAX_RELEASE_TAG_ENTRIES = 256;

/** Bound on every fossil subprocess (ms). */
const RELEASE_TAG_VCS_TIMEOUT_MS = 15000;

/** Largest `--map` file read from disk (bytes). */
const MAX_MAP_FILE_BYTES = 1_048_576;

/** Every reason code this module can emit — a closed set, pinned against CONTEXT.md. */
export const RELEASE_TAG_REASONS: readonly string[] = Object.freeze([
  'no_sub_repos',
  'invalid_request',
  'too_many_entries',
  'repo_not_configured',
  'repo_path_invalid',
  'repo_missing',
  'not_a_checkout',
  'tag_invalid',
  'ref_unresolved',
  'tag_conflict',
  'duplicate_entry',
  'vcs_timeout',
  'tag_create_failed',
]);

// ─── Types ────────────────────────────────────────────────────────────────

export interface ReleaseTagOptions {
  /** Injected fossil runner; defaults to the shared `execFossil` seam (via vcs.cts). */
  execFossil?: vcs.ExecFossilFn;
  /** Override the per-call fossil bound (ms). */
  timeoutMs?: number;
  /** `createReleaseTags` only: preflight and report, write nothing. */
  dryRun?: boolean;
}

export interface ReleaseTagEntry {
  repo: string;
  tag?: string;
  ref?: string;
  message?: string;
  skip?: boolean;
}

export type RepoStatus =
  | 'created'
  | 'already_tagged'
  | 'skipped'
  | 'would_create'
  | 'failed'
  | 'error';

export interface RepoResult {
  status: RepoStatus;
  tag?: string;
  commit?: string;
  reason?: string;
  error?: string;
  existing_commit?: string | null;
  requested_commit?: string;
}

export interface ReleaseTagError {
  repo?: string;
  tag?: string;
  reason: string;
  error?: string;
}

export interface ReleaseTagResult {
  ok: boolean;
  phase: 'preflight' | 'apply' | 'dry_run';
  repos: Record<string, RepoResult>;
  created: string[];
  errors: ReleaseTagError[];
}

interface PlannedTag {
  key: string;
  repo: string;
  dir: string;
  tag: string;
  message: string;
  commit: string;
}

interface PreflightOutcome {
  result: ReleaseTagResult;
  plans: PlannedTag[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function newResult(phase: ReleaseTagResult['phase']): ReleaseTagResult {
  // Null prototype: a hostile repo key such as `__proto__` is plain data.
  return { ok: true, phase, repos: Object.create(null) as Record<string, RepoResult>, created: [], errors: [] };
}

function topLevelError(reason: string, message: string): ReleaseTagResult {
  const result = newResult('preflight');
  result.ok = false;
  result.errors.push({ reason, error: message });
  return result;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Normalize a repository path to a forward-slash relative form, or null when
 * it is absolute, contains a `..` segment (either separator), a NUL, or is
 * empty. Backslashes are converted FIRST so `a\..\b` cannot slip past.
 */
function normalizeRepoPath(raw: string): string | null {
  const s = raw.replace(/\\/g, '/');
  if (s === '' || s.includes('\0') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const segments = s.split('/');
  if (segments.includes('..')) return null;
  const kept = segments.filter((seg) => seg !== '' && seg !== '.');
  return kept.length === 0 ? null : kept.join('/');
}

function readSubRepos(ctx: ProjectContext): Set<string> {
  const config = loadConfig(ctx);
  const raw = config['sub_repos'];
  const out = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const n = normalizeRepoPath(item);
    if (n !== null) out.add(n);
  }
  return out;
}

/** Validate request shape. Returns a top-level failure, or null when well-formed. */
function validateRequest(entries: unknown): ReleaseTagResult | null {
  if (!Array.isArray(entries)) {
    return topLevelError('invalid_request', 'request must be a JSON array of entry objects');
  }
  if (entries.length > MAX_RELEASE_TAG_ENTRIES) {
    return topLevelError('too_many_entries', `request has ${entries.length} entries; the limit is ${MAX_RELEASE_TAG_ENTRIES}`);
  }
  const result = newResult('preflight');
  entries.forEach((entry: unknown, index: number) => {
    const where = `entry ${index}`;
    if (!isPlainObject(entry)) {
      result.errors.push({ reason: 'invalid_request', error: `${where}: must be an object` });
      return;
    }
    if (typeof entry['repo'] !== 'string') {
      result.errors.push({ reason: 'invalid_request', error: `${where}: "repo" must be a string` });
      return;
    }
    const repo = entry['repo'];
    if (entry['skip'] === true) return;
    if (entry['skip'] !== undefined && typeof entry['skip'] !== 'boolean') {
      result.errors.push({ repo, reason: 'invalid_request', error: `${where}: "skip" must be a boolean` });
    }
    if (typeof entry['tag'] !== 'string') {
      result.errors.push({ repo, reason: 'invalid_request', error: `${where}: "tag" must be a string` });
    }
    for (const field of ['ref', 'message']) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        result.errors.push({ repo, reason: 'invalid_request', error: `${where}: "${field}" must be a string` });
      }
    }
  });
  if (result.errors.length > 0) {
    result.ok = false;
    return result;
  }
  return null;
}

function vcsDeps(options: ReleaseTagOptions): vcs.VcsDeps {
  const deps: vcs.VcsDeps = { timeout: options.timeoutMs ?? RELEASE_TAG_VCS_TIMEOUT_MS };
  if (options.execFossil) deps.exec = options.execFossil;
  return deps;
}

// ─── Preflight ────────────────────────────────────────────────────────────

function runPreflight(
  ctx: ProjectContext,
  entries: unknown,
  options: ReleaseTagOptions,
  phase: ReleaseTagResult['phase'],
): PreflightOutcome {
  const cwd = ctx.projectRoot;
  const shape = validateRequest(entries);
  if (shape) return { result: shape, plans: [] };
  const list = entries as ReleaseTagEntry[];

  const deps = vcsDeps(options);

  const subRepos = readSubRepos(ctx);
  if (subRepos.size === 0) {
    return { result: topLevelError('no_sub_repos', 'no sub_repos configured in .planning/config.json'), plans: [] };
  }

  // A repo that receives more than one non-skipped entry is keyed `repo:tag`.
  const perRepo = new Map<string, number>();
  for (const entry of list) {
    if (entry.skip === true) continue;
    const k = normalizeRepoPath(entry.repo) ?? entry.repo;
    perRepo.set(k, (perRepo.get(k) ?? 0) + 1);
  }

  // A repo given both a skip entry and a tag entry is contradictory; the check is
  // order-independent so preflight never reports `skipped` for a repo that gets tagged.
  const skippedRepos = new Set<string>();
  for (const entry of list) {
    if (entry.skip === true) skippedRepos.add(normalizeRepoPath(entry.repo) ?? entry.repo);
  }

  const result = newResult(phase);
  const plans: PlannedTag[] = [];
  const seen = new Set<string>();

  for (const entry of list) {
    const rawRepo = entry.repo;
    const normalized = normalizeRepoPath(rawRepo);
    const repo = normalized ?? rawRepo;

    if (entry.skip === true) {
      const skipKey = `skip\0${repo}`;
      if (seen.has(skipKey)) {
        result.ok = false;
        result.errors.push({ repo, reason: 'duplicate_entry' });
      } else {
        seen.add(skipKey);
        // When the repo also has a tag entry, that entry records the duplicate_entry error
        // under the same key; writing `skipped` here would overwrite it order-dependently.
        if ((perRepo.get(repo) ?? 0) === 0) result.repos[repo] = { status: 'skipped' };
      }
      continue;
    }

    const tag = entry.tag as string;
    const key = (perRepo.get(repo) ?? 0) > 1 ? `${repo}:${tag}` : repo;

    const fail = (reason: string, extra: Partial<RepoResult> = {}): void => {
      result.ok = false;
      result.repos[key] = { status: 'error', tag, reason, ...extra };
      result.errors.push({ repo, tag, reason, ...(extra.error ? { error: extra.error } : {}) });
    };

    if (skippedRepos.has(repo)) {
      fail('duplicate_entry', { error: 'repo has both a skip entry and a tag entry' });
      continue;
    }
    if (normalized === null || tryWithinRoot(normalized, cwd) === null) {
      fail('repo_path_invalid', { error: 'repo path must be relative and stay inside the project root' });
      continue;
    }
    if (!subRepos.has(normalized)) {
      fail('repo_not_configured', { error: 'repo is not listed in sub_repos' });
      continue;
    }
    const pairKey = `${normalized}\0${tag}`;
    if (seen.has(pairKey)) {
      result.ok = false;
      result.errors.push({ repo, tag, reason: 'duplicate_entry' });
      continue;
    }
    seen.add(pairKey);

    const dir = path.join(cwd, normalized);
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      fail('repo_missing', { error: 'repo directory does not exist' });
      continue;
    }

    const top = vcs.repoRoot(dir, deps);
    if (!top.ok && top.indeterminate) {
      fail('vcs_timeout', { error: top.reason });
      continue;
    }
    let isOwnCheckout = false;
    if (top.ok) {
      try {
        // `.native` expands Windows 8.3 short names (RUNNER~1) to the long form fossil reports.
        isOwnCheckout = fs.realpathSync.native(top.value) === fs.realpathSync.native(dir);
      } catch {
        isOwnCheckout = false;
      }
    }
    if (!isOwnCheckout) {
      fail('not_a_checkout', { error: 'directory is not the root of a fossil checkout' });
      continue;
    }

    if (!vcs.isValidTagName(tag)) {
      fail('tag_invalid', { error: 'tag name is empty, starts with "-", or holds characters a fossil tag may not' });
      continue;
    }
    if (entry.message !== undefined && entry.message.startsWith('-')) {
      fail('tag_invalid', { error: 'message must not start with "-"' });
      continue;
    }

    const ref = entry.ref ?? 'current';
    if (ref === '' || ref.startsWith('-') || ref.includes('\0')) {
      fail('ref_unresolved', { error: 'ref is empty or starts with "-"' });
      continue;
    }
    const resolved = vcs.resolveCheckin(dir, ref, deps);
    if (!resolved.ok) {
      if (resolved.indeterminate) fail('vcs_timeout', { error: resolved.reason });
      else fail('ref_unresolved', { error: `ref "${ref}" does not resolve to a check-in` });
      continue;
    }
    const commit = resolved.value;

    const existing = vcs.checkinsWithTag(dir, tag, deps);
    if (!existing.ok) {
      fail('vcs_timeout', { error: existing.reason });
      continue;
    }
    if (existing.value.length > 0) {
      if (existing.value.includes(commit)) {
        result.repos[key] = { status: 'already_tagged', tag, commit };
      } else {
        fail('tag_conflict', {
          error: 'tag already exists on a different check-in',
          existing_commit: existing.value[0],
          requested_commit: commit,
        });
      }
      continue;
    }

    result.repos[key] = { status: 'would_create', tag, commit };
    plans.push({
      key,
      repo: normalized,
      dir,
      tag,
      message: entry.message === undefined || entry.message === '' ? tag : entry.message,
      commit,
    });
  }

  return { result, plans };
}

/** Validate a request without writing anything. */
export function preflightReleaseTags(
  ctx: ProjectContext,
  entries: unknown,
  options: ReleaseTagOptions = {},
): ReleaseTagResult {
  requireProjectContext(ctx, 'preflightReleaseTags');
  return runPreflight(ctx, entries, options, 'preflight').result;
}

/**
 * Preflight, then (unless `dryRun`) create each tag in its own checkout.
 * A preflight failure returns before any write. A creation failure does not
 * stop the remaining repos; the result lists every tag already written.
 */
export function createReleaseTags(
  ctx: ProjectContext,
  entries: unknown,
  options: ReleaseTagOptions = {},
): ReleaseTagResult {
  requireProjectContext(ctx, 'createReleaseTags');
  const dryRun = options.dryRun === true;
  const { result, plans } = runPreflight(ctx, entries, options, dryRun ? 'dry_run' : 'apply');
  if (!result.ok) {
    result.phase = 'preflight';
    return result;
  }
  if (dryRun) return result;

  const deps = vcsDeps(options);

  for (const plan of plans) {
    const r = vcs.tagCheckin(plan.dir, plan.tag, plan.commit, plan.message, deps);
    if (r.ok) {
      result.repos[plan.key] = { status: 'created', tag: plan.tag, commit: plan.commit };
      result.created.push(`${plan.repo}:${plan.tag}`);
      continue;
    }
    const reason = r.indeterminate ? 'vcs_timeout' : 'tag_create_failed';
    result.ok = false;
    result.repos[plan.key] = { status: 'failed', tag: plan.tag, commit: plan.commit, reason, error: r.reason };
    result.errors.push({ repo: plan.repo, tag: plan.tag, reason, error: r.reason });
  }
  return result;
}

// ─── CLI adapter ──────────────────────────────────────────────────────────

/**
 * `milestone release-tags --map <file> [--dry-run]`. `args` is the full argv
 * tail (`['milestone', 'release-tags', ...flags]`). Prints the result as JSON
 * and sets a non-zero exit code when `ok` is false.
 */
export function cmdMilestoneReleaseTags(ctx: ProjectContext, args: string[], raw: boolean): void {
  requireProjectContext(ctx, 'cmdMilestoneReleaseTags');
  const parsed = parseNamedArgsOrExit(
    args,
    { valueFlags: ['map'], booleanFlags: ['dry-run'], positionals: 2 },
    error,
  );
  const mapArg = parsed['map'];
  if (typeof mapArg !== 'string' || mapArg === '') {
    error('--map <path-to-json-file> required for milestone release-tags', ERROR_REASON.USAGE);
    return;
  }
  // A relative --map is relative to the shell's working directory, not the project root.
  const mapPath = path.resolve(process.cwd(), mapArg);

  let mapStat: fs.Stats | null = null;
  let statError = '';
  try {
    mapStat = fs.statSync(mapPath);
  } catch (e) {
    statError = e instanceof Error ? e.message : String(e);
  }
  if (mapStat === null) {
    error(`cannot read --map file: ${statError}`, ERROR_REASON.USAGE);
    return;
  }
  // A FIFO or device reports size 0 and would bypass the size cap on read.
  if (!mapStat.isFile()) {
    error('--map must be a regular file', ERROR_REASON.USAGE);
    return;
  }
  if (mapStat.size > MAX_MAP_FILE_BYTES) {
    error(`--map file exceeds ${MAX_MAP_FILE_BYTES} byte limit (got ${mapStat.size})`, ERROR_REASON.USAGE);
    return;
  }
  let text = '';
  try {
    text = fs.readFileSync(mapPath, 'utf-8');
  } catch (e) {
    error(`cannot read --map file: ${e instanceof Error ? e.message : String(e)}`, ERROR_REASON.USAGE);
    return;
  }

  const json = safeJsonParse(text, { maxLength: MAX_MAP_FILE_BYTES, label: '--map file' }) as
    { ok: true; value: unknown } | { ok: false; error: string };
  const result = json.ok
    ? createReleaseTags(ctx, json.value, { dryRun: parsed['dry-run'] === true })
    : topLevelError('invalid_request', json.error);

  output(result, raw);
  if (!result.ok) process.exitCode = 1;
}
