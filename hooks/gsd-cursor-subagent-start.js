#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// gsd-cursor-subagent-start.js — Cursor subagentStart hook (ADR-1239 / #2089,
// isolation guard #3045)
//
// Cursor invokes this script when a subagent session starts.
// Protocol: JSON from Cursor on stdin; JSON response on stdout.
//
// Input schema (cursor subagentStart) — Cursor's hooks contract is a COMMON
// envelope shared by every hook, PLUS event-specific fields layered on top
// (cursor.com/docs/hooks, "Reference > Common schema"). A prior version of
// this comment documented only the envelope and omitted the event-specific
// fields entirely — that omission is exactly what caused #3045's isolation
// guard work to stall on a false schema conflict, so every field below is
// still read defensively (assume any of them may be absent/malformed):
//   Common envelope (all hooks): conversation_id, generation_id, model,
//     model_id, model_params, hook_event_name, cursor_version,
//     workspace_roots (array of paths), user_email, transcript_path.
//     (Some fields are omitted for app-lifecycle hooks; this script's own
//     prior comment listed session_id/is_background_agent instead of
//     model_id/model_params — the exact set observed is not guaranteed.)
//   subagentStart-specific additions: subagent_id, subagent_type, task,
//     parent_conversation_id, tool_call_id, subagent_model,
//     is_parallel_worker, git_branch (optional).
//
// Output schema (cursor subagentStart):
//   { additional_context?: string, permission?: "allow"|"deny", user_message?: string }
//   "ask" is NOT a supported permission value for subagentStart — Cursor
//   treats it as "deny". This script only ever emits "allow" (by omitting
//   `permission`, preserving the pre-#3045 output shape) or an explicit
//   "deny" with `user_message`.
//
// Behaviour:
//   - Injects a brief GSD state reminder so subagents (planner, executor,
//     verifier) have the current phase context (unchanged since #2587).
//   - (#3045, Fossil port) denies spawning a GSD executor subagent when this
//     project's dispatch isolation resolves to "harness-worktree" unless the
//     dispatch's `task` pins it, with the `<checkout path="…">` block, to an
//     executor checkout GSD created (`gsd_run checkout create`) whose
//     `.gsd-checkout.json` names THIS workspace root's main checkout. Cursor's
//     own `--worktree` is git-only and cannot isolate a Fossil project.
//   - Fails open on a payload it cannot parse; isolation resolution and the
//     pin check fail CLOSED for a harness-worktree GSD project (#3050).

// Cursor docs: https://cursor.com/docs/hooks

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
const { allow } = require('./lib/hook-exit.js');
const { readConfigFileBounded, projectConfigPath, globalDefaultsPath } = require('./lib/config-read.js');

// Workspace resolution is shared across the Cursor hooks (#2587) — see
// hooks/lib/cursor-workspace.js. Staged next to these scripts by
// writeCursorHooksJson so the require always resolves post-install.
const { resolveStatePath } = require('./lib/cursor-workspace.js');
const { readSentinel, isGsdRoleName, displayAgentName, isExecutorDispatch, EXECUTOR_SUBAGENT_TYPES, VALID_ISOLATION, extractDispatchIdentifiers, sentinelAppliesToDispatch, agedNoneGovernsDispatch, buildSentinelDiscard } = require('./lib/isolation-sentinel.js');
const { REASON_CODE, remedyFor, composeRemedyText, describeSentinelDiscard, describePinFailure, PIN_HOWTO } = require('./lib/isolation-deny-reason.js');
const { evaluateCheckoutPin } = require('./lib/checkout-containment.js');
// #3582: gsd-core/bin/lib/*.cjs (vcs.cjs, runtime-name-policy.cjs,
// capability-registry.cjs — required below, inside evaluateRootIsolation and
// resolveFallbackIsolation) are tsc build artifacts (ADR-457), absent on a raw
// install that never ran `npm run build:lib`. Self-heal once, in
// evaluateRootIsolation, before any of those requires run. This module itself
// depends on nothing under ./lib.
const { ensureRuntimeBuild, RuntimeBuildError } = require('../gsd-core/bin/ensure-runtime-build.cjs');

