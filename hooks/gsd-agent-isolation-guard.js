#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// GSD Agent Isolation Dispatch Guard — PreToolUse hook (#3045, Fossil port)
//
// A harness cannot isolate a Fossil project (Claude Code's isolation="worktree"
// is git-only), so execute-phase creates each executor's checkout itself
// (`gsd_run checkout create`, a separate `fossil open` holding
// `.gsd-checkout.json` = {main, branch, plan}) and pins the Agent()/Task()
// dispatch to it with the prompt's `<checkout path="…">` block (or a host
// working-directory field, `tool_input.cwd`). Nothing but prose delivers that
// pin, so this hook HARD-BLOCKS (exit 2) an executor dispatch whose resolved
// isolation is harness-worktree unless the pinned directory is an executor
// checkout whose marker names THIS project's main checkout
// (hooks/lib/checkout-containment.js evaluateCheckoutPin, filesystem reads only).
// Deny reasons: not pinned, several pins, not a checkout, the main checkout
// itself, no marker, a marker naming another main (isolation-deny-reason.js).

// Applicability (all three positively determined, otherwise inert): a GSD
// project (`.planning/config.json` under cwd); resolved isolation
// harness-worktree; an executor dispatch (`isExecutorDispatch`,
// hooks/lib/isolation-sentinel.js, including #6213 hinted executors).
// Isolation comes from the workflow's fresh per-dispatch record (the sentinel)
// when one applies, else a conservative registry + config fallback (#3045
// BLOCKER). Fail-closed (#3050): a GSD project whose isolation cannot be
// resolved, or whose pin cannot be verified, is DENIED — "cannot determine"
// is not "no". Only an unparseable payload fails open (ON_CRASH, #3911).

'use strict';

// #5183: Node's on-disk compile cache, so later runs reuse V8's compiled code
// for unchanged modules. Only as the entry (a test require() is unaffected),
// skipped under V8 coverage, optional (Bun stubs it), and never fatal.
// NODE_DISABLE_COMPILE_CACHE (any value) turns it off.
if (require.main === module && !process.env.NODE_V8_COVERAGE) {
  try { require('node:module').enableCompileCache?.(); } catch { /* optimization only */ }
}

const fs = require('fs');
const path = require('path');
const { readSentinel, isGsdRoleName, displayAgentName, isExecutorDispatch, EXECUTOR_SUBAGENT_TYPES, VALID_ISOLATION, extractDispatchIdentifiers, sentinelAppliesToDispatch, agedNoneGovernsDispatch, buildSentinelDiscard } = require('./lib/isolation-sentinel.js');
const { REASON_CODE, remedyFor, composeRemedyText, describeSentinelDiscard, describePinFailure, PIN_HOWTO } = require('./lib/isolation-deny-reason.js');
const { evaluateCheckoutPin } = require('./lib/checkout-containment.js');
const { HOOK_ON_CRASH, allow, deny, crash } = require('./lib/hook-exit.js');
const { readConfigFileBounded, projectConfigPath, globalDefaultsPath } = require('./lib/config-read.js');

// Required at module top, alongside the other ./lib requires — NOT behind
// ensureRuntimeBuild() below. Terminating on a parse/timeout failure must
// never depend on the gitignored build artifacts this hook self-heals for
// its own registry lookups (#3911).
//
// This guard's outer catch (main(), below) has always exited 0 (fail open):
// that outer catch only covers payload PARSING failing before applicability
// could even be determined (malformed stdin JSON, etc.) — the guard's real
// fail-closed logic (a GSD project whose dispatch-isolation configuration
// cannot be verified) is handled separately, inside evaluateDispatch/
// resolveIsolationState, and already returns a 'block' decision through the
// normal exit-2 path rather than through this catch. So an unparseable
// payload has nothing to enforce; allowing it preserves today's behavior
// exactly.
const ON_CRASH = HOOK_ON_CRASH.ALLOW;
// #3582: gsd-core/bin/lib/*.cjs (runtime-name-policy.cjs, capability-registry.cjs
// below) are tsc build artifacts (ADR-457), gitignored and absent on a raw
// plugin-marketplace / git-clone install that never ran `npm run build:lib`.
// Self-heal before the first such require (resolveRegistryIsolation, below) —
// see ensureRuntimeBuild's own header for the full rationale. This module
// itself (gsd-core/bin/ensure-runtime-build.cjs) depends on nothing under
// ./lib, so requiring it here is always safe.
const { ensureRuntimeBuild, RuntimeBuildError } = require('../gsd-core/bin/ensure-runtime-build.cjs');

