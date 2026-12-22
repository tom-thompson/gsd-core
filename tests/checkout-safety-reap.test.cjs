'use strict';

// ADR-XXXX §2: reaping orphaned isolation state of executor checkouts
// (src/checkout-safety.cts reapOrphanCheckouts), on real Fossil repositories.
// Removal needs positive evidence; anything that could not be told is kept.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { cleanup } = require('./helpers.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, openCheckout, withFossilEnv } = require('./helpers/fossil-repo.cjs');

const LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const cs = require(path.join(LIB, 'checkout-safety.cjs'));

const skip = skipUnless('fossil');

function executor(repo, plan) {
  const created = withFossilEnv(repo, () => cs.executeCheckoutCreate(repo.main, cs.planCheckoutCreate(repo.main, { plan })));
  assert.equal(created.ok, true, created.detail);
  return created.checkout_path;
}

function reap(repo, deps = {}) {
  return withFossilEnv(repo, () => cs.reapOrphanCheckoutsDetailed(repo.main, { reapMtimeGuardMs: 0, ...deps }));
}

function rowFor(results, dir) {
  const row = results.find((r) => path.resolve(r.path).toLowerCase() === path.resolve(dir).toLowerCase());
  assert.ok(row, `no reap row for ${dir}: ${JSON.stringify(results)}`);
  return row;
}

describe('checkout-safety: reap orphans', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('a merged, clean, idle executor checkout is removed', () => {
    const dir = executor(repo, 'done');
    writeFile(repo, 'd.txt', 'd\n', dir);
    withFossilEnv(repo, () => {
      commitAll(repo, 'd', ['d.txt'], { checkout: dir });
      assert.equal(cs.mergeExecutorBranch(repo.main, 'gsd/done').ok, true);
    });
    const { results, scan } = reap(repo);
    assert.equal(scan, 'scanned');
    assert.deepEqual(rowFor(results, dir), { path: dir, status: 'reaped', reason: 'merged_and_clean' });
    assert.equal(fs.existsSync(dir), false);
  });

  test('unmerged work, uncommitted work, a fresh checkout and a live worker are kept', () => {
    const unmerged = executor(repo, 'unmerged');
    writeFile(repo, 'u.txt', 'u\n', unmerged);
    withFossilEnv(repo, () => commitAll(repo, 'u', ['u.txt'], { checkout: unmerged }));
    const dirty = executor(repo, 'dirty');
    writeFile(repo, 'wip.txt', 'wip\n', dirty);
    const busy = executor(repo, 'busy');
    fs.writeFileSync(cs.workerRecordPath(busy), JSON.stringify({ state: 'running', pid: process.pid }));

    const { results } = reap(repo);
    assert.equal(rowFor(results, unmerged).reason, 'branch_not_merged');
    assert.equal(rowFor(results, dirty).reason, 'uncommitted_work');
    assert.equal(rowFor(results, busy).reason, 'worker_alive');
    for (const d of [unmerged, dirty, busy]) assert.ok(fs.existsSync(d));

    const fresh = reap(repo, { reapMtimeGuardMs: 60 * 60 * 1000 }).results;
    assert.equal(rowFor(fresh, unmerged).reason, 'too_fresh');
  });

  test('a checkout GSD did not create (no marker) is never reaped', () => {
    const foreign = openCheckout(repo, 'foreign');
    assert.equal(rowFor(reap(repo).results, foreign).reason, 'not_an_executor_checkout');
    assert.ok(fs.existsSync(foreign));
  });

  test('a stale record of a deleted checkout is forgotten', () => {
    const dir = executor(repo, 'gone');
    cleanup(dir);
    assert.equal(rowFor(reap(repo).results, dir).reason, 'stale_entry_forgotten');
    assert.deepEqual(reap(repo).results, []);
  });

  test('leftover directories under the placement root: empty ones go, ones holding files stay', () => {
    const root = cs.checkoutPlacementRoot(repo.main);
    const empty = path.join(root, 'empty');
    const full = path.join(root, 'full');
    fs.mkdirSync(empty, { recursive: true });
    fs.mkdirSync(full, { recursive: true });
    fs.writeFileSync(path.join(full, 'notes.txt'), 'keep me');
    const { results } = reap(repo);
    assert.equal(rowFor(results, empty).reason, 'empty_residue');
    assert.equal(rowFor(results, full).reason, 'residue_holds_files');
    assert.equal(fs.existsSync(empty), false);
    assert.ok(fs.existsSync(path.join(full, 'notes.txt')));
  });

  test('a listing that could not be read reaps nothing and says why', () => {
    executor(repo, 'p');
    const timedOut = () => ({ exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', timedOut: true, error: null });
    assert.deepEqual(reap(repo, { vcs: { exec: timedOut } }), { results: [], scan: 'list_timed_out' });
    assert.equal(cs.reapOrphanCheckoutsDetailed(repo.root).scan, 'not_a_checkout');
  });
});
