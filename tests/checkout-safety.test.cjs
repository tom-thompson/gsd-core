'use strict';

// ADR-XXXX §2: executor checkouts (src/checkout-safety.cts), the Fossil successor of
// worktree-safety. Pure planners are tested directly; everything that touches version
// control runs against real Fossil repositories (tests/helpers/fossil-repo.cjs).

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { cleanup } = require('./helpers.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');

const LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const cs = require(path.join(LIB, 'checkout-safety.cjs'));
const vcs = require(path.join(LIB, 'vcs.cjs'));

const skip = skipUnless('fossil');

function value(result) {
  assert.equal(result.ok, true, `expected ok, got: ${result.ok ? '' : result.reason}`);
  return result.value;
}

/** Create an executor checkout of `repo` for `plan` the way `checkout create` does. */
function executor(repo, plan) {
  const planned = cs.planCheckoutCreate(repo.main, { plan });
  assert.equal(planned.ok, true, planned.hint);
  const created = withFossilEnv(repo, () => cs.executeCheckoutCreate(repo.main, planned));
  assert.equal(created.ok, true, created.detail);
  return created;
}

function manifestFor(entries) {
  return JSON.stringify({ orchestrator_root: '.', checkouts: entries });
}

function entryFor(created, extra = {}) {
  return { agent_id: created.plan, checkout_path: created.checkout_path, branch: created.branch, expected_base: created.base, ...extra };
}

function runWave(repo, entries) {
  return withFossilEnv(repo, () => cs.executeCheckoutWaveCleanupPlan(cs.planCheckoutWaveCleanup(repo.main, manifestFor(entries))));
}

// ─── Pure planners ────────────────────────────────────────────────────────────

describe('checkout-safety: manifest normalization', () => {
  test('keeps only executor branches, dedupes on (checkout_path, branch), seeds allowed_bases', () => {
    const r = cs.normalizeCleanupManifest(manifestFor([
      { checkout_path: '/a', branch: 'gsd/01-01', expected_base: 'abc' },
      { checkout_path: '/a', branch: 'gsd/01-01', expected_base: 'abc' },
      { checkout_path: '/b', branch: 'feature/x', expected_base: 'abc' },
      { worktree_path: '/c', branch: 'gsd/01-02', expected_base: 'abc' },
    ]));
    assert.equal(r.ok, true);
    assert.equal(r.entries.length, 1);
    assert.deepEqual(r.entries[0].allowed_bases, ['abc']);
  });

  test('invalid JSON and an empty manifest are distinct reasons', () => {
    assert.equal(cs.normalizeCleanupManifest('{').reason, 'invalid_manifest_json');
    assert.equal(cs.normalizeCleanupManifest(manifestFor([])).reason, 'empty_manifest');
  });
});

describe('checkout-safety: scope helpers', () => {
  test('scope conformance warns per out-of-scope path and ignores SUMMARY artifacts', () => {
    const w = cs.planWaveScopeConformance(['src/a.ts', 'notes/x.md', '.planning/01-SUMMARY.md'], ['src'], 'gsd/p');
    assert.deepEqual(w.map((x) => [x.code, x.path]), [[cs.WAVE_CLEANUP_WARNING.SCOPE_OUT_OF_DECLARED, 'notes/x.md']]);
  });

  test('nothing declared means no advisory', () => {
    assert.deepEqual(cs.planWaveScopeConformance(['a'], [], 'gsd/p'), []);
  });

  test('declared deletions match exactly, never by prefix or glob', () => {
    assert.deepEqual(cs.partitionDeclaredDeletions(['tests/a.js', 'b.ts'], ['tests', '*.ts']), ['tests/a.js', 'b.ts']);
    assert.deepEqual(cs.partitionDeclaredDeletions(['./a\\b/'], ['a/b']), []);
  });
});

