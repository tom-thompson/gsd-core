/**
 * Evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4 second bullet): the ONE answer to
 * "which commits and which file set does this gate or workflow step evaluate for this plan,
 * phase or quick task".
 *
 * Before this module every consumer derived its own answer — the last commit, a `DIFF_BASE..HEAD`
 * range, a grep over every branch's log — and all of them disagreed with each other and with the work they
 * meant to scope. Three constraints from the design lock hold here:
 *
 *   1. The scope is the UNION of each commit's own file set, never a range. A range keeps every
 *      interleaved non-phase commit in its window (measured on a 9,676-commit repo: the range
 *      held 23, 194 and 602 files where the union of the phase's commits held 9, 42 and 69).
 *   2. Only check-ins reachable from the evaluated ref count (no all-branches grep). A check-in
 *      that lives only on another branch is NAMED in `unreachable` and contributes nothing.
 *   3. An empty union never becomes an empty scope that reviews nothing and reports success. It
 *      degrades to wider evidence (the phase-directory range) and SAYS so (`status: 'degraded'`,
 *      `reason`). What the union drops is named by path, not counted: `outsideUnion` (range
 *      minus union) and `missingOnDisk` (scoped paths that no longer exist).
 *
 * A phase's commits are the `## Task Commits` rows of its SUMMARY files (path-anchored: no commit
 * message grep, the class re-fixed in #2989/#3191/#3503/#3995). A plan's commits are the
 * reachable commits whose SUBJECT is `<type>(<phase>-<plan>):`, anchored and zero-padding
 * tolerant (#4003). The row parse is a port of the byte-parity model from the closed PR #4127.
 *
 * Every fossil call goes through src/vcs.cts (history from `fossil sql` over the repository tables,
 * file sets from `fossil diff --brief`), bounded per subprocess; a timeout or a missing fossil is
 * `unresolvable`, never a throw and never an empty scope.
 *
 * A gate module: imports no io module and writes nothing; `evaluateEvaluationScope` returns a
 * `GateResult` the command router formats (`check evaluation-scope`).
 */

import fs from 'node:fs';
import path from 'node:path';
import * as vcs from './vcs.cjs';
import type { VcsDeps, VcsResult } from './vcs.cjs';
import { gateVerdict, gateUnreadable, gateUsageFailure, isGateUsageFailure, GATE_FAILURE_CODE } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { resolveContainedPath, resolvePhaseDir } from './gate-phase-context.cjs';
import { escapeEre } from './pattern.cjs';
import { tryWithinRoot, PathAcceptance } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspaceMod = require('./planning-workspace.cjs');
const { readScopedConfigValue } = planningWorkspaceMod;
import { readPlanScanEvidence, statEvidence } from './gate-evidence.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

/** What is being evaluated. A plan id is `<phase>-<plan>` ("03-01", "3-1", "03A-02"). */
export type ScopeUnit =
  | { kind: 'phase'; phase: string; /** An already-resolved absolute phase directory (skips the phase lookup). */ phaseDir?: string }
  | { kind: 'plan'; planId: string }
  | { kind: 'quick'; id: string };

export interface ScopeOptions {
  /** The check-in name the scope is evaluated on (branch, tag, hash prefix). Default `current`. */
  ref?: string;
  /** Commits that are ancestors of (or equal to) this commit are excluded — wave scoping (#3661). */
  since?: string;
  /** Project-relative path filters in git pathspec spelling (see pathspecMatcher): only check-ins touching one count (plan/quick units). */
  pathspecs?: readonly string[];
  /** Bound a plan/quick lookup at the latest reachable tag (`<tag>..<ref>`). Default false. */
  milestoneBound?: boolean;
  /** Carry each commit's body in `commits[].body`. Default false. */
  includeBody?: boolean;
  /** Carry each commit's own file list in `commits[].files`. Default true for phase, false otherwise. */
  includeFiles?: boolean;
  /** Maximum commits a subject lookup returns. Default 200. */
  maxCommits?: number;
  /** Plan/quick units only: answer "which commits" and skip the per-commit file lookups. */
  commitsOnly?: boolean;
  /** Plan/quick units only: only commits made since this date ("1 hour ago", "2026-10-01"; see parseCommittedSince). */
  committedSince?: string;
  /**
   * Plan/quick units only: look the commits up across every local branch instead of the ones reachable from `ref`,
   * and report the newest commit's time as `latestCommitTime` (#6117). For a progress probe: an executor checkout's
   * commits sit on its own unmerged agent branch until the wave merges. The gates keep the reachable-from-ref
   * contract (#5164); only this explicit opt-in widens the lookup.
   */
  allBranches?: boolean;
  /** Fossil runner passed to src/vcs.cts. Default: `execFossil` from shell-command-projection. */
  execFossil?: vcs.ExecFossilFn;
  /** Ids per fossil argv chunk (default 200, safely under the Windows 32,767-char limit). A test seam. */
  shaChunk?: number;
}

export interface ScopeCommit {
  sha: string;
  subject: string;
  body?: string;
  files?: string[];
}

export type ScopeSource = 'task-commits' | 'plan-subjects' | 'quick-subjects' | 'phase-range' | 'none';

/**
 * `resolved`      the scope is exactly what the unit's own commits touched.
 * `degraded`      the preferred evidence was absent or empty; `files` come from WIDER evidence and
 *                 `reason` says why. A consumer must surface this, never treat it as a clean scope.
 * `unresolvable`  fossil or the phase could not be read; `files` is empty and means "could not look".
 */
export type ScopeStatus = 'resolved' | 'degraded' | 'unresolvable';

