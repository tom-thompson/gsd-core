/**
 * VCS Default-Branch Resolver — issue #1146, ported to Fossil (ADR-XXXX).
 *
 * Single source of truth for the repository's default (base) branch. Fossil
 * records one main branch per repository, so the ladder is short:
 *   1. `vcs.base_branch` config override from .planning/config.json
 *   2. the repository's `main-branch` setting (vcs.defaultBranch)
 *   3. `trunk` (vcs.DEFAULT_BRANCH) when the setting is unset
 *
 * Never throws. When fossil cannot answer (timeout, not runnable, not a
 * checkout) the answer is `trunk` with `verified: false`, and
 * `cmdVcsDefaultBranch` reports that on stderr without changing its stdout
 * contract (#3057 B4). Protection checks fail closed on an unverified answer.
 * All I/O is injectable via the `deps` argument.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #1146 CommonJS import of a compiled sibling
import configLoader = require('./config-loader.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #1146 CommonJS import of a compiled sibling
import io = require('./io.cjs');
import { normalizeLegacyKeys } from './configuration.cjs';
import { resolveProjectContext, requireProjectContext, type ProjectContext } from './project-context.cjs';
import { sanitizeLabel } from './security.cjs';
import {
  defaultBranch as vcsDefaultBranch,
  diffRange,
  lastCheckinAdding,
  repoRoot,
  DEFAULT_BRANCH,
  type ExecFossilFn,
  type VcsDeps,
} from './vcs.cjs';

const { error, ERROR_REASON } = io;
const { loadConfig: loadConfigSeam } = configLoader;

// ─── Types ────────────────────────────────────────────────────────────────────

type LoadConfigFn = typeof loadConfigSeam;

export interface DefaultBranchDeps {
  /** Override the fossil runner (default: vcs.cts's execFossil seam). */
  exec?: ExecFossilFn;
  /**
   * Test-only low-level config-file seam for {@link readEffectiveVcsConfig}.
   * When supplied without `loadConfig`, reads only `<cwd>/.planning/config.json`,
   * applies legacy-key normalization in memory, and performs no merge, defaults,
   * warning, or write-back. Production callers must use `loadConfig` instead.
   */
  readFile?: (p: string) => string | null;
  /** Override effective configuration loading (default: config-loader.loadConfig) */
  loadConfig?: LoadConfigFn;
  /** Inject the write function used by cmdVcsDefaultBranch (default: process.stdout.write) */
  write?: (s: string) => void;
  /**
   * Inject the diagnostic-write function used by cmdVcsDefaultBranch for the
   * "unverified guess" and "rejected entries" warnings (default:
   * process.stderr.write). Never used for the resolved branch itself.
   */
  writeDiagnostic?: (s: string) => void;
}

function vcsDeps(deps?: Pick<DefaultBranchDeps, 'exec'>): VcsDeps {
  return deps?.exec ? { exec: deps.exec } : {};
}

// ─── Configuration ────────────────────────────────────────────────────────────

interface EffectiveVcsConfig {
  baseBranch: string | null;
  protectedBranches: string[];
  /** Rendered form of every entry rejected as unusable, for the caller to report. */
  rejectedProtectedBranches: string[];
  /**
   * `vcs.allow_default_branch_commits` escape hatch (#3819). When `true`, the
   * resolved base branch is not auto-added to `protectedBranches`. Explicitly
   * configured `protected_branches` entries are unaffected.
   */
  allowDefaultBranchCommits: boolean;
}

/** Render a rejected config value for a diagnostic without throwing on exotic input. */
function renderRejected(value: unknown): string {
  try {
    return sanitizeLabel(JSON.stringify(value) ?? String(value));
  } catch {
    return sanitizeLabel(String(value));
  }
}

/** Nested-only read of `vcs.<field>`, mirroring `loadConfigResolved`'s `getNested`. */
export function _readVcsNested(config: Record<string, unknown>, field: string): unknown {
  const vcs = config['vcs'];
  if (vcs !== null && typeof vcs === 'object' && !Array.isArray(vcs)) {
    return (vcs as Record<string, unknown>)[field];
  }
  return undefined;
}

