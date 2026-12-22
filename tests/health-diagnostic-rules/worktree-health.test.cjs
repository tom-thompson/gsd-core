'use strict';

/**
 * Tests for `src/health-diagnostic-rules/worktree-health.cts` (#3309, ADR-3180
 * §8.2/§8.3/§8.5): W020 (checkout health scan degraded, ×3 conditions), W017
 * (orphan checkout record), W027 (stale executor checkout).
 *
 * ADR-XXXX §2: findings come from executor checkouts of a REAL Fossil
 * repository (tests/helpers/fossil-repo.cjs) through the REAL
 * `buildPlanningSnapshot`. Orphans are checkouts deleted without `fossil
 * close`; staleness is a real mtime set with `fs.utimesSync`; 'unverified' is
 * a `fs.statSync` passthrough mock scoped to one path. The two scan-level
 * W020 reasons (vcs_timed_out, vcs_list_failed) are asserted on a snapshot
 * carrying that reason, since a real fossil cannot be made to time out here.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('../helpers.cjs');
const { SCOPE } = require('../../gsd-core/bin/lib/planning-scope.cjs');

const worktreeHealth = require('../../gsd-core/bin/lib/health-diagnostic-rules/worktree-health.cjs');
const { RULES } = worktreeHealth;

const { buildPlanningSnapshot } = require('../../gsd-core/bin/lib/planning-snapshot.cjs');
const { SEVERITY, REMEDY_ACTION, REMEDY_RISK } = require('../../gsd-core/bin/lib/health-diagnostic.cjs');
const { inspectCheckoutHealth } = require('../../gsd-core/bin/lib/checkout-safety.cjs');
const { skipUnless } = require('../helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, openCheckout, withFossilEnv } = require('../helpers/fossil-repo.cjs');
const { resolveProjectContext } = require('../../gsd-core/bin/lib/project-context.cjs');

function planningDirOf(cwd) {
  return path.join(cwd, '.planning');
}

function ruleFor(code) {
  const rule = RULES.find((r) => r.code === code);
  assert.ok(rule, `rule ${code} not found in RULES`);
  return rule;
}

// ─── Fossil fixtures ────────────────────────────────────────────────────────

const skip = skipUnless('fossil');
const TWO_HOURS_AGO = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

/** A Fossil repository whose main checkout holds `.planning/`. */
function repoFixture(t) {
  const repo = createFossilRepo({ prefix: 'gsd-3309-wt-health-' });
  t.after(() => cleanupFossilRepo(repo));
  fs.mkdirSync(planningDirOf(repo.main), { recursive: true });
  return repo;
}

/** A second checkout of `repo`, optionally aged past the 1-hour staleness window. */
function checkout(repo, name, { stale = false } = {}) {
  const dir = openCheckout(repo, name);
  if (stale) fs.utimesSync(dir, new Date(), TWO_HOURS_AGO());
  return dir;
}

function snapshotOf(repo, cwd = repo.main) {
  return withFossilEnv(repo, () => buildPlanningSnapshot(resolveProjectContext(cwd)));
}

/** A snapshot whose checkout scan reported `reason` (the rules read nothing else here). */
function degradedSnapshot(reason) {
  return { cwd: path.resolve('/active'), worktreeHealth: { value: [], scope: SCOPE.UNREADABLE, reason } };
}

// ─── RULES shape ────────────────────────────────────────────────────────────

describe('RULES (worktree-health group)', () => {
  test('exports exactly 3 rules: W020, W017, W027', () => {
    assert.deepEqual(RULES.map((r) => r.code).sort(), ['W017', 'W020', 'W027']);
  });

  test('all three are severity WARNING', () => {
    assert.equal(ruleFor('W020').severity, SEVERITY.WARNING);
    assert.equal(ruleFor('W017').severity, SEVERITY.WARNING);
    assert.equal(ruleFor('W027').severity, SEVERITY.WARNING);
  });
});

