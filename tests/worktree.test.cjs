// allow-test-rule: source-text-is-the-product
// Workflow markdown is the installed orchestration contract.

'use strict';

/**
 * Executor checkout dispatch contracts for execute-plan.md (Fossil port of the git-worktree
 * cluster: #48, #2015, #2075, #2431, #2774).
 *
 * The git-only halves of this file (git worktree discovery, locked-worktree teardown,
 * `git clean` audits) went with git. GSD now creates every executor checkout itself, so what
 * remains is: execute-plan's Pattern A creates the checkout, embeds the canonical verify-only
 * guard, never passes a harness isolation flag, and merges/removes the checkout through the
 * `gsd_run checkout` verbs. The guard itself is executed in tests/worktree-cleanup.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileNormalized } = require('./helpers.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const EXECUTE_PLAN_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'execute-plan.md');

function patternA() {
  const line = readFileNormalized(EXECUTE_PLAN_PATH).split('\n').find((l) => l.startsWith('**Pattern A:**'));
  assert.ok(line, 'execute-plan.md carries the Pattern A dispatch line');
  return line;
}

describe('execute-plan Pattern A: GSD-created executor checkout (#48)', () => {
  test('captures the base with gsd_run vcs head and runs the base-check before spawning', () => {
    const a = patternA();
    assert.ok(a.includes('EXPECTED_BASE=$(gsd_run vcs head --raw)'));
    const check = a.indexOf('gsd_run checkout base-check --mode "$ISOLATION"');
    const spawn = a.indexOf('Spawning executor agent');
    assert.ok(check !== -1 && spawn !== -1 && check < spawn);
  });

  test('a degrade re-records ISOLATION=none before the spawn (#3045)', () => {
    assert.ok(patternA().includes('gsd_run query dispatch-isolation --raw --force-isolation none'));
  });

  test('creates the checkout before the spawn and merges + removes it after', () => {
    const a = patternA();
    const create = a.indexOf('gsd_run checkout create --plan');
    const spawn = a.indexOf('Spawning executor agent');
    const merge = a.indexOf('gsd_run checkout merge --path "$CHECKOUT_PATH"');
    const remove = a.indexOf('gsd_run checkout remove --path "$CHECKOUT_PATH" --close-branch');
    assert.ok(create !== -1 && create < spawn, 'checkout create precedes the spawn');
    assert.ok(merge > spawn && remove > merge, 'merge, then remove, after the executor returns');
  });

  test('never passes a harness isolation flag; embeds the verify-only guard (exit 42)', () => {
    const a = patternA();
    assert.ok(a.includes('Never pass a harness isolation parameter'));
    assert.ok(a.includes('gsd-core/references/worktree-branch-check.md'));
    assert.ok(/verify-only and fail-closed/.test(a) && a.includes('exit 42'));
    assert.ok(!a.includes('{harnessFlag}'));
  });

  test('base correction is the orchestrator\'s job, never the sub-agent\'s (supersedes #2015)', () => {
    assert.ok(/the sub-agent never rewrites a checkout it did not create/.test(patternA()));
  });
});

describe('execute-plan: checkout-mode detection uses the GSD marker', () => {
  test('every IS_WORKTREE probe reads .gsd-checkout.json, none reads .git', () => {
    const lines = readFileNormalized(EXECUTE_PLAN_PATH).split('\n').filter((l) => l.startsWith('IS_WORKTREE='));
    assert.ok(lines.length >= 3);
    for (const l of lines) {
      assert.equal(l, 'IS_WORKTREE=$([ -f .gsd-checkout.json ] && echo "true" || echo "false")');
    }
  });
});