/**
 * Flat-then-nested read, mirroring `loadConfigResolved`'s own `get()`. Used for
 * `base_branch` ONLY: it has a legacy flat spelling, and a flat key that
 * survived normalization is one the migration refused (#3760). Keys new in
 * #3552/#3819 have no flat form, so they read nested only.
 */
export function _readVcsKey(config: Record<string, unknown>, field: string): unknown {
  if (config[field] !== undefined) return config[field];
  return _readVcsNested(config, field);
}

/**
 * Read the effective root/workstream configuration once for branch policy.
 * Production uses `loadConfig` with `persist: false`: this is a predicate run
 * on every execute-phase and ship, and must not rewrite the file it reads
 * (#3648 Blocker 1). The `readFile` branch is a narrower unit-test seam that
 * reproduces only `normalizeLegacyKeys` plus the flat-then-nested lookup.
 */
function readEffectiveVcsConfig(
  ctx: ProjectContext,
  deps?: Pick<DefaultBranchDeps, 'loadConfig' | 'readFile'>,
): EffectiveVcsConfig {
  let config: Record<string, unknown> = {};

  if (deps?.readFile && !deps.loadConfig) {
    const raw = deps.readFile(configLoader.rootConfigPath(ctx));
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const { parsed: normalized } = normalizeLegacyKeys(parsed as Record<string, unknown>);
          config = {
            base_branch: _readVcsKey(normalized, 'base_branch'),
            protected_branches: _readVcsNested(normalized, 'protected_branches'),
            allow_default_branch_commits: _readVcsNested(normalized, 'allow_default_branch_commits'),
          };
        }
      } catch { /* malformed direct edit contributes no policy values */ }
    }
  } else {
    try {
      config = (deps?.loadConfig ?? loadConfigSeam)(ctx, { persist: false });
    } catch { /* configuration loading is fail-soft for branch resolution */ }
  }

  const rawBaseBranch = config.base_branch;
  const baseBranch = typeof rawBaseBranch === 'string' && rawBaseBranch.trim()
    ? rawBaseBranch.trim()
    : null;
  // A protection predicate must not fail OPEN: drop only the bad elements of a
  // hand-edited list, and report every rejection (#3648 review Blocker 3).
  const rawProtectedBranches = config.protected_branches;
  const protectedBranches: string[] = [];
  const rejectedProtectedBranches: string[] = [];
  if (Array.isArray(rawProtectedBranches)) {
    for (const branch of rawProtectedBranches) {
      if (typeof branch === 'string' && branch.trim() !== '') {
        protectedBranches.push(branch.trim());
      } else {
        rejectedProtectedBranches.push(renderRejected(branch));
      }
    }
  } else if (rawProtectedBranches !== undefined && rawProtectedBranches !== null) {
    rejectedProtectedBranches.push(renderRejected(rawProtectedBranches));
  }

  const allowDefaultBranchCommits = config.allow_default_branch_commits === true;

  return { baseBranch, protectedBranches, rejectedProtectedBranches, allowDefaultBranchCommits };
}

// ─── Resolution ───────────────────────────────────────────────────────────────

/** The resolved branch plus whether it was verified against the repository. */
export interface ResolvedBaseBranch {
  branch: string;
  /**
   * True for a config override or an answer fossil gave. False when fossil
   * could not be asked (#3057 B4): the `trunk` fallback is then a guess.
   */
  verified: boolean;
}

function resolveWithConfig(ctx: ProjectContext, configured: string | null, deps?: DefaultBranchDeps): ResolvedBaseBranch {
  if (configured) return { branch: configured, verified: true };
  const r = vcsDefaultBranch(ctx.projectRoot, vcsDeps(deps));
  return r.ok ? { branch: r.value, verified: true } : { branch: DEFAULT_BRANCH, verified: false };
}

