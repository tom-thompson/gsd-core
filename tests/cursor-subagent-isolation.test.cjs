'use strict';

/**
 * gsd-cursor-subagent-start.js — Cursor subagentStart isolation guard (#3045)
 *
 * Seam: hooks/gsd-cursor-subagent-start.js (Cursor `subagentStart` hook,
 * spawned with a JSON payload on stdin, exactly as Cursor's hook bus invokes
 * it). This file covers the NEW isolation-enforcement behavior added
 * alongside the pre-existing #2587 workspace-reminder behavior (that
 * reminder is covered separately by tests/fix-2587-cursor-hook-workspace-roots.test.cjs
 * and is asserted here only where it interacts with the new guard).
 *
 * Fossil port: a harness-worktree executor dispatch must be PINNED, by a
 * `<checkout path="…">` block in `task`, to an executor checkout whose
 * `.gsd-checkout.json` names the workspace root's main checkout.
 *
 * Output contract differs from hooks/gsd-agent-isolation-guard.js's Claude
 * contract ({decision:'block'} + exit 2): this hook always exits 0 and
 * communicates via stdout JSON {permission, user_message} — asserted
 * precisely below because getting this wrong means the guard silently never
 * blocks.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup: cleanupDir, runGsdTools } = require('./helpers.cjs');
const { SENTINEL_RELATIVE_PATH, SENTINEL_STALE_MS } = require('../hooks/lib/isolation-sentinel.js');
const { REASON_CODE, REMEDY } = require('../hooks/lib/isolation-deny-reason.js');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { toLegacyResult } = require('./helpers/git-fixture.cjs');
const {
  createFossilRepo, openCheckout, writeFile, commitAll, cleanupFossilRepo,
} = require('./helpers/fossil-repo.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');

const FOSSIL_SKIP = skipUnless('fossil');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-cursor-subagent-start.js');

/**
 * Write a #3045 dispatch-isolation sentinel under `dir` (mirrors what
 * `gsd-tools.cjs record-dispatch-isolation` writes). `writtenAt` defaults to
 * "now" (fresh); pass an explicit past timestamp to construct a stale one.
 */
function writeSentinel(dir, { isolation, harnessFlag = null, phase = null, plan = null, writtenAt = Date.now() }) {
  const p = path.join(dir, SENTINEL_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ isolation, harness_flag: harnessFlag, phase, plan, written_at: writtenAt }));
}

function runHook(payload, extraEnv = {}) {
  const env = { ...process.env };
  delete env.GSD_RUNTIME;
  delete env.CURSOR_CONFIG_DIR;
  Object.assign(env, extraEnv);
  // A home override comes from isolatedEnv(): it sets HOME and USERPROFILE together (os.homedir() reads USERPROFILE on
  // Windows) and blanks GSD_HOME, which the defaults store reads as "use HOME" (#5017). Keep the two keys deleted above unset.
  // The wrapper starts from process.env, so ambient GSD_* still reaches the hook: isolatedEnv's stripping does not apply here.
  for (const key of ['GSD_RUNTIME', 'CURSOR_CONFIG_DIR']) if (env[key] === '') delete env[key];
  return toLegacyResult(runNode([HOOK_PATH], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    cwd: require('node:os').tmpdir(),
    env,
  }));
}

function subagentPayload(workspaceRoots, overrides = {}) {
  return {
    hook_event_name: 'subagentStart',
    conversation_id: 'conv-1',
    generation_id: 'gen-1',
    workspace_roots: workspaceRoots,
    subagent_id: 'sub-1',
    subagent_type: 'gsd-executor',
    task: 'do the thing',
    parent_conversation_id: 'conv-0',
    tool_call_id: 'call-1',
    subagent_model: 'auto',
    is_parallel_worker: false,
    ...overrides,
  };
}

/** Fixtures keyed by the checkout path the tests use, so cleanup(dir) removes the whole fixture root. */
const FIXTURES = new Map();

function cleanup(dir) {
  const fx = FIXTURES.get(dir);
  if (fx) {
    FIXTURES.delete(dir);
    cleanupFossilRepo(fx);
  } else {
    cleanupDir(dir);
  }
}

/** A real Fossil repository whose main checkout holds a committed .planning/config.json. Returns the checkout path. */
function makeFossilProject(prefix, configContent) {
  const fx = createFossilRepo({ prefix });
  writeFile(fx, '.planning/config.json', configContent);
  commitAll(fx, 'initial commit', ['.planning/config.json']);
  FIXTURES.set(fx.main, fx);
  return fx.main;
}

/** Open an executor checkout of `project` named `name`; `marker` overrides its .gsd-checkout.json (null = none). */
function makeExecutorCheckout(project, name, marker) {
  const fx = FIXTURES.get(project);
  const dir = openCheckout(fx, name);
  const body = marker === undefined ? { main: fx.main, branch: 'gsd/x', plan: null } : marker;
  if (body !== null) fs.writeFileSync(path.join(dir, '.gsd-checkout.json'), JSON.stringify(body));
  return dir;
}

const pinTask = (dir) => `Execute the plan.\n<checkout path="${dir}" branch="gsd/x">`;

