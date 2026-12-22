'use strict';

/**
 * Phase 2 test matrix for issue #3056 (fault-injection adapter) and #3071
 * (spawn-result normalization, folded in), ported to the Fossil seam
 * (ADR-XXXX): execFossil replaces execGit and FaultyFossil replaces FaultyGit.
 * See .gsd/phase/test-3056-fault-injection-adapter/50-test-matrix.md.
 *
 * Section D (row 24 — injection through the process seam is unsupported) has
 * no runtime assertion: it is documented in tests/helpers/faulty-deps.cjs's
 * module JSDoc and in CONTRIBUTING.md, per the matrix's own note that this
 * row is "asserted by review + absence, not a runtime test." Likewise row 23
 * (no chmod anywhere in the helper) is asserted by review of
 * tests/helpers/faulty-deps.cjs, not by a runtime test.
 */

const { describe, test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const {
  execFossil,
  execNpm,
  execTool,
  isSpawnTimeout,
} = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'shell-command-projection.cjs'));

const { resolveProjectContext } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'project-context.cjs'));
const { defaultPhaseCleanCommitTimesMs } = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'verification.cjs'));
const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));

const { createTempDir, cleanup } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo } = require('./helpers/fossil-repo.cjs');
const { makeFaultyFossil, withFaultyFs } = require('./helpers/faulty-deps.cjs');

// A bound so small process creation cannot complete inside it, making the
// ETIMEDOUT kill path deterministic on a real (unmocked) fossil call; used at
// both sentinel sites in this file.
const DETERMINISTIC_TIMEOUT_SENTINEL_MS = 1;

const skipNoFossil = skipUnless('fossil');

// ─── A. execFossil normalization (#3071) ───────────────────────────────────

