'use strict';

// #683 ported to Fossil (ADR-XXXX §2): src/checkout-base-ref.cts decides whether a
// parallel dispatch degrades to sequential, by comparing the main checkout's current
// check-in with the default-branch tip, and reports an executor checkout's drift.
// Real repositories (tests/helpers/fossil-repo.cjs); the could-not-tell rule (#3050,
// #3911) is pinned with a scripted runner.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  openCheckout,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const libDir = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const baseRef = require(path.join(libDir, 'checkout-base-ref.cjs'));
const vcs = require(path.join(libDir, 'vcs.cjs'));

const skip = skipUnless('fossil');

const SPAWN_BASE = { stdout: '', stderr: '', signal: null, error: null, timedOut: false };
const timeoutExec = () => ({ ...SPAWN_BASE, exitCode: 1, timedOut: true, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
const throwingExec = () => { throw new Error('fossil must not be spawned'); };

function trunkTip(repo) {
  return withFossilEnv(repo, () => {
    const r = vcs.resolveCheckin(repo.main, 'trunk');
    assert.equal(r.ok, true);
    return r.value;
  });
}

describe('evaluateCheckoutBaseDegrade on a real repository', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('main checkout at the trunk tip: no degrade', () => {
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main));
    assert.equal(v.shouldDegrade, false);
    assert.equal(v.reason, 'head-matches-trunk');
    assert.equal(v.headId, trunkTip(repo));
    assert.equal(v.trunkRef, 'trunk');
    assert.equal(v.headAbsenceVerified, null);
  });

  test('evaluating from a subdirectory reads the same checkout', () => {
    writeFile(repo, 'sub/x.txt', 'x');
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(path.join(repo.main, 'sub')));
    assert.equal(v.reason, 'head-matches-trunk');
  });

  test('trunk moved on from another checkout: head-behind-trunk with the count', () => {
    const other = openCheckout(repo, 'other');
    writeFile(repo, 'a.txt', 'a', other);
    commitAll(repo, 'a', ['a.txt'], { checkout: other });
    writeFile(repo, 'b.txt', 'b', other);
    commitAll(repo, 'b', ['b.txt'], { checkout: other });
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main));
    assert.equal(v.shouldDegrade, true);
    assert.equal(v.reason, 'head-behind-trunk');
    assert.equal(v.behind, 2);
    assert.equal(v.trunkId, trunkTip(repo));
    assert.match(v.message, /fossil update trunk/);
  });

  test('main checkout on a branch ahead of trunk: head-off-trunk', () => {
    writeFile(repo, 'f.txt', 'f');
    commitAll(repo, 'feature', ['f.txt'], { branch: 'feature' });
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main));
    assert.equal(v.shouldDegrade, true);
    assert.equal(v.reason, 'head-off-trunk');
  });

  test('main checkout on a branch while trunk also moved: head-diverged-from-trunk', () => {
    writeFile(repo, 'f.txt', 'f');
    commitAll(repo, 'feature', ['f.txt'], { branch: 'feature' });
    const other = openCheckout(repo, 'other', 'trunk');
    writeFile(repo, 't.txt', 't', other);
    commitAll(repo, 'trunk moves', ['t.txt'], { checkout: other });
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main));
    assert.equal(v.shouldDegrade, true);
    assert.equal(v.reason, 'head-diverged-from-trunk');
  });

  test('the main-branch setting names the default branch', () => {
    writeFile(repo, 'd.txt', 'd');
    commitAll(repo, 'develop', ['d.txt'], { branch: 'develop' });
    fossilOrThrow(repo, ['settings', 'main-branch', 'develop']);
    const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main));
    assert.equal(v.reason, 'head-matches-trunk');
    assert.equal(v.trunkRef, 'develop');
  });

  test('outside any checkout: no-head, verified absence, degrades', () => {
    const dir = createTempDir('gsd-baseref-none-');
    try {
      const v = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(dir));
      assert.equal(v.shouldDegrade, true);
      assert.equal(v.reason, 'no-head');
      assert.equal(v.headAbsenceVerified, true);
    } finally {
      cleanup(dir);
    }
  });

  test('evaluateCheckoutBaseDegradeForCwd agrees with the direct evaluation', () => {
    const a = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegradeForCwd(repo.main, 'orchestrator-worktree'));
    const b = withFossilEnv(repo, () => baseRef.evaluateCheckoutBaseDegrade(repo.main, 'orchestrator-worktree'));
    assert.deepEqual(a, b);
  });
});