export interface EvaluationScope {
  unit: ScopeUnit;
  status: ScopeStatus;
  source: ScopeSource;
  /**
   * Present whenever `status` is not `resolved`, and for a plan/quick unit that matched no commits
   * (`no-matching-commits`: fossil was read and the answer is "none" — not an unread scope).
   */
  reason: string | null;
  commits: ScopeCommit[];
  /** Only with `allBranches`: the committer time (unix seconds) of the newest matching commit, or null when none matched. */
  latestCommitTime?: number | null;
  /** Every path the scope touched, deleted ones included. */
  changedFiles: string[];
  /** `changedFiles` that exist on disk — the reviewable set. */
  files: string[];
  /** `changedFiles` that no longer exist on disk, by name. */
  missingOnDisk: string[];
  /**
   * Range minus union: files changed in the phase window by commits that are not the unit's. What a
   * listed catch-up merge brought in from the base branch is base work, and is not named here.
   */
  outsideUnion: string[];
  /** Listed commit ids not reachable from the ref (other branch, dropped by a rebase), by name. */
  unreachable: string[];
  /**
   * Phase units: the live SUMMARY files that have a `## Task Commits` section from which no commit id could be read, by
   * name. Their work is not in the scope, so a reviewer must be told rather than left to assume the scope is complete (#6215).
   */
  unparsedSummaries: string[];
  /** The phase-start anchor (parent of the commit that first added the phase dir); null if none. */
  rangeBase: string | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Paths that are never part of a code-review or UI scope (planning artifacts, lockfiles), as fossil
 * globs matched against the project-relative path (`*` crosses `/`, case-sensitive).
 */
export const SCOPE_EXCLUSION_GLOBS: readonly string[] = Object.freeze([
  '.planning/*', 'ROADMAP.md', 'STATE.md',
  '*-SUMMARY.md', '*-VERIFICATION.md', '*-PLAN.md',
  'package-lock.json', 'yarn.lock', 'Gemfile.lock', 'poetry.lock',
]);

/** Up to 75 chars per id in a SQL VALUES list; 200 of them stay well under the Windows argv limit. */
const SHA_CHUNK = 200;
const DEFAULT_MAX_COMMITS = 200;
const MAX_PATHSPECS = 20;
const MAX_SUB_REPOS = 64;
const MAX_ID_LOOKUPS = 1024;

// ─── SUMMARY `## Task Commits` extraction (port of the #4127 model) ───────────

const TASK_COMMITS_HEADING = /^## Task Commits[ \t\r]*$/;
const NEXT_HEADING = /^## /;
// `**Task N:` with an optional qualifier between the number and the colon (`**Task 1 (tracer):**`, `**Task 1 RED:**`, #6215).
const TASK_ROW_PREFIX = /^[ \t]*(?:(?:[0-9]+\.|[-*])[ \t]*)?\*\*Task[ \t]+[0-9]+(?:[^0-9:*\r\n][^:*\r\n]*)?:/;
// A task row the strict label does not recognise (`**Task 1 - tracer**`, `**Task 1 (x)**:`): counted as an unread row.
const TASK_ROW_LOOSE = /^[ \t]*(?:(?:[0-9]+\.|[-*])[ \t]*)?\*\*Task[ \t]+[0-9]+/;
// A list item nested under a task row (`  - RED \`<sha>\``): the TDD commits gsd-executor writes under the task (#6215).
const SUB_BULLET = /^([ \t]+)(?:[-*+]|[0-9]+\.)[ \t]/;
const PLAN_METADATA_LINE = /\*\*Plan metadata:?\*\*/;
const HEX_TOKEN = /`[0-9a-f]{7,64}`/g;

/** Indentation width in columns, a tab advancing to the next multiple of 4. */
function indentWidth(line: string): number {
  let width = 0;
  for (const ch of /^[ \t]*/.exec(line)?.[0] ?? '') width = ch === '\t' ? width + 4 - (width % 4) : width + 1;
  return width;
}

/**
 * The commit ids a SUMMARY names, in document order, duplicates included. Section-scoped (every
 * `## Task Commits` section), row-scoped (an optional list marker, the `**Task N:` label closed by
 * its FIRST `**`) and backtick-anchored: only backticked lowercase hex AFTER that closing bold
 * counts, so a sha quoted in prose or on the `**Plan metadata:**` line is not a task commit.
 */
export function extractTaskCommitRefs(text: string): string[] {
  return scanTaskCommits(text).refs;
}

/**
 * `extractTaskCommitRefs` plus whether the text has a `## Task Commits` section and how many task rows yielded no id.
 * A task row may carry a qualifier before its colon, and the backticked ids on the first list level nested under a task
 * row (deeper than the row; wrapped continuation lines allowed, a blank line or an unindented line ends the row) belong
 * to that row, so a TDD task's RED and GREEN sub-bullets are read (#6215).
 */
function scanTaskCommits(text: string): { refs: string[]; sectionFound: boolean; unreadRows: number } {
  const refs: string[] = [];
  let inside = false;
  let sectionFound = false;
  let unreadRows = 0;
  let rowIndent = -1; // column of the task row whose sub-bullets are being read; -1 when none
  let rowIds = 0;
  let subIndent = -1; // column of the first nested list level under that row
  const tokens = (from: string): void => {
    const found = from.match(HEX_TOKEN) ?? [];
    for (const token of found) refs.push(token.slice(1, -1));
    rowIds += found.length;
  };
  const endRow = (): void => {
    if (rowIndent !== -1 && rowIds === 0) unreadRows += 1;
    rowIndent = -1; rowIds = 0; subIndent = -1;
  };
  for (const line of text.split('\n')) {
    if (TASK_COMMITS_HEADING.test(line)) { endRow(); inside = true; sectionFound = true; continue; }
    if (NEXT_HEADING.test(line)) { endRow(); inside = false; continue; }
    if (!inside) continue;
    const row = TASK_ROW_PREFIX.exec(line);
    if (row) {
      endRow();
      rowIndent = indentWidth(line);
      const rest = line.slice(row[0].length);
      const close = rest.indexOf('**');
      if (close !== -1) tokens(rest.slice(close + 2));
      continue;
    }
    if (TASK_ROW_LOOSE.test(line)) { endRow(); unreadRows += 1; continue; }
    if (rowIndent === -1) continue;
    if (line.trim() === '' || indentWidth(line) <= rowIndent) { endRow(); continue; }
    const nested = SUB_BULLET.exec(line);
    if (!nested) continue; // a wrapped continuation of the row's description
    const width = indentWidth(line);
    if (subIndent === -1 || width < subIndent) subIndent = width;
    if (width === subIndent && !PLAN_METADATA_LINE.test(line)) tokens(line);
  }
  endRow();
  return { refs, sectionFound, unreadRows };
}

// ─── Plan-id → anchored subject pattern ───────────────────────────────────────

/**
 * Tolerate zero padding in the leading integer of a phase or plan segment (#4003, #4619, #4748);
 * everything after the integer (`A`, `.1.2`) is matched literally.
 */
function paddedPattern(value: string): string {
  const m = /^(\d+)(.*)$/.exec(value);
  if (!m) return escapeEre(value);
  const intPart = (m[1] ?? '').replace(/^0+(?=\d)/, '');
  return `0*${escapeEre(intPart)}${escapeEre(m[2] ?? '')}`;
}

/**
 * The `<phase>-<plan>` fragment of a plan subject pattern, or null when `id` is not that shape.
 *
 * Zero-padding tolerant in both halves: `03-01` yields `0*3-0*1`, so `feat(03-01):`, `test(3-1):`
 * and `fix(03-01)!:` match while `feat(03-010):` does not (#4003, #4619, #4748).
 */
function phasePlanPattern(id: string): string | null {
  const dash = id.indexOf('-');
  const phasePart = dash > 0 ? id.slice(0, dash) : '';
  const planPart = dash > 0 ? id.slice(dash + 1) : '';
  if (/^[0-9A-Za-z.]+$/.test(phasePart) && /^[0-9A-Za-z.]+$/.test(planPart)) {
    return `${paddedPattern(phasePart)}-${paddedPattern(planPart)}`;
  }
  return null;
}

/**
 * The anchored subject pattern for a `<phase>-<plan>` ERE fragment, optionally behind one scope
 * qualifier as the group `(<qualifier>-)?`.
 *
 * Every spelling of a plan id goes through this one builder: the bare id, the id carrying the
 * configured project code (#5271), and the workstream-qualified id `<ws>-<phase>-<plan>` that #5177
 * proposes. The qualifier is ERE-escaped, so a workstream name (a path segment, not a project-code
 * token) is matched literally. The group is a real capture group, never `(?:…)`: the pattern stays
 * valid POSIX ERE, which has no non-capturing group, for the workflows that grep with it.
 */
export function qualifiedPlanSubjectPattern(fragment: string, qualifier: string | null = null): string {
  const group = qualifier === null ? '' : `(${escapeEre(qualifier)}-)?`;
  return `^[a-z]+\\(${group}${fragment}\\)!?:`;
}

/**
 * The `<CODE>-` prefix of `planId` when it is EXACTLY the project's configured `project_code`
 * followed by a dash — the separator included — else null.
 *
 * The match is CASE-SENSITIVE and anchored to the configured value. The phase-id module's
 * `stripProjectCodePrefix` grammar (case-insensitive, any code before a digit) recognises ANY
 * letter prefix, which is deliberately wider than the project: `AUTH-01-02` and `setup-1-2` are
 * ids this project never assigned a code to, and stripping their prefixes made them resolve
 * another plan's commits (#5271). Only the code the project actually configures may be
 * stripped, so an id that merely LOOKS coded keeps its literal-match guarantee.
 */
function configuredCodePrefix(planId: string, projectCode: string | null): string | null {
  if (projectCode === null || !isUsableProjectCode(projectCode)) return null;
  const prefix = `${projectCode}-`;
  return planId.startsWith(prefix) ? prefix : null;
}

/**
 * The anchored subject pattern for a plan id, or null when `planId` is empty, over-long or carries a
 * control / whitespace character.
 *
 * A `<phase>-<plan>` id (`03-01`) is zero-padding tolerant: `feat(03-01):`, `test(3-1):` and
 * `fix(03-01)!:` match, `feat(03-010):` does not. An id carrying the CONFIGURED project code
 * (`PRJ-01-01` with `project_code: "PRJ"`, #5271) matches either spelling of the SAME plan —
 * `feat(PRJ-01-01):` and `feat(01-01):` — because the two init verbs hand out different phase
 * tokens for one plan. The code is stripped ONLY when it is the configured one: an id like
 * `AUTH-01-02` or `setup-1-2`, which merely looks coded, is matched LITERALLY — every ERE
 * metacharacter escaped — so it can only match a commit naming that exact id and never widens the
 * pattern to another plan's commits. Any other id (a plan FILE NAME that does not follow the
 * numbering) is matched literally for the same reason.
 *
 * `projectCode` is the project's configured `project_code`; with none (no config, no `planningDir`),
 * every id is matched literally, which is the pre-#5271 behaviour.
 */
export function planSubjectPattern(planId: string, projectCode: string | null = null): string | null {
  if (planId.length === 0 || planId.length > 200 || /[\s\x00-\x1f\x7f]/.test(planId)) return null;
  const direct = phasePlanPattern(planId);
  if (direct) return qualifiedPlanSubjectPattern(direct);
  // #5271: `init.execute-phase` returns `phase_number: "PRJ-01"` where `init.plan-phase` returns
  // `padded_phase: "01"`, and every gate builds its `--plan` from the former. Splitting `PRJ-01-01`
  // at its FIRST dash leaves `01-01` as the plan half, which is not a plan number, so the id fell
  // through to the literal pattern that no executor commit can ever carry — an empty scope at exit
  // 0, which is the correct answer for a plan that has NOT started and the wrong one for one that
  // has. Retry on the CONFIGURED project-code-stripped id, with the code OPTIONAL so the commit the
  // executor actually wrote still matches.
  //
  // The `(PRJ-)?` group comes from `qualifiedPlanSubjectPattern`, and it rides ONLY on a remainder
  // that could be a plan number, so an empty or non-numeric remainder keeps the whole id literal —
  // never WIDER than the pre-#5271 pattern.
  const prefix = configuredCodePrefix(planId, projectCode);
  if (prefix !== null) {
    const stripped = planId.slice(prefix.length);
    const coded = phasePlanPattern(stripped);
    // The only remainder `phasePlanPattern` cannot split is the N-segment milestone shape
    // (`01-02-03`), so require that whole shape: a bare `1`, `01-` or a trailing dash would
    // otherwise widen the optional group onto `feat(1):`.
    const planShaped = coded !== null || /^\d[0-9A-Za-z.]*(-[0-9A-Za-z.]+){2,}$/.test(stripped);
    if (!planShaped) return qualifiedPlanSubjectPattern(escapeEre(planId));
    return qualifiedPlanSubjectPattern(coded ?? escapeEre(stripped), projectCode);
  }
  return qualifiedPlanSubjectPattern(escapeEre(planId));
}

/**
 * Whether a configured `project_code` can safely be stripped from a plan id and put in a pattern.
 *
 * `config-set` stores `project_code` unvalidated and docs/CONFIGURATION.md calls it "any short
 * string", so this is a SAFETY check, not the phase-id module's uppercase grammar: a letter first,
 * then letters, digits, `_`, `.` or `-`, at most 32 characters. That admits `gsd` and `AUTH-X`
 * (which the uppercase grammar left in the #5271 symptom) while excluding whitespace, control
 * characters and anything long enough to be a sentence. The value is ERE-escaped by the pattern
 * builder, so no metacharacter it admits can change the pattern.
 */
function isUsableProjectCode(code: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(code);
}

/**
 * The project's configured `project_code`, or null when it is absent, non-string or unusable
 * (`isUsableProjectCode`). An unusable value reads as ABSENT: the coded id keeps its LITERAL
 * spelling, which is never WIDER than the pre-#5271 pattern, since a literal id can only match a
 * subject naming that exact id.
 */
function configuredProjectCode(ctx: ProjectContext): string | null {
  const { present, value } = readScopedConfigValue(ctx, ['project_code']);
  if (!present || typeof value !== 'string') return null;
  return isUsableProjectCode(value) ? value : null;
}

// ─── Fossil plumbing ──────────────────────────────────────────────────────────

class ScopeUnreadable extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** One Fossil checkout the scope reads: the project's, or one sub-repo of a `planning.sub_repos` workspace. */
interface Repo {
  /** A directory inside the checkout; every fossil call runs here. */
  dir: string;
  deps: VcsDeps;
  /** The project's checkout-relative prefix (forward slashes, trailing `/`, '' at the root): only paths under it count. */
  scopePrefix: string;
  /** Per-resolve cache of the ids reachable from a check-in. */
  reach: Map<string, Set<string>>;
}

/**
 * A vcs answer, or the unreadable reason: a timeout is `fossil-timeout`, a fossil
 * that could not run is `fossil-unavailable`, and a fossil that ran and failed is
 * `fossil-failed:<op>`. Each is "could not look", never an empty scope.
 */
function need<T>(result: VcsResult<T>, op: string): T {
  if (result.ok) return result.value;
  if (result.indeterminate) throw new ScopeUnreadable(/timed out/i.test(result.reason) ? 'fossil-timeout' : 'fossil-unavailable');
  throw new ScopeUnreadable(`fossil-failed:${op}`);
}

/** The full hash `name` resolves to in `repo`, or null when the repository has no such check-in. A hung fossil still throws. */
function resolveName(repo: Repo, name: string): string | null {
  const r = vcs.resolveCheckin(repo.dir, name, repo.deps);
  if (r.ok) return r.value;
  if (r.indeterminate) need(r, 'whatis');
  return null;
}

function openRepo(dir: string, deps: VcsDeps, scopePrefix: string): Repo {
  return { dir, deps, scopePrefix, reach: new Map() };
}

/** Every check-in reachable from `id` (inclusive), cached for the resolve: one walk answers every ancestry question. */
function reachableFrom(repo: Repo, id: string): Set<string> {
  const cached = repo.reach.get(id);
  if (cached) return cached;
  const set = new Set(need(vcs.reachableCheckins(repo.dir, { from: [id] }, repo.deps), 'walk').map((m) => m.id));
  repo.reach.set(id, set);
  return set;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

/** True when `candidate` cannot be read as a fossil option and carries no whitespace or control byte. */
export function isSafeRefArgument(candidate: string): boolean {
  return candidate.length > 0 && candidate.length <= 256 && !candidate.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(candidate);
}

/** A `--committed-since` date: words, digits and `- : . ,` only, so it can never read as an option. */
export function isSafeDateArgument(candidate: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 .,:+-]{0,63}$/.test(candidate);
}

const DATE_UNIT_SECONDS: Record<string, number> = {
  second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2629746, year: 31556952,
};

/**
 * A `--committed-since` value as unix seconds: `N <unit>[s] ago` or an ISO date
 * (`2026-10-01`, `2026-10-01T12:00:00Z`). The subset of git's approxidate GSD's
 * workflows use; anything else is null.
 */
export function parseCommittedSince(value: string, now: number = Date.now()): number | null {
  const relative = /^(\d{1,9})\s+(second|minute|hour|day|week|month|year)s?\s+ago$/i.exec(value.trim());
  if (relative) return Math.floor(now / 1000) - Number(relative[1]) * (DATE_UNIT_SECONDS[(relative[2] ?? '').toLowerCase()] ?? 0);
  if (!/^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

const exclusionRes = SCOPE_EXCLUSION_GLOBS.map((glob) => vcs.fossilGlobToRegExp(glob, false));

/** Checkout-relative paths under the project prefix whose project-relative form no exclusion glob matches. */
function scoped(repo: Repo, files: readonly string[]): string[] {
  return files.filter((file) => {
    if (!file.startsWith(repo.scopePrefix)) return false;
    const rel = file.slice(repo.scopePrefix.length);
    return !exclusionRes.some((re) => re.test(rel));
  });
}

function changedBetween(repo: Repo, from: string, to: string): string[] {
  return need(vcs.diffRange(repo.dir, from, to, repo.deps), 'diff').map((f) => f.path);
}

/**
 * A check-in's own file set. A non-merge contributes what it changed against its
 * parent. A two-parent merge contributes only the files whose merged content
 * differs from BOTH parents (resolutions and edits): a clean merge contributes
 * nothing and a catch-up merge never reports the base branch's work (#5751; git
 * used `--remerge-diff`). An octopus merge contributes nothing. Exclusions apply.
 */
function commitFiles(repo: Repo, meta: vcs.CheckinMeta): string[] {
  const [p1, p2] = meta.parents;
  if (p1 === undefined || meta.parents.length > 2) return [];
  const first = changedBetween(repo, p1, meta.id);
  if (p2 === undefined) return scoped(repo, first);
  const second = new Set(changedBetween(repo, p2, meta.id));
  return scoped(repo, first.filter((file) => second.has(file)));
}

function rangeFiles(repo: Repo, base: string, tip: string): string[] {
  return scoped(repo, changedBetween(repo, base, tip));
}

function finalizeFiles(scope: EvaluationScope, repoRoot: string, changed: Iterable<string>): void {
  scope.changedFiles = uniqueSorted(changed);
  const existing: string[] = [];
  const missing: string[] = [];
  for (const file of scope.changedFiles) {
    (fs.existsSync(path.join(repoRoot, file)) ? existing : missing).push(file);
  }
  scope.files = existing;
  scope.missingOnDisk = missing;
}

/** Parent ids by check-in id, as read with the check-ins themselves. */
type ParentMap = Map<string, string[]>;

function toCommit(meta: vcs.CheckinMeta, withBody: boolean, parentsOut?: ParentMap): ScopeCommit {
  const comment = meta.comment.replace(/\r\n/g, '\n');
  const newline = comment.indexOf('\n');
  const commit: ScopeCommit = { sha: meta.id, subject: newline === -1 ? comment : comment.slice(0, newline) };
  if (withBody) commit.body = newline === -1 ? '' : comment.slice(newline + 1).trim();
  parentsOut?.set(meta.id, meta.parents);
  return commit;
}

function metasFor(repo: Repo, ids: readonly string[], chunkSize: number): vcs.CheckinMeta[] {
  return chunk(ids, chunkSize).flatMap((group) => need(vcs.checkinMeta(repo.dir, group, repo.deps), 'read-checkins'));
}

/** Check-in time (unix seconds) per id, for ordering commits that come from different repos. */
function commitTimes(repo: Repo, ids: readonly string[]): Map<string, number> {
  return new Map(metasFor(repo, ids, SHA_CHUNK).map((m) => [m.id, m.time]));
}

function isAncestorIn(repo: Repo, id: string, of: string): boolean {
  return reachableFrom(repo, of).has(id);
}

/**
 * Whether commit `sha` is an ancestor of commit `of` (#5275): ancestry, never log position or commit
 * date, so a history merged from executor branches is judged by what it descends from. `null` means
 * fossil could not answer (missing, hung, an unknown check-in): the caller must not read that as "no".
 */
export function commitIsAncestor(ctx: ProjectContext, sha: string, of: string, execFossil?: vcs.ExecFossilFn): boolean | null {
  requireProjectContext(ctx, 'commitIsAncestor');
  if (!isSafeRefArgument(sha) || !isSafeRefArgument(of)) return null;
  const deps: VcsDeps = execFossil ? { exec: execFossil } : {};
  try {
    const names = readSubRepoNames(ctx);
    const dirs: string[] = [];
    if (names.length === 0) dirs.push(ctx.projectRoot);
    else {
      // #5867: a sub_repos workspace's commits live in the sub-repos (and the workspace root, when
      // it is its own checkout). The first checkout that holds both check-ins answers.
      const top = vcs.repoRoot(ctx.projectRoot, deps);
      if (top.ok && realDir(top.value) === realDir(ctx.projectRoot)) dirs.push(ctx.projectRoot);
      else if (!top.ok && top.indeterminate) return null;
      dirs.push(...names.map((name) => containedSubRepoDir(ctx, name)));
    }
    for (const dir of dirs) {
      const r = vcs.isAncestor(dir, sha, of, deps);
      if (r.ok) return r.value;
      // Only "this checkout does not hold the check-in" moves on; a hung fossil is not an answer.
      if (r.indeterminate) return null;
    }
    return null;
  } catch (error) {
    if (error instanceof ScopeUnreadable) return null;
    throw error;
  }
}

// ─── The resolver ─────────────────────────────────────────────────────────────

function emptyScope(unit: ScopeUnit): EvaluationScope {
  return {
    unit, status: 'resolved', source: 'none', reason: null, commits: [],
    changedFiles: [], files: [], missingOnDisk: [], outsideUnion: [], unreachable: [], unparsedSummaries: [], rangeBase: null,
  };
}

// ─── planning.sub_repos (#5867) ───────────────────────────────────────────────

/**
 * The configured `planning.sub_repos` names (a legacy top-level `sub_repos` is honored when the
 * nested key is absent, the order `detectSubRepos` and `loadConfig` apply). Empty when none are
 * configured. Read with the scope-aware config reader (no `loadConfig`: it rewrites config.json).
 * A blank string is dropped like `detectSubRepos` drops it; any other non-string is
 * `unresolvable`, never silently skipped, because a skipped repo narrows the scope.
 */
function readSubRepoNames(ctx: ProjectContext): string[] {
  const nested = readScopedConfigValue(ctx, ['planning', 'sub_repos']);
  const raw = nested.present ? nested.value : readScopedConfigValue(ctx, ['sub_repos']).value;
  if (!Array.isArray(raw)) return [];
  // Each repo costs several bounded fossil spawns; refuse rather than amplify.
  if (raw.length > MAX_SUB_REPOS) throw new ScopeUnreadable('sub-repo-too-many');
  const names: string[] = [];
  raw.forEach((entry: unknown, index: number) => {
    if (typeof entry !== 'string') throw new ScopeUnreadable(`sub-repo-invalid:${index}`);
    const trimmed = entry.trim().replace(/\\/g, '/');
    if (trimmed === '') return;
    // Canonical spelling (`./x`, `a/../b`, `x/`): it prefixes the paths the scope reports.
    const name = path.posix.normalize(trimmed).replace(/\/+$/, '');
    if (name !== '.' && !names.includes(name)) names.push(name);
  });
  return names;
}

/** A sub-repo's directory, which must stay inside the project (realpath containment, symlinks included). */
function containedSubRepoDir(ctx: ProjectContext, name: string): string {
  const projectDir = ctx.projectRoot;
  const contained = tryWithinRoot(name, projectDir, PathAcceptance.RelativeOnly);
  if (contained === null) throw new ScopeUnreadable(`sub-repo-escapes-root:${name}`);
  return contained;
}

interface RepoSource {
  /** '' for the workspace root; otherwise the sub-repo name, which prefixes its paths. */
  prefix: string;
  repo: Repo;
  repoRoot: string;
  /** The evaluated ref, resolved in this checkout. */
  refId: string;
}

/** The real path of a directory fossil or the config named; one that cannot be resolved is unreadable. */
function realDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    throw new ScopeUnreadable('sub-repo-realpath-failed');
  }
}

/**
 * Every checkout a `planning.sub_repos` workspace's history lives in: the workspace root when it is
 * itself a checkout root, then each configured sub-repo. A configured sub-repo that cannot be read,
 * or is not the root of its own checkout (fossil would otherwise answer from an enclosing one),
 * makes the whole scope `unresolvable` and names the repo.
 */
function openSources(ctx: ProjectContext, names: readonly string[], deps: VcsDeps, ref: string): RepoSource[] {
  const projectDir = ctx.projectRoot;
  const sources: RepoSource[] = [];
  const seen = new Set<string>();
  const rootTop = vcs.repoRoot(projectDir, deps);
  if (!rootTop.ok && rootTop.indeterminate) need(rootTop, 'info');
  if (rootTop.ok && realDir(rootTop.value) === realDir(projectDir)) {
    seen.add(realDir(projectDir));
    const repo = openRepo(projectDir, deps, '');
    // No such check-in in the workspace root: it contributes nothing.
    const refId = resolveName(repo, ref);
    if (refId !== null) sources.push({ prefix: '', repo, repoRoot: rootTop.value, refId });
  }
  const rootCovers = seen.has(realDir(projectDir));
  for (const name of names) {
    const dir = containedSubRepoDir(ctx, name);
    const stat = statEvidence(dir);
    if (stat.kind === 'unreadable') throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${stat.reason}`);
    if (stat.kind === 'none' || !stat.value.isDirectory()) throw new ScopeUnreadable(`sub-repo-unreadable:${name}:not-a-directory`);
    const top = vcs.repoRoot(dir, deps);
    if (!top.ok) {
      const why = top.indeterminate ? (/timed out/i.test(top.reason) ? 'fossil-timeout' : 'fossil-unavailable') : 'not-a-checkout';
      throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${why}`);
    }
    if (realDir(top.value) !== realDir(dir)) {
      // A plain folder of the workspace root's own checkout is already covered by the root source;
      // any other directory would make fossil answer from a checkout it does not own.
      if (rootCovers && realDir(top.value) === realDir(projectDir)) continue;
      throw new ScopeUnreadable(`sub-repo-unreadable:${name}:not-a-checkout-root`);
    }
    if (seen.has(realDir(dir))) continue;
    seen.add(realDir(dir));
    const repo = openRepo(dir, deps, '');
    let refId: string | null;
    try {
      refId = resolveName(repo, ref);
    } catch (error) {
      if (error instanceof ScopeUnreadable) throw new ScopeUnreadable(`sub-repo-unreadable:${name}:${error.reason}`);
      throw error;
    }
    // No such check-in in this checkout (a ref only another repo has): it holds nothing to scope.
    if (refId === null) continue;
    sources.push({ prefix: name, repo, repoRoot: top.value, refId });
  }
  // No checkout could answer for the ref: the same "could not look" the single-repo path gives.
  if (sources.length === 0) throw new ScopeUnreadable('ref-not-found');
  return sources;
}