const MSG_PRESENT =
  'GSD: Subagent session started — review .planning/STATE.md for the current phase and any blockers before acting.';
const MSG_ABSENT =
  'GSD: Subagent session started — no .planning/ workflow found.';

// GSD's Cursor agent artifacts install with `destSubpath: "agents"`,
// `prefix: "gsd-"`, flat nesting, via the `convertClaudeAgentToCursorAgent`
// converter, and `hostIntegration.dispatch.namedDispatch === true`
// (gsd-core/bin/lib/capability-registry.cjs, runtimes.cursor) — i.e. Cursor
// dispatches named subagents by their real agent name, identically to
// Claude. So GSD's executor surfaces as subagent_type === "gsd-executor" on
// Cursor too, the same identifier hooks/gsd-agent-isolation-guard.js checks
// for on Claude. EXECUTOR_SUBAGENT_TYPES is imported above from
// hooks/lib/isolation-sentinel.js, the single definition shared with the Claude hook.

/**
 * Resolve every non-empty string entry of `workspace_roots` — ALL checkout
 * paths Cursor is operating on for this hook invocation, not just the first.
 *
 * #3045 security review (finding 1): a multi-root Cursor workspace whose
 * FIRST root is a non-GSD directory (or an isolated worktree) and whose
 * SECOND root is the GSD project in the primary checkout must still be
 * caught — every root is a directory the dispatched subagent can reach and
 * write to, regardless of position. `hooks/lib/cursor-workspace.js` already
 * established the "scan every root" precedent for its own (different)
 * purpose; this is a parallel scan for isolation applicability, not a
 * duplicate of that module's single-root-resolution job (it resolves ONE
 * root to report state-file presence; this resolves the full set to decide
 * whether ANY of them is an unconsented write target).
 *
 * Cursor runs hooks with cwd set to its own config dir (~/.cursor), NOT the
 * workspace (hooks/lib/cursor-workspace.js), so `workspace_roots` is the
 * only reliable source for "what directories is this dispatch actually in".
 *
 * #3045 MINOR: a RELATIVE entry is rejected (`path.isAbsolute`), not merely
 * accepted-and-hoped — every downstream consumer (`.planning/config.json`
 * existence check, the checkout readers) joins/resolves
 * it against whatever the CURRENT PROCESS cwd happens to be, which for this
 * hook is Cursor's own config dir (~/.cursor per the comment above), NOT the
 * workspace. A relative root would therefore resolve against the wrong
 * directory and — because a wrong/nonexistent `.planning/config.json` path
 * reads as "not a GSD project" — silently ALLOW a dispatch this guard should
 * have evaluated (fail OPEN). Filtering it out here instead makes it "not a
 * resolvable workspace root", which degrades the SAME way (allow, step 2 of
 * resolveIsolationDecision's applicability list) but for the honest reason.
 */
function getWorkspaceRoots(data) {
  const roots = Array.isArray(data.workspace_roots) ? data.workspace_roots : [];
  return roots.filter((r) => typeof r === 'string' && r.length > 0 && path.isAbsolute(r));
}