// EXECUTOR_SUBAGENT_TYPES (the executor-name Set) is imported above from
// hooks/lib/isolation-sentinel.js, the single definition shared with the Cursor hook.

// ─── #3897 rung 2: per-install runtime marker, single canonical owner ────────
// bin/install.js writes `<install>/gsd-core/.gsd-runtime` for EVERY runtime
// install (#2297), co-located with VERSION. Unlike `~/.gsd/defaults.json` —
// which is host-wide and names whichever runtime's install ran LAST, the exact
// leakage #2840's config.cjs change exists to prevent — the marker describes
// THIS install, which is the property runtime identity needs on a machine
// with 2+ runtimes. Previously this hook held its own private reader/cache
// (one of four #3897 found); it now delegates to the single canonical owner,
// `src/runtime-slash.cts` (compiled to gsd-core/bin/lib/runtime-slash.cjs),
// reached through `ensureRuntimeBuild()` like every other compiled-lib require
// in this file (`scripts/lint-hooks-runtime-build-seam.cjs`).
function readInstallRuntimeMarker() {
  try {
    ensureRuntimeBuild();
    const runtimeSlash = require('../gsd-core/bin/lib/runtime-slash.cjs');
    return runtimeSlash.readInstallRuntimeMarker();
  } catch {
    // Unbuilt runtime library, or any other failure reaching the canonical
    // owner — "no signal from this rung" (N4), never a resolution failure.
    return null;
  }
}

// Test seam for the marker rung — forwards to the canonical owner's seam so
// this hook and runtime-slash.cjs always share one cache (#3897 rung 2).
function _setInstallRuntimeMarkerForTests(value) {
  try {
    ensureRuntimeBuild();
    const runtimeSlash = require('../gsd-core/bin/lib/runtime-slash.cjs');
    runtimeSlash._setInstallRuntimeMarkerForTests(value);
  } catch {
    // Test-only seam; an unbuilt library here means the test itself will fail
    // downstream, which is a louder and more actionable signal than throwing here.
  }
}

/**
 * Resolve this project's declared `runtime` identity WITHOUT defaulting to
 * 'claude' when no explicit signal exists (#3045 MAJOR 2).
 *
 * `gsd-core/templates/config.json` — the actual scaffold used to write every
 * new project's config.json — ships with NO `runtime` key, so "no signal"
 * is the COMMON case, not a corner case. Previously this resolution silently
 * defaulted to 'claude' in that case, which meant every non-Claude runtime
 * that also installs this hook (any `hostIntegration.hooksSurface ===
 * 'settings-json'` runtime, not only Claude) had Claude's
 * `harnessIsolationFlag` ("isolation=\"worktree\"") demanded on its Agent()
 * -equivalent dispatch — a kwarg that runtime's own tool never accepts.
 *
 * Returns `{ runtimeId, confident }`. `confident` is true only when an
 * explicit signal exists (GSD_RUNTIME env override, a `runtime` key literally
 * present in config.json, the per-install `.gsd-runtime` marker, or a
 * `runtime` persisted to `~/.gsd/defaults.json` by the installer — see
 * below); false means "cannot determine" and callers must NOT silently
 * substitute 'claude' — see resolveRegistryIsolation.
 *
 * #3045 BLOCKER 2 fix: precedence is GSD_RUNTIME env > config.json `runtime`
 * key > `~/.gsd/defaults.json` `runtime`. The first two are unchanged; the
 * third is NEW — `bin/install.js`'s `writeNonClaudeDefaults` already persists
 * the installed runtime to `~/.gsd/defaults.json` for every non-Claude
 * runtime install (`defaults.runtime = runtime`, #2395), so this is real,
 * already-shipping data, not a new write. Before this fix, "no signal" was
 * the COMMON case for any project whose config.json was scaffolded from
 * `gsd-core/templates/config.json` (which ships with NO `runtime` key) and
 * whose session had no `GSD_RUNTIME` override — i.e. nearly every non-Claude
 * install, since Claude installs never reach `writeNonClaudeDefaults` at all
 * (`nativeModelAliases` short-circuits it) and therefore correctly still rely
 * on config.json/env. Reading the installer's own persisted signal makes
 * "confident" the common case instead.
 *
 * #3566: the per-install `.gsd-runtime` marker now sits BETWEEN config.json
 * and defaults.json. defaults.json is host-wide and names whichever runtime
 * installed LAST — on a 2-runtime machine that confidently resolves the WRONG
 * runtime (a Codex install's `runtime:"codex"` leaking into Claude projects),
 * and when the wrong runtime declares no harnessIsolationFlag the guard goes
 * silently inert. The marker describes THIS install (written for every
 * runtime since #2297), which is the source #2840's config.cjs change names
 * as correct. defaults.json stays as the final rung so single-runtime default
 * installs and pre-#2297 installs (no marker on disk) keep the #3045
 * BLOCKER 2 behavior.
 */
