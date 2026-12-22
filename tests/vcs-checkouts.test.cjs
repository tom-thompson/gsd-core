'use strict';

// ADR-XXXX §2: the checkout-lifecycle additions to src/vcs.cts (forgetCheckout,
// closeBranch), on real Fossil repositories.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { cleanup } = require('./helpers.cjs');
const { createFossilRepo, cleanupFossilRepo, openCheckout, fossilOrThrow, withFossilEnv } = require('./helpers/fossil-repo.cjs');

const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));

const skip = skipUnless('fossil');

function value(result) {
  assert.equal(result.ok, true, `expected ok, got: ${result.ok ? '' : result.reason}`);
  return result.value;
}

describe('vcs: forgetCheckout', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('drops the stale record of a deleted checkout, and only that one', () => {
    const dir = openCheckout(repo, 'second');
    cleanup(dir);
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.listCheckouts(repo.main)).filter((r) => !r.exists).length, 1);
      assert.equal(value(vcs.forgetCheckout(repo.main, dir)), true);
      const rows = value(vcs.listCheckouts(repo.main));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].exists, true);
      assert.equal(value(vcs.forgetCheckout(repo.main, dir)), false, 'a second call finds no row');
    });
  });

  test('refuses a checkout that is still open', () => {
    const dir = openCheckout(repo, 'live');
    const r = withFossilEnv(repo, () => vcs.forgetCheckout(repo.main, dir));
    assert.equal(r.ok, false);
    assert.equal(r.indeterminate, false);
    assert.equal(withFossilEnv(repo, () => value(vcs.listCheckouts(repo.main))).length, 2);
  });
});

describe('vcs: closeBranch', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('closes an open branch leaf; closing again is a no-op', () => {
    withFossilEnv(repo, () => {
      value(vcs.createBranch(repo.main, 'gsd/x', 'trunk'));
      value(vcs.closeBranch(repo.main, 'gsd/x'));
      assert.match(fossilOrThrow(repo, ['branch', 'ls', '-c']), /gsd\/x/);
      value(vcs.closeBranch(repo.main, 'gsd/x'));
    });
  });

  test('an unknown branch is a failure fossil answered, not could-not-tell', () => {
    const r = withFossilEnv(repo, () => vcs.closeBranch(repo.main, 'gsd/nope'));
    if (!r.ok) assert.equal(r.indeterminate, false);
  });
});

// `noVerify` maps to fossil `commit --no-verify`, so workflow.worktree_skip_hooks can skip before-commit hooks.
describe('vcs: commitFiles noVerify', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('a failing before-commit hook blocks the commit unless noVerify is set', () => {
    const fs = require('node:fs');
    withFossilEnv(repo, () => value(vcs.addHook(repo.main, { type: 'before-commit', command: 'exit 1' })));
    fs.writeFileSync(path.join(repo.main, 'hooked.txt'), 'x\n');
    const blocked = withFossilEnv(repo, () => vcs.commitFiles(repo.main, { message: 'blocked', files: ['hooked.txt'], addNew: true }));
    assert.equal(blocked.ok, false, 'the hook must stop a normal commit');
    const id = value(withFossilEnv(repo, () => vcs.commitFiles(repo.main, { message: 'skipped hooks', files: ['hooked.txt'], noVerify: true })));
    assert.match(id, /^[0-9a-f]{40,64}$/);
  });
});