const withPrefix = (prefix: string, file: string): string => (prefix === '' ? file : `${prefix}/${file}`);

interface SinceSplit {
  /** The repos that hold the `since` check-in (its id per repo); it filters those by ancestry. */
  holders: Map<RepoSource, string>;
  /** The `since` check-in's time: every OTHER repo drops commits made at or before it. */
  time: number | null;
}

function splitSince(options: ScopeOptions, sources: readonly RepoSource[]): SinceSplit {
  const split: SinceSplit = { holders: new Map(), time: null };
  const since = options.since;
  if (since === undefined) return split;
  for (const source of sources) {
    const id = resolveName(source.repo, since);
    if (id === null) continue;
    split.holders.set(source, id);
    split.time ??= commitTimes(source.repo, [id]).get(id) ?? null;
  }
  if (split.holders.size === 0) throw new ScopeUnreadable('since-not-found');
  if (split.time === null) throw new ScopeUnreadable('since-time-unreadable');
  return split;
}

/** `options` for one source: `since` resolved to that repo's id; a repo that does not hold it is filtered by time instead. */
function optionsForSource(options: ScopeOptions, source: RepoSource, split: SinceSplit): ScopeOptions {
  if (options.since === undefined) return options;
  const id = split.holders.get(source);
  if (id !== undefined) return { ...options, since: id };
  const { since: _since, ...rest } = options;
  void _since;
  return rest;
}