function resolveRuntimeIdentity(cwd, configPath, resolveRuntimeNameFromCandidates) {
  const envRuntime = resolveRuntimeNameFromCandidates(process.env.GSD_RUNTIME);
  if (envRuntime) return { runtimeId: envRuntime, confident: true };

  // A throw here (corrupt JSON, EISDIR, permission error) propagates to the
  // caller's catch as a resolution failure — this function only decides
  // "confident vs not", never resolution failure.
  const raw = readConfigFileBounded(configPath, { required: true });
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === 'object' && 'runtime' in parsed) {
    const configRuntime = resolveRuntimeNameFromCandidates(parsed.runtime);
    if (configRuntime) return { runtimeId: configRuntime, confident: true };
  }

  // #3566: the per-install marker, above the host-wide defaults — see the
  // block comment on readInstallRuntimeMarker. An empty/whitespace-only file
  // or an unknown value degrades exactly like the other rungs (no signal /
  // future-runtime tolerance via resolveRuntimeNameFromCandidates).
  const markerRuntime = resolveRuntimeNameFromCandidates(readInstallRuntimeMarker());
  if (markerRuntime) return { runtimeId: markerRuntime, confident: true };

  // #3045 BLOCKER 2: fall back to the installer-persisted default. Read
  // defensively — an absent/corrupt/non-object defaults.json is "no signal",
  // never a resolution failure (this function only ever throws for the
  // config.json read above, which the caller's catch already handles).
  try {
    // #5017: the store root is GSD_HOME when set and non-blank, else the home
    // directory — the config loader's rule (src/runtime-homes.cts resolveGsdHome).
    const defaultsPath = globalDefaultsPath();
    const defaultsRaw = fs.readFileSync(defaultsPath, 'utf-8');
    const defaultsParsed = JSON.parse(defaultsRaw);
    if (defaultsParsed && typeof defaultsParsed === 'object' && 'runtime' in defaultsParsed) {
      const defaultsRuntime = resolveRuntimeNameFromCandidates(defaultsParsed.runtime);
      if (defaultsRuntime) return { runtimeId: defaultsRuntime, confident: true };
    }
  } catch {
    // Absent or unreadable ~/.gsd/defaults.json — no signal, fall through.
  }

  return { runtimeId: null, confident: false };
}

/**
 * Resolve the registry-declared `harnessIsolationFlag` descriptor for
 * `runtimeId` — pure host-CAPABILITY lookup for the conservative fallback
 * path, which (like the scheduler's resolver) treats a harness-worktree host
 * declaring no flag as `none`. Returns `null` when the host declares none.
 */
function resolveHarnessFlag(runtimeId, runtimes) {
  const runtimeEntry = runtimes != null ? runtimes[runtimeId] : null;
  const declaredFlag = runtimeEntry?.runtime?.harnessIsolationFlag ?? null;
  return (typeof declaredFlag === 'string' && declaredFlag.length > 0) ? declaredFlag : null;
}

