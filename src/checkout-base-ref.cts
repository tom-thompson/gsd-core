/**
 * Checkout base-ref drift detection (issue #683, ported to Fossil by ADR-XXXX §2).
 * GSD creates executor checkouts itself (`gsd-tools checkout create`), forking each
 * from the main checkout's current check-in, and merges them back into the strategy's
 * target branch (resolveMergeTarget: the phase/milestone branch under those
 * `vcs.branching_strategy` values, else the default branch). Parallel dispatch is
 * safe only when that fork point IS the target's tip; otherwise it runs sequentially.
 *
 * What replaced the git version: origin/HEAD inference, the Claude Code
 * `WorktreeCreate`-hook interlock and the prior-worktree fork probe are gone. Only
 * GSD creates checkouts, so `--mode harness-worktree` is checked like orchestrator.
 * `worktree.baseRef` steers nothing; its installer helpers stay until Phase 7.
 * All VCS reads go through src/vcs.cts; indeterminate answers fail closed (#3050, #3911).
 */

import fs from 'node:fs';

import * as vcs from './vcs.cjs';
import { requireProjectContext, resolveProjectContext, type ProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 export= CommonJS modules
import configLoader = require('./config-loader.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 export= CommonJS modules
import phaseLocator = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 export= CommonJS modules
import roadmapParser = require('./roadmap-parser.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 export= CommonJS modules
import coreUtils = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 export= CommonJS modules
import phaseIdMod = require('./phase-id.cjs');
import { BASE_CHECK_ISOLATION_MODES, isBaseCheckIsolationMode } from './dispatch-isolation.cjs';
import type { BaseCheckIsolationMode } from './dispatch-isolation.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

export type CheckoutBaseReason =
  | 'head-matches-trunk'
  | 'head-behind-trunk'
  | 'head-off-trunk'
  | 'head-diverged-from-trunk'
  | 'head-unresolvable'
  | 'trunk-unresolvable'
  | 'no-head'
  | 'target-unresolvable';

export interface CheckoutBaseVerdict {
  shouldDegrade: boolean;
  reason: CheckoutBaseReason;
  message: string | null;
  /** Full id of the main checkout's current check-in, when it resolved. */
  headId: string | null;
  /** The branch executor work merges into (resolveMergeTarget), when it resolved. */
  trunkRef: string | null;
  /** Where trunkRef came from (resolveMergeTarget's `source`), when it resolved. */
  targetSource: MergeTargetSource | null;
  /** Full id of the default-branch tip, when it resolved. */
  trunkId: string | null;
  /** Check-ins on the default branch that the current check-in lacks (`head-behind-trunk` only). */
  behind: number | null;
  /**
   * True only for `no-head`: vcs answered definitively that `cwd` is not inside a
   * checkout. Null for every other reason. gsd-tools' resolver leaves that case to
   * the isolation guard rather than recording it as a base-check degrade.
   */
  headAbsenceVerified: boolean | null;
}

export interface CheckoutDriftReport {
  ok: boolean;
  /** Why the report could not be made (`ok: false`), or `'ok'`. */
  reason: 'ok' | 'not-a-checkout' | 'not-an-executor-checkout' | 'unresolvable';
  /** True when the answer could not be determined (#3911): distinct from a clean no. */
  indeterminate: boolean;
  root: string | null;
  branch: string | null;
  trunkRef: string | null;
  trunkId: string | null;
  /** Common ancestor of the checkout's current check-in and the default-branch tip. */
  forkPoint: string | null;
  /** Check-ins added to the default branch since the fork point. */
  behind: number | null;
  /** True when the default branch has moved since the checkout forked. */
  drifted: boolean | null;
  detail: string | null;
}

export type HeadClassification =
  | { status: 'present'; headId: string }
  | { status: 'definitive-absence'; headId: null }
  | { status: 'indeterminate'; headId: null };

// ─── Messages ─────────────────────────────────────────────────────────────────

export function shortSha(sha: string | null): string {
  if (!sha) return '';
  return sha.slice(0, 10);
}

const MSG_NO_HEAD = '⚠ This directory is not inside a Fossil checkout, so no executor checkout can be forked from it. Running this dispatch sequentially instead. See #4734.';
const MSG_HEAD_UNRESOLVABLE = '⚠ Cannot determine the current check-in (fossil did not answer). Running this phase sequentially on the main checkout to avoid an unverified base. Retry; if it persists, check for a busy repository lock or a stalled filesystem. See #683, #3050.';
const MSG_TRUNK_UNRESOLVABLE = '⚠ Cannot determine the default-branch tip (fossil did not answer). Running this phase sequentially on the main checkout to avoid an unverified base. See #683, #3050.';

function msgTarget(reason: string): string {
  return `⚠ Cannot tell which branch this wave merges into (${reason}). Running this phase sequentially on the main checkout. Check vcs.branching_strategy and the branch templates, or pass --into <branch>.`;
}

function msgBehind(head: string, trunk: string, trunkId: string, behind: number | null): string {
  const count = behind === null ? 'some' : String(behind);
  return `⚠ Checkout base drift: the main checkout (${shortSha(head)}) is ${count} check-in(s) behind ${trunk} (${shortSha(trunkId)}). Executor checkouts would fork from a stale base. Running this phase sequentially on the main checkout. Run \`fossil update ${trunk}\` to restore parallel checkouts.`;
}

function msgOffTrunk(head: string, trunk: string, trunkId: string, diverged: boolean): string {
  const how = diverged ? 'has diverged from' : 'is ahead of, and not on,';
  return `⚠ Checkout base drift: the main checkout (${shortSha(head)}) ${how} ${trunk} (${shortSha(trunkId)}). Executor branches are merged back into ${trunk}, so forking them here would carry unrelated check-ins into it. Running this phase sequentially on the main checkout. Merge this work into ${trunk} and \`fossil update ${trunk}\` to restore parallel checkouts.`;
}

function verdict(v: Partial<CheckoutBaseVerdict> & Pick<CheckoutBaseVerdict, 'shouldDegrade' | 'reason'>): CheckoutBaseVerdict {
  return { message: null, headId: null, trunkRef: null, targetSource: null, trunkId: null, behind: null, headAbsenceVerified: null, ...v };
}

// ─── Merge target ─────────────────────────────────────────────────────────────

export type MergeTargetSource = 'override' | 'default-branch' | 'phase-branch' | 'milestone-branch' | 'current-branch';

export interface MergeTarget {
  /** The branch executor branches merge into. */
  branch: string;
  strategy: string;
  source: MergeTargetSource;
  /** False when the phase/milestone branch has not been created yet. */
  exists: boolean;
  /** The default branch: the basis a missing target is created from. */
  defaultBranch: string;
}

/**
 * The branch a wave merges into: `into` when given; else under
 * `vcs.branching_strategy` "phase" the phase branch (rendered from
 * `phase_branch_template` for `phase`, or the main checkout's current branch when
 * no phase is named), under "milestone" the `milestone_branch_template` branch,
 * otherwise the default branch. Never throws; an unknown answer is a failure.
 */
export function resolveMergeTarget(
  ctx: ProjectContext,
  opts: { into?: string | null; phase?: string | null } = {},
  deps: vcs.VcsDeps = {}
): vcs.VcsResult<MergeTarget> {
  const root = ctx.worktreeRoot;
  const failed = (reason: string, indeterminate = false): vcs.VcsResult<MergeTarget> => ({ ok: false, reason, indeterminate });
  const dflt = vcs.defaultBranch(root, deps);
  if (!dflt.ok) return dflt;
  let config: Record<string, unknown>;
  try {
    config = configLoader.loadConfig(ctx);
  } catch (err) {
    return failed(`could not read the project config: ${(err as Error).message}`);
  }
  const strategy = typeof config.branching_strategy === 'string' ? config.branching_strategy : 'none';
  let branch: string | null = null;
  let source: MergeTargetSource = 'default-branch';
  if (opts.into) {
    branch = opts.into;
    source = 'override';
  } else if (strategy === 'phase') {
    if (opts.phase) {
      const info = phaseLocator.findPhaseInternal(ctx, opts.phase, undefined, phaseLocator.phaseDirectoryOptions(ctx, config)) as Record<string, unknown> | null;
      if (!info) return failed(`phase ${opts.phase} not found, so its branch cannot be named`);
      const template = (typeof config.phase_branch_template === 'string' ? config.phase_branch_template : '').replace('{project}', typeof config.project_code === 'string' ? config.project_code : '');
      branch = phaseIdMod.renderPhaseBranchName(template, info.phase_number, info.phase_slug);
      if (!branch) return failed(`phase_branch_template rendered no branch name for phase ${opts.phase}`);
      source = 'phase-branch';
    } else {
      const current = vcs.currentBranch(root, deps);
      if (!current.ok) return current;
      branch = current.value;
      source = 'current-branch';
    }
  } else if (strategy === 'milestone') {
    const info = roadmapParser.getMilestoneInfo(ctx) as { value: { version?: string; name?: string } | null };
    const version = info.value?.version;
    if (!version) return failed('the current milestone has no version, so its branch cannot be named');
    branch = (typeof config.milestone_branch_template === 'string' ? config.milestone_branch_template : '')
      .replace('{milestone}', version)
      .replace('{slug}', coreUtils.generateSlugInternal(info.value?.name) || 'milestone');
    source = 'milestone-branch';
  }
  if (branch === null) branch = dflt.value;
  const exists = branch === dflt.value ? ok(true) : vcs.branchExists(root, branch, deps);
  if (!exists.ok) return exists;
  return { ok: true, value: { branch, strategy, source, exists: exists.value, defaultBranch: dflt.value } };
}

function ok<T>(value: T): vcs.VcsResult<T> {
  return { ok: true, value };
}

// ─── Head classification ──────────────────────────────────────────────────────

/**
 * Classify the current check-in of the checkout containing `cwd`. Fossil's
 * equivalent of the old `classifyGitHead`: a definitive "not a checkout" is
 * kept apart from a fossil that could not answer, which callers fail closed on.
 */
export function classifyCheckoutHead(cwd: string, deps: vcs.VcsDeps = {}): HeadClassification {
  const info = vcs.checkoutInfo(cwd, deps);
  if (!info.ok) return info.indeterminate ? { status: 'indeterminate', headId: null } : { status: 'definitive-absence', headId: null };
  const head = vcs.headId(cwd, deps);
  if (!head.ok) return { status: 'indeterminate', headId: null };
  return { status: 'present', headId: head.value };
}

// ─── The base check ───────────────────────────────────────────────────────────

/**
 * Should a parallel dispatch from `cwd` degrade to sequential? Compares the
 * main checkout's current check-in (the fork point of every executor checkout)
 * with the default-branch tip. Any indeterminate read degrades (#3050).
 */
export function evaluateCheckoutBaseDegrade(
  cwd: string,
  // Both isolation modes are checked alike: only GSD creates Fossil checkouts.
  _isolationMode: BaseCheckIsolationMode = 'orchestrator-worktree',
  deps: vcs.VcsDeps = {},
  opts: { phase?: string | null; into?: string | null; ctx?: ProjectContext } = {}
): CheckoutBaseVerdict {
  const head = classifyCheckoutHead(cwd, deps);
  if (head.status === 'definitive-absence') {
    return verdict({ shouldDegrade: true, reason: 'no-head', message: MSG_NO_HEAD, headAbsenceVerified: true });
  }
  if (head.status === 'indeterminate') {
    return verdict({ shouldDegrade: true, reason: 'head-unresolvable', message: MSG_HEAD_UNRESOLVABLE });
  }
  const headId = head.headId;
  let ctx: ProjectContext;
  try {
    ctx = opts.ctx ?? resolveProjectContext(cwd);
  } catch (err) {
    return verdict({ shouldDegrade: true, reason: 'target-unresolvable', message: msgTarget((err as Error).message), headId });
  }
  const target = resolveMergeTarget(ctx, { phase: opts.phase ?? null, into: opts.into ?? null }, deps);
  if (!target.ok) {
    return target.indeterminate
      ? verdict({ shouldDegrade: true, reason: 'trunk-unresolvable', message: MSG_TRUNK_UNRESOLVABLE, headId })
      : verdict({ shouldDegrade: true, reason: 'target-unresolvable', message: msgTarget(target.reason), headId });
  }
  // A target branch not created yet is forked from the default branch, so compare with that.
  const trunkRef = target.value.exists ? target.value.branch : target.value.defaultBranch;
  const targetSource = target.value.source;
  const tip = vcs.resolveCheckin(cwd, trunkRef, deps);
  if (!tip.ok) return verdict({ shouldDegrade: true, reason: 'trunk-unresolvable', message: MSG_TRUNK_UNRESOLVABLE, headId, trunkRef, targetSource });
  const trunkId = tip.value;
  const base = { headId, trunkRef, targetSource, trunkId };
  if (headId === trunkId) return verdict({ ...base, shouldDegrade: false, reason: 'head-matches-trunk' });

  const pivot = vcs.mergeBase(cwd, headId, trunkId, deps);
  if (!pivot.ok) return verdict({ ...base, shouldDegrade: true, reason: 'head-unresolvable', message: MSG_HEAD_UNRESOLVABLE });
  if (pivot.value === headId) {
    const count = vcs.checkinCount(cwd, headId, trunkId, deps);
    const behind = count.ok ? count.value : null;
    return verdict({ ...base, behind, shouldDegrade: true, reason: 'head-behind-trunk', message: msgBehind(headId, trunkRef, trunkId, behind) });
  }
  const diverged = pivot.value !== trunkId;
  return verdict({
    ...base,
    shouldDegrade: true,
    reason: diverged ? 'head-diverged-from-trunk' : 'head-off-trunk',
    message: msgOffTrunk(headId, trunkRef, trunkId, diverged),
  });
}

/**
 * The base check for a project directory, as the CLI computes it minus argv and
 * emit (#4222). gsd-tools' `baseCheckDegrades` calls this so the resolver and
 * `checkout base-check` can never disagree.
 */
export function evaluateCheckoutBaseDegradeForCwd(
  cwd: string,
  isolationMode: BaseCheckIsolationMode = 'orchestrator-worktree',
  deps: vcs.VcsDeps = {},
  opts: { phase?: string | null; into?: string | null; ctx?: ProjectContext } = {}
): CheckoutBaseVerdict {
  return evaluateCheckoutBaseDegrade(cwd, isolationMode, deps, opts);
}

// ─── Executor checkout drift ──────────────────────────────────────────────────

function emptyDrift(reason: CheckoutDriftReport['reason'], indeterminate: boolean, detail: string | null): CheckoutDriftReport {
  return { ok: false, reason, indeterminate, root: null, branch: null, trunkRef: null, trunkId: null, forkPoint: null, behind: null, drifted: null, detail };
}

/**
 * How far the default branch has moved since an executor checkout forked: its
 * fork point (merge base of its current check-in and the default-branch tip)
 * against that tip. Requires the GSD marker; a plain checkout is refused.
 */
export function evaluateCheckoutDrift(dir: string, deps: vcs.VcsDeps = {}, target: string | null = null): CheckoutDriftReport {
  const layout = vcs.checkoutLayout(dir);
  if (layout === null) return emptyDrift('not-a-checkout', false, `no checkout encloses ${dir}`);
  const root = layout.worktreeRoot;
  const marker = vcs.readCheckoutMarker(root);
  if (marker === null) return emptyDrift('not-an-executor-checkout', false, `${root} has no ${vcs.CHECKOUT_MARKER}`);
  const unresolvable = (r: { reason: string; indeterminate: boolean }): CheckoutDriftReport =>
    ({ ...emptyDrift('unresolvable', r.indeterminate, r.reason), root });

  const branch = vcs.currentBranch(root, deps);
  if (!branch.ok) return unresolvable(branch);
  const head = vcs.headId(root, deps);
  if (!head.ok) return unresolvable(head);
  const trunk = target === null ? vcs.defaultBranch(root, deps) : ok(target);
  if (!trunk.ok) return unresolvable(trunk);
  const tip = vcs.resolveCheckin(root, trunk.value, deps);
  if (!tip.ok) return unresolvable(tip);
  const pivot = vcs.mergeBase(root, head.value, tip.value, deps);
  if (!pivot.ok) return unresolvable(pivot);
  const count = vcs.checkinCount(root, pivot.value, tip.value, deps);
  if (!count.ok) return unresolvable(count);
  return {
    ok: true,
    reason: 'ok',
    indeterminate: false,
    root,
    branch: branch.value,
    trunkRef: trunk.value,
    trunkId: tip.value,
    forkPoint: pivot.value,
    behind: count.value,
    drifted: count.value > 0,
    detail: null,
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** Emit through fs.writeSync(1, …): the CLI's --pick capture intercepts writeSync (#3659). */
function writeStdout(s: string): void {
  const buf = Buffer.from(s, 'utf8');
  let offset = 0;
  while (offset < buf.length) offset += fs.writeSync(1, buf, offset, buf.length - offset);
}

/**
 * CLI: `checkout base-check [--mode <isolation>] [--phase <N>] [--into <branch>] [--checkout <dir>]`.
 * Without --checkout, the dispatch base check for the checkout the command runs
 * in, against the merge target. With it, that executor checkout's drift report.
 */
export function cmdCheckoutBaseCheck(
  ctx: ProjectContext,
  args: string[],
  deps: vcs.VcsDeps & { write?: (s: string) => void } = {}
): CheckoutBaseVerdict | CheckoutDriftReport {
  requireProjectContext(ctx, 'cmdCheckoutBaseCheck');
  const write = deps.write ?? writeStdout;
  const vcsDeps: vcs.VcsDeps = {};
  if (deps.exec) vcsDeps.exec = deps.exec;
  if (deps.timeout !== undefined) vcsDeps.timeout = deps.timeout;

  const valueOf = (name: string): string | null => {
    const i = args.indexOf(name);
    if (i === -1) return null;
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`checkout base-check: ${name} requires a value`);
    return v;
  };
  const checkoutIdx = args.indexOf('--checkout');
  if (checkoutIdx !== -1) {
    const dir = args[checkoutIdx + 1];
    if (!dir || dir.startsWith('--')) throw new Error('checkout base-check: --checkout requires a directory');
    const target = resolveMergeTarget(ctx, { phase: valueOf('--phase'), into: valueOf('--into') }, vcsDeps);
    const into = target.ok ? (target.value.exists ? target.value.branch : target.value.defaultBranch) : null;
    const report = evaluateCheckoutDrift(dir, vcsDeps, into);
    write(JSON.stringify(report, null, 2) + '\n');
    return report;
  }
  // A typo after --mode fails closed rather than silently defaulting (#3659).
  let isolationMode: BaseCheckIsolationMode = 'orchestrator-worktree';
  const modeIdx = args.indexOf('--mode');
  if (modeIdx !== -1) {
    const value = args[modeIdx + 1];
    if (!isBaseCheckIsolationMode(value)) {
      throw new Error(`checkout base-check: --mode must be ${BASE_CHECK_ISOLATION_MODES.join(' or ')}, got ${JSON.stringify(value ?? null)}`);
    }
    isolationMode = value;
  }
  const result = evaluateCheckoutBaseDegradeForCwd(ctx.worktreeRoot, isolationMode, vcsDeps, { phase: valueOf('--phase'), into: valueOf('--into'), ctx });
  write(JSON.stringify(result, null, 2) + '\n');
  return result;
}

// ─── Installer leftovers (Phase 7 retires these) ──────────────────────────────

/** settings.worktree.baseRef when it is a string; otherwise null. */
export function readBaseRefFromSettings(settings: unknown): string | null {
  if (settings == null || typeof settings !== 'object') return null;
  const s = settings as Record<string, unknown>;
  if (s.worktree == null || typeof s.worktree !== 'object' || Array.isArray(s.worktree)) return null;
  const worktree = s.worktree as Record<string, unknown>;
  return typeof worktree.baseRef === 'string' ? worktree.baseRef : null;
}

/** No-clobber `worktree.baseRef = 'head'`, mutating `settings` in place. */
export function applyWorktreeBaseRef(settings: Record<string, unknown>): {
  changed: boolean;
  settings: object;
  skipped: null | 'already-head' | 'explicit-other';
  previous: string | null;
} {
  if (settings === null || Array.isArray(settings) || typeof settings !== 'object') {
    throw new TypeError(`applyWorktreeBaseRef: expected a plain object, got ${settings === null ? 'null' : Array.isArray(settings) ? 'array' : typeof settings}`);
  }
  if (settings.worktree == null || typeof settings.worktree !== 'object' || Array.isArray(settings.worktree)) {
    settings.worktree = {};
  }
  const worktree = settings.worktree as Record<string, unknown>;
  const current = typeof worktree.baseRef === 'string' ? worktree.baseRef : null;
  if (current === 'head') return { changed: false, settings, skipped: 'already-head', previous: 'head' };
  if (current !== null) return { changed: false, settings, skipped: 'explicit-other', previous: current };
  worktree.baseRef = 'head';
  return { changed: true, settings, skipped: null, previous: null };
}