describe('evaluateCheckoutBaseDegrade without fossil answering', () => {
  test('harness-worktree is checked like orchestrator-worktree: same verdict for the same fossil answers', () => {
    const h = baseRef.evaluateCheckoutBaseDegrade('/repo', 'harness-worktree', { exec: timeoutExec });
    const o = baseRef.evaluateCheckoutBaseDegrade('/repo', 'orchestrator-worktree', { exec: timeoutExec });
    assert.deepEqual(h, o);
    assert.equal(h.reason, 'head-unresolvable');
  });

  test('a timed-out fossil is could-not-tell: degrades, absence NOT verified (#3050)', () => {
    const v = baseRef.evaluateCheckoutBaseDegrade('/repo', 'orchestrator-worktree', { exec: timeoutExec });
    assert.equal(v.shouldDegrade, true);
    assert.equal(v.reason, 'head-unresolvable');
    assert.equal(v.headAbsenceVerified, null);
  });

  test('a missing fossil binary (exit 127) is could-not-tell too', () => {
    const exec = () => ({ ...SPAWN_BASE, exitCode: 127, error: Object.assign(new Error('spawn fossil ENOENT'), { code: 'ENOENT' }) });
    const v = baseRef.evaluateCheckoutBaseDegrade('/repo', 'orchestrator-worktree', { exec });
    assert.equal(v.reason, 'head-unresolvable');
  });

  test('classifyCheckoutHead keeps indeterminate apart from definitive absence', () => {
    assert.equal(baseRef.classifyCheckoutHead('/repo', { exec: timeoutExec }).status, 'indeterminate');
    const notCheckout = () => ({ ...SPAWN_BASE, exitCode: 1, stderr: 'not within an open check-out' });
    assert.equal(baseRef.classifyCheckoutHead('/repo', { exec: notCheckout }).status, 'definitive-absence');
  });
});

describe('classifyCheckoutHead on a real repository', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('present carries the full current check-in id', () => {
    const c = withFossilEnv(repo, () => baseRef.classifyCheckoutHead(repo.main));
    assert.equal(c.status, 'present');
    assert.equal(c.headId, trunkTip(repo));
  });
});