/**
 * Conservative fallback resolution used when the #3045 sentinel is absent or
 * stale: re-derive isolation from the registry CAPABILITY, gated by
 * `workflow.use_worktrees` (config-schema key confirmed present in
 * gsd-core/bin/shared/config-schema.manifest.json's validKeys, so it survives
 * loadConfig's whitelist; read directly from the raw config.json here — same
 * side-effect-free approach cmdConfigGet itself uses, not through loadConfig).
 *
 * MAJOR 2: when the runtime cannot be confidently determined (no GSD_RUNTIME
 * override, no `runtime` key in config.json — the common case, since the
 * project scaffold ships without one), this resolves to 'none' (inert)
 * rather than guessing 'claude' and demanding Claude's flag on a host that
 * may not even be Claude. Denying every dispatch on an undeterminable
 * runtime would repeat the exact false-positive class the #3045 BLOCKER
 * itself was — this is the fallback path only (the sentinel-fresh path above
 * already carries the workflow's own confirmed decision + flag, so this
 * degrades coverage only for dispatches that happen outside a GSD workflow
 * run, e.g. a manual Agent() call before any sentinel has been written).
 */
function resolveRegistryIsolation(cwd, configPath) {
  // #3582: self-heal the compiled runtime library BEFORE either require
  // below — this is the only reaching path to both (resolveRegistryIsolation
  // is the sole caller of each), so one call here covers both. Throws
  // RuntimeBuildError on an unbuildable tree; the caller (resolveIsolationState)
  // already wraps this whole function in try/catch and folds any error into
  // its fail-closed `error` result — evaluateDispatch below distinguishes a
  // RuntimeBuildError there so it surfaces this seam's actionable message
  // instead of being misreported as an unreadable config.json (#3050 lesson).
  ensureRuntimeBuild();
  const { resolveRuntimeNameFromCandidates } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');
  const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');

  const { runtimeId, confident } = resolveRuntimeIdentity(cwd, configPath, resolveRuntimeNameFromCandidates);
  if (!confident) {
    return { isolation: 'none', harnessFlag: null };
  }

  const runtimeEntry = runtimes != null ? runtimes[runtimeId] : null;
  const declared = runtimeEntry?.runtime?.hostIntegration?.dispatch?.isolation ?? null;
  let isolation = (typeof declared === 'string' && VALID_ISOLATION.has(declared)) ? declared : 'none';

  let harnessFlag = null;
  if (isolation === 'harness-worktree') {
    harnessFlag = resolveHarnessFlag(runtimeId, runtimes);
    if (harnessFlag === null) {
      // A host claiming harness isolation with no declared flag gives this
      // guard nothing to check for — degrade to 'none' rather than block on
      // an unspecifiable requirement.
      isolation = 'none';
    }
  }

  if (isolation === 'harness-worktree') {
    let useWorktrees = true;
    // #3972: the opt-out read shares the ONE owner every other
    // isolation-deciding surface uses — planning-workspace's
    // worktreesOptedOut ladder (scoped own-key wins; root inherited under
    // the GSD_WORKSTREAM gate; strict === false). A flat single-file read
    // here made a workstream-LOCAL opt-out invisible, so the sentinel-absent
    // fallback denied a sequential dispatch the config explicitly allowed.
    // Reached through ensureRuntimeBuild() like every other compiled-lib
    // require in this file (scripts/lint-hooks-runtime-build-seam.cjs); if
    // the library is unreachable the flat-root read below remains as the
    // degraded fallback — today's behavior, never worse.
    let ladderAnswered = false;
    try {
      ensureRuntimeBuild();
      const { worktreesOptedOutFrom } = require('../gsd-core/bin/lib/planning-workspace.cjs');
      useWorktrees = !worktreesOptedOutFrom(cwd);
      ladderAnswered = true;
    } catch {
      // Unbuilt runtime library or a ladder failure — fall through to the
      // legacy flat-root read (conservative: keep enforcing).
    }
    if (!ladderAnswered) {
      try {
        const raw = readConfigFileBounded(configPath, { required: true });
        const parsedCfg = JSON.parse(raw);
        if (parsedCfg && typeof parsedCfg === 'object' && parsedCfg.workflow &&
            typeof parsedCfg.workflow === 'object' && parsedCfg.workflow.use_worktrees === false) {
          useWorktrees = false;
        }
      } catch {
        // Unreadable config already propagated to the outer caller's catch
        // before this point in practice (resolveRuntimeIdentity reads it
        // first); tolerate defensively and keep the conservative (enforce)
        // default rather than silently disabling the guard.
      }
    }
    if (!useWorktrees) isolation = 'none';
  }

  // #4734: an isolated checkout can never be created in a directory that is
  // not inside a Fossil checkout — fossil's definitive "not within an open
  // check-out" answer. Demanding the isolation flag there blocked every
  // flag-less dispatch the moment the sentinel went stale, on a root where no
  // isolated checkout can exist. Degrade to 'none' exactly like the
  // use_worktrees opt-out above; the classification is owned by
  // `classifyCheckoutHead` (checkout-base-ref.cjs) — the same single owner
  // the base-check's degrade decision uses — and ambiguous or failed
  // resolutions (fossil timed out or could not run) keep the conservative
  // (enforce) default, matching that check's own fail-closed treatment.
  if (isolation === 'harness-worktree') {
    try {
      ensureRuntimeBuild();
      const { classifyCheckoutHead } = require('../gsd-core/bin/lib/checkout-base-ref.cjs');
      if (classifyCheckoutHead(cwd).status === 'definitive-absence') {
        isolation = 'none';
      }
    } catch {
      // Unbuilt or unreadable runtime library — keep the conservative
      // (enforce) default rather than silently disabling the guard, same
      // posture as the ladder fallback above.
    }
  }

  return { isolation, harnessFlag };
}

