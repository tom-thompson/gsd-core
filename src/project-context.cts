/**
 * Project Context Module — ADR-4908 §1-§3 (#6043, Phase 1 of #4908).
 *
 * `resolveProjectContext(startDir, { explicit })` is the only code that decides
 * which root a process acts in. It answers four questions once and returns a
 * frozen value: where the `.planning` entry is (`projectRoot`), where its
 * content really lives (`planningRoot`), which checkout the process runs in
 * (`worktreeRoot`) and which checkout is the main one (`repoRoot`).
 *
 * Fossil is consulted only when the filesystem reader cannot tell, through
 * vcs.cts, bounded by `DEFAULT_VCS_TIMEOUT_MS`, and never throws: a timeout or
 * spawn failure degrades to the lexical answer and is reported in `provenance`.
 *
 * The `.planning` ancestor walk (`walkUpForPlanning`) is the algorithm that
 * lived in `project-root.cts` (#1362, #1414, #1422, #2843, #4815, #5624, #5759),
 * moved here unchanged apart from the provenance tag it returns. It never
 * spawns fossil: `findProjectRoot` in `project-root.cts` still delegates to it
 * and is called per tool call from the isolation-sentinel hook.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-file-read.cjs is an export= CommonJS module
import configFileReadMod = require('./config-file-read.cjs');
import { execFossil as execFossilSeam, type SpawnResultOutput } from './shell-command-projection.cjs';
import { checkoutInfo as vcsCheckoutInfo, checkoutLayout, readCheckoutMarker, CHECKOUT_DB_NAMES } from './vcs.cjs';
import { requireSafePath, tryWithinRootLexical, PathAcceptance, type PathAcceptancePolicy } from './security.cjs';
const { readConfigFileBounded } = configFileReadMod;
/** Bound on the one fossil call a context resolution may make. */
export const DEFAULT_VCS_TIMEOUT_MS = 10_000;

const FIND_PROJECT_ROOT_MAX_DEPTH = 10;

/** `d` holds a fossil checkout database (no spawn). */
function hasCheckoutDb(d: string): boolean {
  return CHECKOUT_DB_NAMES.some((name) => fs.existsSync(d + path.sep + name));
}

export interface ProjectContextProvenance {
  readonly source: 'explicit' | 'ancestor' | 'workspace' | 'main-checkout' | 'none';
  /**
   * How the checkout facts were obtained (#6355): `filesystem` when read from
   * the checkout database and GSD's marker with no process started, `fossil`
   * when `fossil info` answered.
   */
  readonly layout: 'filesystem' | 'fossil';
  readonly reason: string;
  readonly degraded: boolean;
  readonly warnings: readonly string[];
}

export interface ProjectContext {
  /** Directory holding the `.planning` entry. */
  readonly projectRoot: string;
  /** Canonical (realpath) location of `.planning`. */
  readonly planningRoot: string;
  /** Top level of the checkout the process runs in. */
  readonly worktreeRoot: string;
  /** Top level of the main checkout (named by an executor checkout's GSD marker; else the checkout itself). */
  readonly repoRoot: string;
  /** Invariant: isLinkedWorktree ⇔ worktreeRoot !== repoRoot. */
  readonly isLinkedWorktree: boolean;
  readonly provenance: ProjectContextProvenance;
}

type ExecFossilFn = (args: string[], opts?: { cwd?: string; env?: Record<string, string>; timeout?: number }) => SpawnResultOutput;

export interface ResolveProjectContextOptions {
  /** `--project-dir`: replaces the start directory for every rule. */
  explicit?: string | null;
  deps?: {
    execFossil?: ExecFossilFn;
    fs?: { realpathSync?: (p: string) => string };
    /**
     * The filesystem reader of the checkout layout. Returns the facts, or
     * `null` when it cannot tell, which then goes to `execFossil`.
     * Default: `readCheckoutLayout`. Pass `() => null` to force the fossil path.
     */
    readCheckoutLayout?: (start: string) => CheckoutFacts | null;
  };
}

