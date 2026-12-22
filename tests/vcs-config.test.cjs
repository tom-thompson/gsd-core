'use strict';

// ADR-XXXX §1: vcs.cts operations added for the default-branch, refactor-trigger
// and undo-selection ports (lastCheckinAdding, checkinsInRange), run against a
// real Fossil repository; failure classification is pinned with a scripted runner.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');

const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));

const skip = skipUnless('fossil');

function value(result) {
  assert.equal(result.ok, true, `expected ok, got: ${result.ok ? '' : result.reason}`);
  return result.value;
}

describe('vcs: lastCheckinAdding', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('returns the most recent check-in that ADDED a matching file, not one that only edited it', () => {
    writeFile(repo, '.planning/phases/01-x/01-01-PLAN.md', 'a');
    commitAll(repo, 'plan one', ['.planning/phases/01-x/01-01-PLAN.md']);
    writeFile(repo, '.planning/phases/01-x/01-02-PLAN.md', 'b');
    const second = commitAll(repo, 'plan two', ['.planning/phases/01-x/01-02-PLAN.md']);
    writeFile(repo, '.planning/phases/01-x/01-01-PLAN.md', 'a2');
    commitAll(repo, 'edit plan one', ['.planning/phases/01-x/01-01-PLAN.md']);
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.lastCheckinAdding(repo.main, '.planning/phases/01-x/*-PLAN.md')), second);
    });
  });

  test('ok(null) when no check-in added a matching file; a quote in the glob is data, not SQL', () => {
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.lastCheckinAdding(repo.main, '.planning/phases/09-none/*-PLAN.md')), null);
      assert.equal(value(vcs.lastCheckinAdding(repo.main, "x' OR '1'='1")), null);
    });
  });

  test('an empty glob or one with control characters is refused without spawning', () => {
    const exec = () => { throw new Error('must not spawn'); };
    for (const glob of ['', 'a\nb']) {
      const r = vcs.lastCheckinAdding('/x', glob, { exec });
      assert.equal(r.ok, false);
      assert.equal(r.indeterminate, false);
    }
  });
});