/**
 * Resolve this project's dispatch isolation mode, distinguishing three
 * outcomes:
 *   - { gsdProject: false }                        — not a GSD project, inert
 *   - { gsdProject: true, error: <Error> }          — cannot verify, DENY
 *   - { gsdProject: true, isolation, harnessFlag, decidedBy }  — resolved cleanly
 *     (decidedBy: 'record' for the workflow's own record, 'fallback' for the registry)
 *
 * `.planning/config.json` EXISTING (regardless of whether it can be read) is
 * the GSD-project signal, mirroring gsd-workflow-guard.js /
 * gsd-context-monitor.js. Any failure reading or parsing it, or requiring the
 * sibling registry/policy modules, after that point means "GSD project
 * present, isolation mode unknown" — folded into the DENY path rather than
 * silently defaulting to a mode that happens to look safe.
 *
 * #3045 BLOCKER fix: prefer the workflow's own PERSISTED per-dispatch
 * decision (the sentinel `record-dispatch-isolation` writes) over
 * re-deriving a host CAPABILITY from the registry. The registry's
 * harness-worktree entry means "this host CAN isolate", not "this dispatch
 * SHOULD be isolated" — sequential ISOLATION=none legitimately happens even
 * on a harness-worktree-capable host (project opt-out, per-plan submodule
 * intersection, #683/#3060 base-check auto-degrade). A fresh sentinel is
 * authoritative; an absent/stale one falls back to the conservative
 * registry+config check via resolveRegistryIsolation.
 *
 * `clock` is injectable for the sentinel-staleness check (repo clock-seam
 * convention); defaults to the real `Date`.
 *
 * `dispatchIds` (optional, `{plan, phase}`) is the identifiers extracted from
 * THIS dispatch's own prompt/description text (#3045 SECURITY F2 —
 * `extractDispatchIdentifiers` in `hooks/lib/isolation-sentinel.js`). When
 * supplied and a fresh sentinel disagrees with it on a shared identifier, the
 * sentinel is treated as NOT APPLICABLE to this dispatch (falls through to
 * the conservative registry+config fallback below) rather than trusted —
 * "a mismatch is 'no applicable sentinel', not an allow" (#3045 review).
 */