/** What the ancestor walk found, and how. `none` = nothing found; `root` is the start directory. */
export interface PlanningWalk {
  root: string;
  source: 'ancestor' | 'workspace' | 'none';
}

export function walkUpForPlanning(startDir: string): PlanningWalk {
  let resolvedStart: string;
  try {
    resolvedStart = path.resolve(startDir);
  } catch {
    return { root: startDir, source: 'none' };
  }

  const fsRoot = path.parse(resolvedStart).root;
  const home = os.homedir();
  let realHome: string | null = null;
  // A relative `$HOME` (`HOME=.`) would resolve against the process cwd and
  // make that directory count as `$HOME`; keep the spelled comparison for it.
  if (path.isAbsolute(home)) {
    try {
      realHome = fs.realpathSync.native(home);
    } catch {
      // no `$HOME` on disk: only the spelled comparison applies
    }
  }

  // #5624: the `$HOME` stop holds however `$HOME` or the walked path is
  // spelled. With `/home/me -> /data/me`, a cwd spelled `/data/me/...` (what
  // `process.cwd()` reports) never has `/home/me` as a parent, so comparing
  // spellings alone walked past `$HOME`. The isolation hooks resolve through
  // this function too, so they keep the same boundary (#3050).
  function isHome(d: string): boolean {
    if (d === home) return true;
    if (realHome === null) return false;
    try {
      return fs.realpathSync.native(d) === realHome;
    } catch {
      return false;
    }
  }

  // If startDir already contains .planning/, it IS the project root.
  try {
    const ownPlanningDir = resolvedStart + path.sep + '.planning';
    if (fs.existsSync(ownPlanningDir) && fs.statSync(ownPlanningDir).isDirectory()) {
      return { root: startDir, source: 'ancestor' };
    }
  } catch {
    // fall through
  }

  // #5624: started at `$HOME` itself, with no `.planning/` of its own, there is
  // nothing to walk: every ancestor is above `$HOME`.
  if (isHome(resolvedStart)) return { root: startDir, source: 'none' };

  // A `.planning` that is itself a symlink is a deliberate hop into a separate
  // tree (the documented "keep planning content out of the tracked repo"
  // convention: `.planning -> ~/.gsd-external-planning/<project>/`, its own
  // checkout). `fs.existsSync` DEREFERENCES `d`, so at `d ===
  // <the .planning symlink path>` it finds the EXTERNAL store's checkout DB, and
  // both isInsideCheckout/nearestCheckoutRoot misread it as a crossed nested-child-
  // repo boundary (#2843's guard). `fs.lstatSync` does not dereference its
  // final path component, so it answers "is `d` ITSELF a symlink" (#4815).
  //
  // Deliberately scoped to a symlink named `.planning`, NOT any symlinked
  // directory: a nested child repo reached through some other symlinked
  // ancestor is still a real repo boundary, and skipping it would reopen
  // #2843 through a different trigger.
  function isSymlinkedPlanningDir(d: string): boolean {
    if (path.basename(d) !== '.planning') return false;
    try {
      return fs.lstatSync(d).isSymbolicLink();
    } catch {
      return false;
    }
  }

  // Walk upward, mirroring isInsideCheckout from the CJS reference.
  function isInsideCheckout(candidateParent: string): boolean {
    let d = resolvedStart;
    while (d !== fsRoot) {
      try {
        if (!isSymlinkedPlanningDir(d) && hasCheckoutDb(d)) return true;
      } catch {
        // ignore
      }
      if (d === candidateParent) break;
      const next = path.dirname(d);
      if (next === d) break;
      d = next;
    }
    return false;
  }

  // #2843: nearest ancestor (including `from` itself) that holds a checkout DB,
  // bounded by `upTo` (exclusive). Returns the checkout root, or null if none
  // exists before `upTo` / the filesystem root. Used to detect a NESTED child
  // repo whose root is strictly below a candidate ancestor `.planning/` — in
  // that case the caller's repo boundary sits between start and the ancestor,
  // so trusting the ancestor's `.planning/` would silently cross into a
  // different project. (No `fossil` subprocess — fs walk only, matching
  // isInsideCheckout's deliberate no-spawn contract.)
  function nearestCheckoutRoot(from: string, upTo: string): string | null {
    let d = from;
    while (d !== fsRoot) {
      if (d === upTo) break;
      try {
        if (!isSymlinkedPlanningDir(d) && hasCheckoutDb(d)) return d;
      } catch {
        // ignore
      }
      const next = path.dirname(d);
      if (next === d) break;
      d = next;
    }
    return null;
  }

  let dir = resolvedStart;
  let depth = 0;

  while (dir !== fsRoot && depth < FIND_PROJECT_ROOT_MAX_DEPTH) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    if (isHome(parent)) break;

    const parentPlanning = parent + path.sep + '.planning';
    let parentPlanningIsDir = false;
    try {
      parentPlanningIsDir = fs.existsSync(parentPlanning) && fs.statSync(parentPlanning).isDirectory();
    } catch {
      parentPlanningIsDir = false;
    }

    if (parentPlanningIsDir) {
      const configPath = parentPlanning + path.sep + 'config.json';
      let matched = false;
      try {
        // Bounded read (#5759): a FIFO/device/oversized config throws and is skipped like a
        // missing one. An absent file (null) becomes '' so JSON.parse throws into the same catch.
        const raw = readConfigFileBounded(configPath) ?? '';
        const config: unknown = JSON.parse(raw);
        if (config && typeof config === 'object') {
          const cfg = config as Record<string, unknown>;
          const subReposValue =
            cfg['sub_repos'] ??
            (cfg['planning'] && typeof cfg['planning'] === 'object'
              ? (cfg['planning'] as Record<string, unknown>)['sub_repos']
              : undefined);
          const subRepos = Array.isArray(subReposValue) ? (subReposValue as unknown[]) : [];
          if (subRepos.length > 0) {
            const relPath = path.relative(parent, resolvedStart);
            const topSegment = relPath.split(path.sep)[0];
            if (subRepos.includes(topSegment)) {
              return { root: parent, source: 'workspace' };
            }
          }
          if (cfg['multiRepo'] === true && isInsideCheckout(parent)) {
            matched = true;
          }
        }
      } catch {
        // config.json missing or unparseable — fall through to checkout heuristic.
      }
      if (matched) return { root: parent, source: 'ancestor' };
      // Heuristic (3): parent has .planning/ and we're inside a fossil checkout.
      // Before returning, check if any further ancestor has sub_repos that explicitly
      // claims our startDir — explicit sub_repos config takes precedence over the
      // implicit checkout signal. (#1422)
      if (isInsideCheckout(parent)) {
        // #2843: do NOT cross a checkout boundary. If the caller is inside its
        // OWN nested repo whose root is strictly below `parent`, trusting
        // `parent`'s .planning/ would silently resolve to a DIFFERENT project.
        // isInsideCheckout only proved SOME checkout DB exists between start and parent;
        // verify that checkout is parent's own (or absent between), not a nested
        // child repo. If nearestCheckoutRoot finds a checkout strictly below parent,
        // the boundary is crossed — fall through (do not return parent).
        if (nearestCheckoutRoot(resolvedStart, parent) !== null) {
          dir = parent;
          depth += 1;
          continue;
        }
        // Lookahead: walk ancestors above `parent` to find a sub_repos claim.
        let ancestor = path.dirname(parent);
        let ancestorDepth = 0;
        while (ancestor !== fsRoot && !isHome(ancestor) && ancestorDepth < FIND_PROJECT_ROOT_MAX_DEPTH) {
          const ancestorPlanning = ancestor + path.sep + '.planning';
          try {
            if (fs.existsSync(ancestorPlanning) && fs.statSync(ancestorPlanning).isDirectory()) {
              const ancestorConfig = ancestor + path.sep + '.planning' + path.sep + 'config.json';
              const rawA = readConfigFileBounded(ancestorConfig) ?? ''; // #5759: bounded; '' makes JSON.parse throw into the catch
              const cfgA = JSON.parse(rawA) as Record<string, unknown>;
              const subReposValueA =
                cfgA['sub_repos'] ??
                (cfgA['planning'] && typeof cfgA['planning'] === 'object'
                  ? (cfgA['planning'] as Record<string, unknown>)['sub_repos']
                  : undefined);
              const subReposA = Array.isArray(subReposValueA) ? (subReposValueA as unknown[]) : [];
              if (subReposA.length > 0) {
                const relPathA = path.relative(ancestor, resolvedStart);
                const topSegmentA = relPathA.split(path.sep)[0];
                if (subReposA.includes(topSegmentA)) {
                  return { root: ancestor, source: 'workspace' };
                }
              }
            }
          } catch {
            // ignore — config missing or unparseable, keep walking
          }
          const nextAncestor = path.dirname(ancestor);
          if (nextAncestor === ancestor) break;
          ancestor = nextAncestor;
          ancestorDepth += 1;
        }
        return { root: parent, source: 'ancestor' };
      }
    }

    dir = parent;
    depth += 1;
  }

  // Heuristic (4): nearest ancestor .planning/ — last resort before fallback.
  // Runs only after heuristics (1)–(3) have been exhausted without a match,
  // ensuring sub_repos / multiRepo / checkout-based resolution always wins when
  // applicable. Walks upward again within the same FIND_PROJECT_ROOT_MAX_DEPTH
  // bound; returns the nearest ancestor directory that contains a .planning/
  // subdirectory so config resolves correctly when invoked from a plain
  // descendant of a single-repo project. (#1414)
  let dir2 = resolvedStart;
  let depth2 = 0;
  while (dir2 !== fsRoot && depth2 < FIND_PROJECT_ROOT_MAX_DEPTH) {
    const parent2 = path.dirname(dir2);
    if (parent2 === dir2) break;
    try {
      const candidatePlanning = parent2 + path.sep + '.planning';
      if (fs.existsSync(candidatePlanning) && fs.statSync(candidatePlanning).isDirectory()) {
        // #2843: do not cross a checkout boundary. If the caller is inside its
        // own nested repo (a checkout strictly below parent2), parent2's .planning/
        // belongs to a DIFFERENT project — keep walking is wrong; stop and fall
        // through to the startDir fallback instead of silently resolving to the
        // ancestor project. (Reached only when no .git exists anywhere in the
        // chain per the triage, but guard defensively.)
        if (nearestCheckoutRoot(resolvedStart, parent2) !== null) {
          break;
        }
        return { root: parent2, source: 'ancestor' };
      }
    } catch {
      // ignore fs errors and continue walking
    }
    if (isHome(parent2)) break;
    dir2 = parent2;
    depth2 += 1;
  }

  return { root: startDir, source: 'none' };
}
// ─── Checkout facts ───────────────────────────────────────────────────────────