function withSourcePrefix(commit: ScopeCommit, prefix: string): ScopeCommit {
  return commit.files === undefined ? commit : { ...commit, files: commit.files.map((f) => withPrefix(prefix, f)) };
}

function resolveAcrossSources(ctx: ProjectContext, unit: ScopeUnit, options: ScopeOptions, sources: readonly RepoSource[]): EvaluationScope {
  if (unit.kind === 'phase') return resolvePhaseAcrossSources(ctx, unit, options, sources);
  const scope = emptyScope(unit);
  const max = clampMaxCommits(options.maxCommits);
  type Found = { source: RepoSource; opts: ScopeOptions; lookup: SubjectLookup; times: Map<string, number> };
  const split = splitSince(options, sources);
  const found: Found[] = sources.map((source) => {
    const opts = optionsForSource(options, source, split);
    const lookup = lookupSubjectCommits(ctx, unit, emptyScope(unit), source.repo, source.refId, opts);
    const times = lookup.times;
    if (split.time !== null && !split.holders.has(source)) {
      const boundary = split.time;
      lookup.commits = lookup.commits.filter((c) => (times.get(c.sha) ?? 0) > boundary);
    }
    return { source, opts, lookup, times };
  });
  scope.source = unit.kind === 'plan' ? 'plan-subjects' : 'quick-subjects';
  // Newest first across repos: a k-way merge that keeps each repo's own order (a stable pick: ties
  // go to the earlier source); one entry per id.
  const seenShas = new Set<string>();
  const queues = found.map((entry) => entry.lookup.commits.filter((commit) => {
    if (seenShas.has(commit.sha)) return false;
    seenShas.add(commit.sha);
    return true;
  }));
  const kept: Array<{ index: number; commit: ScopeCommit }> = [];
  const heads = queues.map(() => 0);
  while (kept.length < max) {
    let best = -1;
    let bestTime = -1;
    queues.forEach((queue, index) => {
      const head = queue[heads[index] ?? 0];
      if (head === undefined) return;
      const time = found[index]?.times.get(head.sha) ?? 0;
      if (best === -1 || time > bestTime) { best = index; bestTime = time; }
    });
    if (best === -1) break;
    const commit = queues[best]?.[heads[best] ?? 0];
    if (commit === undefined) break;
    kept.push({ index: best, commit });
    heads[best] = (heads[best] ?? 0) + 1;
  }

  const finished = found.map((entry, index) => {
    const part = emptyScope(unit);
    // The newest time is taken across the repos below; the per-repo part must not compute it again.
    const partOptions = entry.opts.allBranches === true ? { ...entry.opts, allBranches: false } : entry.opts;
    finishSubjectScope(part, entry.source.repo, kept.filter((k) => k.index === index).map((k) => k.commit), entry.lookup, partOptions, entry.source.repoRoot);
    return part;
  });
  const byRepo = new Map<string, ScopeCommit>();
  finished.forEach((part, index) => {
    const prefix = found[index]?.source.prefix ?? '';
    for (const commit of part.commits) byRepo.set(commit.sha, withSourcePrefix(commit, prefix));
  });
  scope.commits = kept.map((k) => byRepo.get(k.commit.sha) ?? k.commit);
  if (options.allBranches === true) {
    const keptTimes = kept.flatMap((k) => {
      const time = found[k.index]?.times.get(k.commit.sha);
      return time === undefined ? [] : [time];
    });
    if (kept.length > 0 && keptTimes.length === 0) throw new ScopeUnreadable('commit-time-unreadable');
    scope.latestCommitTime = kept.length === 0 ? null : Math.max(...keptTimes);
  }
  const gather = (pick: (part: EvaluationScope) => string[]): string[] =>
    uniqueSorted(finished.flatMap((part, index) => pick(part).map((f) => withPrefix(found[index]?.source.prefix ?? '', f))));
  scope.changedFiles = gather((part) => part.changedFiles);
  scope.files = gather((part) => part.files);
  scope.missingOnDisk = gather((part) => part.missingOnDisk);
  if (scope.commits.length === 0) scope.reason = 'no-matching-commits';
  else if (options.commitsOnly !== true && scope.changedFiles.length === 0) {
    scope.reason = finished.every((part) => part.commits.length === 0 || part.reason === 'merge-only') ? 'merge-only' : 'empty-after-exclusions';
  }
  return scope;
}