function resolveIsolationState(cwd, { clock = Date, dispatchIds = null, sentinel: preRead = null, subagentType = null } = {}) {
  const configPath = projectConfigPath(cwd);
  let projectExists;
  try {
    fs.accessSync(configPath, fs.constants.F_OK);
    projectExists = true;
  } catch {
    projectExists = false;
  }
  if (!projectExists) {
    return { gsdProject: false, isolation: null, harnessFlag: null, error: null, sentinelDiscarded: null };
  }

  // #6213: a caller that already read the record (the hinted-executor pre-check) passes that read
  // through, so the match decision and the enforcement below use the same record.
  const sentinel = preRead || readSentinel(cwd, { clock, dispatchIds, subagentType });
  // Hoisted so the "sentinel was present/fresh but did not apply" case below
  // (#4594 row 15 — Postel's-Law finding) can distinguish itself from
  // "absent"/"stale" without re-deriving applicability.
  const applies = sentinelAppliesToDispatch(sentinel, dispatchIds);
  // A fresh applicable record is authoritative. Its harness_flag no longer matters: a Fossil
  // dispatch is isolated by its checkout pin, which evaluateDispatch verifies (#3050: a recorded
  // harness-worktree with no flag still enforces, it never degrades to the registry's 'none').
  if (sentinel.present && !sentinel.stale && applies) {
    return { gsdProject: true, isolation: sentinel.isolation, harnessFlag: sentinel.harnessFlag || null, error: null, sentinelDiscarded: null, decidedBy: 'record' };
  }

  // #5479: a recorded sequential degrade (`none`) for THIS dispatch's phase keeps governing it after the
  // trust window. Without this, an executor that ran longer than SENTINEL_STALE_MS made the next
  // flag-less dispatch of the same phase fall back to the registry capability ("this host CAN
  // isolate") and be denied for a degrade the workflow legitimately recorded. The predicate only
  // loosens toward `none`, only for the phase the dispatch itself names, never for a future-dated
  // record (see agedNoneGovernsDispatch).
  if (sentinel.present && sentinel.stale && agedNoneGovernsDispatch(sentinel, dispatchIds, { clock })) {
    return { gsdProject: true, isolation: 'none', harnessFlag: null, error: null, sentinelDiscarded: null, decidedBy: 'record' };
  }

  // Sentinel absent, stale, or does not apply to this dispatch (F2 mismatch):
  // conservative fallback (#3045 finding — must still cover fail-closed case
  // (a): a project that opted out of worktrees entirely via
  // workflow.use_worktrees).
  //
  // #4594 row 15: a PRESENT, FRESH sentinel that simply does not apply to
  // THIS dispatch (identifiers disagree) is a distinct case from "absent" or
  // "stale" — record what was discarded so evaluateDispatch can name it in a
  // block reason instead of silently falling through to a registry-resolution
  // message that never mentions the sentinel existed.
  const sentinelDiscarded = buildSentinelDiscard(sentinel, dispatchIds);

  try {
    const { isolation, harnessFlag } = resolveRegistryIsolation(cwd, configPath);
    return { gsdProject: true, isolation, harnessFlag, error: null, sentinelDiscarded, decidedBy: 'fallback' };
  } catch (err) {
    return { gsdProject: true, isolation: null, harnessFlag: null, error: err, sentinelDiscarded };
  }
}

/**
 * Process one PreToolUse payload (already JSON-parsed) and return the
 * decision without touching stdin/stdout/process.exit — the exported,
 * directly-testable core of this hook's logic (#3045 MAJOR: "the clock seam
 * is dead code" fix). The stdin-driven script below is now a thin adapter
 * over this function so tests can `require()` it and inject a `clock`
 * (`{now(): number}`) directly per the repo's clock-seam convention, instead
 * of racing real `Date.now()` across a spawned subprocess boundary.
 *
 * Returns `{ action: 'allow' } | { action: 'block', reason: string, agentName: string }`; `agentName` is the
 * `displayAgentName` of the dispatched type (internal only: `main()` prints a fixed set of fields).
 */