// ─── W020 — checkout health scan itself is degraded ────────────────────────

describe('W020 — checkout health scan degraded', () => {
  test('fires the vcs_timed_out-specific message when listing checkouts timed out', () => {
    assert.deepEqual(ruleFor('W020').check(degradedSnapshot('vcs_timed_out')), [{
      code: 'W020',
      severity: SEVERITY.WARNING,
      message: 'Checkout health check degraded: listing the repository\'s checkouts timed out — orphan/stale executor checkouts could not be inspected',
      remedy: {
        action: REMEDY_ACTION.ADVISE,
        risk: REMEDY_RISK.NONE,
        args: { command: 'Run: gsd-tools checkout list to diagnose; check for a hung fossil process or a busy (locked) repository file' },
      },
    }]);
  });

  test('fires the vcs_list_failed-specific message when listing checkouts failed outright', () => {
    assert.deepEqual(ruleFor('W020').check(degradedSnapshot('vcs_list_failed')), [{
      code: 'W020',
      severity: SEVERITY.WARNING,
      message: 'Checkout health check degraded: listing the repository\'s checkouts failed — orphan/stale executor checkouts could not be inspected',
      remedy: {
        action: REMEDY_ACTION.ADVISE,
        risk: REMEDY_RISK.NONE,
        args: { command: 'Run: gsd-tools checkout list to diagnose; check the repository file and its permissions' },
      },
    }]);
  });

  test('stays silent outside any checkout (not_a_checkout) and on an exception', (t) => {
    const cwd = createTempDir('gsd-3309-w020-none-');
    t.after(() => cleanup(cwd));
    fs.mkdirSync(planningDirOf(cwd), { recursive: true });
    const snapshot = buildPlanningSnapshot(resolveProjectContext(cwd));
    assert.equal(snapshot.worktreeHealth.reason, 'not_a_checkout');
    assert.deepEqual(ruleFor('W020').check(snapshot), []);
    assert.deepEqual(ruleFor('W020').check(degradedSnapshot('exception')), []);
  });

  test('fires once per unverified finding (the checkout directory could not be stat\'ed)', { skip }, (t) => {
    const repo = repoFixture(t);
    const unverifiedPath = checkout(repo, 'wt-unverified');
    const originalStatSync = fs.statSync;
    t.mock.method(fs, 'statSync', function mockedStatSync(p, ...rest) {
      if (path.resolve(String(p)).toLowerCase() === unverifiedPath.toLowerCase()) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return originalStatSync.call(fs, p, ...rest);
    });
    const diagnostics = ruleFor('W020').check(snapshotOf(repo));
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].message, /^Checkout health check degraded: could not stat .*wt-unverified — presence\/staleness could not be verified$/);
    assert.deepEqual(diagnostics[0].remedy.args, { command: 'Check filesystem permissions on the checkout path, or investigate why statSync failed for it' });
  });

  test('does not fire when the scan succeeds and no finding is unverified', { skip }, (t) => {
    const repo = repoFixture(t);
    checkout(repo, 'wt-fine');
    const snapshot = snapshotOf(repo);
    assert.equal(snapshot.worktreeHealth.reason, 'ok');
    assert.deepEqual(ruleFor('W020').check(snapshot), []);
  });
});

// ─── W017 — orphan checkout record ──────────────────────────────────────────

describe('W017 — orphan checkout record', { skip }, () => {
  test('fires once per checkout deleted without fossil close', (t) => {
    const repo = repoFixture(t);
    const orphanPath = checkout(repo, 'wt-orphan');
    cleanup(orphanPath);
    const diagnostics = ruleFor('W017').check(snapshotOf(repo));
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'W017');
    assert.match(diagnostics[0].message, /^Orphan checkout record: .*wt-orphan \(no checkout exists there any more\)$/);
    assert.deepEqual(diagnostics[0].remedy, {
      action: REMEDY_ACTION.ADVISE,
      risk: REMEDY_RISK.NONE,
      args: { command: 'gsd-tools checkout reap-orphans' },
    });
  });

  test('does not fire for stale findings — isolates from W020/W027', (t) => {
    const repo = repoFixture(t);
    checkout(repo, 'wt-stale', { stale: true });
    assert.deepEqual(ruleFor('W017').check(snapshotOf(repo)), []);
  });
});