describe('A. execFossil normalization (#3071)', () => {
  test('1. execFossil result carries timedOut', { skip: skipNoFossil }, () => {
    const result = execFossil(['version']);
    assert.strictEqual(result.timedOut, false);
    assert.strictEqual(typeof result.exitCode, 'number');
  });

  test('2. every exec* result carries timedOut', () => {
    // #5498: this test is about the SHAPE of the result, not how fast a real
    // npm starts; the value is pinned deterministically by 2b, 3 and 4.
    const npmResult = execNpm(['--version']);
    const toolResult = execTool(process.execPath, ['--version']);
    assert.strictEqual(typeof npmResult.timedOut, 'boolean');
    assert.strictEqual(typeof toolResult.timedOut, 'boolean');
  });

  test('2b. a completed execNpm/execTool call reports timedOut:false (mocked spawn, speed-independent)', (t) => {
    mock.method(childProcess, 'spawnSync', () => ({
      status: 0,
      stdout: '1.0.0\n',
      stderr: '',
      signal: null,
      error: null,
    }));
    t.after(() => mock.restoreAll());

    const npmResult = execNpm(['--version']);
    const toolResult = execTool(process.execPath, ['--version']);
    assert.strictEqual(npmResult.exitCode, 0);
    assert.strictEqual(npmResult.timedOut, false);
    assert.strictEqual(toolResult.exitCode, 0);
    assert.strictEqual(toolResult.timedOut, false);
  });

  test('3. ENOENT path still sets timedOut:false', () => {
    // The early ENOENT return in _spawnResult (shell-command-projection.cts)
    // must not omit the field the rest of the shape always carries.
    const result = execTool('definitely-not-a-real-program-fault-3056', []);
    assert.strictEqual(result.exitCode, 127);
    assert.strictEqual(result.timedOut, false);
  });

  test('4. a timed-out fossil reports timedOut', { skip: skipNoFossil }, () => {
    // timeout:1 is real (no mocking) — process creation alone cannot complete
    // inside 1ms, so the kill path is deterministic.
    const result = execFossil(['version'], { timeout: DETERMINISTIC_TIMEOUT_SENTINEL_MS });
    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.error && result.error.code, 'ETIMEDOUT');
  });

  test('5. an external SIGTERM is not reported as a timeout', (t) => {
    // A SIGTERM with no ETIMEDOUT error (an externally delivered kill) must not
    // trip isSpawnTimeout (#3050), directly or through the real execFossil seam.
    assert.strictEqual(isSpawnTimeout({ error: null }), false);
    mock.method(childProcess, 'spawnSync', () => ({
      status: null,
      stdout: '',
      stderr: '',
      signal: 'SIGTERM',
      error: null,
    }));
    t.after(() => mock.restoreAll());

    const result = execFossil(['status']);
    assert.strictEqual(result.signal, 'SIGTERM');
    assert.strictEqual(result.timedOut, false);
  });

  test('6. execFossil env opt actually reaches the child process', { skip: skipNoFossil }, (t) => {
    // `fossil all list` reads the checkout registry under FOSSIL_HOME, so the
    // fixture's repository is listed only when that env value reaches the child.
    const repo = createFossilRepo({ commit: false });
    const emptyHome = createTempDir('gsd-3056-home-');
    t.after(() => { cleanupFossilRepo(repo); cleanup(emptyHome); });
    const listed = execFossil(['all', 'list'], { env: { FOSSIL_HOME: repo.home } });
    const empty = execFossil(['all', 'list'], { env: { FOSSIL_HOME: emptyHome } });
    assert.strictEqual(listed.exitCode, 0, listed.stderr);
    assert.match(listed.stdout.replace(/\\/g, '/'), /repo\.fossil/);
    assert.doesNotMatch(empty.stdout, /repo\.fossil/);
  });

  test('7. exitCode is always a number', { skip: skipNoFossil }, () => {
    const success = execFossil(['version']);
    const enoent = execTool('definitely-not-a-real-program-fault-3056', []);
    const timeout = execFossil(['version'], { timeout: DETERMINISTIC_TIMEOUT_SENTINEL_MS });
    assert.strictEqual(typeof success.exitCode, 'number');
    assert.strictEqual(typeof enoent.exitCode, 'number');
    assert.strictEqual(typeof timeout.exitCode, 'number');
  });

  test('8. one fossil stub satisfies every execFossil seam', (t) => {
    const tmpDir = createTempDir();
    t.after(() => cleanup(tmpDir));
    // ONE benign stub (exit 0, empty stdout) is accepted everywhere; the point
    // is the shared shape, not what any one fault produces.
    const sharedStub = makeFaultyFossil();

    // project-context.cts: `fossil info` answering nothing reads as "not a
    // checkout", so the resolver degrades to the start directory.
    const ctx = resolveProjectContext(tmpDir, { deps: { readCheckoutLayout: () => null, execFossil: sharedStub } });
    assert.strictEqual(ctx.worktreeRoot, tmpDir);
    assert.strictEqual(ctx.repoRoot, tmpDir);
    assert.strictEqual(ctx.isLinkedWorktree, false);
    assert.strictEqual(ctx.provenance.reason, 'not_checkout');

    // vcs.cts: every query takes the same stub through deps.exec.
    assert.strictEqual(vcs.stampDivergence(tmpDir, 'abcd', { exec: sharedStub }).ok, false);

    // verification.cts: a checkout marker makes the resolver ask fossil; an
    // empty answer is "no history", an empty map (the caller times by mtime).
    fs.writeFileSync(path.join(tmpDir, vcs.CHECKOUT_DB_NAMES[0]), '');
    const map = defaultPhaseCleanCommitTimesMs(tmpDir, ['a.md', 'b.md'], { exec: sharedStub });
    assert.deepStrictEqual(map, new Map());
    assert.ok(sharedStub.calls.some((c) => c.args[0] === 'sql'), 'the resolver must have queried fossil');
  });
});

// ─── B. FaultyFossil ────────────────────────────────────────────────────────

