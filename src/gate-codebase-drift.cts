/**
 * `check verify-codebase-drift` as a gate module (#5219, epic #5056, ADR-5057 §4 closing arm C): it
 * returns a `GateResult`; the command router formats it. Imports no io module and performs no direct
 * console/stdout/stderr write (ESLint-enforced).
 *
 * The `drift` capability's gate at `execute:wave:post`. It diffs the checkout's current check-in against
 * the check-in `.planning/codebase/STRUCTURE.md` was last mapped at (`last_mapped_commit`, stamped by
 * `stamp-codebase-map`) and reports structural change the map does not describe (`detectDrift`,
 * `drift.cjs`). Non-blocking unless the drift crosses the configured threshold (`block` = the drift
 * library's `actionRequired`).
 *
 * Dispatched gate, payload exit mode (see `gate-schema-drift.cts`): a blocking verdict is exit 0 and
 * "could not look" is exit 69 (#5170).
 *
 * Non-blocking contract: a throw anywhere yields a non-blocking `unreadable` verdict, never a crash.
 *
 * Argv after the verb: none.
 */

import fs from 'node:fs';
import path from 'node:path';
import { gateVerdict, gateUnreadable } from './gate-verdict.cjs';
import type { GateResult } from './gate-verdict.cjs';
import { readWorkflowConfigValue } from './gate-config.cjs';
import * as vcs from './vcs.cjs';
import { resolveRuntime } from './runtime-slash.cjs';
import { requireProjectContext } from './project-context.cjs';
import type { ProjectContext } from './project-context.cjs';
/** The router names the gate's context type through this module: it may not import project-context itself. */
export type { ProjectContext };
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- onboard-projection.cjs is an export= CommonJS module
import onboardProjectionMod = require('./onboard-projection.cjs');
// drift.cjs is a pure library that imports no gate or verify module, so it is loaded at the top.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- drift.cjs is an export= CommonJS module
import driftModule = require('./drift.cjs');
const drift = driftModule as unknown as Record<string, unknown>;

/**
 * A mapped-commit stamp must be a hex artifact id (abbreviated to at least 7, or a full SHA1 / SHA3
 * hash) before fossil sees it. A symbolic name (`current`, `trunk`), a shorter abbreviation and an
 * option-shaped value (`--batch`) are not baselines: each is routed to `unresolvable-mapped-commit`,
 * so no stamp can reach `fossil whatis` / `fossil diff` as anything but a hash.
 */
const HEX_OBJECT_ID_RE = /^[0-9a-f]{7,64}$/i;

const { planningDir, planningRoot } = planningWorkspace;
const { REQUIRED_CODEBASE_MAP_FILES } = onboardProjectionMod;

/**
 * A generated document is read only when it is a regular file (symlinks followed) no larger than
 * this: a FIFO would block the gate forever and a huge file would exhaust memory.
 */
const MAX_DOCUMENT_BYTES = 1048576;

function readDocument(file: string): string {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('not a regular file');
  if (st.size > MAX_DOCUMENT_BYTES) throw new Error(`larger than ${MAX_DOCUMENT_BYTES} bytes`);
  return fs.readFileSync(file, 'utf-8');
}

/**
 * The drift gates' fixed non-answer payload; `skip` is a documented "nothing to compare", `unreadable`
 * is "could not look" (#5170) and exits UNAVAILABLE. Both keep the non-blocking payload.
 */
function nonAnswer(reason: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    // Uniform gate contract: block = action_required (false when skipped).
    block: false,
    skipped: true,
    reason,
    action_required: false,
    directive: 'none',
    elements: [],
    ...extra,
  };
}

function skipped(reason: string, extra: Record<string, unknown> = {}): GateResult {
  return gateVerdict('skip', false, nonAnswer(reason, extra));
}

function unreadable(reason: string, extra: Record<string, unknown> = {}): GateResult {
  return gateUnreadable(false, nonAnswer(reason, extra));
}