function resolvePhaseAcrossSources(
  ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }, options: ScopeOptions,
  sources: readonly RepoSource[],
): EvaluationScope {
  const gathered = gatherPhase(ctx, unit);
  const primary = sources[0];
  if (primary === undefined) throw new ScopeUnreadable('no-sources');
  // A task commit id belongs to the repo that holds it: an id only another repo has is not
  // "unreachable" here. An id no repo holds goes to the primary source, which names it unreachable.
  const ids = [...new Set(gathered.refs)];
  if (ids.length * sources.length > MAX_ID_LOOKUPS) throw new ScopeUnreadable('sub-repo-too-many-lookups');
  // One prefix query per repo; an ambiguous prefix is still "held" (that repo names it unreachable).
  const matches = sources.map((source) => new Map(chunk(ids, SHA_CHUNK).flatMap((group) =>
    [...need(vcs.matchCheckinPrefixes(source.repo.dir, group, source.repo.deps), 'match-prefixes')])));
  const assigned = new Map<RepoSource, string[]>();
  ids.forEach((id) => {
    const owners = sources.filter((_source, s) => (matches[s]?.get(id)?.length ?? 0) > 0);
    for (const owner of owners.length > 0 ? owners : [primary]) assigned.set(owner, [...(assigned.get(owner) ?? []), id]);
  });
  const active = sources.filter((source) => assigned.has(source));
  // The workspace root (when it is a checkout) always takes part: it may hold the phase-start anchor
  // a sub-repo cannot, so a phase whose task commits add nothing still degrades to its range.
  const run = sources.filter((source) => assigned.has(source) || source.prefix === '');
  if (run.length === 0) run.push(primary);
  const split = splitSince(options, sources);

  const parts = run.map((source) => {
    const part = emptyScope(unit);
    const subset = { ...gathered, refs: assigned.get(source) ?? (active.length === 0 ? gathered.refs : []) };
    const notAfter = split.time !== null && !split.holders.has(source) ? split.time : undefined;
    resolvePhase(ctx, unit, part, source.repo, source.refId, optionsForSource(options, source, split), source.repoRoot, subset, source.prefix === '', true, notAfter);
    return { source, part };
  });

  const merged = emptyScope(unit);
  merged.unreachable = uniqueSorted(parts.flatMap(({ part }) => part.unreachable));
  merged.rangeBase = parts.map(({ part }) => part.rangeBase).find((base) => base !== null) ?? null;
  const taken = parts.filter(({ part }) => part.source === 'task-commits');
  const degraded = parts.find(({ part }) => part.status === 'degraded');
  const pick = taken.length > 0 ? taken : degraded ? [degraded] : [];
  if (pick.length === 0) {
    // Every repo was read and none has task commits for the phase, and a sub-repo has no phase-start
    // anchor to widen to: a loud, empty `degraded` scope, never a pass-shaped empty one and never
    // `unresolvable` (nothing was unreadable).
    merged.status = 'degraded';
    merged.source = 'phase-range';
    merged.reason = `${parts[0]?.part.reason ?? 'no-task-commits'}:no-phase-start-anchor`;
    merged.unparsedSummaries = [...gathered.unparsed].sort();
    return merged;
  }
  merged.status = taken.length > 0 ? 'resolved' : 'degraded';
  merged.source = taken.length > 0 ? 'task-commits' : 'phase-range';
  merged.reason = taken.length > 0 ? null : (parts.find(({ source, part }) => source.prefix !== '' && part.reason !== null)?.part.reason ?? degraded?.part.reason ?? null);
  const seenShas = new Set<string>();
  for (const { source, part } of pick) {
    for (const commit of part.commits) {
      if (seenShas.has(commit.sha)) continue;
      seenShas.add(commit.sha);
      merged.commits.push(withSourcePrefix(commit, source.prefix));
    }
  }
  const gather = (pickFiles: (part: EvaluationScope) => string[]): string[] =>
    uniqueSorted(pick.flatMap(({ source, part }) => pickFiles(part).map((f) => withPrefix(source.prefix, f))));
  merged.changedFiles = gather((part) => part.changedFiles);
  merged.files = gather((part) => part.files);
  merged.missingOnDisk = gather((part) => part.missingOnDisk);
  merged.outsideUnion = gather((part) => part.outsideUnion);
  // The unparsed SUMMARYs belong to the workspace's phase directory, not to a repo: no prefix.
  merged.unparsedSummaries = uniqueSorted(pick.flatMap(({ part }) => part.unparsedSummaries));
  return merged;
}