/** Resolve the default branch for `ctx`, with whether it was verified. Never throws. */
export function resolveBaseBranchDiagnostics(ctx: ProjectContext, deps?: DefaultBranchDeps): ResolvedBaseBranch {
  requireProjectContext(ctx, 'resolveBaseBranchDiagnostics');
  const { baseBranch } = readEffectiveVcsConfig(ctx, deps);
  return resolveWithConfig(ctx, baseBranch, deps);
}

/** Resolve the default branch for `ctx`. Always non-empty; never throws. */
export function resolveBaseBranch(ctx: ProjectContext, deps?: DefaultBranchDeps): string {
  requireProjectContext(ctx, 'resolveBaseBranch');
  return resolveBaseBranchDiagnostics(ctx, deps).branch;
}

export interface ProtectedBranchStatus {
  baseBranch: string;
  protectedBranches: string[];
  /** Rendered `vcs.protected_branches` entries that were unusable and ignored. */
  rejectedProtectedBranches: string[];
  isProtected: boolean;
  verified: boolean;
  /** Mirrors the `vcs.allow_default_branch_commits` config value (#3819). */
  allowDefaultBranchCommits: boolean;
}

/** Resolve the base branch plus configured protected-branch extensions. */
export function resolveProtectedBranchStatus(
  ctx: ProjectContext,
  currentBranch: string,
  deps?: DefaultBranchDeps,
  /** Where `.planning/config.json` lives when it is not the checkout fossil runs in (default: `ctx`). */
  configCtx: ProjectContext = ctx
): ProtectedBranchStatus {
  requireProjectContext(ctx, 'resolveProtectedBranchStatus');
  const effectiveConfig = readEffectiveVcsConfig(configCtx, deps);
  const { branch: baseBranch, verified } = resolveWithConfig(ctx, effectiveConfig.baseBranch, deps);
  const protectedBranches = [...new Set([
    ...(effectiveConfig.allowDefaultBranchCommits ? [] : [baseBranch]),
    ...effectiveConfig.protectedBranches,
  ])];
  return {
    baseBranch,
    protectedBranches,
    rejectedProtectedBranches: effectiveConfig.rejectedProtectedBranches,
    isProtected: protectedBranches.includes(currentBranch),
    verified,
    allowDefaultBranchCommits: effectiveConfig.allowDefaultBranchCommits,
  };
}

// ─── Checkout probe (ADR-857 T0 #1268) ────────────────────────────────────────

export interface CheckoutProbe {
  inside: boolean;
  worktreeRoot: string | null;
}

/** Whether `ctx.projectRoot` is inside a Fossil checkout, and that checkout's root. */
export function checkoutInfoInternal(ctx: ProjectContext, deps?: Pick<DefaultBranchDeps, 'exec'>): CheckoutProbe {
  requireProjectContext(ctx, 'checkoutInfoInternal');
  const r = repoRoot(ctx.projectRoot, vcsDeps(deps));
  return r.ok ? { inside: true, worktreeRoot: r.value } : { inside: false, worktreeRoot: null };
}

// ─── Phase-start anchor + touched-file listing (issue #1953) ──────────────────

/**
 * The most recent check-in that ADDED `<phaseDir>/*-PLAN.md`: the anchor for
 * when the phase began. `phaseDir` is project-relative (backslashes are
 * normalized). Null on any failure or when no such check-in exists.
 */
export function phaseStartCommit(ctx: ProjectContext, phaseDir: string, deps?: Pick<DefaultBranchDeps, 'exec'>): string | null {
  requireProjectContext(ctx, 'phaseStartCommit');
  const normalizedPhaseDir = phaseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const r = lastCheckinAdding(ctx.projectRoot, `${normalizedPhaseDir}/*-PLAN.md`, { timeout: 15_000, ...vcsDeps(deps) });
  return r.ok ? r.value : null;
}

/**
 * Reject a check-in name that has no legitimate use here but could confuse
 * fossil's argv parsing or a downstream reader: empty, a leading `-` (option
 * injection: fossil has no end-of-options marker), whitespace or control
 * characters, glob characters `?*[\`, or `..`. Fossil names such as `tip`,
 * `current`, `prev`, `root:BRANCH`, a hash prefix or a tag pass.
 */
