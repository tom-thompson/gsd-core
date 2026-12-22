// allow-test-rule: source-text-is-the-product see #1856
// The orchestrator cwd-drift guard (#48) is shell EMBEDDED in execute-phase.md.
// The shipped text IS the runtime contract, so these tests extract the block and
// EXECUTE it against real Fossil fixtures rather than asserting on its characters —
// the readFileSync here is extraction for execution, not a source-grep assertion.
//
// #1856: inside an executor checkout the guard must still REFUSE (#48 is load-bearing),
// but the refusal must report what is stranded there — check-ins on the executor branch
// that are not on the default branch, and uncommitted changes — plus how to integrate
// them. The pass/fail matrix of the guard itself lives in tests/worktree-cleanup.test.cjs.
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');
const { gsdRunPrelude } = require('./helpers/gsd-run-prelude.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createFossilRepo, cleanupFossilRepo, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md');
const GUARD_MARKER = 'gsd:guard=orchestrator-cwd-drift';

function guardScript() {
  const fences = fs.readFileSync(WORKFLOW, 'utf8').split(/^[ \t]*```/m);
  for (let i = 1; i < fences.length; i += 2) {
    const body = fences[i].replace(/^bash\r?\n/, '');
    if (body.includes(GUARD_MARKER)) return gsdRunPrelude() + body;
  }
  throw new Error(`no fenced block carrying "${GUARD_MARKER}" in ${WORKFLOW}`);
}

describe('#1856: the cwd-drift refusal reports what is stranded in the executor checkout', { skip: skipUnless('fossil', 'bash') }, () => {
  let fx;
  let exec;
  const BRANCH = 'gsd/36.12-05';

  beforeEach(() => {
    fx = createFossilRepo({ prefix: 'gsd-1856-' });
    exec = path.join(fx.root, 'exec');
    fs.mkdirSync(exec);
    fossilOrThrow(fx, ['open', fx.repository, '--nosync'], exec);
    fossilOrThrow(fx, ['branch', 'new', BRANCH, 'trunk', '--nosync'], exec);
    fossilOrThrow(fx, ['update', BRANCH], exec);
    fs.writeFileSync(path.join(exec, '.gsd-checkout.json'), JSON.stringify({ main: fx.main, branch: BRANCH, plan: '36.12-05' }));
    fossilOrThrow(fx, ['add', '.gsd-checkout.json'], exec);
    fossilOrThrow(fx, ['commit', '-m', 'chore: checkout marker', '--no-warnings'], exec);
  });
  afterEach(() => cleanupFossilRepo(fx));

  function commitFile(name, msg) {
    fs.writeFileSync(path.join(exec, name), `${name}\n`);
    fossilOrThrow(fx, ['add', name], exec);
    fossilOrThrow(fx, ['commit', '-m', msg, '--no-warnings'], exec);
  }

  function runGuard() {
    const r = runHook('-c', [guardScript()], {
      interpreter: 'bash',
      cwd: exec,
      env: { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, CLAUDE_ENV_FILE: '' },
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    return { status: r.exitCode, stderr: r.stderr || '' };
  }

  test('refusal names the branch, the stranded check-ins, the dirty files and the integration path', () => {
    for (const m of ['wire roto toggle', 'preserve roto keys']) commitFile(`${m.replace(/\s/g, '-')}.txt`, `fix(36.12-05): ${m}`);
    fs.writeFileSync(path.join(exec, 'uncommitted.txt'), 'work in progress\n');
    const r = runGuard();
    assert.equal(r.status, 1, 'the guard must still REFUSE — #48 is load-bearing');
    assert.ok(r.stderr.includes(`'${BRANCH}'`), 'names the branch');
    assert.match(r.stderr, /check-in\(s\) on 'gsd\/36\.12-05' not on 'trunk'/, 'reports the stranded check-ins against the default branch');
    assert.match(r.stderr, /fix\(36\.12-05\): wire roto toggle/, 'lists the stranded check-ins');
    assert.match(r.stderr, /uncommitted change\(s\) still in this checkout/, 'reports the dirty tree');
    assert.match(r.stderr, /uncommitted\.txt/, 'lists the dirty file');
    assert.match(r.stderr, /gsd_run checkout merge --branch gsd\/36\.12-05/, 'names the integration command');
  });

  test('a clean executor checkout with nothing stranded still refuses, with no integration steps', () => {
    fossilOrThrow(fx, ['merge', BRANCH], fx.main);
    fossilOrThrow(fx, ['commit', '-m', 'merge marker', '--no-warnings'], fx.main);
    const r = runGuard();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /inside an executor checkout/);
    assert.doesNotMatch(r.stderr, /To integrate before continuing/);
  });
});
