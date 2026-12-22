/**
 * Tests for gsd-workflow-guard.js PreToolUse hook.
 *
 * #2304 — Kimi tool vocabulary engages the guard: Kimi CLI registers this
 * guard with matcher 'Shell|WriteFile|StrReplaceFile' and forwards its own
 * tool vocabulary (tool_name 'Shell', possibly module-qualified). kimi-cli's
 * Shell.Params names its field `command` (src/kimi_cli/tools/shell/
 * __init__.py), same as Claude's Bash, so only the tool name needs
 * normalization. Pre-fix the guard's Bash branch never matched on Kimi and
 * the force-add block was silently dormant.
 * Fossil port (ADR-XXXX): the blocking context is "the cwd is a GSD executor
 * checkout" (a `fossil open` checkout holding the .gsd-checkout.json marker),
 * read from disk with no process started, and the blocked command is
 * `fossil add --force` / `--ignore` (and `addremove --ignore`).
 */

'use strict';

process.env.GSD_TEST_MODE = '1';

const { test, describe, before, after } = require('node:test');
// #3504: test-only fault injection flag for the fail-closed posture tests below.
// Makes the hook throw right after stdin parse — the internal-error vector the
// outer catch must handle without downgrading the force-add block to an allow.
const FAULT_ENV = { ...process.env, GSD_TEST_WORKFLOW_GUARD_FAULT: '1' };
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { STAGED_HOOK_SCRIPT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, openCheckout } = require('./helpers/fossil-repo.cjs');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-workflow-guard.js');

const FOSSIL_SKIP = skipUnless('fossil');

/**
 * One fossil repository with two checkouts: `main` and an executor checkout
 * `exec` whose .gsd-checkout.json names main. `workflowGuard` (or null for no
 * .planning/ at all) is written to each checkout's .planning/config.json.
 */
function makeGuardCheckouts(workflowGuard) {
  const fixture = createFossilRepo({ prefix: 'gsd-workflow-guard-', commit: false });
  const exec = openCheckout(fixture, 'exec');
  fs.writeFileSync(path.join(exec, '.gsd-checkout.json'),
    JSON.stringify({ main: fixture.main, branch: 'gsd/test', plan: '01-01' }));
  if (workflowGuard !== null) {
    for (const dir of [fixture.main, exec]) {
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'),
        JSON.stringify({ hooks: { workflow_guard: workflowGuard } }));
    }
  }
  return { fixture, main: fixture.main, exec };
}

// The guard starts no process of its own (the executor check reads the marker
// from disk); the staged-hook class bound covers node start plus the lazy
// vcs.cjs load.
function runHook(payload, timeoutMs = STAGED_HOOK_SCRIPT_TIMEOUT_MS) {
  const input = JSON.stringify(payload);
  const r = runHookSeam(HOOK_PATH, [], { input, timeoutMs });
  if (r.exitCode === 0) {
    return { exitCode: 0, stdout: r.stdout.trim(), stderr: '' };
  }
  return {
    exitCode: r.exitCode ?? 1,
    stdout: r.stdout.trim(),
    stderr: r.stderr.trim(),
  };
}