/**
 * Decide whether to deny this subagentStart. Returns
 * `{ action: 'allow' } | { action: 'deny', reason: string }`. A deny whose reason names the type also
 * carries `agentName` (its `displayAgentName`); it stays on the internal decision: `main()` prints a fixed
 * set of fields to Cursor.
 *
 * Applicability (must positively determine all of the following to deny —
 * otherwise allow):
 *   1. the dispatch is not confidently a NON-executor dispatch (a present,
 *      non-empty `subagent_type` outside EXECUTOR_SUBAGENT_TYPES that
 *      `isExecutorDispatch` (hooks/lib/isolation-sentinel.js) does not classify
 *      as an executor dispatch, #6213, short-circuits to allow before any
 *      isolation resolution runs — mirrors hooks/gsd-agent-isolation-guard.js,
 *      and matters here specifically: an unreadable config must never deny a
 *      dispatch this guard was never going to enforce against),
 *   2. a workspace root is resolvable from `workspace_roots`,
 *   3. that root is a GSD project (`.planning/config.json` exists there),
 *   4. the resolved dispatch isolation is `harness-worktree`,
 *   5. the dispatch is an executor dispatch (`isExecutorDispatch`: gsd-executor,
 *      a type a dispatch record names as its routed executor, or a dispatch
 *      carrying the canonical `[gsd:dispatch ...]` marker and whose type is not
 *      a GSD role (a GSD role returns before the record scan); or
 *      `subagent_type` is missing/malformed — see the cannot-determine case
 *      below),
 *   6. the dispatch is NOT pinned to an executor checkout of this root's main
 *      checkout (evaluateCheckoutPin, hooks/lib/checkout-containment.js).
 *
 * No workspace root at all degrades to allow (step 2), mirroring
 * hooks/gsd-agent-isolation-guard.js's own "not a GSD project → allow"
 * branch: project-existence is the gate that makes fail-closed apply in the
 * first place, so being unable to even locate a candidate project is not
 * itself a fail-closed trigger — it is the same "not a GSD project" shape
 * that guard already treats as inert.
 *
 * Two DISTINCT fail-closed ("cannot determine") reasons per #3050's lesson
 * that a guard which cannot verify must not answer "safe" — both scoped to
 * "GSD project resolved to harness-worktree", never to a dispatch already
 * confirmed to be a non-executor:
 *   - this project's dispatch-isolation configuration cannot be read/resolved
 *     (registry require/parse failure, or config.json unreadable),
 *   - `subagent_type` is missing or not a usable non-empty string on a
 *     dispatch this guard could not rule out as an executor.
 *
 * Isolation resolution (#3045 BLOCKER fix, see hooks/lib/isolation-sentinel.js):
 * prefers the workflow's own PERSISTED per-dispatch decision (the sentinel
 * `record-dispatch-isolation` writes) over re-deriving a host CAPABILITY from
 * the registry. `none`/`orchestrator-worktree` from a fresh sentinel ALLOW
 * immediately — sequential/orchestrator-managed dispatch is legitimate. An
 * absent/stale sentinel falls back to `resolveFallbackIsolation` (registry +
 * `workflow.use_worktrees`, runtime resolved GSD_RUNTIME env >
 * .planning/config.json `runtime` key > 'cursor'). The default is
 * confidently "cursor" here — UNLIKE hooks/gsd-agent-isolation-guard.js's own
 * fallback, which must treat "no explicit signal" as cannot-determine
 * because that hook installs across every `hostIntegration.hooksSurface ===
 * 'settings-json'` runtime — because THIS script only ever runs as Cursor's
 * own subagentStart hook; there is no other host it could be executing
 * under, so defaulting to 'cursor' is a confirmed fact of the execution
 * context, not a guess (#3045 MINOR — this note replaces a prior comment
 * that inaccurately claimed to "mirror" runtime-slash.cjs's resolveRuntime,
 * which defaults to 'claude'; the two intentionally diverge).
 *
 * #3045 security review (finding 1): applicability step 2 above now means
 * "a workspace root is resolvable", plural — resolveIsolationDecision
 * evaluates EVERY entry of `workspace_roots` via evaluateRootIsolation() and
 * denies on the first one that fails. `subagent_type` is still resolved
 * exactly once, up front, before any root is touched, and a non-gsd-executor
 * type is classified once across every root with `isExecutorDispatch` (a
 * record in one root can name it); applicability step 1 stays a single check,
 * not per-root — an unreadable config on one root must never even be
 * attempted for a confirmed non-executor dispatch.
 */