export interface CheckoutFacts {
  worktreeRoot: string;
  repoRoot: string;
  reason: string;
  degraded: boolean;
  warnings: string[];
}

const FOSSIL_TIMED_OUT_WARNING =
  'fossil timed out while resolving the project context; roots fall back to the start directory';
const FOSSIL_UNAVAILABLE_WARNING =
  'fossil could not be run while resolving the project context; roots fall back to the start directory';
const FOSSIL_ERROR_WARNING =
  'fossil failed while resolving the project context; roots fall back to the start directory';

function lexicalFacts(start: string, reason: string, degraded: boolean, warnings: string[]): CheckoutFacts {
  return { worktreeRoot: start, repoRoot: start, reason, degraded, warnings };
}

/**
 * The checkout facts for `start`, read from the filesystem with no process
 * started (#6355 budget): the nearest checkout database (`.fslckout` /
 * `_FOSSIL_`) and the GSD executor marker naming the main checkout. Null
 * only when the reader cannot tell (an unreadable start), which goes to fossil.
 */
export function readCheckoutLayout(start: string): CheckoutFacts | null {
  try {
    fs.statSync(start);
  } catch {
    return null;
  }
  const layout = checkoutLayout(start);
  if (layout === null) return lexicalFacts(start, 'not_checkout', false, []);
  return { worktreeRoot: layout.worktreeRoot, repoRoot: layout.repoRoot, reason: 'ok', degraded: false, warnings: [] };
}