describe('#2304: Kimi tool vocabulary engages the workflow guard', { skip: FOSSIL_SKIP }, () => {
  // An executor checkout with the guard enabled: the one state where the Bash
  // branch produces an observable block, so a dormant guard (silent exit 0) is
  // distinguishable from a working one (exit 2).
  let fx;
  let repoDir;

  before(() => {
    fx = makeGuardCheckouts(true);
    repoDir = fx.exec;
  });

  after(() => {
    cleanupFossilRepo(fx && fx.fixture);
  });

  test('Shell force-add in an executor checkout is blocked like Bash', () => {
    const r = runHook({
      tool_name: 'Shell',
      tool_input: { command: 'fossil add -f secrets.env' },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 2, 'Kimi Shell should reach the Bash branch and block');
    const output = JSON.parse(r.stdout);
    assert.equal(
      output.code,
      'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN',
      'block payload should carry the force-add code'
    );
    assert.ok(
      r.stderr.includes('must not run fossil add --force'),
      'reason must reach stderr — that is what Kimi feeds back to the model on exit 2'
    );
  });

  test('module-qualified kimi_cli.tools.shell:Shell is recognized', () => {
    const r = runHook({
      tool_name: 'kimi_cli.tools.shell:Shell',
      tool_input: { command: 'fossil add --force secrets.env' },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
  });

  test('benign Shell command passes through', () => {
    const r = runHook({
      tool_name: 'Shell',
      tool_input: { command: 'fossil status' },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '');
  });

  test('Bash (Claude vocabulary) still blocks — normalization is additive', () => {
    const r = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'fossil add -f secrets.env' },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
  });

  test('WriteFile outside .planning/ gets the workflow advisory like Write', () => {
    const r = runHook({
      tool_name: 'WriteFile',
      tool_input: { path: path.join(repoDir, 'src', 'app.js'), content: 'x' },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 0);
    const output = JSON.parse(r.stdout);
    assert.equal(
      output.hookSpecificOutput?.code,
      'WORKFLOW_ADVISORY',
      'Kimi WriteFile should reach the write branch and emit the advisory'
    );
  });

  test('StrReplaceFile editing .planning/ passes silently', () => {
    const r = runHook({
      tool_name: 'StrReplaceFile',
      tool_input: { path: path.join(repoDir, '.planning', 'notes.md'), edit: { old: 'a', new: 'b' } },
      cwd: repoDir,
    });
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '');
  });

  // #2547 — normalizeKimiPayload rebuilt old_string/new_string with
  // `String(e.old ?? '')`. `??` guards the value, not the dereference, so a
  // NULLISH entry threw a TypeError at the top of the handler, before the Bash
  // branch ran. The outer `catch { process.exit(0) }` swallowed it, so a Shell
  // payload carrying a spurious malformed `edit` field walked straight past the
  // force-add hard block. The `edit` field is never read on the Bash path — it
  // only has to be present to trigger the crash, which is what makes this
  // reachable from a command that has nothing to do with editing.
  //
  // The boundary is nullish specifically: `('x').old` is a legal property read
  // yielding undefined, so a string entry never threw. The `null entry` case is
  // the regression (exits 0 against pre-fix code); the rest are controls.
  describe('#2547: a spurious malformed edit field does not disarm the force-add block', () => {
    for (const [label, edit] of [
      ['null entry (the #2547 bypass)', [null]],
      // `{"toString": null}` is valid JSON whose coercion throws "Cannot
      // convert object to primitive value" — the same crash-to-allow reached
      // through String() rather than through the property read.
      ['non-coercible old (the #2547 String() bypass)', [{ old: { toString: null }, new: 'x' }]],
      ['non-coercible new (the #2547 String() bypass)', [{ old: 'x', new: { toString: null } }]],
      ['string entry (control — never threw)', ['nope']],
      ['bare null, not a list (control — normalizes to no edits)', null],
    ]) {
      test(`force-add still blocks with a spurious edit field (${label})`, () => {
        const r = runHook({
          tool_name: 'Shell',
          tool_input: { command: 'fossil add -f secrets.env', edit },
          cwd: repoDir,
        });
        assert.equal(r.exitCode, 2,
          `a spurious malformed edit field (${label}) must not downgrade the force-add ` +
          `block to a silent allow. Got exit ${r.exitCode}. stderr: ${r.stderr}`);
        assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
      });
    }

    test('benign command with a malformed edit field still passes (no over-block)', () => {
      const r = runHook({
        tool_name: 'Shell',
        tool_input: { command: 'fossil status', edit: [null] },
        cwd: repoDir,
      });
      assert.equal(r.exitCode, 0, `benign command must stay allowed. stderr: ${r.stderr}`);
      assert.equal(r.stdout, '');
    });
  });
});

// #3504 (epic #1900 F22b) — the enabled force-add guard must fail CLOSED on
// internal error. The outer catch used to be `catch { process.exit(0) }`, so
// any throw between stdin parse and the block decision silently downgraded a
// should-BLOCK call into an allow. No JSON-expressible input throws today
// (#2547/#2595 hardened every read; tokenize is total), so the fault vector is
// the hook's test-only seam GSD_TEST_WORKFLOW_GUARD_FAULT=1, which throws
// immediately after parse. The payload uses a BENIGN command — proving the
// catch's own context re-derivation blocks, not the happy-path detector.
describe('#3504: internal error fails closed for the enabled force-add guard', { skip: FOSSIL_SKIP }, () => {
  const fixtures = [];
  after(() => { for (const fx of fixtures) cleanupFossilRepo(fx.fixture); });
  function makeGuardRepo(kind, workflowGuard) {
    const fx = makeGuardCheckouts(workflowGuard);
    fixtures.push(fx);
    return kind === 'exec' ? fx.exec : fx.main;
  }

  function runFaultHook(payload, cwd) {
    const r = runHookSeam(HOOK_PATH, [], {
      input: JSON.stringify({ ...payload, cwd }),
      env: FAULT_ENV,
    });
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
  }

    describe('blocking context holds → exit 2', () => {
    let agentRepo;
    before(() => { agentRepo = makeGuardRepo('exec', true); });

    test('internal error on a benign executor-checkout Bash call blocks (exit 2)', () => {
      const r = runFaultHook({ tool_name: 'Bash', tool_input: { command: 'fossil status' } }, agentRepo);
      assert.equal(r.exitCode, 2,
        `fault + guard enabled + executor checkout must fail CLOSED. stderr: ${r.stderr}`);
      const output = JSON.parse(r.stdout);
      assert.equal(output.code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
      assert.equal(output.origin, 'fail-closed',
        'a block emitted by the catch must identify itself structurally, not claim a detected force-add');
      assert.ok(r.stderr.length > 0, 'block reason must reach stderr (Kimi exit-2 protocol)');
    });

    test('fault before force-add detection still blocks the force-add call', () => {
      const r = runFaultHook(
        { tool_name: 'Bash', tool_input: { command: 'fossil add -f secrets.env' } }, agentRepo);
      assert.equal(r.exitCode, 2);
      assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
    });

    test('fault on Kimi Shell vocabulary fails closed (normalization applies in the catch)', () => {
      const r = runFaultHook(
        { tool_name: 'kimi_cli.tools.shell:Shell', tool_input: { command: 'fossil status' } }, agentRepo);
      assert.equal(r.exitCode, 2);
      assert.equal(JSON.parse(r.stdout).code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
    });
  });

  describe('blocking context absent → exit 0 (advisory posture unchanged)', () => {
    let agentRepo;
    before(() => { agentRepo = makeGuardRepo('exec', true); });

    test('internal error on a Write advisory stays exit 0', () => {
      const r = runFaultHook(
        { tool_name: 'Write', tool_input: { path: path.join(agentRepo, 'src', 'app.js') } },
        agentRepo);
      assert.equal(r.exitCode, 0, `advisory legs fail open by design. stderr: ${r.stderr}`);
    });

    test('unparseable payload stays exit 0', () => {
      const r = runHookSeam(HOOK_PATH, [], { input: 'not-json{', env: FAULT_ENV });
      assert.equal(r.exitCode ?? 1, 0, 'a payload JSON.parse cannot read establishes no context');
    });
  });

  describe('guard disabled or outside an executor checkout → exit 0', () => {
    let mainRepo;
    let disabledRepo;
    before(() => {
      mainRepo = makeGuardRepo('main', true);
      disabledRepo = makeGuardRepo('exec', false);
    });

    test('internal error in the main checkout stays exit 0', () => {
      const r = runFaultHook({ tool_name: 'Bash', tool_input: { command: 'fossil status' } }, mainRepo);
      assert.equal(r.exitCode, 0, `the main checkout must stay allowed. stderr: ${r.stderr}`);
    });

    test('internal error with the guard disabled stays exit 0', () => {
      const r = runFaultHook(
        { tool_name: 'Bash', tool_input: { command: 'fossil status' } }, disabledRepo);
      assert.equal(r.exitCode, 0, `disabled guard is inert even on faults. stderr: ${r.stderr}`);
    });

    test('internal error outside a GSD project (no .planning/) stays exit 0', () => {
      const bare = makeGuardRepo('exec', null);
      const r = runFaultHook({ tool_name: 'Bash', tool_input: { command: 'fossil status' } }, bare);
      assert.equal(r.exitCode, 0, `non-GSD dir must stay allowed. stderr: ${r.stderr}`);
    });
  });
});

// #3504 isolated-review finding 1: the force-add detector's global-option walk
// must be the shared classifier's (vcs-cmd.js skipToSubcommand), not a private
// copy: a silent miss is not a throw, so the fail-closed catch is structurally
// blind to it. Fossil accepts global options before the command, unique command
// prefixes, and env prefixes; each spelling below must reach the add check.
describe('#3504: global-option spellings of fossil add --force reach the shared classifier', { skip: FOSSIL_SKIP }, () => {
  let fx;
  let agentRepo;
  let mainRepo;

  before(() => {
    fx = makeGuardCheckouts(true);
    agentRepo = fx.exec;
    mainRepo = fx.main;
  });

  after(() => {
    cleanupFossilRepo(fx && fx.fixture);
  });

  function runGuard(command, cwd) {
    const r = runHookSeam(HOOK_PATH, [], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    });
    return { exitCode: r.exitCode ?? 1, stdout: r.stdout.trim() };
  }

  // Each of these exited 0 pre-fix (the silent-miss bypass); each must exit 2.
  for (const [label, command] of [
    ['--user value before the command', 'fossil --user bob add -f secrets.env'],
    ['-U short user option', 'fossil -U bob add --force secrets.env'],
    ['--user=value glued form', 'fossil --user=bob add -f secrets.env'],
    ['boolean global option', 'fossil --quiet add -f secrets.env'],
    ['env prefix + full executable path', 'FOSSIL_USER=x /usr/local/bin/fossil add -f secrets.env'],
    ['unique command prefix (addr = addremove)', "fossil addr --ignore ''"],
    ['--ignore overrides ignore-glob', "fossil add --ignore '' secrets.env"],
    ['addremove --ignore', "fossil addremove --ignore ''"],
    ['compound command after &&', 'cd /tmp && fossil add --force secrets.env'],
  ]) {
    test(`force-add is blocked behind a global option (${label})`, () => {
      const r = runGuard(command, agentRepo);
      assert.equal(r.exitCode, 2, `must block. stderr: ${r.stderr}`);
      const output = JSON.parse(r.stdout);
      assert.equal(output.code, 'WORKTREE_AGENT_FORCE_ADD_FORBIDDEN');
      assert.equal(output.origin, 'force-add-detected');
    });
  }

  test('--chdir resolves the checked dir: force-add via --chdir into the executor checkout from main still blocks', () => {
    const r = runGuard(`fossil --chdir ${JSON.stringify(agentRepo)} add -f secrets.env`, mainRepo);
    assert.equal(r.exitCode, 2, 'the executor check must follow --chdir to the target checkout');
    assert.equal(JSON.parse(r.stdout).origin, 'force-add-detected');
  });

  test('--chdir out of the executor checkout into main is not blocked', () => {
    const r = runGuard(`fossil --chdir ${JSON.stringify(mainRepo)} add -f secrets.env`, agentRepo);
    assert.equal(r.exitCode, 0, r.stdout);
  });

  test('the same spellings in the main checkout stay allowed (no over-block)', () => {
    const r = runGuard('fossil --user bob add -f secrets.env', mainRepo);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '');
  });

  // #6242: a separator glued to a word was never split, so the statement after it
  // was not examined. Each of these exited 0 pre-fix.
  for (const [label, command] of [
    ['glued ; after a word', 'echo hi; fossil add -f secrets.env'],
    ['; with no spaces at all', 'echo hi;fossil add -f secrets.env'],
    ['glued && between words', 'true&&fossil add -f secrets.env'],
    ['glued || between words', 'false||fossil add -f secrets.env'],
    ['glued | between words', 'echo x|fossil add -f secrets.env'],
    ['background & before the next statement', 'sleep 1 &fossil add -f secrets.env'],
    ['newline between statements', 'echo hi\nfossil add -f secrets.env'],
    ['backslash-newline continuation keeps the flag on the add', 'fossil add \\\n  -f secrets.env'],
    ['force flag before a trailing 2>&1', 'fossil add -f secrets.env 2>&1'],
    ['glued ; with a quoted operator earlier on the line', 'echo "a;b"; fossil add --force secrets.env'],
  ]) {
    test(`#6242: force-add after a glued separator is blocked (${label})`, () => {
      const r = runGuard(command, agentRepo);
      assert.equal(r.exitCode, 2, `must block. stdout: ${r.stdout}`);
      assert.equal(JSON.parse(r.stdout).origin, 'force-add-detected');
    });
  }

  for (const [label, command] of [
    ['an operator inside double quotes', 'echo "a;b" && fossil status'],
    ['an operator inside single quotes', "fossil commit -m 'x; fossil add -f y'"],
    ['a quoted && in a commit message', 'fossil commit -m "fix a&&fossil add -f b"'],
    ['a redirection after a plain add', 'fossil add secrets.env 2>&1'],
    ['a plain add with no force flag after a glued ;', 'echo hi; fossil add secrets.env'],
    ['git add -f is not a fossil command', 'git add -f secrets.env'],
    ['fossil commit -f is not an add', 'fossil commit -f -m x'],
    ['an ambiguous prefix (ad) fossil itself refuses', 'fossil ad -f secrets.env'],
  ]) {
    test(`#6242: a quoted or force-free operator is not a force-add (${label})`, () => {
      const r = runGuard(command, agentRepo);
      assert.equal(r.exitCode, 0, `must allow. stdout: ${r.stdout}`);
    });
  }

  test('#6242: the glued spellings in the main checkout stay allowed (no over-block)', () => {
    const r = runGuard('echo hi; fossil add -f secrets.env', mainRepo);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '');
  });
});