describe('vcs: checkinsInRange', { skip }, () => {
  let repo;
  let ids;
  beforeEach(() => {
    repo = createFossilRepo();
    ids = ['one', 'two', 'three'].map((name) => {
      writeFile(repo, `${name}.txt`, name);
      return commitAll(repo, `feat(01-01): ${name}\n\nbody of ${name}`, [`${name}.txt`]);
    });
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('lists from (included) through current, newest first, with whole comments', () => {
    withFossilEnv(repo, () => {
      const entries = value(vcs.checkinsInRange(repo.main, ids[1]));
      assert.deepEqual(entries.map((e) => e.id), [ids[2], ids[1]]);
      assert.equal(entries[0].comment, 'feat(01-01): three\n\nbody of three');
      assert.equal(entries[0].branch, 'trunk');
      assert.equal(entries[0].parents, 1);
      assert.equal(entries[0].user, repo.user);
    });
  });

  test('an explicit upper bound excludes later check-ins; from == to is that one check-in', () => {
    withFossilEnv(repo, () => {
      assert.deepEqual(value(vcs.checkinsInRange(repo.main, ids[0], ids[1])).map((e) => e.id), [ids[1], ids[0]]);
      assert.deepEqual(value(vcs.checkinsInRange(repo.main, ids[1], ids[1])).map((e) => e.id), [ids[1]]);
    });
  });

  test('a merge check-in reports two parents', () => {
    withFossilEnv(repo, () => {
      writeFile(repo, 'side.txt', 'side');
      commitAll(repo, 'side work', ['side.txt'], { branch: 'side' });
      fossilOrThrow(repo, ['update', 'trunk', '--nosync']);
      fossilOrThrow(repo, ['merge', 'side', '--nosync']);
      fossilOrThrow(repo, ['commit', '-m', 'merge side', '--no-warnings', '--nosync', '--hash']);
      const [merge] = value(vcs.checkinsInRange(repo.main, ids[2]));
      assert.equal(merge.comment, 'merge side');
      assert.equal(merge.parents, 2);
    });
  });

  test('an unknown name fails cleanly (not indeterminate)', () => {
    withFossilEnv(repo, () => {
      const r = vcs.checkinsInRange(repo.main, 'no-such-checkin');
      assert.equal(r.ok, false);
      assert.equal(r.indeterminate, false);
    });
  });
});

describe('vcs: range and anchor failures from a fossil that could not run (scripted runner)', () => {
  const base = { stdout: '', stderr: '', signal: null, error: null, timedOut: false };

  test('a timeout is indeterminate for both operations', () => {
    const exec = () => ({ ...base, exitCode: 1, timedOut: true, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
    assert.equal(vcs.lastCheckinAdding('/x', 'a/*-PLAN.md', { exec }).indeterminate, true);
    assert.equal(vcs.checkinsInRange('/x', 'trunk', 'current', { exec }).indeterminate, true);
  });

  test('unparseable sql output is a refusal, not a throw', () => {
    const whatis = 'name:       x\nartifact:   abcdef0123456789\ntype:       check-in by u on 2026-01-01\n';
    const exec = (args) => ({ ...base, exitCode: 0, stdout: args[0] === 'whatis' ? whatis : 'not json' });
    const r = vcs.checkinsInRange('/x', 'a', 'b', { exec });
    assert.equal(r.ok, false);
    assert.match(r.reason, /unparseable/);
  });
});

describe('lastChangeTimes', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  const at = (files, message, iso) => {
    fossilOrThrow(repo, ['add', '--', ...files]);
    fossilOrThrow(repo, ['commit', '-m', message, '--no-warnings', '--nosync', '--hash', '--allow-older', '--date-override', iso, '--', ...files]);
  };

  test('each file maps to its latest change on the current line; unknown names are absent', () => {
    writeFile(repo, 'a.md', 'a1');
    writeFile(repo, 'sub/b.md', 'b1');
    at(['a.md', 'sub/b.md'], 'both', '2026-01-01T00:00:00');
    writeFile(repo, 'a.md', 'a2');
    at(['a.md'], 'a again', '2026-01-02T00:00:00');
    const r = withFossilEnv(repo, () => vcs.lastChangeTimes(repo.main, ['a.md', 'sub/b.md', 'never.md']));
    assert.ok(r.ok, r.reason);
    assert.equal(r.value.get('a.md'), Date.parse('2026-01-02T00:00:00Z'));
    assert.equal(r.value.get('sub/b.md'), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(r.value.has('never.md'), false);
  });

  test('a change on a branch the checkout is not on does not count', () => {
    writeFile(repo, 'a.md', 'a1');
    at(['a.md'], 'trunk', '2026-01-01T00:00:00');
    const onTrunk = vcs.headId(repo.main);
    writeFile(repo, 'a.md', 'side');
    fossilOrThrow(repo, ['commit', '-m', 'side', '--no-warnings', '--nosync', '--hash', '--allow-older', '--date-override', '2026-02-01T00:00:00', '--branch', 'side', '--', 'a.md']);
    // By hash: the name `trunk` would pick the newest trunk check-in, the fixture's undated initial one.
    fossilOrThrow(repo, ['update', onTrunk.value]);
    const r = withFossilEnv(repo, () => vcs.lastChangeTimes(repo.main, ['a.md']));
    assert.equal(r.value.get('a.md'), Date.parse('2026-01-01T00:00:00Z'));
  });

  test('an empty list answers without fossil; a bad name is refused', () => {
    const exec = () => { throw new Error('fossil must not run'); };
    assert.equal(vcs.lastChangeTimes('/x', [], { exec }).value.size, 0);
    for (const bad of ['', '/abs', 'a\nb']) assert.equal(vcs.lastChangeTimes('/x', [bad], { exec }).ok, false);
  });
});