// ─── W027 — stale executor checkout ─────────────────────────────────────────

describe('W027 — stale executor checkout', () => {
  test('fires once per stale finding; the cleanliness check comes BEFORE removal and --force is only an explicit opt-in (#3280)', { skip }, (t) => {
    const repo = repoFixture(t);
    const stalePath = checkout(repo, 'wt-stale', { stale: true });
    const diagnostics = ruleFor('W027').check(snapshotOf(repo));
    assert.equal(diagnostics.length, 1);
    const d = diagnostics[0];
    assert.equal(d.code, 'W027');
    assert.ok(d.message.startsWith('Stale executor checkout: ') && d.message.includes('wt-stale (last modified '), d.message);
    const cleanlinessIdx = d.message.indexOf('fossil changes --differ');
    const removeIdx = d.message.indexOf('gsd-tools checkout remove');
    const forceIdx = d.message.indexOf('--force');
    assert.ok(cleanlinessIdx !== -1 && removeIdx !== -1, d.message);
    assert.ok(cleanlinessIdx < removeIdx, `cleanliness check must come BEFORE the removal command: ${d.message}`);
    assert.ok(forceIdx > removeIdx, `--force must not be part of the base removal instruction: ${d.message}`);
    assert.ok(d.message.includes('if clean run:') && d.message.includes('only add --force to discard changes'), d.message);
    assert.ok(path.isAbsolute(stalePath));
    assert.deepEqual(d.remedy, {
      action: REMEDY_ACTION.ADVISE,
      risk: REMEDY_RISK.NONE,
      args: { command: 'fossil changes --differ (in <path>); if clean: gsd-tools checkout remove --path <path>; add --force only to discard changes' },
    });
  });

  test('#3280: neither message nor remedy reads as an unconditional forced removal', { skip }, (t) => {
    const repo = repoFixture(t);
    checkout(repo, 'wt-stale', { stale: true });
    const [d] = ruleFor('W027').check(snapshotOf(repo));
    assert.ok(!/remove\s+--path\s+\S+\s+--force\s*$/.test(d.message), d.message);
    assert.ok(d.remedy.args.command.startsWith('fossil changes --differ'), d.remedy.args.command);
  });

  test('does not fire for orphan findings — isolates from W017/W020', { skip }, (t) => {
    const repo = repoFixture(t);
    cleanup(checkout(repo, 'wt-orphan'));
    assert.deepEqual(ruleFor('W027').check(snapshotOf(repo)), []);
  });

  // The active session's own checkout is excluded via `PlanningSnapshot.cwd`:
  // run from a stale executor checkout (exactly, or nested), W027 skips it.
  test('excludes the active session\'s own (stale) checkout — matches snapshot.cwd exactly', { skip }, (t) => {
    const repo = repoFixture(t);
    const active = checkout(repo, 'wt-active', { stale: true });
    fs.mkdirSync(planningDirOf(active), { recursive: true });
    fs.utimesSync(active, new Date(), TWO_HOURS_AGO());
    const snapshot = snapshotOf(repo, active);
    assert.equal(snapshot.cwd, path.resolve(active));
    assert.deepEqual(ruleFor('W027').check(snapshot), []);
  });

  test('excludes the active session\'s own (stale) checkout when cwd is NESTED under it', { skip }, (t) => {
    const repo = repoFixture(t);
    const active = checkout(repo, 'wt-active');
    const nested = path.join(active, 'sub', 'dir');
    fs.mkdirSync(planningDirOf(nested), { recursive: true });
    fs.utimesSync(active, new Date(), TWO_HOURS_AGO());
    assert.deepEqual(ruleFor('W027').check(snapshotOf(repo, nested)), []);
  });

  test('a DIFFERENT stale checkout (not the active cwd, not an ancestor of it) still fires', { skip }, (t) => {
    const repo = repoFixture(t);
    checkout(repo, 'wt-other-stale', { stale: true });
    const diagnostics = ruleFor('W027').check(snapshotOf(repo));
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'W027');
  });

  // ─── #3280 AC7 — staleness-threshold boundary, through the clock seam ────
  //
  // The classification W027 consumes is `ageMs > staleAfterMs` (STRICTLY
  // greater) in `snapshotCheckoutInventory` (`src/checkout-safety.cts`). These
  // drive the REAL `inspectCheckoutHealth` (the owner of that comparison and
  // of the `nowMs` clock-injection seam, #1191) with BOTH clocks fixed — a
  // pinned `nowMs` and an mtime set via `fs.utimesSync` — so no wall-clock is
  // ever read, and assert the classification at the boundary and just either
  // side of it, against a real Fossil checkout.
  describe('#3280 AC7 — staleness threshold boundary (fixed clock seam)', { skip: skipUnless('fossil') }, () => {
    const STALE_AFTER_MS = 60 * 60 * 1000;
    const FIXED_NOW_MS = 2 * 60 * 60 * 1000; // arbitrary pinned "now" (epoch + 2h)

    function probeAtAge(t, ageMs) {
      const repo = createFossilRepo({ prefix: 'gsd-3280-w027-boundary-' });
      t.after(() => cleanupFossilRepo(repo));
      const wtPath = openCheckout(repo, 'wt-boundary');
      const fixedMtime = new Date(FIXED_NOW_MS - ageMs);
      fs.utimesSync(wtPath, fixedMtime, fixedMtime);
      const result = withFossilEnv(repo, () => inspectCheckoutHealth(repo.main, { staleAfterMs: STALE_AFTER_MS, nowMs: FIXED_NOW_MS }));
      return { result, wtPath };
    }

    test('age exactly at the threshold is NOT stale (comparison is strictly greater)', (t) => {
      const { result } = probeAtAge(t, STALE_AFTER_MS);
      assert.equal(result.ok, true);
      assert.deepEqual(
        result.findings,
        [],
        'a worktree exactly at the staleness threshold must not be classified stale',
      );
    });

    test('age 1ms past the threshold IS stale (the finding kind that drives W027)', (t) => {
      const { result, wtPath } = probeAtAge(t, STALE_AFTER_MS + 1);
      assert.equal(result.ok, true);
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].kind, 'stale');
      assert.equal(result.findings[0].path, wtPath);
      assert.equal(result.findings[0].ageMinutes, 60);
    });

    test('age 1ms inside the threshold is NOT stale', (t) => {
      const { result } = probeAtAge(t, STALE_AFTER_MS - 1);
      assert.equal(result.ok, true);
      assert.deepEqual(result.findings, [], 'a worktree just inside the staleness threshold must not be classified stale');
    });
  });
});