function isSafeCheckinName(ref: string): boolean {
  if (ref === '') return false;
  if (ref.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f ?*[\\]/.test(ref)) return false;
  if (ref.includes('..')) return false;
  return true;
}

/**
 * Files changed between check-in `sinceRef` and the checked-out version.
 * Null when `sinceRef` fails validation or fossil fails; `[]` when nothing
 * changed. Never throws.
 */
export function changedFilesSince(ctx: ProjectContext, sinceRef: string, deps?: Pick<DefaultBranchDeps, 'exec'>): string[] | null {
  requireProjectContext(ctx, 'changedFilesSince');
  if (!isSafeCheckinName(sinceRef)) return null;
  const r = diffRange(ctx.projectRoot, sinceRef, 'current', { timeout: 15_000, ...vcsDeps(deps) });
  return r.ok ? r.value.map(f => f.path) : null;
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

/**
 * CLI command: `gsd-tools git base-branch [--is-protected <branch>]`.
 * Resolves the default branch and writes it to stdout, newline-terminated.
 * Called by workflows via `gsd_run query git.base-branch`.
 */
export function cmdVcsDefaultBranch(
  ctx: ProjectContext,
  args: string[],
  deps?: DefaultBranchDeps
): string {
  requireProjectContext(ctx, 'cmdVcsDefaultBranch');
  const writeDiagnostic = deps?.writeDiagnostic ?? ((s: string) => process.stderr.write(s));
  const write = deps?.write ?? ((s: string) => process.stdout.write(s));
  if (args[0] === '--is-protected') {
    if (args.length > 2) {
      error('Usage: git base-branch --is-protected [<branch>]', ERROR_REASON.USAGE);
    }
    // An explicit '' (no current branch) is legitimate and answers false; the
    // flag with NO argument is a caller bug, reported without stating the
    // answer (the fail-closed guard below may still print true, #3648).
    if (args.length < 2) {
      writeDiagnostic(
        `⚠ vcs-default-branch: --is-protected was called without a branch argument; ` +
        `treating it as an empty branch name. Pass the branch to test, ` +
        `e.g. --is-protected "$CURRENT_BRANCH".\n`
      );
    }
    // fossil runs in the checkout; the effective config is read from the project root.
    const status = resolveProtectedBranchStatus(resolveProjectContext(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), args[1] ?? '', deps, ctx);
    if (status.rejectedProtectedBranches.length > 0) {
      writeDiagnostic(
        `⚠ vcs-default-branch: ignoring ${status.rejectedProtectedBranches.length} unusable ` +
        `vcs.protected_branches entr${status.rejectedProtectedBranches.length === 1 ? 'y' : 'ies'} ` +
        `(${status.rejectedProtectedBranches.join(', ')}) — each must be a non-empty branch name. ` +
        `The remaining names are still enforced. See #3552.\n`
      );
    }
    // A protection guard fails closed on an unverified base branch (#3057 B4).
    const rendered = String(status.verified ? status.isProtected : true);
    if (!status.verified) {
      writeDiagnostic(
        `⚠ vcs-default-branch: --is-protected could not verify repository branch metadata; ` +
        `defaulting to protected (fail-closed). See #3057.\n`
      );
    }
    write(rendered + '\n');
    return rendered;
  }
  if (args.length > 0) {
    error(`Unknown flag for git.base-branch: ${args[0]}`, ERROR_REASON.USAGE);
  }

  const { baseBranch: configuredBase } = readEffectiveVcsConfig(ctx, deps);
  const { branch, verified } = resolveWithConfig(resolveProjectContext(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), configuredBase, deps);
  if (!verified) {
    writeDiagnostic(
      `⚠ vcs-default-branch: defaulted to '${DEFAULT_BRANCH}' WITHOUT verifying against this repository — ` +
      `fossil timed out, could not run, or found no checkout. See #3057.\n`
    );
  }
  write(branch + '\n');
  return branch;
}