export function resolveEvaluationScope(ctx: ProjectContext, unit: ScopeUnit, options: ScopeOptions = {}): EvaluationScope {
  requireProjectContext(ctx, 'resolveEvaluationScope');
  const scope = emptyScope(unit);
  const deps: VcsDeps = options.execFossil ? { exec: options.execFossil } : {};
  const ref = options.ref ?? 'current';
  try {
    if (!isSafeRefArgument(ref)) throw new ScopeUnreadable('unsafe-ref');
    if (options.since !== undefined && !isSafeRefArgument(options.since)) throw new ScopeUnreadable('unsafe-since');
    // #6117: the all-branches lookup is a plan/quick progress probe; a phase window is a range of one ref.
    if (options.allBranches === true && unit.kind === 'phase') throw new ScopeUnreadable('all-branches-needs-plan-or-quick');
    // #5867: a `planning.sub_repos` workspace keeps its history in the sub-repos, not at the root.
    const subRepoNames = readSubRepoNames(ctx);
    if (subRepoNames.length > 0) return resolveAcrossSources(ctx, unit, options, openSources(ctx, subRepoNames, deps, ref));
    const root = vcs.repoRoot(ctx.projectRoot, deps);
    if (!root.ok && !root.indeterminate) throw new ScopeUnreadable('not-a-checkout');
    const repoRoot = need(root, 'info');
    const prefix = need(vcs.relativePrefix(ctx.projectRoot, deps), 'info');
    const repo = openRepo(ctx.projectRoot, deps, prefix);
    const refId = resolveName(repo, ref);
    if (refId === null) throw new ScopeUnreadable('ref-not-found');
    let resolved = options;
    if (options.since !== undefined) {
      const sinceId = resolveName(repo, options.since);
      if (sinceId === null) throw new ScopeUnreadable('since-not-found');
      resolved = { ...options, since: sinceId };
    }

    if (unit.kind === 'phase') resolvePhase(ctx, unit, scope, repo, refId, resolved, repoRoot);
    else resolveBySubject(ctx, unit, scope, repo, refId, resolved, repoRoot);
    return scope;
  } catch (error) {
    const reason = error instanceof ScopeUnreadable ? error.reason : 'resolver-error';
    return { ...emptyScope(unit), status: 'unresolvable', reason, unparsedSummaries: scope.unparsedSummaries };
  }
}

/**
 * Whether the merge-base of `p1` and `p2` is `rangeBase` or one of its ancestors: the second side was
 * forked from history that predates the phase, so it is base work. False when there is no merge-base
 * or fossil cannot answer: the caller then subtracts nothing and the files stay in `outsideUnion`.
 */
function forkedAtOrBeforePhaseStart(repo: Repo, p1: string, p2: string, rangeBase: string): boolean {
  const base = vcs.mergeBase(repo.dir, p1, p2, repo.deps);
  if (!base.ok) return false;
  const full = resolveName(repo, base.value);
  return full !== null && isAncestorIn(repo, full, rangeBase);
}

/**
 * The files a listed two-parent merge brought in from its SECOND parent's side: base work, not the
 * unit's. A merge contributes nothing when ANY of these holds, so unlisted phase work is never hidden:
 * a listed commit sits on that side (`<p2> ^<p1>`: a phase branch merged into its base); a listed
 * non-merge commit is an ancestor of `<p2>` after the phase start (a branch forked from the phase);
 * the fork point is not at or before `rangeBase`; any fossil call for this merge fails (this merge
 * subtracts nothing, the others are unaffected); or the file was touched by a check-in of the phase
 * window that `<p2>` does not reach (the merge itself excluded; over-inclusive through `filesTouched`,
 * which only keeps a file in outsideUnion). Only files touched solely by the second side are subtracted.
 */
function baseSideMergeFiles(
  repo: Repo, merges: readonly string[], parentsOf: ParentMap, listed: ReadonlySet<string>,
  listedNonMerge: readonly string[], rangeBase: string, tip: string,
): Set<string> {
  const files = new Set<string>();
  for (const sha of merges) {
    const parents = parentsOf.get(sha) ?? [];
    if (parents.length !== 2) continue;
    const [p1 = '', p2 = ''] = parents;
    try {
      const walk = (from: string[], exclude: string[]): string[] =>
        need(vcs.reachableCheckins(repo.dir, { from, exclude }, repo.deps), 'walk').map((m) => m.id);
      if (walk([p2], [p1]).some((entry) => listed.has(entry))) continue;
      const reachable = new Set(walk([p2], [rangeBase]));
      if (listedNonMerge.some((entry) => reachable.has(entry))) continue;
      if (!forkedAtOrBeforePhaseStart(repo, p1, p2, rangeBase)) continue;
      const window = walk([tip], [p2, rangeBase]).filter((id) => id !== sha);
      const phaseSide = new Set(window.length === 0 ? [] : need(vcs.filesTouched(repo.dir, window, repo.deps), 'files-touched'));
      for (const file of rangeFiles(repo, p1, sha)) if (!phaseSide.has(file)) files.add(file);
    } catch (error) {
      // A merge whose check could not be answered subtracts nothing (its files stay named).
      if (!(error instanceof ScopeUnreadable)) throw error;
    }
  }
  return files;
}

/**
 * The tip of `shas`: the listed check-in no other listed one descends from (ancestry, not dates —
 * check-ins made within one second tie). More than one chunk is reduced chunk by chunk.
 */
function newestOf(repo: Repo, shas: readonly string[], chunkSize: number): string {
  if (shas.length > chunkSize) {
    const tips = chunk(shas, chunkSize).map((group) => newestOf(repo, group, chunkSize));
    return newestOf(repo, tips, chunkSize);
  }
  const tip = need(vcs.tipCheckins(repo.dir, [...shas], repo.deps), 'tips')[0];
  return tip ?? shas[0] ?? '';
}

/** One clamp for every commit cap, so the CLI limit and the resolver's ceiling cannot diverge. */
export const MAX_COMMITS_CEILING = 1000;
function clampMaxCommits(requested: number | undefined): number {
  return Math.max(1, Math.min(requested ?? DEFAULT_MAX_COMMITS, MAX_COMMITS_CEILING));
}

/**
 * The phase-start anchor on `refId`: the primary parent of the oldest check-in that added anything
 * under the phase dir. Every Fossil repository starts with an empty initial check-in, so that parent
 * exists (git needed its empty tree here); a phase dir outside the checkout has no anchor.
 */
function phaseRangeBase(repo: Repo, phaseDir: string, refId: string): string | null {
  const rel = vcs.relativePrefix(phaseDir, repo.deps);
  if (!rel.ok) {
    if (rel.indeterminate) need(rel, 'info');
    return null;
  }
  if (rel.value === '') return null;
  const first = need(vcs.firstCheckinAddingUnder(repo.dir, refId, rel.value, repo.deps), 'first-adding');
  if (first === null) return null;
  return metasFor(repo, [first], SHA_CHUNK)[0]?.parents[0] ?? null;
}

interface PhaseGather {
  phaseDir: string;
  /** Every `## Task Commits` id of the live SUMMARY set, in document order, duplicates included. */
  refs: string[];
  summaryCount: number;
  /** The live SUMMARYs whose `## Task Commits` section yielded no id (#6215). */
  unparsed: string[];
}

function gatherPhase(ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }): PhaseGather {
  let phaseDir = unit.phaseDir ?? '';
  if (unit.phaseDir === undefined) {
    const located = resolvePhaseDir(ctx, unit.phase);
    if (located.kind === 'unreadable') throw new ScopeUnreadable(`phase-dir-lookup-failed:${located.reason}`);
    if (located.kind === 'found') phaseDir = located.value;
  }
  if (!phaseDir) throw new ScopeUnreadable('phase-dir-not-found');

  const refs: string[] = [];
  const unparsed: string[] = [];
  let summaryCount = 0;
  // The canonical LIVE summary set (root + nested, superseded excluded) from its single owner. A scan
  // that did not see every summary (an existing nested plans/ that could not be read) is "could not
  // look": a short summary set would narrow the phase's commits and report success (#5170).
  const planScan = readPlanScanEvidence(phaseDir);
  if (planScan.kind === 'unreadable') throw new ScopeUnreadable('phase-dir-unreadable');
  const entries = [...planScan.value.summaryFiles].sort();
  for (const name of entries) {
    try {
      const scanned = scanTaskCommits(fs.readFileSync(path.join(phaseDir, name), 'utf-8'));
      refs.push(...scanned.refs);
      if (scanned.sectionFound && (scanned.refs.length === 0 || scanned.unreadRows > 0)) unparsed.push(name.replace(/\p{Cc}/gu, '?'));
      summaryCount += 1;
    } catch {
      throw new ScopeUnreadable(`summary-unreadable:${name}`);
    }
  }
  return { phaseDir, refs, summaryCount, unparsed };
}

/**
 * `gathered` / `anchored` / `partial` serve a `planning.sub_repos` workspace (#5867): the ids are
 * read once and each repo resolves only the ids it holds (`gathered`); only the workspace root can
 * hold the phase directory's history, so a sub-repo has no phase-start anchor (`anchored` false); and
 * a repo whose own ids add nothing returns an empty `none` scope instead of degrading (`partial`),
 * because another repo may have the phase's files. `options.since`, when set, is a full id.
 */
