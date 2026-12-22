'use strict';

/**
 * gsd-quick-batch-merge-integration.test.cjs — real-repository integration
 * tests connecting quick-batch's PURE merge routing (`routeMergeOutcome`,
 * `src/quick-batch-dispatch.cts`) to the REAL bounded primitive it wraps
 * (`executeCheckoutWaveCleanupPlan`, `src/checkout-safety.cts`), on Fossil
 * executor checkouts (ADR-XXXX §2). Rows 34/35 (#3676) are asserted against a
 * real checkout directory and a real undeclared-deletion diff. The git-only
 * submodule rows were dropped with the git backend.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, fossilOrThrow, withFossilEnv } = require('./helpers/fossil-repo.cjs');

const cs = require('../gsd-core/bin/lib/checkout-safety.cjs');
const { routeMergeOutcome } = require('../gsd-core/bin/lib/quick-batch-dispatch.cjs');

const skip = skipUnless('fossil');

function withRepo(fn) {
  const repo = createFossilRepo({ prefix: 'gsd-qb-merge-' });
  try {
    return fn(repo);
  } finally {
    cleanupFossilRepo(repo);
  }
}

function executor(repo, plan) {
  const created = withFossilEnv(repo, () => cs.executeCheckoutCreate(repo.main, cs.planCheckoutCreate(repo.main, { plan })));
  assert.equal(created.ok, true, created.detail);
  return created;
}

function entry(c, extra = {}) {
  return { agent_id: c.plan, checkout_path: c.checkout_path, branch: c.branch, expected_base: c.base, ...extra };
}

function wave(repo, entries) {
  return withFossilEnv(repo, () => cs.executeCheckoutWaveCleanupPlan(cs.planCheckoutWaveCleanup(repo.main, { checkouts: entries })));
}

describe('quick-batch merge routing — real checkout preserved on a merge failure (row 34)', { skip }, () => {
  test('a genuine merge conflict blocks the entry AND leaves the checkout on disk; routeMergeOutcome confirms preserveWorktree', () => {
    withRepo((repo) => {
      const c = executor(repo, 'conflict');
      writeFile(repo, 'shared.txt', 'checkout version\n', c.checkout_path);
      writeFile(repo, 'shared.txt', 'main version\n');
      withFossilEnv(repo, () => {
        commitAll(repo, 'checkout', ['shared.txt'], { checkout: c.checkout_path });
        commitAll(repo, 'main', ['shared.txt']);
      });
      const result = wave(repo, [entry(c)]);
      assert.equal(result.entries[0].status, 'blocked');
      assert.equal(result.entries[0].reason, 'merge_conflict');
      assert.ok(fs.existsSync(c.checkout_path));
      const routing = routeMergeOutcome({ kind: 'merge_failed', detail: result.entries[0].reason });
      assert.equal(routing.preserveWorktree, true);
      assert.equal(fs.readFileSync(path.join(repo.main, 'shared.txt'), 'utf8'), 'main version\n');
    });
  });
});

describe('quick-batch merge routing — real undeclared-deletion detection (row 35)', { skip }, () => {
  test('an undeclared deletion blocks and preserves the checkout; a declared one merges and removes it', () => {
    withRepo((repo) => {
      writeFile(repo, 'doomed.txt', 'x\n');
      withFossilEnv(repo, () => commitAll(repo, 'add doomed', ['doomed.txt']));
      const c = executor(repo, 'deleter');
      withFossilEnv(repo, () => {
        fossilOrThrow(repo, ['rm', '--hard', 'doomed.txt'], c.checkout_path);
        fossilOrThrow(repo, ['commit', '-m', 'rm', '--no-warnings', '--nosync', '--hash'], c.checkout_path);
      });
      const blocked = wave(repo, [entry(c)]);
      assert.equal(blocked.entries[0].reason, 'branch_contains_deletions');
      assert.ok(fs.existsSync(c.checkout_path));
      assert.match(routeMergeOutcome({ kind: 'scope_violation', detail: blocked.entries[0].reason }).failureReason, /branch_contains_deletions/);

      const merged = wave(repo, [entry(c, { declared_deletions: ['doomed.txt'] })]);
      assert.equal(merged.entries[0].status, 'merged_removed');
      assert.equal(fs.existsSync(c.checkout_path), false);
      assert.equal(fs.existsSync(path.join(repo.main, 'doomed.txt')), false);
      assert.equal(routeMergeOutcome({ kind: 'merged' }).action, 'complete');
    });
  });
});

describe('quick-batch merge routing — checkout ownership tampering (Security AC)', { skip }, () => {
  test('an entry naming a non-executor branch (the repo trunk) is dropped at normalization and never reaches fossil', () => {
    withRepo((repo) => {
      const plan = cs.planCheckoutWaveCleanup(repo.main, { checkouts: [{ agent_id: 'x', checkout_path: repo.main, branch: 'trunk', expected_base: 'abc' }] });
      assert.equal(plan.ok, false);
      assert.equal(plan.reason, 'empty_manifest');
    });
  });

  test('a plausible executor branch that was never created is blocked, never merged', () => {
    withRepo((repo) => {
      const head = fossilOrThrow(repo, ['info']).match(/checkout:\s+(\S+)/)[1];
      const r = wave(repo, [{ agent_id: 'x', checkout_path: path.join(repo.root, 'ghost'), branch: 'gsd/ghost', expected_base: head }]);
      assert.equal(r.entries[0].status, 'blocked');
      assert.equal(fossilOrThrow(repo, ['info']).match(/checkout:\s+(\S+)/)[1], head);
    });
  });

  test('one sibling\'s path with the other sibling\'s branch is branch_mismatch; both checkouts survive', () => {
    withRepo((repo) => {
      const a = executor(repo, 'a');
      const b = executor(repo, 'b');
      const r = wave(repo, [{ ...entry(a), branch: b.branch }]);
      assert.equal(r.entries[0].reason, 'branch_mismatch');
      assert.ok(fs.existsSync(a.checkout_path) && fs.existsSync(b.checkout_path));
    });
  });
});

describe('quick-batch merge routing — advisory scope drift merges but warns (Scheduling AC)', { skip }, () => {
  test('a committed path outside files_modified merges with a scope_out_of_declared warning; an exact match warns nothing', () => {
    withRepo((repo) => {
      const drift = executor(repo, 'drift');
      const exact = executor(repo, 'exact');
      writeFile(repo, 'src/in.txt', 'in\n', drift.checkout_path);
      writeFile(repo, 'notes/out.txt', 'out\n', drift.checkout_path);
      writeFile(repo, 'lib/x.txt', 'x\n', exact.checkout_path);
      withFossilEnv(repo, () => {
        commitAll(repo, 'drift', ['src/in.txt', 'notes/out.txt'], { checkout: drift.checkout_path });
        commitAll(repo, 'exact', ['lib/x.txt'], { checkout: exact.checkout_path });
      });
      const r = wave(repo, [entry(drift, { files_modified: ['src'] }), entry(exact, { files_modified: ['lib/x.txt'] })]);
      assert.deepEqual(r.entries.map((e) => e.status), ['merged_removed', 'merged_removed']);
      assert.deepEqual(r.entries[0].warnings.map((w) => [w.code, w.path]), [[cs.WAVE_CLEANUP_WARNING.SCOPE_OUT_OF_DECLARED, 'notes/out.txt']]);
      assert.deepEqual(r.entries[1].warnings, []);
    });
  });
});