describe('B. FaultyFossil', () => {
  test('9. FaultyFossil timeout trips isSpawnTimeout', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'timeout' }] });
    const result = faulty(['status']);
    assert.strictEqual(result.exitCode, 1);
    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.error && result.error.code, 'ETIMEDOUT');
    assert.strictEqual(isSpawnTimeout(result), true);
  });

  test('10. FaultyFossil non-zero exit', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'exit', exitCode: 3, stderr: 'boom' }] });
    const result = faulty(['status']);
    assert.strictEqual(result.exitCode, 3);
    assert.strictEqual(result.stderr, 'boom');
    assert.strictEqual(result.timedOut, false);
  });

  test('11. FaultyFossil spawn failure', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'spawnFail' }] });
    const result = faulty(['status']);
    assert.strictEqual(result.exitCode, 127);
    assert.strictEqual(result.error && result.error.code, 'ENOENT');
    assert.strictEqual(result.timedOut, false);
  });

  test('12. FaultyFossil faults only what it was told to', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'timeout', when: ['all', 'list'] }] });
    const unmatched = faulty(['changes', '--differ']);
    assert.strictEqual(unmatched.timedOut, false);
    assert.strictEqual(unmatched.exitCode, 0);
  });

  test('13. FaultyFossil scopes a fault to one argv', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'exit', exitCode: 9, when: ['all', 'list'] }] });
    const matched = faulty(['all', 'list', '--json']);
    const unmatched = faulty(['changes', '--differ']);
    assert.strictEqual(matched.exitCode, 9);
    assert.strictEqual(unmatched.exitCode, 0);
  });

  test('14. FaultyFossil faults the Nth call only', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'exit', exitCode: 5, onCall: 2 }] });
    const first = faulty(['whatis', 'current']);
    const second = faulty(['whatis', 'current']);
    const third = faulty(['whatis', 'current']);
    assert.strictEqual(first.exitCode, 0);
    assert.strictEqual(second.exitCode, 5);
    assert.strictEqual(third.exitCode, 0);
  });

  test('15. FaultyFossil records its calls', () => {
    const faulty = makeFaultyFossil();
    faulty(['whatis', 'current'], { cwd: '/a' });
    faulty(['status'], { cwd: '/b' });
    assert.strictEqual(faulty.calls.length, 2);
    assert.deepStrictEqual(faulty.calls[0].args, ['whatis', 'current']);
    assert.strictEqual(faulty.calls[0].opts.cwd, '/a');
    assert.deepStrictEqual(faulty.calls[1].args, ['status']);
    assert.strictEqual(faulty.calls[1].opts.cwd, '/b');
  });

  test('16. FaultyFossil result is a valid execFossil result', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'timeout' }] });
    const result = faulty(['status']);
    for (const key of ['exitCode', 'stdout', 'stderr', 'signal', 'error', 'timedOut']) {
      assert.ok(Object.prototype.hasOwnProperty.call(result, key), `missing ${key}`);
    }
    assert.strictEqual(typeof result.exitCode, 'number');
    assert.strictEqual(typeof result.stdout, 'string');
    assert.strictEqual(typeof result.stderr, 'string');
    assert.strictEqual(typeof result.timedOut, 'boolean');
  });

  test('17b. a FaultyFossil fault reaches a vcs.cts caller as an indeterminate failure', () => {
    const faulty = makeFaultyFossil({ faults: [{ kind: 'timeout', when: ['whatis'] }] });
    const r = vcs.headId('/anywhere', { exec: faulty });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.indeterminate, true);
  });
});

// ─── C. FaultyFs ────────────────────────────────────────────────────────────

describe('C. FaultyFs', () => {
  test('17. FaultyFs read throws', () => {
    const fs = require('node:fs');
    const injected = new Error('injected read failure');
    withFaultyFs({ readFileSync: () => { throw injected; } }, () => {
      assert.throws(() => fs.readFileSync('/whatever'), /injected read failure/);
    });
  });

  test('18. FaultyFs write throws', () => {
    const fs = require('node:fs');
    const injected = new Error('injected write failure');
    withFaultyFs({ writeFileSync: () => { throw injected; } }, () => {
      assert.throws(() => fs.writeFileSync('/whatever', 'x'), /injected write failure/);
    });
  });

  test('19. FaultyFs restores on success', () => {
    const fs = require('node:fs');
    const original = fs.readFileSync;
    withFaultyFs({ readFileSync: () => { throw new Error('injected'); } }, () => {
      assert.notStrictEqual(fs.readFileSync, original);
    });
    assert.strictEqual(fs.readFileSync, original);
  });

  test('20. FaultyFs restores when the body throws', () => {
    const fs = require('node:fs');
    const original = fs.readFileSync;
    assert.throws(() => {
      withFaultyFs({ readFileSync: () => { throw new Error('injected'); } }, () => {
        throw new Error('body exploded');
      });
    }, /body exploded/);
    assert.strictEqual(fs.readFileSync, original);
  });

  test('21. nested FaultyFs restore in order', () => {
    const fs = require('node:fs');
    const original = fs.readFileSync;
    const outerPatch = () => { throw new Error('outer'); };
    const innerPatch = () => { throw new Error('inner'); };

    withFaultyFs({ readFileSync: outerPatch }, () => {
      assert.strictEqual(fs.readFileSync, outerPatch);
      withFaultyFs({ readFileSync: innerPatch }, () => {
        assert.strictEqual(fs.readFileSync, innerPatch);
      });
      // Inner restored WITHOUT clobbering the outer's still-active patch.
      assert.strictEqual(fs.readFileSync, outerPatch);
    });
    assert.strictEqual(fs.readFileSync, original);
  });

  test('22. FaultyFs patches only the named method', () => {
    const fs = require('node:fs');
    const originalWrite = fs.writeFileSync;
    withFaultyFs({ readFileSync: () => { throw new Error('injected'); } }, () => {
      assert.strictEqual(fs.writeFileSync, originalWrite);
    });
    assert.strictEqual(fs.writeFileSync, originalWrite);
  });
});