function resolvePhase(
  ctx: ProjectContext, unit: { kind: 'phase'; phase: string; phaseDir?: string }, scope: EvaluationScope,
  repo: Repo, refId: string, options: ScopeOptions, repoRoot: string,
  gathered?: PhaseGather, anchored = true, partial = false, notAfter?: number,
): void {
  const { phaseDir, refs, summaryCount, unparsed } = gathered ?? gatherPhase(ctx, unit);
  scope.unparsedSummaries = [...unparsed].sort();
  // At least 2: a chunk of one never shrinks the list `newestOf` reduces.
  const chunkSize = Math.max(2, options.shaChunk ?? SHA_CHUNK);

  // Resolve each listed id to a full id reachable from the ref (and, for wave scoping, newer than `since`).
  // No check-in with that prefix (gone, another repository) or an ambiguous prefix: named, per id.
  const ids = [...new Set(refs)];
  const matched = new Map<string, string[]>();
  for (const group of chunk(ids, chunkSize)) {
    for (const [id, found] of need(vcs.matchCheckinPrefixes(repo.dir, group, repo.deps), 'match-prefixes')) matched.set(id, found);
  }
  const shas: string[] = [];
  const unreachable: string[] = [];
  let sinceDropped = 0;
  const times = notAfter === undefined ? null : commitTimes(repo, ids.flatMap((id) => matched.get(id) ?? []));
  for (const id of ids) {
    const found = matched.get(id) ?? [];
    const full = found.length === 1 ? (found[0] ?? '') : '';
    if (!full || !isAncestorIn(repo, full, refId)) { unreachable.push(id); continue; }
    if (options.since !== undefined && isAncestorIn(repo, full, options.since)) { sinceDropped += 1; continue; }
    if (notAfter !== undefined && (times?.get(full) ?? 0) <= notAfter) { sinceDropped += 1; continue; }
    shas.push(full);
  }
  scope.unreachable = unreachable.sort();
  scope.rangeBase = options.since ?? (anchored ? phaseRangeBase(repo, phaseDir, refId) : null);

  const union = new Set<string>();
  const merges: string[] = [];
  const parentsOf: ParentMap = new Map();
  const commits: ScopeCommit[] = [];
  const withFiles = options.includeFiles ?? true;
  for (const meta of metasFor(repo, [...new Set(shas)], chunkSize)) {
    const meta2 = toCommit(meta, options.includeBody === true, parentsOf);
    const files = commitFiles(repo, meta);
    if (meta.parents.length > 1) merges.push(meta.id);
    for (const file of files) union.add(file);
    commits.push(withFiles ? { ...meta2, files: [...files].sort() } : meta2);
  }

  // Every listed commit is a merge: a merge carries only its resolutions, so the union is not the
  // phase's work (a SUMMARY that lists just the phase-into-base merge). A listed task commit that
  // touched only excluded paths is still a task commit, so it keeps the pre-existing reasons.
  const mergeOnly = merges.length > 0 && merges.length === commits.length;
  if (union.size > 0 && !mergeOnly) {
    scope.source = 'task-commits';
    scope.commits = commits;
    finalizeFiles(scope, repoRoot, union);
    if (scope.rangeBase) {
      const listed = new Set(commits.map((c) => c.sha));
      const tip = newestOf(repo, [...listed], chunkSize);
      const window = rangeFiles(repo, scope.rangeBase, tip);
      // The window still holds what a listed catch-up merge brought in from the base; that is base
      // work the union deliberately omits, not phase work another commit did.
      const listedNonMerge = commits.filter((c) => (parentsOf.get(c.sha)?.length ?? 0) <= 1).map((c) => c.sha);
      const baseSide = baseSideMergeFiles(repo, merges, parentsOf, listed, listedNonMerge, scope.rangeBase, tip);
      scope.outsideUnion = uniqueSorted(window.filter((f) => !union.has(f) && !baseSide.has(f)));
    }
    return;
  }

  // Empty union: the planning-only phase, a phase with no SUMMARY, or one whose ids are all gone.
  const reason =
    summaryCount === 0 ? 'no-summary'
      : refs.length === 0 ? 'no-task-commit-rows'
        : shas.length === 0 ? (sinceDropped > 0 ? 'no-task-commits-since' : 'no-reachable-task-commits')
          : mergeOnly ? 'merge-only-task-commits'
            : 'empty-after-exclusions';
  if (!scope.rangeBase) {
    if (partial) { scope.reason = reason; return; }
    throw new ScopeUnreadable(`${reason}:no-phase-start-anchor`);
  }
  scope.status = 'degraded';
  scope.reason = reason;
  scope.source = 'phase-range';
  const max = clampMaxCommits(options.maxCommits);
  scope.commits = need(vcs.reachableCheckins(repo.dir, { from: [refId], exclude: [scope.rangeBase], limit: max }, repo.deps), 'walk')
    .map((meta) => toCommit(meta, options.includeBody === true));
  finalizeFiles(scope, repoRoot, rangeFiles(repo, scope.rangeBase, refId));
}

interface SubjectLookup {
  commits: ScopeCommit[];
  parentsOf: ParentMap;
  /** Check-in time per id, read with the listing. */
  times: Map<string, number>;
  metas: Map<string, vcs.CheckinMeta>;
}

/** A double-star-aware glob (git's `:(glob)` magic): a `**` segment spans directories, `*` and `?` stop at `/`. */
function wildmatchToRegExp(glob: string, icase: boolean): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] ?? '';
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close === -1) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, close);
      if (cls.startsWith('!')) cls = '^' + cls.slice(1);
      re += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = close;
    } else re += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', icase ? 'i' : '');
}

/**
 * A path filter as a predicate over project-relative paths (forward slashes), or null when the filter
 * uses a magic this resolver does not implement. The spelling is git's pathspec, which the shipped
 * workflows pass: an optional `:(icase,glob,literal,top)` magic prefix, then a literal path prefix
 * (`tests/`), or a pattern whose `*` crosses `/` (`*_test.go`), or with `glob` a double-star glob.
 * `.` is every path. Exclusion magic (`:!x`, `:(exclude)`) and other magic are refused (null).
 */