describe('evaluateCheckoutDrift for executor checkouts', { skip }, () => {
  let repo;
  let execDir;
  beforeEach(() => {
    repo = createFossilRepo();
    execDir = path.join(repo.root, 'exec-01');
    withFossilEnv(repo, () => {
      const r = vcs.createCheckout({ repository: repo.repository, dir: execDir, from: 'trunk', branch: 'gsd/01-01', mainRoot: repo.main, plan: '01-01' });
      assert.equal(r.ok, true, r.ok ? '' : r.reason);
    });
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('fresh executor checkout: fork point is the trunk tip, no drift', () => {
    const d = withFossilEnv(repo, () => baseRef.evaluateCheckoutDrift(execDir));
    assert.equal(d.ok, true);
    assert.equal(d.branch, 'gsd/01-01');
    assert.equal(d.forkPoint, trunkTip(repo));
    assert.equal(d.behind, 0);
    assert.equal(d.drifted, false);
  });

  test('executor commits do not count as drift; trunk commits do', () => {
    writeFile(repo, 'e.txt', 'e', execDir);
    commitAll(repo, 'executor work', ['e.txt'], { checkout: execDir });
    let d = withFossilEnv(repo, () => baseRef.evaluateCheckoutDrift(execDir));
    assert.equal(d.drifted, false);

    writeFile(repo, 'm.txt', 'm');
    commitAll(repo, 'trunk work', ['m.txt']);
    d = withFossilEnv(repo, () => baseRef.evaluateCheckoutDrift(execDir));
    assert.equal(d.ok, true);
    assert.equal(d.behind, 1);
    assert.equal(d.drifted, true);
    assert.equal(d.trunkId, trunkTip(repo));
  });

  test('a checkout without the GSD marker is refused, not guessed', () => {
    const plain = openCheckout(repo, 'plain');
    const d = withFossilEnv(repo, () => baseRef.evaluateCheckoutDrift(plain));
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'not-an-executor-checkout');
    assert.equal(d.indeterminate, false);
  });

  test('a directory outside any checkout is not-a-checkout', () => {
    const dir = createTempDir('gsd-drift-none-');
    try {
      const d = baseRef.evaluateCheckoutDrift(dir);
      assert.equal(d.reason, 'not-a-checkout');
    } finally {
      cleanup(dir);
    }
  });

  test('fossil timing out is unresolvable AND indeterminate (#3911)', () => {
    const d = baseRef.evaluateCheckoutDrift(execDir, { exec: timeoutExec });
    assert.equal(d.ok, false);
    assert.equal(d.reason, 'unresolvable');
    assert.equal(d.indeterminate, true);
    assert.equal(d.drifted, null);
  });

  test('cmdCheckoutBaseCheck --checkout emits the drift report as JSON', () => {
    let out = '';
    const r = withFossilEnv(repo, () => baseRef.cmdCheckoutBaseCheck(stubProjectContext(repo.main), ['--checkout', execDir], { write: (s) => { out += s; } }));
    assert.deepEqual(JSON.parse(out), r);
    assert.equal(r.drifted, false);
  });

  test('cmdCheckoutBaseCheck without --checkout evaluates the context checkout', () => {
    let out = '';
    const r = withFossilEnv(repo, () => baseRef.cmdCheckoutBaseCheck(stubProjectContext(repo.main), [], { write: (s) => { out += s; } }));
    assert.equal(JSON.parse(out).reason, 'head-matches-trunk');
    assert.equal(r.shouldDegrade, false);
  });
});

describe('cmdCheckoutBaseCheck argument handling', () => {
  test('an invalid --mode fails closed before any spawn', () => {
    assert.throws(
      () => baseRef.cmdCheckoutBaseCheck(stubProjectContext('/repo'), ['--mode', 'bogus'], { exec: throwingExec, write: () => {} }),
      /--mode must be/,
    );
  });

  test('--mode harness-worktree is accepted and runs the same check (no harness-only verdict)', () => {
    let out = '';
    baseRef.cmdCheckoutBaseCheck(stubProjectContext('/repo'), ['--mode', 'harness-worktree'], { exec: timeoutExec, write: (s) => { out += s; } });
    assert.equal(JSON.parse(out).reason, 'head-unresolvable');
  });

  test('--checkout without a directory is refused', () => {
    assert.throws(() => baseRef.cmdCheckoutBaseCheck(stubProjectContext('/repo'), ['--checkout'], { write: () => {} }), /requires a directory/);
  });

  test('a string root instead of a ProjectContext is refused (#6878)', () => {
    assert.throws(() => baseRef.cmdCheckoutBaseCheck('/repo', [], { write: () => {} }));
  });
});

describe('installer helpers kept until Phase 7', () => {
  test('applyWorktreeBaseRef sets head when absent, never clobbers', () => {
    const s = {};
    assert.equal(baseRef.applyWorktreeBaseRef(s).changed, true);
    assert.equal(baseRef.readBaseRefFromSettings(s), 'head');
    assert.equal(baseRef.applyWorktreeBaseRef(s).skipped, 'already-head');
    const other = { worktree: { baseRef: 'fresh' } };
    assert.equal(baseRef.applyWorktreeBaseRef(other).skipped, 'explicit-other');
    assert.equal(other.worktree.baseRef, 'fresh');
  });

  test('applyWorktreeBaseRef rejects non-objects; readBaseRefFromSettings tolerates junk', () => {
    assert.throws(() => baseRef.applyWorktreeBaseRef(null), TypeError);
    assert.throws(() => baseRef.applyWorktreeBaseRef([]), TypeError);
    assert.equal(baseRef.readBaseRefFromSettings(null), null);
    assert.equal(baseRef.readBaseRefFromSettings({ worktree: [] }), null);
    assert.equal(baseRef.readBaseRefFromSettings({ worktree: { baseRef: 3 } }), null);
  });
});