function resolveIsolationDecision(data, { clock = Date } = {}) {
  const subagentType = data.subagent_type;
  const isConfirmedNonExecutor = typeof subagentType === 'string'
    && subagentType.length > 0
    && !EXECUTOR_SUBAGENT_TYPES.has(subagentType);
  let roots = getWorkspaceRoots(data);
  const preReadByRoot = new Map();
  // #3045 SECURITY F2: best-effort plan/phase extraction from this
  // dispatch's own `task` text (Cursor carries the same prompt content the
  // Claude Agent() dispatch does — see extractDispatchIdentifiers), so a
  // fresh sentinel that disagrees with THIS dispatch is treated as
  // inapplicable rather than trusted.
  const dispatchIds = extractDispatchIdentifiers(data.task);
  if (isConfirmedNonExecutor) {
    // #6213: a plan's `agent_hint` routes it to a hinted executor. isExecutorDispatch classifies it
    // (a record naming the type, or the canonical dispatch marker); a classified dispatch follows
    // gsd-executor's enforcement path. Every other non-executor stays allowed.
    // The dispatch is classified ONCE across every root (a record in one root can name the type); once
    // classified, every root is evaluated exactly as for gsd-executor, so a root without its own
    // record is not narrowed away.
    // A GSD role (gsd-verifier, gsd-planner, ...) is never an executor dispatch: skip the record scan.
    if (isGsdRoleName(subagentType)) return { action: 'allow' };
    const classified = roots.some((root) => {
      try {
        fs.accessSync(path.join(root, '.planning', 'config.json'), fs.constants.F_OK);
      } catch {
        return false;
      }
      const read = readSentinel(root, { clock, dispatchIds });
      preReadByRoot.set(root, read);
      return isExecutorDispatch(subagentType, read, dispatchIds, { clock });
    });
    if (!classified) roots = [];
  }
  if (roots.length === 0) return { action: 'allow' };

  for (const root of roots) {
    const verdict = evaluateRootIsolation(root, subagentType, { clock, dispatchIds, task: data.task, sentinel: preReadByRoot.get(root) || null });
    if (verdict.action === 'deny') return verdict;
  }
  return { action: 'allow' };
}

// ─── #3897 rung 2: per-install runtime marker, single canonical owner ────────
// bin/install.js writes `<install>/gsd-core/.gsd-runtime` beside VERSION for
// every runtime install (#2297); this hook ships at `<install>/hooks/`, so the
// marker is the `gsd-core` sibling of this file's own directory. Previously
// this hook held its own private reader/cache (one of four #3897 found); it
// now delegates to the single canonical owner, `src/runtime-slash.cts`
// (compiled to gsd-core/bin/lib/runtime-slash.cjs), reached through
// `ensureRuntimeBuild()` like the other compiled-lib requires in this file
// (`scripts/lint-hooks-runtime-build-seam.cjs`).
function readInstallRuntimeMarker() {
  try {
    ensureRuntimeBuild();
    const runtimeSlash = require('../gsd-core/bin/lib/runtime-slash.cjs');
    return runtimeSlash.readInstallRuntimeMarker();
  } catch {
    // Unbuilt runtime library, or any other failure reaching the canonical
    // owner — "no signal from this rung", never a resolution failure.
    return null;
  }
}