export function pathspecMatcher(spec: string): ((file: string) => boolean) | null {
  if (/[\x00-\x1f]/.test(spec)) return null;
  let body = spec;
  const magic = new Set<string>();
  if (body.startsWith(':')) {
    const m = /^:\(([a-z,]*)\)(.*)$/.exec(body);
    if (!m) return null;
    for (const word of (m[1] ?? '').split(',').filter(Boolean)) magic.add(word);
    if ([...magic].some((word) => !['icase', 'glob', 'literal', 'top'].includes(word))) return null;
    body = m[2] ?? '';
  }
  const icase = magic.has('icase');
  const clean = body.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const fold = (text: string): string => (icase ? text.toLowerCase() : text);
  if (clean === '' || clean === '.' || clean === './') return () => true;
  if (!magic.has('literal') && /[*?[]/.test(clean)) {
    const re = magic.has('glob') ? wildmatchToRegExp(clean, icase) : vcs.fossilGlobToRegExp(clean, icase);
    return (file) => re.test(file);
  }
  const prefix = fold(clean.replace(/\/+$/, ''));
  return (file) => fold(file) === prefix || fold(file).startsWith(`${prefix}/`); // allow-handrolled-containment: prefix filtering of repository path names for selection, not a filesystem boundary
}

/** Whether a check-in's own changes (against its primary parent) touch one of the path filters. */
function touchesPathspecs(repo: Repo, meta: vcs.CheckinMeta, matchers: ReadonlyArray<(file: string) => boolean>): boolean {
  const parent = meta.parents[0];
  if (parent === undefined) return false;
  const files = changedBetween(repo, parent, meta.id)
    .filter((file) => file.startsWith(repo.scopePrefix))
    .map((file) => file.slice(repo.scopePrefix.length));
  return files.some((file) => matchers.some((matches) => matches(file)));
}

/** The plan/quick unit's matching commits (newest first, subject-anchored, `since` applied). */
function lookupSubjectCommits(
  ctx: ProjectContext,
  unit: { kind: 'plan'; planId: string } | { kind: 'quick'; id: string }, scope: EvaluationScope,
  repo: Repo, refId: string, options: ScopeOptions,
): SubjectLookup {
  const withBody = options.includeBody === true;
  // Refuse rather than truncate: a silently dropped positive pathspec narrows the match.
  const pathspecs = options.pathspecs ?? [];
  if (pathspecs.length > MAX_PATHSPECS) throw new ScopeUnreadable('too-many-pathspecs');
  const matchers = pathspecs.map(pathspecMatcher);
  if (matchers.some((m) => m === null)) throw new ScopeUnreadable('unsupported-pathspec');
  const pathFilters = matchers.filter((m): m is (file: string) => boolean => m !== null);
  const max = clampMaxCommits(options.maxCommits);
  const exclude: string[] = [];
  if (options.milestoneBound === true) {
    // The nearest tagged ancestor bounds the lookup (`<tag>..<ref>`); none means unbounded.
    const tagged = need(vcs.nearestTaggedAncestor(repo.dir, refId, repo.deps), 'tags');
    if (tagged !== null) exclude.push(tagged.id);
  }
  let matches: (subject: string, comment: string) => boolean;
  if (unit.kind === 'plan') {
    const pattern = planSubjectPattern(unit.planId, configuredProjectCode(ctx));
    if (pattern === null) throw new ScopeUnreadable('invalid-plan-id');
    const anchored = new RegExp(pattern);
    matches = (subject) => anchored.test(subject);
    scope.source = 'plan-subjects';
  } else {
    if (!isSafeRefArgument(unit.id)) throw new ScopeUnreadable('invalid-quick-id');
    const id = unit.id;
    // A quick id may appear on any line of the comment (git's `--fixed-strings --grep`).
    matches = (_subject, comment) => comment.includes(id);
    scope.source = 'quick-subjects';
  }
  let sinceTime: number | undefined;
  if (options.committedSince !== undefined) {
    if (!isSafeDateArgument(options.committedSince)) throw new ScopeUnreadable('unsafe-committed-since');
    const parsed = parseCommittedSince(options.committedSince);
    if (parsed === null) throw new ScopeUnreadable('unparseable-committed-since');
    sinceTime = parsed;
  }
  const walk: vcs.ReachableOptions = { from: options.allBranches === true ? 'all' : [refId], exclude };
  if (sinceTime !== undefined) walk.since = sinceTime;
  const listing = need(vcs.reachableCheckins(repo.dir, walk, repo.deps), 'walk');
  const parentsOf: ParentMap = new Map();
  const times = new Map<string, number>();
  const metas = new Map<string, vcs.CheckinMeta>();
  const everything = pathspecs.length === 0 || (repo.scopePrefix === '' && pathspecs.every((s) => s === '.' || s === './'));
  const commits: ScopeCommit[] = [];
  for (const meta of listing) {
    if (commits.length >= max) break;
    const commit = toCommit(meta, withBody);
    if (!matches(commit.subject, meta.comment.replace(/\r\n/g, '\n'))) continue;
    if (options.since !== undefined && isAncestorIn(repo, meta.id, options.since)) continue;
    if (!everything && !touchesPathspecs(repo, meta, pathFilters)) continue;
    parentsOf.set(meta.id, meta.parents);
    times.set(meta.id, meta.time);
    metas.set(meta.id, meta);
    commits.push(commit);
  }
  return { commits, parentsOf, times, metas };
}

/** The scope (commits, file sets, reason) of the commits `lookupSubjectCommits` found. */
function finishSubjectScope(
  scope: EvaluationScope, repo: Repo, commits: readonly ScopeCommit[], lookup: SubjectLookup, options: ScopeOptions, repoRoot: string,
): void {
  if (options.allBranches === true) {
    const known = commits.flatMap((c) => (lookup.times.has(c.sha) ? [lookup.times.get(c.sha) as number] : []));
    // A commit whose time cannot be read is "could not look", never a time of 0 beside non-empty commits.
    if (commits.length > 0 && known.length === 0) throw new ScopeUnreadable('commit-time-unreadable');
    scope.latestCommitTime = commits.length === 0 ? null : Math.max(...known);
  }
  if (options.commitsOnly === true) {
    scope.commits = [...commits];
    if (commits.length === 0) scope.reason = 'no-matching-commits';
    return;
  }
  const withFiles = options.includeFiles ?? false;
  const union = new Set<string>();
  const result: ScopeCommit[] = [];
  let mergeCount = 0;
  for (const commit of commits) {
    const meta = lookup.metas.get(commit.sha);
    const parents = lookup.parentsOf.get(commit.sha) ?? [];
    if (parents.length > 1) mergeCount += 1;
    const files = meta ? commitFiles(repo, meta) : [];
    for (const file of files) union.add(file);
    result.push(withFiles ? { ...commit, files: [...files].sort() } : commit);
  }
  scope.commits = result;
  finalizeFiles(scope, repoRoot, union);
  // Found nothing: a truthful "none" (status stays `resolved` — fossil was read), said out loud so a
  // caller can tell "no such commits" from "an empty scope that was never computed". Commits whose
  // every path is excluded (planning-only) are an empty scope too, and say so; so are matches that
  // are all merges (a merge carries only its own resolutions, #5751).
  if (result.length === 0) scope.reason = 'no-matching-commits';
  else if (scope.changedFiles.length === 0) scope.reason = mergeCount === result.length ? 'merge-only' : 'empty-after-exclusions';
}

function resolveBySubject(
  ctx: ProjectContext,
  unit: { kind: 'plan'; planId: string } | { kind: 'quick'; id: string }, scope: EvaluationScope,
  repo: Repo, refId: string, options: ScopeOptions, repoRoot: string,
): void {
  const lookup = lookupSubjectCommits(ctx, unit, scope, repo, refId, options);
  finishSubjectScope(scope, repo, lookup.commits, lookup, options, repoRoot);
}

// ─── The `check evaluation-scope` verb ────────────────────────────────────────

const VALUE_FLAGS = new Set(['--phase', '--phase-dir', '--plan', '--quick', '--since', '--ref', '--pathspec', '--committed-since', '--max-commits']);
const BOOLEAN_FLAGS = new Set(['--milestone-bound', '--include-body', '--include-files', '--commits-only', '--all-branches']);

function parseScopeArgs(args: readonly string[]): { unit: ScopeUnit; options: ScopeOptions } | string {
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (BOOLEAN_FLAGS.has(arg)) { flags.add(arg); continue; }
    if (!VALUE_FLAGS.has(arg)) return `unknown argument: ${arg}`;
    const value = args[i + 1];
    if (value === undefined) return `${arg} requires a value`;
    i += 1;
    values.set(arg, [...(values.get(arg) ?? []), value]);
  }
  const one = (flag: string): string | undefined => values.get(flag)?.[0];
  const phase = one('--phase');
  const phaseDir = one('--phase-dir');
  const plan = one('--plan');
  const quick = one('--quick');
  const given = [phase, phaseDir, plan, quick].filter((v) => v !== undefined).length;
  if (given !== 1) return 'exactly one of --phase <phase>, --phase-dir <dir>, --plan <phase>-<plan> or --quick <id> is required';
  let unit: ScopeUnit;
  if (quick !== undefined) unit = { kind: 'quick', id: quick };
  else if (plan !== undefined) unit = { kind: 'plan', planId: plan };
  else if (phaseDir !== undefined) unit = { kind: 'phase', phase: '', phaseDir };
  else unit = { kind: 'phase', phase: phase ?? '' };
  const options: ScopeOptions = {};
  const ref = one('--ref');
  const since = one('--since');
  const pathspecs = values.get('--pathspec');
  if (ref !== undefined) options.ref = ref;
  if (since !== undefined) options.since = since;
  if (pathspecs !== undefined) options.pathspecs = pathspecs;
  const committedSince = one('--committed-since');
  if (committedSince !== undefined) options.committedSince = committedSince;
  const maxCommits = one('--max-commits');
  if (maxCommits !== undefined) {
    if (!/^[1-9][0-9]{0,3}$/.test(maxCommits) || Number(maxCommits) > MAX_COMMITS_CEILING) {
      return `--max-commits must be an integer from 1 to ${MAX_COMMITS_CEILING}, got: ${maxCommits}`;
    }
    options.maxCommits = Number(maxCommits);
  }
  if (flags.has('--milestone-bound')) options.milestoneBound = true;
  if (flags.has('--include-body')) options.includeBody = true;
  if (flags.has('--include-files')) options.includeFiles = true;
  if (flags.has('--commits-only')) options.commitsOnly = true;
  if (flags.has('--all-branches')) {
    if (unit.kind === 'phase') return '--all-branches applies to --plan and --quick units only';
    if (flags.has('--milestone-bound')) return '--all-branches and --milestone-bound cannot be combined: the milestone range is a range of one ref';
    options.allBranches = true;
  }
  return { unit, options };
}

/** `check evaluation-scope` — argv after the verb. A resolver, not a policy: it never blocks. */
export function evaluateEvaluationScope(input: { ctx: ProjectContext; args: readonly string[]; execFossil?: vcs.ExecFossilFn }): GateResult {
  requireProjectContext(input.ctx, 'evaluateEvaluationScope');
  const ctx = input.ctx;
  const parsed = parseScopeArgs(input.args);
  if (typeof parsed === 'string') {
    return gateUsageFailure(GATE_FAILURE_CODE.USAGE, `check evaluation-scope: ${parsed}`);
  }
  const options: ScopeOptions = input.execFossil ? { ...parsed.options, execFossil: input.execFossil } : parsed.options;
  let unit = parsed.unit;
  if (unit.kind === 'phase' && unit.phaseDir !== undefined) {
    // `--phase-dir` is caller-supplied: it must stay inside the project (realpath containment).
    const contained = resolveContainedPath(unit.phaseDir, ctx);
    if (isGateUsageFailure(contained)) return contained;
    unit = { kind: 'phase', phase: '', phaseDir: contained };
  }
  const scope = resolveEvaluationScope(ctx, unit, options);
  // An unresolvable scope is "could not look" (a missing fossil, a timeout): outcome `unreadable`, exit
  // UNAVAILABLE, never a pass-shaped exit 0 (#5170). The payload is unchanged.
  if (scope.status === 'unresolvable') return gateUnreadable(false, { ...scope });
  // `pass` only for a scope with nothing to explain; an empty-but-resolved scope (it carries a reason) is advisory.
  const outcome = scope.status === 'degraded' || scope.reason !== null ? 'advisory' : 'pass';
  return gateVerdict(outcome, false, { ...scope });
}