describe('checkout-safety: record-agent planner', () => {
  const fields = { agentId: 'a1', checkoutPath: '/x', branch: 'gsd/01-01', base: 'abc' };
  test('appends a valid entry to the checkouts list', () => {
    const plan = cs.planCheckoutRecordAgent(manifestFor([]), fields);
    assert.equal(plan.ok, true);
    assert.equal(JSON.parse(plan.manifest).checkouts.length, 1);
  });
  test('missing field, comma-joined scope, foreign branch and duplicate are refused by reason', () => {
    assert.equal(cs.planCheckoutRecordAgent(manifestFor([]), { ...fields, base: ' ' }).reason, 'missing_field');
    assert.equal(cs.planCheckoutRecordAgent(manifestFor([]), { ...fields, files: 'a,b' }).reason, 'comma_joined_scope');
    assert.equal(cs.planCheckoutRecordAgent(manifestFor([]), { ...fields, branch: 'agent-1' }).reason, 'invalid_entry');
    const once = cs.planCheckoutRecordAgent(manifestFor([]), fields).manifest;
    assert.equal(cs.planCheckoutRecordAgent(once, fields).reason, 'duplicate_entry');
    assert.equal(cs.planCheckoutRecordAgent('{', fields).reason, 'invalid_manifest_json');
  });
});

describe('checkout-safety: create planner', () => {
  test('defaults: branch gsd/<plan>, base current, placement beside the main checkout', () => {
    const main = path.join(path.sep === '\\' ? 'C:\\' : '/', 'work', 'proj');
    const p = cs.planCheckoutCreate(main, { plan: '01-02' });
    assert.equal(p.ok, true);
    assert.equal(p.branch, 'gsd/01-02');
    assert.equal(p.base, 'current');
    assert.equal(p.checkoutPath, path.join(path.dirname(main), '.gsd-checkouts', 'proj', '01-02'));
  });
  test('unsafe values are refused before fossil runs', () => {
    const main = path.resolve('/work/proj');
    assert.equal(cs.planCheckoutCreate(main, { plan: '' }).reason, 'missing_field');
    assert.equal(cs.planCheckoutCreate(main, { plan: '../x' }).reason, 'invalid_plan');
    assert.equal(cs.planCheckoutCreate(main, { plan: 'p', base: '--x' }).reason, 'unsafe_leading_dash');
    assert.equal(cs.planCheckoutCreate(main, { plan: 'p', checkoutPath: 'a/../b' }).reason, 'unsafe_path_traversal');
    assert.equal(cs.planCheckoutCreate(main, { plan: 'p', branch: 'main' }).reason, 'invalid_branch');
  });
});

// ─── Real repositories ────────────────────────────────────────────────────────

describe('checkout-safety: create and inventory', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('create opens a marked checkout on a new branch at the main checkout head', () => {
    const head = withFossilEnv(repo, () => value(vcs.headId(repo.main)));
    const c = executor(repo, '01-01');
    assert.equal(c.base, head);
    assert.equal(withFossilEnv(repo, () => value(vcs.currentBranch(c.checkout_path))), 'gsd/01-01');
    assert.equal(vcs.readCheckoutMarker(c.checkout_path).plan, '01-01');
    assert.ok(c.checkout_path.startsWith(cs.checkoutPlacementRoot(repo.main)));
  });

  test('create refuses an existing branch and leaves no checkout behind', () => {
    executor(repo, '01-01');
    const planned = cs.planCheckoutCreate(repo.main, { plan: 'again', branch: 'gsd/01-01' });
    const r = withFossilEnv(repo, () => cs.executeCheckoutCreate(repo.main, planned));
    assert.equal(r.reason, 'branch_exists');
    assert.equal(fs.existsSync(planned.checkoutPath), false);
  });

  test('health: a deleted checkout dir is an orphan, a live one is not, and prune forgets only the orphan', () => {
    const live = executor(repo, 'live');
    const gone = executor(repo, 'gone');
    cleanup(gone.checkout_path);
    const health = withFossilEnv(repo, () => cs.inspectCheckoutHealth(repo.main));
    assert.equal(health.ok, true);
    assert.deepEqual(health.findings.map((f) => f.kind), ['orphan']);
    const forgotten = withFossilEnv(repo, () => cs.pruneStaleCheckouts(repo.main));
    assert.equal(forgotten.length, 1);
    const roots = withFossilEnv(repo, () => value(vcs.listCheckouts(repo.main))).map((r) => r.root);
    assert.ok(roots.some((r) => vcs.findCheckoutRoot(r) === live.checkout_path));
    assert.equal(roots.length, 2);
  });

  test('a stale-after window turns an old checkout into a stale finding', () => {
    executor(repo, 'old');
    const health = withFossilEnv(repo, () => cs.inspectCheckoutHealth(repo.main, { staleAfterMs: 1, nowMs: Date.now() + 60_000 }));
    assert.deepEqual(health.findings.map((f) => f.kind), ['stale']);
  });

  test('outside a checkout the reason is not_a_checkout; a timed-out listing is vcs_timed_out (could not tell)', () => {
    assert.equal(cs.inspectCheckoutHealth(repo.root).reason, 'not_a_checkout');
    const timedOut = () => ({ exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', timedOut: true, error: null });
    const r = cs.inspectCheckoutHealth(repo.main, {}, { vcs: { exec: timedOut } });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'vcs_timed_out');
    assert.deepEqual(cs.pruneStaleCheckouts(repo.main, { vcs: { exec: timedOut }, writeErr: () => {} }), []);
  });
});