// Test seam — forwards to the canonical owner's seam so this hook and
// runtime-slash.cjs always share one cache (#3897 rung 2). Spawned-hook tests
// (fresh process, no marker) are unaffected.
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
 * Conservative fallback resolution used when the #3045 sentinel is absent or
 * stale for `root`: re-derive isolation from the registry CAPABILITY, gated
 * by `workflow.use_worktrees` (config-schema key confirmed present in
 * gsd-core/bin/shared/config-schema.manifest.json's validKeys, so it survives
 * loadConfig's whitelist; read directly from the raw config.json here, same
 * side-effect-free approach cmdConfigGet itself uses).
 *
 * #3045 MAJOR fix ("Cursor residual false-deny"): previously defaulted
 * confidently to 'cursor' whenever no `GSD_RUNTIME`/config.json `runtime`
 * signal existed, purely because this script only ever executes as Cursor's
 * OWN `subagentStart` hook — true of the PROCESS, but not evidence the
 * PROJECT itself declared an isolation requirement this guard can verify.
 * Combined with a stale/absent sentinel (outside `execute-phase`, after
 * `.gsd` cleanup, a phase running past the sentinel's staleness window, or a
 * base-check-degraded run whose sentinel went stale before a fresh one was
 * recorded), that default made every such `gsd-executor` dispatch resolve to
 * "harness-worktree" and then hard-DENY unless the session happened to be
 * isolated — a false-deny of
 * otherwise legitimate dispatches, unlike `hooks/gsd-agent-isolation-guard.js`,
 * which degrades an undeterminable runtime to inert (#3045 MAJOR 2). Aligned
 * here: an explicit signal is now required — `GSD_RUNTIME` > config.json
 * `runtime` key > the per-install `.gsd-runtime` marker (#3566) >
 * `~/.gsd/defaults.json` `runtime` (mirrors the Claude hook's
 * `resolveRuntimeIdentity`; `bin/install.js`'s `writeNonClaudeDefaults`
 * persists the installed runtime there for every non-Claude install,
 * including Cursor, so a REAL Cursor+GSD install still resolves confidently
 * — this only stops GUESSING 'cursor' for a project that never declared any
 * runtime signal at all).
 */
function resolveFallbackIsolation(root, configPath) {
  const { resolveRuntimeNameFromCandidates } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');
  const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');

  let runtimeId = resolveRuntimeNameFromCandidates(process.env.GSD_RUNTIME);
  const rawConfig = readConfigFileBounded(configPath, { required: true });
  const parsedConfig = JSON.parse(rawConfig);
  if (!runtimeId && parsedConfig && typeof parsedConfig === 'object' && 'runtime' in parsedConfig) {
    runtimeId = resolveRuntimeNameFromCandidates(parsedConfig.runtime) || null;
  }
  if (!runtimeId) {
    // #3566: the per-install marker, above the host-wide defaults — same fix as
    // hooks/gsd-agent-isolation-guard.js's resolveRuntimeIdentity. defaults.json
    // is host-wide and names whichever runtime installed LAST (#2840's poison);
    // the marker describes THIS install (written for every runtime since #2297).
    runtimeId = resolveRuntimeNameFromCandidates(readInstallRuntimeMarker()) || null;
  }
  if (!runtimeId) {
    try {
      // #5017: GSD_HOME when set and non-blank, else the home directory — the loader's rule.
      const defaultsPath = globalDefaultsPath();
      const defaultsParsed = JSON.parse(fs.readFileSync(defaultsPath, 'utf-8'));
      if (defaultsParsed && typeof defaultsParsed === 'object' && 'runtime' in defaultsParsed) {
        runtimeId = resolveRuntimeNameFromCandidates(defaultsParsed.runtime) || null;
      }
    } catch {
      // Absent/unreadable ~/.gsd/defaults.json — no signal, fall through.
    }
  }
  if (!runtimeId) {
    // No explicit signal anywhere confirms this project resolved
    // harness-worktree — degrade to inert rather than guess 'cursor'.
    return 'none';
  }

  const runtimeEntry = runtimes != null ? runtimes[runtimeId] : null;
  const declared = runtimeEntry?.runtime?.hostIntegration?.dispatch?.isolation ?? null;
  let declaredIsolation = (typeof declared === 'string' && VALID_ISOLATION.has(declared)) ? declared : 'none';

  if (declaredIsolation === 'harness-worktree' &&
      parsedConfig && typeof parsedConfig === 'object' && parsedConfig.workflow &&
      typeof parsedConfig.workflow === 'object' && parsedConfig.workflow.use_worktrees === false) {
    declaredIsolation = 'none';
  }

  return declaredIsolation;
}

/**
 * Applicability + isolation verdict for a SINGLE workspace root. Returns
 * `{ action: 'allow' } | { action: 'deny', reason: string }`. Extracted from
 * resolveIsolationDecision (#3045 finding 1) so every root in a multi-root
 * workspace runs the identical check.
 */
function evaluateRootIsolation(root, subagentType, { clock = Date, dispatchIds = null, task = null, sentinel: preRead = null } = {}) {
  const configPath = projectConfigPath(root);
  let isGsdProject;
  try {
    fs.accessSync(configPath, fs.constants.F_OK);
    isGsdProject = true;
  } catch {
    isGsdProject = false;
  }
  if (!isGsdProject) return { action: 'allow' };

  // #3582: self-heal the compiled runtime library BEFORE any of its four
  // downstream requires (resolveFallbackIsolation's two and vcs.cjs — reached only
  // below this point). Checked separately from the
  // sentinel/fallback try block below so a build failure surfaces its own
  // actionable RuntimeBuildError message rather than being folded into the
  // generic "could not read or resolve ... configuration" deny reason (the
  // #3050 misreport this issue exists to fix). Still fails closed either way.
  try {
    ensureRuntimeBuild();
  } catch (err) {
    return {
      action: 'deny',
      reason:
        `GSD subagent isolation guard: cannot resolve this project's dispatch-isolation ` +
        `configuration because the GSD runtime library failed to self-build. ` +
        `${err instanceof RuntimeBuildError ? err.message : String(err && err.message || err)} ` +
        `Refusing to allow this subagent to spawn until the runtime library is built — a guard ` +
        `that cannot verify must not answer "safe" (#3050).`,
      reasonCode: REASON_CODE.RUNTIME_BUILD_FAILED,
      sentinelDiscarded: null,
    };
  }

  // #3045 BLOCKER fix: a fresh sentinel is authoritative for THIS dispatch's
  // actual resolved isolation — see the doc comment above.
  // #3045 SECURITY F2: a fresh sentinel that names a DIFFERENT plan/phase
  // than this dispatch is not applicable to it — fall through to the
  // conservative fallback exactly as a stale sentinel would.
  // Hoisted (readSentinel never throws) so the "present, fresh, but did not
  // apply" case (#4594 row 15) can be reported on every deny path below
  // instead of silently discarded.
  // #6213: the hinted-executor pre-check's read is passed through so match and enforcement agree.
  const sentinel = preRead || readSentinel(root, { clock, dispatchIds, subagentType });
  const applies = sentinelAppliesToDispatch(sentinel, dispatchIds);
  const sentinelDiscarded = buildSentinelDiscard(sentinel, dispatchIds);

  let declaredIsolation;
  const fromRecord = (sentinel.present && !sentinel.stale && applies) ||
    (sentinel.present && sentinel.stale && agedNoneGovernsDispatch(sentinel, dispatchIds, { clock }));
  try {
    // #5479: an aged recorded `none` for this dispatch's phase keeps governing it — the same predicate,
    // and so the same verdicts, as the Claude guard (hooks/gsd-agent-isolation-guard.js).
    declaredIsolation = (sentinel.present && !sentinel.stale && applies)
      ? sentinel.isolation
      : (sentinel.present && sentinel.stale && agedNoneGovernsDispatch(sentinel, dispatchIds, { clock }))
        ? 'none'
        : resolveFallbackIsolation(root, configPath);
  } catch {
    return {
      action: 'deny',
      reason:
        `GSD subagent isolation guard: could not read or resolve this project's ` +
        `dispatch-isolation configuration ('.planning/config.json' exists under "${root}"). ` +
        `Refusing to allow this subagent to spawn without being able to verify whether ` +
        `isolation is required — a guard that cannot verify must not answer "safe" (#3050). ` +
        `Retry once the project configuration is readable.` +
        (sentinelDiscarded ? describeSentinelDiscard(sentinelDiscarded) : ''),
      reasonCode: REASON_CODE.CONFIG_UNREADABLE,
      sentinelDiscarded,
    };
  }

  if (declaredIsolation !== 'harness-worktree') return { action: 'allow' };

  // isConfirmedNonExecutor already excluded "present, non-empty, unrecognized
  // string" above — reaching here means subagentType is gsd-executor, a
  // dispatch isExecutorDispatch classified, or missing/malformed (cannot rule it out).
  if (typeof subagentType !== 'string' || subagentType.length === 0) {
    return {
      action: 'deny',
      reason:
        `GSD subagent isolation guard: this project's dispatch isolation resolves to ` +
        `"harness-worktree", but the subagentStart payload for this dispatch carries no usable ` +
        `subagent_type. Refusing to allow it to spawn without being able to confirm whether it ` +
        `is a GSD executor — a guard that cannot verify must not answer "safe" (#3050).` +
        (sentinelDiscarded ? describeSentinelDiscard(sentinelDiscarded) : ''),
      reasonCode: REASON_CODE.NO_SUBAGENT_TYPE,
      sentinelDiscarded,
    };
  }

  // The pin check (hooks/lib/checkout-containment.js evaluateCheckoutPin): filesystem reads only.
  const agentName = displayAgentName(subagentType);
  let vcs;
  try {
    vcs = require('../gsd-core/bin/lib/vcs.cjs');
  } catch (err) {
    return { action: 'deny', reason: `GSD subagent isolation guard: cannot verify the checkout subagent_type="${agentName}" is pinned to because the GSD runtime library is unavailable (${String(err && err.message || err)}). A guard that cannot verify must not answer "safe" (#3050).`, reasonCode: REASON_CODE.RUNTIME_BUILD_FAILED, sentinelDiscarded, agentName };
  }
  const verdict = evaluateCheckoutPin({ texts: [task], projectDir: root, vcs });
  if (verdict.ok) return { action: 'allow' };
  // #3045 MAJOR 3 / #4734: the registry fallback never demands isolation of a root in no checkout.
  if (verdict.code === 'project-not-checkout' && !fromRecord) return { action: 'allow' };
  const { reasonCode, text } = describePinFailure(verdict, `subagent_type="${agentName}" (workspace root "${root}")`);
  if (reasonCode === REASON_CODE.CHECKOUT_NOT_PINNED) {
    // #6028: the same remedy rule as hooks/gsd-agent-isolation-guard.js — a fresh recorded `none` that did not
    // apply to this dispatch is a recorded degrade, so "pin it to a checkout" is not the advice.
    return {
      action: 'deny',
      reason: `GSD subagent isolation guard: ${text}` + composeRemedyText(sentinelDiscarded, PIN_HOWTO),
      reasonCode,
      remedy: remedyFor(sentinelDiscarded),
      sentinelDiscarded,
      agentName,
    };
  }
  return {
    action: 'deny',
    reason: `GSD subagent isolation guard: ${text}` + (sentinelDiscarded ? describeSentinelDiscard(sentinelDiscarded) : ''),
    reasonCode,
    sentinelDiscarded,
    agentName,
  };
}

/* istanbul ignore next -- stdin adapter, exercised via spawnSync in tests */
function main() {
  let raw = '';
  const stdinTimeout = setTimeout(() => {
    allow(undefined);
  }, 10000);

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);

    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }

    // Resolve the state-reminder context ONCE, up front, so it can ride along
    // with EITHER outcome below (#3045 MINOR: a deny previously dropped this
    // reminder entirely — process.stdout.write for the deny branch returned
    // before the additional_context block ever ran — instead of preserving it
    // alongside the deny; the subagent still benefits from phase/blocker
    // context even when its dispatch is refused).
    let additionalContext = null;
    try {
      const statePath = resolveStatePath(raw);
      const statePresent = fs.existsSync(statePath);
      additionalContext = statePresent ? MSG_PRESENT : MSG_ABSENT;
    } catch {
      additionalContext = null;
    }

    if (data && typeof data === 'object') {
      let decision = { action: 'allow' };
      try {
        decision = resolveIsolationDecision(data);
      } catch {
        // Defense in depth only: every verify-and-deny path above has its own
        // explicit try/catch that resolves to a deny with a distinct reason.
        // Anything reaching here is an unexpected failure outside those paths
        // (e.g. malformed workspace_roots entries) — never crash the hook.
        decision = { action: 'allow' };
      }
      if (decision.action === 'deny') {
        const out = {
          permission: 'deny',
          user_message: decision.reason,
          reason_code: decision.reasonCode,
          remedy: decision.remedy ?? null,
          sentinel_discarded: decision.sentinelDiscarded ?? null,
        };
        if (additionalContext !== null) out.additional_context = additionalContext;
        process.stdout.write(JSON.stringify(out));
        return;
      }
    }

    process.stdout.write(JSON.stringify(additionalContext !== null ? { additional_context: additionalContext } : {}));
  });
}

if (require.main === module) {
  main();
}

// #3045 MAJOR ("clock seam is dead code" fix): exported so tests can
// `require()` this module and inject a `clock` (`{now(): number}`) directly
// per the repo's clock-seam convention, instead of racing real `Date.now()`
// across a spawned subprocess boundary.
module.exports = {
  resolveIsolationDecision,
  evaluateRootIsolation,
  resolveFallbackIsolation,
  getWorkspaceRoots,
  _setInstallRuntimeMarkerForTests,
};