function evaluateDispatch(data, { clock = Date } = {}) {
  if (!data || typeof data !== 'object') return { action: 'allow' };
  // #3045 MAJOR 1: accept both subagent-dispatch tool names. hooks.json's
  // matcher is "Agent|Task" (mirroring the repo's own PostToolUse
  // precedent) so this must match both, or it is silently inert on any
  // host/version whose subagent tool is named "Task".
  if (data.tool_name !== 'Agent' && data.tool_name !== 'Task') return { action: 'allow' };

  const toolInput = (data.tool_input && typeof data.tool_input === 'object') ? data.tool_input : {};
  const subagentType = toolInput.subagent_type;
  if (typeof subagentType !== 'string') return { action: 'allow' };

  const cwd = data.cwd || process.cwd();
  // #3045 SECURITY F2 / #4594: best-effort plan/phase extraction from this
  // dispatch's own text, so a fresh sentinel that disagrees with THIS
  // dispatch is treated as inapplicable rather than trusted. PROMPT FIRST:
  // `description` is short, model-authored free text that only carries usable
  // identity when the model happens to reproduce the dispatch template
  // verbatim, while the canonical `[gsd:dispatch phase="…" plan="…"]` marker
  // (or, failing that, the prose fallback) lives in the prompt body itself —
  // `description` is kept only as a fallback for a marker/prose match that
  // exists solely in it.
  const dispatchIds = extractDispatchIdentifiers(toolInput.prompt, toolInput.description);
  let preReadSentinel = null;
  if (!EXECUTOR_SUBAGENT_TYPES.has(subagentType)) {
    // #6213: a plan's `agent_hint` routes it to a hinted executor. isExecutorDispatch classifies it
    // (a record naming the type, or the canonical dispatch marker); once classified it follows
    // gsd-executor's enforcement path below. Every other non-executor stays allowed.
    // A GSD role (gsd-verifier, gsd-planner, ...) is never an executor dispatch: skip the record scan.
    if (isGsdRoleName(subagentType)) return { action: 'allow' };
    try {
      fs.accessSync(path.join(cwd, '.planning', 'config.json'), fs.constants.F_OK);
    } catch {
      return { action: 'allow' };
    }
    preReadSentinel = readSentinel(cwd, { clock, dispatchIds });
    if (!isExecutorDispatch(subagentType, preReadSentinel, dispatchIds, { clock })) {
      return { action: 'allow' };
    }
  }

  const state = resolveIsolationState(cwd, { clock, dispatchIds, sentinel: preReadSentinel, subagentType });

  if (!state.gsdProject) return { action: 'allow' };

  if (state.error) {
    // #3582: a missing/unbuildable compiled runtime library (RuntimeBuildError,
    // thrown by ensureRuntimeBuild in resolveRegistryIsolation) is a DIFFERENT,
    // actionable failure from an unreadable/unparsable config.json — surface
    // its own message instead of misreporting it as the generic
    // "could not read or resolve ... configuration" text (the exact #3050
    // misreport this issue exists to fix). Both cases still fail closed
    // (block); only the message differs.
    const isBuildFailure = state.error instanceof RuntimeBuildError;
    const reason = isBuildFailure
      ? `Agent isolation guard: cannot resolve this project's dispatch-isolation ` +
        `configuration because the GSD runtime library failed to self-build. ` +
        `${state.error.message} Refusing to dispatch subagent_type="${displayAgentName(subagentType)}" until ` +
        `the runtime library is built — a guard that cannot verify must not answer "safe" ` +
        `(#3050).`
      : `Agent isolation guard: could not read or resolve this project's dispatch-isolation ` +
        `configuration ('.planning/config.json' under '${cwd}'). Refusing to dispatch ` +
        `subagent_type="${displayAgentName(subagentType)}" without being able to verify whether isolation is ` +
        `required — a guard that cannot verify must not answer "safe" (#3050). Retry once the ` +
        `project configuration is readable.`;
    const reasonCode = isBuildFailure ? REASON_CODE.RUNTIME_BUILD_FAILED : REASON_CODE.CONFIG_UNREADABLE;
    const fullReason = state.sentinelDiscarded ? reason + describeSentinelDiscard(state.sentinelDiscarded) : reason;
    return { action: 'block', reason: fullReason, reasonCode, sentinelDiscarded: state.sentinelDiscarded, agentName: displayAgentName(subagentType) };
  }

  if (state.isolation !== 'harness-worktree') return { action: 'allow' };
  return evaluatePin(toolInput, cwd, subagentType, state);
}