describe('gsd-cursor-subagent-start.js: isolation guard applicability (#3045)', { skip: FOSSIL_SKIP }, () => {
  let harnessProject; // real Fossil checkout, config resolves to harness-worktree (default 'cursor')
  let linkedCheckout; // an executor checkout of harnessProject (marker names harnessProject)
  let noneProject; // config.json { runtime: 'windsurf' } -> resolves to 'none'
  let orchestratorEnvProject; // exercised via GSD_RUNTIME=codex -> 'orchestrator-worktree'
  let noGsdDir; // no .planning at all
  let unreadableConfigProject; // config.json is a directory (EISDIR)

  before(() => {
    // #3045 MAJOR fix ("Cursor residual false-deny"): the fallback resolver
    // no longer defaults confidently to 'cursor' when config.json carries no
    // `runtime` key (see hooks/gsd-cursor-subagent-start.js's
    // resolveFallbackIsolation doc comment) — an explicit signal is now
    // required. This fixture intentionally declares one so the REST of this
    // describe block still exercises a properly-configured Cursor+GSD
    // project resolving harness-worktree, not the newly-inert unconfigured
    // case (covered separately below).
    harnessProject = makeFossilProject('gsd-cs-harness-', JSON.stringify({ runtime: 'cursor' }));
    linkedCheckout = makeExecutorCheckout(harnessProject, 'linked');
    noneProject = makeFossilProject('gsd-cs-none-', JSON.stringify({ runtime: 'windsurf' }));
    orchestratorEnvProject = makeFossilProject('gsd-cs-orch-', JSON.stringify({}));

    noGsdDir = createTempDir('gsd-cs-nogsd-');

    unreadableConfigProject = createTempDir('gsd-cs-unreadable-');
    fs.mkdirSync(path.join(unreadableConfigProject, '.planning', 'config.json'), { recursive: true });
  });

  after(() => {
    cleanup(harnessProject);
    cleanup(noneProject);
    cleanup(orchestratorEnvProject);
    cleanup(noGsdDir);
    cleanup(unreadableConfigProject);
  });

  test('unpinned dispatch (harness-worktree) + executor -> DENY, checkout_not_pinned, pin remedy', () => {
    const r = runHook(subagentPayload([harnessProject]));
    assert.equal(r.status, 0, 'this hook always exits 0 — denial is communicated via stdout JSON');
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.CHECKOUT_NOT_PINNED);
    assert.equal(out.remedy, REMEDY.PIN_CHECKOUT);
  });

  test('task pinned to a marked executor checkout of this project -> allow', () => {
    const r = runHook(subagentPayload([harnessProject], { task: pinTask(linkedCheckout) }));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).permission, undefined, r.stdout);
  });

  test('a hand-made checkout opened as the workspace root itself, no pin -> DENY (a root is not a pin)', () => {
    const r = runHook(subagentPayload([linkedCheckout]));
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.CHECKOUT_NOT_PINNED);
  });

  test('pin rejections carry their own reason codes (main checkout, foreign/missing marker, ambiguous, placeholder, missing dir)', () => {
    const foreign = makeExecutorCheckout(harnessProject, 'foreign', { main: noneProject, branch: 'gsd/x', plan: null });
    const unmarked = makeExecutorCheckout(harnessProject, 'unmarked', null);
    const cases = [
      [pinTask(harnessProject), REASON_CODE.PINNED_MAIN_CHECKOUT],
      [pinTask(foreign), REASON_CODE.CHECKOUT_MARKER_FOREIGN],
      [pinTask(unmarked), REASON_CODE.CHECKOUT_MARKER_MISSING],
      [`${pinTask(linkedCheckout)}\n${pinTask(foreign)}`, REASON_CODE.CHECKOUT_PIN_AMBIGUOUS],
      [pinTask('<checkout_path>'), REASON_CODE.PINNED_NOT_CHECKOUT],
      [pinTask(path.join(linkedCheckout, 'no-such-dir')), REASON_CODE.PINNED_NOT_CHECKOUT],
    ];
    for (const [task, code] of cases) {
      const out = JSON.parse(runHook(subagentPayload([harnessProject], { task })).stdout);
      assert.equal(out.permission, 'deny', task);
      assert.equal(out.reason_code, code, task);
      assert.equal(out.remedy, null, 'remedy is only set on checkout_not_pinned');
    }
  });

  test('non-executor subagent_type (Cursor built-in) -> allow, even in main checkout', () => {
    const r = runHook(subagentPayload([harnessProject], { subagent_type: 'generalPurpose' }));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('resolved mode orchestrator-worktree (GSD_RUNTIME=codex) -> allow (different path)', () => {
    const r = runHook(subagentPayload([orchestratorEnvProject]), { GSD_RUNTIME: 'codex' });
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('resolved mode none (config.json runtime=windsurf) -> allow', () => {
    const r = runHook(subagentPayload([noneProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('no GSD project (.planning/config.json absent) -> allow, inert', () => {
    const r = runHook(subagentPayload([noGsdDir]));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('config unreadable (EISDIR) + confirmed executor + harness-worktree -> DENY, distinct reason', () => {
    // Config resolution (which reads .planning/config.json to look for a
    // `runtime` override) fails before isolation evidence is ever consulted,
    // so no CURSOR_CONFIG_DIR override is needed here.
    const r = runHook(subagentPayload([unreadableConfigProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.CONFIG_UNREADABLE);
  });

  test('config unreadable + non-executor subagent_type -> allow (never denies a dispatch it would not enforce against)', () => {
    const r = runHook(subagentPayload([unreadableConfigProject], { subagent_type: 'shell' }));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('subagent_type entirely absent, harness-worktree GSD project -> DENY (cannot determine)', () => {
    const payload = subagentPayload([harnessProject]);
    delete payload.subagent_type;
    const r = runHook(payload);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.NO_SUBAGENT_TYPE);
  });

  test('subagent_type absent, not a harness-worktree project -> allow (missing field is only fatal when harness-worktree applies)', () => {
    const payload = subagentPayload([noneProject]);
    delete payload.subagent_type;
    const r = runHook(payload);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('malformed subagent_type (non-string) in a harness-worktree project -> DENY (cannot determine)', () => {
    const r = runHook(subagentPayload([harnessProject], { subagent_type: ['gsd-executor'] }));
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
  });

  test('workspace_roots entirely absent -> allow, must not throw', () => {
    const payload = subagentPayload([harnessProject]);
    delete payload.workspace_roots;
    const r = runHook(payload);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '', 'must not crash or log a stack trace');
  });

  test('payload is not JSON at all -> allow, must not throw', () => {
    const r = runHook('not json {{{');
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('payload is JSON null -> allow, must not throw', () => {
    const r = runHook('null');
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('workspace_roots contains only non-string junk -> allow, must not throw', () => {
    const r = runHook(subagentPayload([null, 42, {}]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });
});

describe('gsd-cursor-subagent-start.js: multi-root workspace scan (#3045 finding 1)', { skip: FOSSIL_SKIP }, () => {
  let unisolatedProject; // real Fossil checkout, harness-worktree, main checkout (not isolated)
  let benignRoot; // a plain directory with no .planning/ at all
  let executorCheckout; // an executor checkout of unisolatedProject

  before(() => {
    // #3045 MAJOR fix: explicit runtime signal required — see the note on
    // the first `harnessProject` fixture above.
    unisolatedProject = makeFossilProject('gsd-cs-multiroot-primary-', JSON.stringify({ runtime: 'cursor' }));
    benignRoot = createTempDir('gsd-cs-multiroot-benign-');
    executorCheckout = makeExecutorCheckout(unisolatedProject, 'exec');
  });

  after(() => {
    cleanup(unisolatedProject);
    cleanup(benignRoot);
  });

  test('root[0] is a benign non-GSD directory, root[1] is the unisolated primary checkout -> DENY', () => {
    // Prior to the fix, firstWorkspaceRoot() only ever looked at
    // workspace_roots[0] — a non-GSD root[0] made the guard evaluate nothing
    // and allow, even though root[1] is the exact project this guard exists
    // to protect.
    const r = runHook(subagentPayload([benignRoot, unisolatedProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.CHECKOUT_NOT_PINNED);
  });

  test('benign root + the project root, task pinned to its executor checkout -> allow', () => {
    const r = runHook(subagentPayload([benignRoot, unisolatedProject], { task: pinTask(executorCheckout) }));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });
});

describe('gsd-cursor-subagent-start.js: #6028 — the deny remedy agrees with a recorded degrade (in-process)', { skip: FOSSIL_SKIP }, () => {
  let rootPath;
  const cursorHookModule = require('../hooks/gsd-cursor-subagent-start.js');
  const WRITTEN_AT = 1_700_000_000_000;
  const clock = { now: () => WRITTEN_AT + 1 };
  const dispatchIds = { phase: '665', plan: '665-02', source: 'marker' };

  before(() => {
    rootPath = makeFossilProject('gsd-cs-6028-', JSON.stringify({ runtime: 'cursor' }));
  });
  after(() => {
    cleanup(rootPath);
  });

  function evaluate() {
    return cursorHookModule.evaluateRootIsolation(rootPath, 'gsd-executor', { clock, dispatchIds, task: 'no pin' });
  }

  test('a fresh recorded none for ANOTHER phase: still denied with the same reason code, remedy is to record an applicable decision', (t) => {
    writeSentinel(rootPath, { isolation: 'none', phase: '663', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(rootPath, '.gsd')));
    const v = evaluate();
    assert.equal(v.action, 'deny', 'the allow/deny decision is unchanged');
    assert.equal(v.reasonCode, REASON_CODE.CHECKOUT_NOT_PINNED, 'the stable reason code is unchanged');
    assert.equal(v.remedy, REMEDY.RECORD_APPLICABLE_DECISION);
    assert.equal(v.sentinelDiscarded.sentinel.isolation, 'none');
  });

  test('no sentinel: denied, the pin-the-checkout remedy stays', () => {
    const v = evaluate();
    assert.equal(v.action, 'deny');
    assert.equal(v.reasonCode, REASON_CODE.CHECKOUT_NOT_PINNED);
    assert.equal(v.remedy, REMEDY.PIN_CHECKOUT);
    assert.equal(v.sentinelDiscarded, null);
  });

  test('a fresh recorded harness-worktree for another phase: denied, the original remedy stays', (t) => {
    writeSentinel(rootPath, { isolation: 'harness-worktree', phase: '663', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(rootPath, '.gsd')));
    const v = evaluate();
    assert.equal(v.action, 'deny');
    assert.equal(v.reasonCode, REASON_CODE.CHECKOUT_NOT_PINNED);
    assert.equal(v.remedy, REMEDY.PIN_CHECKOUT);
  });
});

describe('gsd-cursor-subagent-start.js: nonexistent workspace root does not crash or bypass the scan (#3045)', { skip: FOSSIL_SKIP }, () => {
  let unisolatedProject;
  let nonexistentRoot;

  before(() => {
    // #3045 MAJOR fix: explicit runtime signal required — see the note on
    // the first `harnessProject` fixture above.
    unisolatedProject = makeFossilProject('gsd-cs-nonexistent-companion-', JSON.stringify({ runtime: 'cursor' }));
    nonexistentRoot = path.join(require('node:os').tmpdir(), 'gsd-cs-does-not-exist-', String(process.pid), 'nope');
  });

  after(() => {
    cleanup(unisolatedProject);
  });

  test('single nonexistent workspace root, executor, no other root -> allow (no GSD project confirmable there; the project-existence gate — not the pin check — is what makes this allow, and is intentionally NOT a fail-closed trigger, mirroring the existing "no workspace root at all" branch)', () => {
    const r = runHook(subagentPayload([nonexistentRoot]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '', 'must not crash or log a stack trace on an unresolvable root');
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('nonexistent root paired with a real unisolated harness-worktree project root -> DENY (the bogus root must not short-circuit the scan into allowing)', () => {
    const r = runHook(subagentPayload([nonexistentRoot, unisolatedProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '', 'must not crash or log a stack trace on an unresolvable root');
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.CHECKOUT_NOT_PINNED);
  });
});

describe('gsd-cursor-subagent-start.js: output contract precision (#3045)', { skip: FOSSIL_SKIP }, () => {
  let harnessProject;

  before(() => {
    // See the #3045 MAJOR fix note in the first `harnessProject` fixture
    // above — an explicit runtime signal is required for the fallback to
    // resolve harness-worktree.
    harnessProject = makeFossilProject('gsd-cs-contract-', JSON.stringify({ runtime: 'cursor' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('deny sets permission="deny" (not "ask" — Cursor treats "ask" as deny for this event, but this hook must emit the explicit value) and a non-empty user_message', () => {
    const r = runHook(subagentPayload([harnessProject]));
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    assert.notEqual(out.permission, 'ask');
    assert.equal(typeof out.user_message, 'string');
    assert.ok(out.user_message.length > 0);
  });

  test('this hook always exits 0 — Cursor reads the decision from stdout JSON, not the exit code', () => {
    const r = runHook(subagentPayload([harnessProject]));
    assert.equal(r.status, 0);
  });
});

// ─── Generative Fix Divergence guard (CLAUDE.md) ─────────────────────────────
// EXECUTOR_SUBAGENT_TYPES is duplicated between hooks/gsd-agent-isolation-guard.js
// (Claude) and hooks/gsd-cursor-subagent-start.js (Cursor) — the same "which
// subagent_type strings identify GSD's executor" constant, defined
// independently in two parallel-surface hooks. Per CLAUDE.md's
// "Generative Fix Divergence" rule, a shared-concept constant like this needs
// a parity assertion that fails if the two definitions drift (e.g. a future
// sibling executor role added to one hook and not the other). This is a
// BEHAVIORAL parity check — it runs both real hooks and compares their
// block/deny decisions for the same subagent_type — deliberately not a
// source-text comparison (local/no-source-grep) and deliberately not a
// require()-based constant import (both hook files are top-level scripts
// with unconditional stdin listeners; requiring them as modules would run
// that side-effecting code).
describe('executor-identity parity: hooks/gsd-agent-isolation-guard.js (Claude) vs hooks/gsd-cursor-subagent-start.js (Cursor) (#3045)', { skip: FOSSIL_SKIP }, () => {
  const CLAUDE_HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-agent-isolation-guard.js');
  let claudeProject; // harness-worktree GSD project, no isolation param on the call
  let cursorProject; // harness-worktree GSD project, not an isolated worktree

  before(() => {
    // Must be a REAL Fossil checkout (not a bare mkdir'd directory) — same reason as
    // cursorProject below, and load-bearing since #4734: the Claude guard's
    // fallback degrades to 'none' on a repository-less root, so a non-checkout
    // fixture would flip the Claude side to allow and the parity probe would
    // compare Claude-allowing against Cursor-denying instead of comparing two
    // ACTUALLY enforcing configurations.
    claudeProject = makeFossilProject('gsd-cs-parity-claude-', JSON.stringify({ runtime: 'claude' }));

    // Must be a REAL Fossil checkout (not a bare mkdir'd directory): the Cursor hook's
    // #3045 MAJOR 3 "not a checkout -> INERT" branch would otherwise short-circuit
    // every probe type to allow before EXECUTOR_SUBAGENT_TYPES membership is ever
    // consulted, masking exactly the drift this parity check exists to catch.
    // #3045 MAJOR fix: explicit runtime signal required for the fallback to
    // resolve harness-worktree — mirrors claudeProject's explicit
    // `runtime: 'claude'` above, so this parity check compares two ACTUALLY
    // enforcing configurations, not Claude-enforcing vs. Cursor-inert.
    cursorProject = makeFossilProject('gsd-cs-parity-cursor-', JSON.stringify({ runtime: 'cursor' }));
  });

  after(() => {
    cleanup(claudeProject);
    cleanup(cursorProject);
  });

  const PROBE_TYPES = ['gsd-executor', 'gsd-code-reviewer', 'gsd-planner', 'generalPurpose', 'explore', 'shell', 'GSD-EXECUTOR'];

  for (const subagentType of PROBE_TYPES) {
    test(`subagent_type="${subagentType}": Claude block-decision and Cursor deny-decision agree`, () => {
      const claudeEnv = { ...process.env };
      delete claudeEnv.GSD_RUNTIME;
      const claudeResult = runNode([CLAUDE_HOOK_PATH], {
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_input: { subagent_type: subagentType },
        }),
        cwd: claudeProject,
        env: claudeEnv,
      });
      const claudeBlocked = claudeResult.exitCode === 2;

      const cursorResult = runHook(subagentPayload([cursorProject], { subagent_type: subagentType }));
      const cursorOut = JSON.parse(cursorResult.stdout);
      const cursorBlocked = cursorOut.permission === 'deny';

      assert.equal(
        cursorBlocked, claudeBlocked,
        `Cursor and Claude isolation guards disagree on whether subagent_type="${subagentType}" is ` +
        `a GSD executor (Claude blocked=${claudeBlocked}, Cursor blocked=${cursorBlocked}). ` +
        `EXECUTOR_SUBAGENT_TYPES has drifted between hooks/gsd-agent-isolation-guard.js and ` +
        `hooks/gsd-cursor-subagent-start.js.`
      );
    });
  }
});

describe('gsd-cursor-subagent-start.js: #3045 MAJOR 3 — non-checkout GSD project is INERT, not a confident negative', () => {
  let nonCheckoutProject; // .planning/config.json present, but NOT a Fossil checkout at all

  before(() => {
    nonCheckoutProject = createTempDir('gsd-cs-notcheckout-');
    fs.mkdirSync(path.join(nonCheckoutProject, '.planning'), { recursive: true });
    // #3045 MAJOR fix: explicit runtime signal, so this test exercises the
    // not_checkout -> INERT code path specifically, not the unrelated "no
    // runtime signal" trivial allow (both now happen to allow, but this
    // fixture's whole point is proving the FORMER).
    fs.writeFileSync(path.join(nonCheckoutProject, '.planning', 'config.json'), JSON.stringify({ runtime: 'cursor' }));
  });

  after(() => {
    cleanup(nonCheckoutProject);
  });

  test('resolveProjectContext reports not_checkout -> allow (was DENY before the #3045 MAJOR 3 fix: unactionable "start --worktree" advice for a directory with no checkout to isolate)', () => {
    const r = runHook(subagentPayload([nonCheckoutProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined, `expected allow (inert), got: ${r.stdout}`);
  });

  test('a fresh RECORDED harness-worktree decision for a non-checkout project -> DENY, project_not_checkout', (t) => {
    writeSentinel(nonCheckoutProject, { isolation: 'harness-worktree' });
    t.after(() => cleanup(path.join(nonCheckoutProject, '.gsd')));
    const out = JSON.parse(runHook(subagentPayload([nonCheckoutProject])).stdout);
    assert.equal(out.permission, 'deny');
    assert.equal(out.reason_code, REASON_CODE.PROJECT_NOT_CHECKOUT);
  });
});

describe('gsd-cursor-subagent-start.js: #3045 MINOR — relative workspace_roots entry does not fail open', { skip: FOSSIL_SKIP }, () => {
  test('a relative-path workspace_roots entry is filtered out, not resolved against the hook cwd', () => {
    // Before the fix, a relative entry joined against process.cwd() (Cursor's
    // config dir, ~/.cursor for a real invocation) — almost certainly NOT a
    // GSD project — which read as "not a GSD project" and allowed. The fix
    // filters relative entries out of getWorkspaceRoots() instead, for the
    // honest reason (never a resolvable workspace root), but the OBSERVABLE
    // outcome for this single-relative-root case is still allow either way,
    // so this test's actual load-bearing assertion is that it does not
    // throw / does not crash on a relative entry, cross-checked against an
    // absolute sibling proving the scan itself still works.
    const r = runHook(subagentPayload(['relative/workspace/root']));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '', 'must not crash on a relative workspace root');
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('relative root paired with a real unisolated absolute harness-worktree root still DENIES (relative entry is dropped, not silently trusted)', () => {
    // #3045 MAJOR fix: explicit runtime signal required — see the note on
    // the first `harnessProject` fixture above.
    const unisolatedProject = makeFossilProject('gsd-cs-relmix-', JSON.stringify({ runtime: 'cursor' }));
    try {
      const r = runHook(subagentPayload(['relative/workspace/root', unisolatedProject]));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, 'deny');
    } finally {
      cleanup(unisolatedProject);
    }
  });
});

describe('gsd-cursor-subagent-start.js: #3045 BLOCKER regression — sentinel is authoritative over registry capability', { skip: FOSSIL_SKIP }, () => {
  // Mirrors tests/gsd-agent-isolation-guard.test.cjs's Claude-side pinning
  // for the same defect: the guard used to key enforcement on the REGISTRY's
  // dispatch.isolation (a host CAPABILITY), not the workflow's resolved
  // per-dispatch ISOLATION. `harnessProject` resolves to harness-worktree via
  // the registry (default 'cursor' runtime), so a FAIL here proves the
  // sentinel is actually consulted.
  let harnessProject;
  let useWorktreesFalseProject;

  before(() => {
    // See the #3045 MAJOR fix note in the first `harnessProject` fixture
    // above — an explicit runtime signal is required for the fallback to
    // resolve harness-worktree (both fixtures need it: `useWorktreesFalseProject`
    // must actually reach the `workflow.use_worktrees:false` branch, not
    // short-circuit to 'none' for the unrelated "no runtime signal" reason).
    harnessProject = makeFossilProject('gsd-cs-sentinel-', JSON.stringify({ runtime: 'cursor' }));
    useWorktreesFalseProject = makeFossilProject('gsd-cs-uwf-', JSON.stringify({ runtime: 'cursor', workflow: { use_worktrees: false } }));
  });

  after(() => {
    cleanup(harnessProject);
    cleanup(useWorktreesFalseProject);
  });

  test('sentinel says isolation=none -> ALLOW even in the (unisolated) primary checkout (the BLOCKER)', () => {
    writeSentinel(harnessProject, { isolation: 'none' });
    try {
      const r = runHook(subagentPayload([harnessProject]));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, undefined, `expected allow, got: ${r.stdout}`);
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('sentinel says isolation=orchestrator-worktree -> ALLOW', () => {
    writeSentinel(harnessProject, { isolation: 'orchestrator-worktree' });
    try {
      const r = runHook(subagentPayload([harnessProject]));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, undefined);
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('STALE sentinel (older than SENTINEL_STALE_MS) is ignored -> falls back to registry (DENY, harness-worktree still applies)', () => {
    writeSentinel(harnessProject, { isolation: 'none', writtenAt: Date.now() - (SENTINEL_STALE_MS + 60000) });
    try {
      const r = runHook(subagentPayload([harnessProject]));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, 'deny', `expected deny (stale sentinel ignored), got: ${r.stdout}`);
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('MALFORMED sentinel (invalid JSON) is treated as stale, never fatal -> falls back to registry (DENY)', () => {
    const sentinelPath = path.join(harnessProject, SENTINEL_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
    fs.writeFileSync(sentinelPath, '{ not valid json');
    try {
      const r = runHook(subagentPayload([harnessProject]));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, 'deny');
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('no sentinel + workflow.use_worktrees=false -> ALLOW (project-level opt-out, case (a) from the BLOCKER)', () => {
    const r = runHook(subagentPayload([useWorktreesFalseProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined);
  });

  test('no sentinel + workflow.use_worktrees absent + registry harness-worktree -> DENY (conservative fallback still enforces)', () => {
    const r = runHook(subagentPayload([harnessProject]));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
  });
});

describe('gsd-cursor-subagent-start.js: #3045 MAJOR "Cursor residual false-deny" — align with Claude hook semantics', { skip: FOSSIL_SKIP }, () => {
  let unconfiguredProject; // .planning/config.json = {}, no GSD_RUNTIME, no defaults.json signal

  before(() => {
    unconfiguredProject = makeFossilProject('gsd-cs-unconfigured-', JSON.stringify({}));
  });

  after(() => {
    cleanup(unconfiguredProject);
  });

  test('no sentinel + no runtime signal anywhere -> ALLOW (was a confident "cursor" default -> DENY pre-fix)', () => {
    // Before this fix, this exact shape (a GSD project scaffolded from
    // gsd-core/templates/config.json, which ships with no `runtime` key, with
    // no fresh sentinel — outside execute-phase, after .gsd cleanup, or past
    // the sentinel's staleness window) always resolved 'cursor' purely
    // because this script only runs as Cursor's own hook, then hard-DENIED
    // because the dispatch was not pinned to an executor checkout —
    // a false-deny of an otherwise legitimate dispatch. HOME is pinned to the
    // project dir itself (which has no .gsd/defaults.json) for hermeticity.
    const r = runHook(subagentPayload([unconfiguredProject]), isolatedEnv({ home: unconfiguredProject }));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined, `expected allow (inert), got: ${r.stdout}`);
  });

  test('~/.gsd/defaults.json runtime (installer-persisted, #2395) makes a REAL Cursor+GSD install still enforce', () => {
    const home = createTempDir('gsd-cs-defaults-home-');
    try {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ runtime: 'cursor' }));

      const r = runHook(subagentPayload([unconfiguredProject]), isolatedEnv({ home }));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.permission, 'deny', `defaults.json runtime must be enforced, got: ${r.stdout}`);
    } finally {
      cleanup(home);
    }
  });

  test('#5017: the runtime fallback reads $GSD_HOME/.gsd/defaults.json when GSD_HOME is set, ahead of the home directory', () => {
    const home = createTempDir('gsd-cs-5017-home-');
    const gsdHome = createTempDir('gsd-cs-5017-gsdhome-');
    try {
      fs.mkdirSync(path.join(gsdHome, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(gsdHome, '.gsd', 'defaults.json'), JSON.stringify({ runtime: 'cursor' }));
      // The home directory has NO store: only the GSD_HOME one carries the runtime signal.
      const r = runHook(subagentPayload([unconfiguredProject]), isolatedEnv({ home, override: { GSD_HOME: gsdHome } }));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).permission, 'deny', `GSD_HOME defaults runtime must be enforced, got: ${r.stdout}`);
      // A blank GSD_HOME falls back to the home directory (which has no store here) -> inert.
      const blank = runHook(subagentPayload([unconfiguredProject]), isolatedEnv({ home, override: { GSD_HOME: '' } }));
      assert.equal(JSON.parse(blank.stdout).permission, undefined, `blank GSD_HOME must fall back to HOME, got: ${blank.stdout}`);
    } finally {
      cleanup(home);
      cleanup(gsdHome);
    }
  });
});

describe('gsd-cursor-subagent-start.js: #3045 SECURITY F2 — sentinel bound to phase/plan, mismatch is "no applicable sentinel"', { skip: FOSSIL_SKIP }, () => {
  let harnessProject;

  before(() => {
    harnessProject = makeFossilProject('gsd-cs-f2-', JSON.stringify({ runtime: 'cursor' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('a fresh "none" sentinel for a DIFFERENT phase than this dispatch (task text) is not applied -> falls through and DENIES', () => {
    writeSentinel(harnessProject, { isolation: 'none', phase: '1', plan: 'plan-a' });
    try {
      const r = runHook(subagentPayload([harnessProject], { task: 'Execute plan plan-b of phase 2' }));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).permission, 'deny', 'mismatched sentinel must not silently allow');
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('a fresh sentinel for the SAME phase/plan as this dispatch (task text) is applied normally (positive control)', () => {
    writeSentinel(harnessProject, { isolation: 'none', phase: '2', plan: 'plan-b' });
    try {
      const r = runHook(subagentPayload([harnessProject], { task: 'Execute plan plan-b of phase 2' }));
      assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).permission, undefined);
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });
});

describe('gsd-cursor-subagent-start.js: #4594 row 30 — sentinel-discard reporting parity with the Claude guard', { skip: FOSSIL_SKIP }, () => {
  let harnessProject;

  before(() => {
    harnessProject = makeFossilProject('gsd-cs-4594-', JSON.stringify({ runtime: 'cursor' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('row 30: `data.task` in prose form + a fresh matching {isolation:"none"} sentinel -> ALLOW (was: discarded and denied)', (t) => {
    // Measured production shape: sentinel plan is phase-prefixed-and-slugged
    // (phase-plan-index's `plans[].id`); the prose fallback never reports a
    // plan (see hooks/lib/dispatch-identity.js's findProse doc comment), so
    // only phase is compared here — exactly the real-world match path.
    writeSentinel(harnessProject, { isolation: 'none', phase: '03', plan: '03-02-hardening' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(subagentPayload([harnessProject], { task: 'Execute plan 02 of phase 03-auth.' }));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, undefined, `expected allow, got: ${r.stdout}`);
  });
});

describe('gsd-cursor-subagent-start.js: #3045 MAJOR — clock seam boundary coverage (in-process, no subprocess wall-clock race)', { skip: FOSSIL_SKIP }, () => {
  const cursorHookModule = require('../hooks/gsd-cursor-subagent-start.js');

  let harnessProject;
  let savedGsdRuntime;

  before(() => {
    harnessProject = makeFossilProject('gsd-cs-clock-', JSON.stringify({ runtime: 'cursor' }));
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
  });

  after(() => {
    cleanup(harnessProject);
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function fixedClock(nowMs) {
    return { now: () => nowMs };
  }

  test('sentinel exactly at SENTINEL_STALE_MS - 1 is still FRESH (trusted)', () => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    try {
      const verdict = cursorHookModule.evaluateRootIsolation(
        harnessProject, 'gsd-executor', { clock: fixedClock(writtenAt + SENTINEL_STALE_MS - 1) },
      );
      assert.equal(verdict.action, 'allow', 'still within the trust window — must use the fresh "none" sentinel');
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('sentinel exactly AT SENTINEL_STALE_MS is STALE (falls back to registry, which DENIES for this unisolated checkout)', () => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    try {
      const verdict = cursorHookModule.evaluateRootIsolation(
        harnessProject, 'gsd-executor', { clock: fixedClock(writtenAt + SENTINEL_STALE_MS) },
      );
      assert.equal(verdict.action, 'deny');
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });

  test('sentinel at SENTINEL_STALE_MS + 1 is STALE', () => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    try {
      const verdict = cursorHookModule.evaluateRootIsolation(
        harnessProject, 'gsd-executor', { clock: fixedClock(writtenAt + SENTINEL_STALE_MS + 1) },
      );
      assert.equal(verdict.action, 'deny');
    } finally {
      cleanup(path.join(harnessProject, '.gsd'));
    }
  });
});

describe('gsd-cursor-subagent-start.js: #3566 — per-install .gsd-runtime marker rung (in-process)', () => {
  // Same seam contract as the agent guard's #3566 block in
  // tests/gsd-agent-isolation-guard.test.cjs: the marker is __dirname-relative
  // in production, so a spawned hook in this dev tree (no marker) can never
  // exercise the rung — require the module and drive the seam directly.
  const cursorHookModule = require('../hooks/gsd-cursor-subagent-start.js');

  let savedHome;
  let savedUserProfile;
  let savedGsdHome;
  let savedGsdRuntime;
  let project; // scaffold-shaped config ({}), per #2840's no-runtime-key template

  before(() => {
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedGsdHome = process.env.GSD_HOME;
    savedGsdRuntime = process.env.GSD_RUNTIME;
    project = createTempDir('gsd-cs-3566-');
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({}));
  });

  after(() => {
    cleanup(project);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = savedGsdHome;
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
    cursorHookModule._setInstallRuntimeMarkerForTests(null);
  });

  // Redirects HOME (mirrored onto USERPROFILE for Windows) at a fake home with
  // an optional defaults.json naming `defaultsRuntime`.
  function pinHome(t, defaultsRuntime) {
    const home = createTempDir('gsd-cs-3566-home-');
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ runtime: defaultsRuntime }));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GSD_HOME = home; // #5017: the store root
    t.after(() => cleanup(home));
  }

  function fallback() {
    return cursorHookModule.resolveFallbackIsolation(project, path.join(project, '.planning', 'config.json'));
  }

  test('#3566: per-install marker outranks host-wide defaults — two-runtime machine resolves the marker runtime', (t) => {
    // defaults.json says codex (a Codex install ran last); the install's own
    // marker says claude. Pre-#3566 the fallback resolved codex confidently
    // (here: orchestrator-worktree — not harness-worktree); post-fix it must
    // resolve claude → harness-worktree.
    pinHome(t, 'codex');
    delete process.env.GSD_RUNTIME;
    cursorHookModule._setInstallRuntimeMarkerForTests('claude');
    t.after(() => cursorHookModule._setInstallRuntimeMarkerForTests(null));
    assert.equal(fallback(), 'harness-worktree');
  });

  test('#3566 (negative control): absent marker still falls through to the defaults rung', (t) => {
    pinHome(t, 'codex');
    delete process.env.GSD_RUNTIME;
    cursorHookModule._setInstallRuntimeMarkerForTests(null);
    assert.equal(fallback(), 'orchestrator-worktree', 'defaults.json remains the final rung (#3045 behavior intact)');
  });

  test('#3566 (negative control): explicit config.json runtime still outranks the marker', (t) => {
    const cfgProject = createTempDir('gsd-cs-3566-cfg-');
    fs.mkdirSync(path.join(cfgProject, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(cfgProject, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex' }));
    t.after(() => cleanup(cfgProject));
    pinHome(t, 'codex');
    delete process.env.GSD_RUNTIME;
    cursorHookModule._setInstallRuntimeMarkerForTests('claude');
    t.after(() => cursorHookModule._setInstallRuntimeMarkerForTests(null));
    assert.equal(
      cursorHookModule.resolveFallbackIsolation(cfgProject, path.join(cfgProject, '.planning', 'config.json')),
      'orchestrator-worktree',
      'the explicit config override wins over both marker and defaults',
    );
  });
});

// ─── #3582: cold tree (no gsd-core/bin/lib/*.cjs) — self-heal surfacing ────
//
// Mirrors tests/gsd-agent-isolation-guard.test.cjs's identical #3582 case for
// the sibling Claude guard. evaluateRootIsolation now calls
// ensureRuntimeBuild() immediately after the GSD-project existence check —
// before resolveFallbackIsolation's runtime-name-policy.cjs/
// capability-registry.cjs requires or the pin check's vcs.cjs require —
// so a missing compiled
// runtime library denies with the seam's own actionable message rather than
// the generic "could not read or resolve ... configuration" text (#3050).
// Simulated hermetically via tests/helpers/cold-runtime-lib-fixture.cjs — the
// REAL gsd-core/bin/lib/ is never touched.
describe('gsd-cursor-subagent-start.js: #3582 cold tree — RuntimeBuildError surfaces distinctly', () => {
  const { buildColdInstallTree } = require('./helpers/cold-runtime-lib-fixture.cjs');

  test('missing compiled runtime library -> DENY (fail-closed) with the seam\'s own actionable message, not the generic config-unreadable text', (t) => {
    const cold = buildColdInstallTree();
    t.after(cold.cleanup);
    const project = createTempDir('gsd-cs-cold-');
    t.after(() => cleanup(project));
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ runtime: 'cursor' }));

    const env = { ...process.env };
    delete env.GSD_RUNTIME;
    delete env.CURSOR_CONFIG_DIR;
    const r = toLegacyResult(runNode([path.join(cold.hooksDir, 'gsd-cursor-subagent-start.js')], {
      input: JSON.stringify(subagentPayload([project])),
      cwd: require('node:os').tmpdir(),
      env,
    }));
    assert.equal(r.status, 0, `this hook always exits 0; stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.permission, 'deny');
    // Typed reason code (CONTRIBUTING.md "Prohibited: Raw Text Matching on
    // Test Outputs" — assert the stable code, not the free-form
    // `user_message` prose). RUNTIME_BUILD_FAILED and CONFIG_UNREADABLE are
    // distinct codes, so this equality check itself proves the build
    // failure is NOT misreported as the generic unreadable-config case.
    assert.equal(out.reason_code, REASON_CODE.RUNTIME_BUILD_FAILED);
    // `user_message` remains free-form operator-facing text — not asserted here.
    assert.equal(typeof out.user_message, 'string');
    assert.ok(out.user_message.length > 0);
  });
});

describe('gsd-cursor-subagent-start.js: #5682 — interleaved per-dispatch records (in-process, real record-dispatch-isolation writer)', { skip: FOSSIL_SKIP }, () => {
  const cursorHookModule = require('../hooks/gsd-cursor-subagent-start.js');
  const FLAG = '--worktree';
  const A = { phase: '21', plan: '21-13' };
  const B = { phase: '23', plan: '23-15' };
  let project;
  let savedGsdRuntime;

  before(() => {
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
    project = makeFossilProject('gsd-cs-5682-', JSON.stringify({ runtime: 'cursor' }));
  });
  after(() => {
    cleanup(project);
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function record(args) {
    const result = runGsdTools(['record-dispatch-isolation', ...args], project);
    assert.ok(result.success, `record-dispatch-isolation failed: ${result.error}`);
    assert.equal(JSON.parse(result.output).recorded, true);
  }

  test('#5682: two orchestrators interleaving records each get their own verdict from evaluateRootIsolation', () => {
    record(['--isolation', 'none', '--phase', A.phase, '--plan', A.plan]);
    record(['--isolation', 'harness-worktree', `--harness-flag=${FLAG}`, '--phase', B.phase, '--plan', B.plan]);
    const written = JSON.parse(fs.readFileSync(path.join(project, SENTINEL_RELATIVE_PATH), 'utf-8')).written_at;
    const clock = { now: () => written + 1 };

    const forA = cursorHookModule.evaluateRootIsolation(project, 'gsd-executor', { clock, dispatchIds: A });
    assert.equal(forA.action, 'allow', 'A\'s recorded sequential decision still governs its own dispatch');

    const forB = cursorHookModule.evaluateRootIsolation(project, 'gsd-executor', { clock, dispatchIds: B });
    assert.equal(forB.action, 'deny', 'B\'s harness-worktree decision still denies an unpinned dispatch');
    assert.equal(forB.reasonCode, REASON_CODE.CHECKOUT_NOT_PINNED);
  });
});