function readFossilFacts(start: string, execFossil: ExecFossilFn): CheckoutFacts {
  const info = vcsCheckoutInfo(start, { exec: execFossil, timeout: DEFAULT_VCS_TIMEOUT_MS });
  if (!info.ok) {
    if (!info.indeterminate) return lexicalFacts(start, 'not_checkout', false, []);
    if (/timed out/i.test(info.reason)) return lexicalFacts(start, 'fossil_timed_out', true, [FOSSIL_TIMED_OUT_WARNING]);
    if (/ENOENT|spawn|exit 127/i.test(info.reason)) return lexicalFacts(start, 'fossil_unavailable', true, [FOSSIL_UNAVAILABLE_WARNING]);
    return lexicalFacts(start, 'fossil_error', true, [FOSSIL_ERROR_WARNING]);
  }
  const worktreeRoot = info.value.root;
  const marker = readCheckoutMarker(worktreeRoot);
  return { worktreeRoot, repoRoot: marker ? marker.main : worktreeRoot, reason: 'ok', degraded: false, warnings: [] };
}

function sameCheckout(a: string, b: string, realpath: (p: string) => string): boolean {
  if (a === b) return true;
  try {
    return realpath(a) === realpath(b);
  } catch {
    return false;
  }
}

export function resolveProjectContext(startDir: string, opts: ResolveProjectContextOptions = {}): ProjectContext {
  const execFossil = opts.deps?.execFossil ?? execFossilSeam;
  const layoutReader = opts.deps?.readCheckoutLayout ?? readCheckoutLayout;
  const realpath = opts.deps?.fs?.realpathSync ?? fs.realpathSync.native;
  const explicit = opts.explicit ? path.resolve(opts.explicit) : null;
  const start = explicit ?? path.resolve(startDir);

  // #6355: the filesystem answers first and no process is started. A layout
  // the reader does not recognise goes to git, as every layout did before.
  const fromFilesystem = layoutReader(start);
  const layout: ProjectContextProvenance['layout'] = fromFilesystem === null ? 'fossil' : 'filesystem';
  const facts = fromFilesystem ?? readFossilFacts(start, execFossil);
  const isLinkedWorktree = !sameCheckout(facts.worktreeRoot, facts.repoRoot, realpath);

  let projectRoot = start;
  let source: ProjectContextProvenance['source'] = 'none';
  if (explicit) {
    projectRoot = explicit;
    source = 'explicit';
  } else {
    const walked = walkUpForPlanning(start);
    if (walked.source !== 'none') {
      projectRoot = walked.root;
      source = walked.source;
    } else if (isLinkedWorktree) {
      const fromMain = walkUpForPlanning(facts.repoRoot);
      if (fromMain.source !== 'none') {
        projectRoot = fromMain.root;
        source = 'main-checkout';
      }
    }
  }

  const lexicalPlanning = path.join(projectRoot, '.planning');
  let planningRoot = lexicalPlanning;
  try {
    planningRoot = realpath(lexicalPlanning);
  } catch {
    // no `.planning` on disk (source: none) or unreadable: the lexical path stands
  }

  const provenance: ProjectContextProvenance = Object.freeze({
    source,
    layout,
    reason: facts.reason,
    degraded: facts.degraded,
    warnings: Object.freeze([...facts.warnings]),
  });
  return Object.freeze({
    projectRoot,
    planningRoot,
    worktreeRoot: facts.worktreeRoot,
    repoRoot: facts.repoRoot,
    isLinkedWorktree,
    provenance,
  });
}