/**
 * The harness-worktree verdict: the dispatch must be pinned to an executor checkout of this
 * project (hooks/lib/checkout-containment.js evaluateCheckoutPin). The checkout readers are
 * compiled (gsd-core/bin/lib/vcs.cjs), reached through the build seam; an unbuildable library
 * denies with the seam's own message (#3582), never allows.
 */
function evaluatePin(toolInput, cwd, subagentType, state) {
  const agentName = displayAgentName(subagentType);
  const discardNote = state.sentinelDiscarded ? describeSentinelDiscard(state.sentinelDiscarded) : '';
  let vcs;
  try {
    ensureRuntimeBuild();
    vcs = require('../gsd-core/bin/lib/vcs.cjs');
  } catch (err) {
    const reason =
      `Agent isolation guard: cannot verify the checkout subagent_type="${agentName}" is pinned to because ` +
      `the GSD runtime library is unavailable. ${err && err.message ? err.message : String(err)} A guard that cannot ` +
      `verify must not answer "safe" (#3050).` + discardNote;
    return { action: 'block', reason, reasonCode: REASON_CODE.RUNTIME_BUILD_FAILED, sentinelDiscarded: state.sentinelDiscarded, agentName };
  }
  const verdict = evaluateCheckoutPin({ fields: [toolInput.cwd], texts: [toolInput.prompt], projectDir: cwd, vcs });
  if (verdict.ok) return { action: 'allow' };
  // #4734: the registry fallback never demands isolation of a project in no checkout; a record does.
  if (verdict.code === 'project-not-checkout' && state.decidedBy === 'fallback') return { action: 'allow' };
  const { reasonCode, text } = describePinFailure(verdict, `subagent_type="${agentName}"`);
  if (reasonCode === REASON_CODE.CHECKOUT_NOT_PINNED) {
    // #6028: a fresh recorded `none` that did not apply means the pin was deliberately absent (a degrade);
    // advising "pin it" there is the action the degrade refused as unsafe.
    const reason = `Agent isolation guard: ${text}` + composeRemedyText(state.sentinelDiscarded, PIN_HOWTO);
    return { action: 'block', reason, reasonCode, remedy: remedyFor(state.sentinelDiscarded), sentinelDiscarded: state.sentinelDiscarded, agentName };
  }
  return { action: 'block', reason: `Agent isolation guard: ${text}` + discardNote, reasonCode, sentinelDiscarded: state.sentinelDiscarded, agentName };
}

/* istanbul ignore next -- stdin adapter, exercised via spawnSync in tests */
function main() {
  let input = '';
  const stdinTimeout = setTimeout(() => allow(undefined), 3000);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);
    try {
      const data = JSON.parse(input);
      const decision = evaluateDispatch(data);
      if (decision.action === 'block') {
        const out = {
          decision: 'block',
          reason: decision.reason,
          reason_code: decision.reasonCode,
          remedy: decision.remedy ?? null,
          sentinel_discarded: decision.sentinelDiscarded ?? null,
        };
        // Kimi feeds stderr (not stdout) back to the model on exit 2.
        deny(out, decision.reason);
      }
      allow(undefined);
    } catch {
      // Silent fail — never block valid tool calls due to hook errors
      // (malformed payload, etc.). This is distinct from resolveIsolationState's
      // internal error handling, which DOES deny — this outer catch only
      // covers payload parsing before applicability could even be determined.
      // ON_CRASH is declared ALLOW at module top: this preserves today's
      // exit(0) fail-open behavior exactly (#3911).
      crash(ON_CRASH, undefined);
    }
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  evaluateDispatch,
  evaluatePin,
  resolveIsolationState,
  resolveRuntimeIdentity,
  resolveHarnessFlag,
  resolveRegistryIsolation,
  _setInstallRuntimeMarkerForTests,
};