describe('checkout-safety: wave cleanup', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('two executors committing in parallel are both merged, removed and their branches closed', () => {
    const a = executor(repo, '01-01');
    const b = executor(repo, '01-02');
    writeFile(repo, 'a.txt', 'a\n', a.checkout_path);
    writeFile(repo, 'b.txt', 'b\n', b.checkout_path);
    withFossilEnv(repo, () => {
      commitAll(repo, 'a', ['a.txt'], { checkout: a.checkout_path });
      commitAll(repo, 'b', ['b.txt'], { checkout: b.checkout_path });
    });
    const r = runWave(repo, [entryFor(a, { files_modified: ['a.txt'] }), entryFor(b, { files_modified: ['other'] })]);
    assert.equal(r.ok, true, JSON.stringify(r.entries));
    assert.deepEqual(r.entries.map((e) => e.status), ['merged_removed', 'merged_removed']);
    assert.ok(fs.existsSync(path.join(repo.main, 'a.txt')) && fs.existsSync(path.join(repo.main, 'b.txt')));
    assert.equal(fs.existsSync(a.checkout_path), false);
    assert.deepEqual(r.warnings.map((w) => [w.code, w.path]), [[cs.WAVE_CLEANUP_WARNING.SCOPE_OUT_OF_DECLARED, 'b.txt']]);
    const closed = fossilOrThrow(repo, ['branch', 'ls', '-c']);
    assert.match(closed, /gsd\/01-01/);
    assert.equal(withFossilEnv(repo, () => value(vcs.isClean(repo.main))), true);
  });

  test('a checkout with uncommitted work is blocked and kept', () => {
    const a = executor(repo, '01-01');
    writeFile(repo, 'wip.txt', 'wip\n', a.checkout_path);
    const r = runWave(repo, [entryFor(a)]);
    assert.equal(r.entries[0].reason, 'checkout_dirty');
    assert.ok(fs.existsSync(a.checkout_path));
  });

  test('an uncommitted SUMMARY is rescued into the main checkout, and does not block', () => {
    const a = executor(repo, '01-01');
    writeFile(repo, 'x.txt', 'x\n', a.checkout_path);
    withFossilEnv(repo, () => commitAll(repo, 'x', ['x.txt'], { checkout: a.checkout_path }));
    writeFile(repo, '.planning/01-01-SUMMARY.md', '# done\n', a.checkout_path);
    const r = runWave(repo, [entryFor(a)]);
    assert.equal(r.entries[0].status, 'merged_removed', JSON.stringify(r.entries[0]));
    assert.equal(fs.readFileSync(path.join(repo.main, '.planning', '01-01-SUMMARY.md'), 'utf8'), '# done\n');
  });

  test('an undeclared deletion blocks; the same deletion declared merges', () => {
    const a = executor(repo, '01-01');
    withFossilEnv(repo, () => {
      fossilOrThrow(repo, ['rm', '--hard', 'README.md'], a.checkout_path);
      fossilOrThrow(repo, ['commit', '-m', 'rm', '--no-warnings', '--nosync', '--hash'], a.checkout_path);
    });
    assert.equal(runWave(repo, [entryFor(a)]).entries[0].reason, 'branch_contains_deletions');
    const ok = runWave(repo, [entryFor(a, { declared_deletions: ['README.md'] })]);
    assert.equal(ok.entries[0].status, 'merged_removed');
    assert.equal(fs.existsSync(path.join(repo.main, 'README.md')), false);
  });

  test('a fork point outside the allowed bases is base_mismatch; a wrong branch is branch_mismatch', () => {
    const a = executor(repo, '01-01');
    assert.equal(runWave(repo, [entryFor(a, { expected_base: 'deadbeef' })]).entries[0].reason, 'base_mismatch');
    assert.equal(runWave(repo, [entryFor(a, { branch: 'gsd/other' })]).entries[0].reason, 'branch_mismatch');
  });

  test('a conflicting merge is stopped: reverted, reported, checkout kept, later entries still run', () => {
    const a = executor(repo, '01-01');
    const b = executor(repo, '01-02');
    writeFile(repo, 'README.md', 'from a\n', a.checkout_path);
    writeFile(repo, 'README.md', 'from main\n');
    writeFile(repo, 'b.txt', 'b\n', b.checkout_path);
    withFossilEnv(repo, () => {
      commitAll(repo, 'a', ['README.md'], { checkout: a.checkout_path });
      commitAll(repo, 'main', ['README.md']);
      commitAll(repo, 'b', ['b.txt'], { checkout: b.checkout_path });
    });
    const head = withFossilEnv(repo, () => value(vcs.headId(repo.main)));
    const r = runWave(repo, [entryFor(a, { allowed_bases: [a.base] }), entryFor(b)]);
    assert.equal(r.entries[0].reason, 'merge_conflict');
    assert.match(r.entries[0].stderr, /README\.md/);
    assert.ok(fs.existsSync(a.checkout_path));
    assert.equal(r.entries[1].status, 'merged_removed');
    assert.equal(fs.readFileSync(path.join(repo.main, 'README.md'), 'utf8'), 'from main\n');
    assert.notEqual(withFossilEnv(repo, () => value(vcs.headId(repo.main))), head);
  });

  test('uncommitted work in the main checkout halts the wave before any merge', () => {
    const a = executor(repo, '01-01');
    const b = executor(repo, '01-02');
    writeFile(repo, 'README.md', 'local edit\n');
    const r = runWave(repo, [entryFor(a), entryFor(b)]);
    assert.equal(r.entries[0].reason, 'main_checkout_dirty');
    assert.equal(r.pending.length, 1);
    assert.equal(fs.readFileSync(path.join(repo.main, 'README.md'), 'utf8'), 'local edit\n');
  });

  test('a checkout deleted without fossil close merges with an accepted-absent warning and its record is forgotten', () => {
    const a = executor(repo, '01-01');
    writeFile(repo, 'a.txt', 'a\n', a.checkout_path);
    withFossilEnv(repo, () => commitAll(repo, 'a', ['a.txt'], { checkout: a.checkout_path }));
    cleanup(a.checkout_path);
    const r = runWave(repo, [entryFor(a)]);
    assert.equal(r.entries[0].status, 'merged_removed', JSON.stringify(r.entries[0]));
    assert.equal(r.warnings[0].code, cs.WAVE_CLEANUP_WARNING.ACCEPTED_ABSENT_CHECKOUT);
    assert.equal(withFossilEnv(repo, () => value(vcs.listCheckouts(repo.main))).length, 1);
  });

  test('an absent path the repository never recorded is blocked', () => {
    const r = runWave(repo, [{ agent_id: 'x', checkout_path: path.join(repo.root, 'nowhere'), branch: 'gsd/x', expected_base: 'abc' }]);
    assert.equal(r.entries[0].reason, 'branch_mismatch');
  });
});