function runCodebaseDriftGate(ctx: ProjectContext): GateResult {
  // ADR-4908 §3: fossil runs in the checkout the process is in; `.planning` and config resolve from the project root.
  const vcsCwd = ctx.worktreeRoot;
  const projectRoot = ctx.projectRoot;
  const codebaseDir = path.join(planningDir(ctx), 'codebase');
  const structurePath = path.join(codebaseDir, 'STRUCTURE.md');

  let structureMd: string;
  try {
    structureMd = readDocument(structurePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return skipped('no-structure-md');
    }
    return unreadable('cannot-read-structure-md: ' + (err instanceof Error ? err.message : String(err)));
  }

  const lastMapped = (drift['readMappedCommit'] as (p: string) => string | null)(structurePath);

  const headProbe = vcs.headId(vcsCwd);
  if (!headProbe.ok) {
    return skipped('not-a-checkout');
  }
  const head = headProbe.value;

  // #3418: an absent or unresolvable baseline means NO COMPARISON IS POSSIBLE. It is neither zero
  // drift nor total drift: diffing against an empty baseline read every file as added and reported
  // maximum drift on every run, so a stale map looked the same as a fresh one.
  if (!lastMapped) {
    return skipped('no-mapped-commit', { last_mapped_commit: null });
  }
  // A stamp that is not a hex artifact id is not a baseline (a symbolic name such as `current` would
  // "resolve" and diff against the wrong check-in; an option-shaped value must never reach fossil): same
  // arm as a stamp fossil cannot resolve, and no fossil call is made with it.
  if (!HEX_OBJECT_ID_RE.test(lastMapped)) {
    return unreadable('unresolvable-mapped-commit', { last_mapped_commit: lastMapped });
  }
  // A stamp the repository cannot resolve to a check-in (a different repository, a shunned artifact, or
  // a file or other non-check-in artifact): the map claims a baseline this repository cannot see, so it
  // could not look (#5170). Distinct from 'no-mapped-commit', which is a re-map.
  const baseProbe = vcs.resolveCheckin(vcsCwd, lastMapped);
  if (!baseProbe.ok) {
    return unreadable('unresolvable-mapped-commit', { last_mapped_commit: lastMapped });
  }
  const base = baseProbe.value;

  const diff = vcs.diffRange(vcsCwd, base, head);
  if (!diff.ok) {
    return unreadable('diff-failed');
  }

  // #3418: GSD's own planning artifacts are not codebase structure. The map-codebase check-in carries
  // `.planning/codebase/*.md` along with the stamp, so without this filter the next run would report the
  // map's own documents as new directories. Derived from planningRoot(), not a literal.
  //
  // Fossil reports checkout-root-relative paths, so a project below the root needs the `sub/` prefix.
  // That prefix comes from the checkout (relativePrefix: forward slashes, trailing slash, empty at the
  // root), taken at `projectRoot` so both halves of `planningPrefix` derive from the same spelling of the
  // directory (#6878: mixing producers put `..` chains into the relative path on Windows).
  const prefixProbe = vcs.relativePrefix(projectRoot);
  const repoPrefix = prefixProbe.ok ? prefixProbe.value : '';
  const planningPrefix = repoPrefix + path.relative(projectRoot, planningRoot(ctx)).split(path.sep).join('/') + '/';
  const isPlanningArtifact = (file: string): boolean => file.split('\\').join('/').startsWith(planningPrefix);

  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  // Fossil prints paths unquoted and reports a rename as DELETED old + ADDED new.
  for (const { status, path: file } of diff.value) {
    if (isPlanningArtifact(file)) continue;
    if (status === 'ADDED') added.push(file);
    else if (status === 'DELETED') deleted.push(file);
    else modified.push(file);
  }

  // Every generated document is territory the map describes, so all seven are
  // read (the one owner of the names is REQUIRED_CODEBASE_MAP_FILES).
  // STRUCTURE.md was read above; an unreadable other document is omitted and
  // named rather than sinking the whole check, and an absent one is simply
  // not part of this map (a `--fast` map writes four of the seven).
  const documents: Record<string, string> = {};
  const documentsRead: string[] = [];
  const documentsUnreadable: string[] = [];
  for (const name of REQUIRED_CODEBASE_MAP_FILES) {
    if (name === 'STRUCTURE.md') {
      documents[name] = structureMd;
      documentsRead.push(name);
      continue;
    }
    try {
      documents[name] = readDocument(path.join(codebaseDir, name));
      documentsRead.push(name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') documentsUnreadable.push(name);
    }
  }

  // loadConfig() returns a flattened object — there is no nested `workflow`
  // key. Read the workflow-scoped keys through the quiet gate-config reader (the dot-path
  // resolver `config-get workflow.*` shares: workstream config first, then the project
  // root's; a missing or malformed config is "key absent", nothing is printed).
  const configuredThreshold = readWorkflowConfigValue(ctx, 'workflow.drift_threshold').value;
  const threshold =
    Number.isInteger(configuredThreshold) && (configuredThreshold as number) >= 1
      ? (configuredThreshold as number)
      : 3;
  const action = readWorkflowConfigValue(ctx, 'workflow.drift_action').value === 'auto-remap' ? 'auto-remap' : 'warn';

  const driftResult = (drift['detectDrift'] as (opts: unknown) => Record<string, unknown>)({
    addedFiles: added,
    modifiedFiles: modified,
    deletedFiles: deleted,
    documents,
    threshold,
    action,
    runtime: resolveRuntime(projectRoot),
  });

  const actionRequired = !!driftResult['actionRequired'];
  // Paths are attacker-controlled (they come from the repository); the raw values stay
  // in the library result, the CLI JSON carries display-safe renderings and
  // a bounded withheld list with its true size alongside.
  const display = drift['displaySafePath'] as (p: string) => string;
  const WITHHELD_LIST_CAP = 50;
  const withheldAll = (driftResult['withheldPaths'] as string[] | undefined) || [];
  const elementsRaw = (driftResult['elements'] as { category: string; path: string }[] | undefined) || [];
  const isSkipped = !!driftResult['skipped'];
  const payload = {
    // Uniform gate contract: block = action_required.
    block: actionRequired,
    skipped: isSkipped,
    reason: driftResult['reason'] || null,
    action_required: actionRequired,
    directive: driftResult['directive'],
    spawn_mapper: !!driftResult['spawnMapper'],
    affected_paths: driftResult['affectedPaths'] || [],
    withheld_paths: withheldAll.slice(0, WITHHELD_LIST_CAP).map((p) => display(p)),
    withheld_count: withheldAll.length,
    documents_read: documentsRead,
    documents_unreadable: documentsUnreadable,
    elements: elementsRaw.map((e) => ({ category: e.category, path: display(e.path) })),
    threshold,
    action,
    last_mapped_commit: lastMapped,
    message: driftResult['message'] || '',
  };
  // #5170: the drift was detected over fewer documents than the map has. A BLOCKING verdict stands
  // (more documents could only add territory the map describes); anything else was computed from
  // evidence the gate never saw and is `unreadable` (exit UNAVAILABLE), never a clean pass or skip.
  return actionRequired
    ? gateVerdict('block', true, payload)
    : documentsUnreadable.length > 0
      ? gateUnreadable(false, payload)
      : gateVerdict(isSkipped ? 'skip' : 'pass', false, payload);
}

export function evaluateCodebaseDriftGate(input: {
  ctx: ProjectContext | undefined;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}): GateResult {
  // A non-context argument is a caller bug, not a "could not look" condition: it throws before the
  // non-blocking wrapper so it cannot be reported as an `unreadable` verdict.
  requireProjectContext(input.ctx, 'check verify-codebase-drift');
  // Non-blocking contract: a throw anywhere yields the non-blocking payload; the exit status says
  // "could not look" (#5170) rather than a clean exit 0.
  try {
    return runCodebaseDriftGate(input.ctx);
  } catch (err) {
    return unreadable('exception: ' + (err && err instanceof Error ? err.message : String(err)));
  }
}