/** `candidate` relative to `root` when it sits strictly inside it, else null. A child named `..x` is inside. */
function relativeInside(root: string, candidate: string): string | null {
  const inside = tryWithinRootLexical(candidate, root);
  if (inside === null) return null;
  const rel = path.relative(root, inside);
  return rel === '' ? null : rel;
}

/**
 * #6820 (ADR-4908 §3): a planning artifact is contained against the root its
 * content really lives in. Under the `gsd-planning-out-of-repo.md` layout
 * (`.planning -> ../<repo>-planning`) the realpath of `.planning/phases/...`
 * sits outside `ctx.projectRoot`, so a path that is lexically under the
 * project's `.planning` entry (or already under the store's own root) is checked
 * against `ctx.planningRoot`; anything else keeps the project-root containment
 * under the caller's `policy`. Both checks go through `requireSafePath`, so a
 * traversal or a symlink that leaves the chosen root is still refused.
 *
 * Returns the contained path and how it is shown back to the caller
 * (project-relative, `.planning/...` for the store).
 */
export function requirePlanningArtifactPath(
  ctx: ProjectContext,
  filePath: string,
  label: string,
  policy: PathAcceptancePolicy = PathAcceptance.AbsoluteInsideRoot,
): { resolved: string; display: string } {
  const lexical = path.resolve(ctx.projectRoot, filePath);
  const entryDir = path.join(ctx.projectRoot, '.planning');
  const viaEntry = relativeInside(entryDir, lexical);
  if (viaEntry !== null) {
    // The `.planning` entry itself is the containment base: requireSafePath realpaths base and candidate
    // alike, so a `.planning` symlinked into a separate store contains `.planning/phases/...`, and `resolved`
    // is spelled by the same realpath as the old project-root check (a caller that makes it relative to the
    // project root, complete-session's commit path, was written against that spelling). `ctx.planningRoot`
    // comes from `realpathSync.native`, which on Windows expands an 8.3 temp name the JS realpath keeps.
    const resolved = requireSafePath(viaEntry, entryDir, label, PathAcceptance.RelativeOnly);
    return { resolved, display: path.join('.planning', viaEntry) };
  }
  const viaStore = relativeInside(ctx.planningRoot, lexical);
  if (viaStore !== null) {
    const resolved = requireSafePath(viaStore, ctx.planningRoot, label, PathAcceptance.RelativeOnly);
    return { resolved, display: path.join('.planning', viaStore) };
  }
  const resolved = requireSafePath(filePath, ctx.projectRoot, label, policy);
  return { resolved, display: path.relative(ctx.projectRoot, resolved) };
}

/**
 * #6821 (ADR-4908 §3): a verb that runs fossil takes the resolved ProjectContext, not a
 * directory string. A caller still holding only a path fails here with a TypeError
 * naming the verb, rather than running fossil in whatever root the string happened to name.
 * The single owner of that check for every migrated verb.
 */
export function requireProjectContext(ctx: unknown, verb: string): asserts ctx is ProjectContext {
  const candidate = ctx as Partial<ProjectContext> | null | undefined;
  if (
    candidate === null || typeof candidate !== 'object' ||
    typeof candidate.worktreeRoot !== 'string' || typeof candidate.projectRoot !== 'string' ||
    candidate.provenance === null || typeof candidate.provenance !== 'object'
  ) {
    throw new TypeError(`${verb}: a ProjectContext is required (resolveProjectContext); got ${typeof ctx}`);
  }
}