// ─── W027 — #3663: path-casing provenance mismatch (win32 fold, posix strict) ──
//
// snapshot.cwd is raw process-cwd-derived (no casing normalization) while
// finding.path is git-worktree-list-derived (canonical on-disk casing, forward
// slashes). On win32 the two can spell the same directory differently, which
// made checkW027 flag the ACTIVE worktree as stale. The fold happens ONLY on
// win32 — POSIX comparison stays case-sensitive (criterion 2 in the issue's
// triage brief: differently-cased paths are genuinely different directories
// on case-sensitive filesystems).

describe('W027 — #3663 isActiveWorktreePath casing/separator normalization', () => {
  test('isActiveWorktreePath folds casing on win32', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('C:\\Repos\\P\\.claude\\worktrees\\Wt', 'c:/repos/p/.claude/worktrees/Wt', 'win32'),
      true,
      'the same directory spelled with different casing must match on win32',
    );
  });

  test('isActiveWorktreePath folds casing for nested cwd on win32', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('c:/REPOS/p/.claude/worktrees/wt/sub/dir', 'C:\\Repos\\p\\.claude\\worktrees\\WT', 'win32'),
      true,
      'a cwd nested under the worktree (differently cased) must match on win32',
    );
  });

  test('isActiveWorktreePath stays case-sensitive on posix', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('/tmp/A/wt', '/tmp/a/wt', 'linux'),
      false,
      'differently-cased paths are different directories on case-sensitive filesystems',
    );
  });

  test('isActiveWorktreePath matches exact paths on posix', () => {
    assert.equal(worktreeHealth.isActiveWorktreePath('/tmp/a/wt', '/tmp/a/wt', 'linux'), true);
    assert.equal(worktreeHealth.isActiveWorktreePath('/tmp/a/wt/sub', '/tmp/a/wt', 'linux'), true);
    assert.equal(worktreeHealth.isActiveWorktreePath('/tmp/a/wtx', '/tmp/a/wt', 'linux'), false, 'boundary segment wtx must not prefix-match wt');
  });

  test('isActiveWorktreePath does not fold distinct worktrees together on win32', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('C:\\Repos\\p\\.claude\\worktrees\\alpha', 'C:\\Repos\\p\\.claude\\worktrees\\beta', 'win32'),
      false,
    );
  });

  test('isActiveWorktreePath normalizes separators and trailing slashes', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('C:/Repos/p/wt/', 'C:\\Repos\\p\\wt', 'win32'),
      true,
      'mixed separators and a trailing slash must not break the comparison',
    );
  });

  test('isActiveWorktreePath keeps the segment boundary under win32 folding', () => {
    assert.equal(
      worktreeHealth.isActiveWorktreePath('C:\\Repos\\p\\wt-alphabeta', 'C:\\Repos\\p\\wt-alpha', 'win32'),
      false,
      'a sibling worktree whose name extends another (wt-alphabeta vs wt-alpha) must not prefix-match',
    );
  });

  test('isActiveWorktreePath treats a drive root as the ancestor it is', () => {
    // 'C:/' strips to 'c:'; the + '/' guard makes the comparison
    // startsWith('c:/') — the drive root contains everything on it, which is
    // correct ancestor semantics (and unreachable via git worktree list).
    assert.equal(worktreeHealth.isActiveWorktreePath('C:\\Repos\\p\\wt', 'C:/', 'win32'), true);
    assert.equal(worktreeHealth.isActiveWorktreePath('/srv/app', '/', 'linux'), true);
  });

  test('W027 still fires for differently-cased paths on posix (case-sensitive pin)', (t) => {
    // POSIX-only by definition: on win32 the #3663 fix correctly FOLDS the
    // casing, so the differently-cased path IS the active worktree and must
    // NOT be flagged — that win32 behavior is pinned by the predicate rows
    // above (isActiveWorktreePath … 'win32').
    if (process.platform === 'win32') {
      t.skip('win32 folds casing by design (#3663); the posix case-sensitivity pin has no meaning there');
      return;
    }
    // A stale finding whose path differs from snapshot.cwd ONLY by casing. On
    // POSIX the two spellings are different directories, so the stale finding
    // MUST still be reported — folding here would be a criterion-2 regression.
    const cwd = '/tmp/gsd-3663-w027-posix-case-x';
    const stalePath = '/tmp/gsd-3663-w027-posix-Case-x';
    const snapshot = { cwd, worktreeHealth: { value: [{ kind: 'stale', path: stalePath, ageMinutes: 120 }], scope: SCOPE.COMPLETE, reason: 'ok' } };
    const diagnostics = ruleFor('W027').check(snapshot);
    assert.equal(diagnostics.length, 1, 'differently-cased path is a distinct worktree on posix and must still be flagged');
    assert.equal(diagnostics[0].code, 'W027');
  });
});
