'use strict';

// ADR-XXXX §1: src/vcs.cts is the single owner of version control. These tests
// run every operation against a real Fossil repository (tests/helpers/fossil-repo.cjs);
// the indeterminate-vs-negative contract is pinned with a scripted runner.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));

const skip = skipUnless('fossil');

function value(result) {
  assert.equal(result.ok, true, `expected ok, got: ${result.ok ? '' : result.reason}`);
  return result.value;
}

function refusal(result) {
  assert.equal(result.ok, false, 'expected a failure');
  return result;
}

describe('vcs: checkout discovery', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('repoRoot and checkoutInfo resolve from a subdirectory', () => {
    writeFile(repo, 'sub/dir/x.txt', 'x');
    const sub = path.join(repo.main, 'sub', 'dir');
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.repoRoot(sub)), repo.main);
      const info = value(vcs.checkoutInfo(sub));
      assert.equal(info.repository, repo.repository);
      assert.match(info.projectCode, /^[0-9a-f]{40}$/);
    });
  });

  test('outside any checkout is a genuine negative, not indeterminate', () => {
    const dir = createTempDir('gsd-vcs-none-');
    try {
      const r = refusal(withFossilEnv(repo, () => vcs.repoRoot(dir)));
      assert.equal(r.indeterminate, false);
    } finally {
      cleanup(dir);
    }
  });

  test('findCheckoutRoot walks up to the checkout without spawning fossil', () => {
    writeFile(repo, 'a/b/c.txt', 'c');
    assert.equal(vcs.findCheckoutRoot(path.join(repo.main, 'a', 'b')), repo.main);
    assert.equal(vcs.findCheckoutRoot(repo.root), null);
  });
});

describe('vcs: names and history', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('headId is the full hash of the last check-in, whatever its length', () => {
    writeFile(repo, 'a.txt', 'a');
    const id = commitAll(repo, 'add a', ['a.txt']);
    withFossilEnv(repo, () => assert.equal(value(vcs.headId(repo.main)), id));
  });

  test('resolveCheckin refuses an unknown name as a genuine negative', () => {
    const r = refusal(withFossilEnv(repo, () => vcs.resolveCheckin(repo.main, 'no-such-name')));
    assert.equal(r.indeterminate, false);
  });

  test('currentBranch and defaultBranch report trunk on a fresh repository', () => {
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.currentBranch(repo.main)), 'trunk');
      assert.equal(value(vcs.defaultBranch(repo.main)), 'trunk');
    });
  });

  test('defaultBranch follows the main-branch setting', () => {
    fossilOrThrow(repo, ['settings', 'main-branch', 'develop']);
    withFossilEnv(repo, () => assert.equal(value(vcs.defaultBranch(repo.main)), 'develop'));
  });

  test('timeline lists check-ins newest first with branch, user and comment', () => {
    writeFile(repo, 'a.txt', 'a');
    const id = commitAll(repo, 'second check-in', ['a.txt'], { user: 'clanker' });
    const entries = value(withFossilEnv(repo, () => vcs.timeline(repo.main, { limit: 5 })));
    assert.equal(entries[0].id, id);
    assert.equal(entries[0].branch, 'trunk');
    assert.equal(entries[0].user, 'clanker');
    assert.equal(entries[0].comment, 'second check-in');
    assert.equal(entries[1].comment, 'initial check-in');
  });

  test('mergeBase and isAncestor across two branches', () => {
    const base = value(withFossilEnv(repo, () => vcs.headId(repo.main)));
    writeFile(repo, 'p1.txt', '1');
    const p1 = commitAll(repo, 'p1', ['p1.txt'], { branch: 'gsd/p1' });
    fossilOrThrow(repo, ['update', 'trunk', '--nosync']);
    writeFile(repo, 'p2.txt', '2');
    const p2 = commitAll(repo, 'p2', ['p2.txt'], { branch: 'gsd/p2' });
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.mergeBase(repo.main, p1, p2)), base);
      assert.equal(value(vcs.isAncestor(repo.main, base, 'gsd/p1')), true);
      assert.equal(value(vcs.isAncestor(repo.main, 'gsd/p1', 'gsd/p2')), false);
    });
  });
});

describe('vcs: diffs between check-ins', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('diffRange classifies added, changed and deleted files; diffText carries the content', () => {
    const before = value(withFossilEnv(repo, () => vcs.headId(repo.main)));
    writeFile(repo, 'gone.txt', 'g');
    const mid = commitAll(repo, 'add gone', ['gone.txt']);
    writeFile(repo, 'README.md', '# changed\n');
    writeFile(repo, 'new.txt', 'n');
    fossilOrThrow(repo, ['rm', '--hard', 'gone.txt']);
    fossilOrThrow(repo, ['add', 'new.txt']);
    fossilOrThrow(repo, ['commit', '-m', 'mixed', '--no-warnings', '--nosync', '--hash']);
    const after = value(withFossilEnv(repo, () => vcs.headId(repo.main)));
    withFossilEnv(repo, () => {
      const names = value(vcs.diffRange(repo.main, mid, after)).map(f => `${f.status} ${f.path}`).sort();
      assert.deepEqual(names, ['ADDED new.txt', 'CHANGED README.md', 'DELETED gone.txt']);
      assert.match(value(vcs.diffText(repo.main, before, after, ['README.md'])), /^\+# changed$/m);
    });
  });
});

describe('vcs: working-checkout state and commits', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('status reports edits and unmanaged files root-relative, dotfiles included, from any subdirectory', () => {
    writeFile(repo, 'README.md', 'changed\n');
    writeFile(repo, 'sub/new.txt', 'n');
    writeFile(repo, '.hidden/cfg', 'h');
    const sub = path.join(repo.main, 'sub');
    withFossilEnv(repo, () => {
      const s = value(vcs.status(sub));
      assert.deepEqual(s.map(f => `${f.status} ${f.path}`).sort(), ['EDITED README.md', 'EXTRA .hidden/cfg', 'EXTRA sub/new.txt']);
      assert.deepEqual(value(vcs.changedFiles(sub)), ['README.md']);
      assert.deepEqual(value(vcs.untrackedFiles(sub)).sort(), ['.hidden/cfg', 'sub/new.txt']);
      assert.equal(value(vcs.isClean(sub)), false);
    });
  });

  test('a same-length rewrite within the same second is still seen as an edit and commits', () => {
    writeFile(repo, 'README.md', '# changed\n'); // same byte length as the fixture's "# fixture\n"
    withFossilEnv(repo, () => {
      assert.deepEqual(value(vcs.changedFiles(repo.main)), ['README.md']);
      value(vcs.commitFiles(repo.main, { message: 'same length', files: ['README.md'] }));
      assert.equal(value(vcs.isClean(repo.main)), true);
    });
  });

  test('commitFiles commits only the named files and leaves other edits pending', () => {
    writeFile(repo, 'README.md', 'edited\n');
    writeFile(repo, 'task.txt', 't');
    withFossilEnv(repo, () => {
      const id = value(vcs.commitFiles(repo.main, { message: 'task 1', files: ['task.txt'], addNew: true }));
      assert.equal(value(vcs.headId(repo.main)), id);
      assert.deepEqual(value(vcs.changedFiles(repo.main)), ['README.md']);
      assert.ok(value(vcs.trackedFiles(repo.main)).includes('task.txt'));
    });
  });

  test('commitFiles records the agent user when asked', () => {
    writeFile(repo, 'agent.txt', 'a');
    withFossilEnv(repo, () => {
      value(vcs.commitFiles(repo.main, { message: 'agent work', files: ['agent.txt'], addNew: true, user: 'clanker' }));
      assert.equal(value(vcs.timeline(repo.main, { limit: 1 }))[0].user, 'clanker');
    });
  });

  test('commitFiles refuses an empty file list and an empty message', () => {
    withFossilEnv(repo, () => {
      assert.equal(refusal(vcs.commitFiles(repo.main, { message: 'x', files: [] })).indeterminate, false);
      assert.equal(refusal(vcs.commitFiles(repo.main, { message: '  ', files: ['README.md'] })).indeterminate, false);
    });
  });

  test('commitFiles handles a file whose name starts with a dash', () => {
    writeFile(repo, '-dash.txt', 'd');
    withFossilEnv(repo, () => {
      value(vcs.commitFiles(repo.main, { message: 'dash', files: ['-dash.txt'], addNew: true }));
      assert.ok(value(vcs.trackedFiles(repo.main)).includes('-dash.txt'));
    });
  });

  test('revertFiles discards an edit', () => {
    writeFile(repo, 'README.md', 'scratch\n');
    withFossilEnv(repo, () => {
      value(vcs.revertFiles(repo.main, ['README.md']));
      assert.equal(value(vcs.isClean(repo.main)), true);
    });
  });

  test('tag marks a check-in that resolveCheckin then finds', () => {
    withFossilEnv(repo, () => {
      const head = value(vcs.headId(repo.main));
      value(vcs.tag(repo.main, 'v1.0', head));
      assert.equal(value(vcs.resolveCheckin(repo.main, 'v1.0')), head);
    });
  });
});

describe('vcs: ignoreLocal', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('a local ignore glob hides a machine-local file and is idempotent', () => {
    writeFile(repo, '.planning/claim.json', '{}');
    withFossilEnv(repo, () => {
      value(vcs.ignoreLocal(repo.main, '.planning/claim.json'));
      value(vcs.ignoreLocal(repo.main, '.planning/claim.json'));
      assert.deepEqual(value(vcs.untrackedFiles(repo.main)), []);
    });
  });

  test('a wildcard glob is stored as written, not as the file names it matches (Windows argv globbing)', () => {
    writeFile(repo, '.gsd/a.json', '{}');
    writeFile(repo, '.gsd/b.json', '{}');
    withFossilEnv(repo, () => {
      value(vcs.ignoreLocal(repo.main, '.gsd/*'));
      assert.deepEqual(value(vcs.untrackedFiles(repo.main)), []);
      writeFile(repo, '.gsd/c.json', '{}');
      assert.deepEqual(value(vcs.untrackedFiles(repo.main)), [], 'a file created after the glob is ignored too');
    });
  });

  test('refused when the project versions .fossil-settings/ignore-glob', () => {
    writeFile(repo, '.fossil-settings/ignore-glob', '*.log\n');
    const r = refusal(withFossilEnv(repo, () => vcs.ignoreLocal(repo.main, 'x')));
    assert.equal(r.indeterminate, false);
    assert.match(r.reason, /versioned/);
  });
});

describe('vcs: checkouts for executor isolation', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('createCheckout opens the same repository on a new branch; work there merges back to trunk', () => {
    const dir = path.join(repo.root, 'exec-01');
    withFossilEnv(repo, () => {
      const info = value(vcs.createCheckout({ repository: repo.repository, dir, from: 'trunk', branch: 'gsd/01-01' }));
      assert.equal(info.root, dir);
      assert.equal(value(vcs.currentBranch(dir)), 'gsd/01-01');

      fs.writeFileSync(path.join(dir, 'feature.txt'), 'f');
      value(vcs.commitFiles(dir, { message: 'feature', files: ['feature.txt'], addNew: true }));

      const merged = value(vcs.merge(repo.main, 'gsd/01-01'));
      assert.deepEqual(merged.conflicts, []);
      value(vcs.commitMerge(repo.main, { message: 'merge 01-01' }));
      assert.ok(value(vcs.trackedFiles(repo.main)).includes('feature.txt'));
      assert.equal(value(vcs.isAncestor(repo.main, 'gsd/01-01', 'trunk')), true);
    });
  });

  test('merge reports conflicting files and leaves the merge uncommitted', () => {
    const dir = path.join(repo.root, 'exec-02');
    withFossilEnv(repo, () => {
      value(vcs.createCheckout({ repository: repo.repository, dir, from: 'trunk', branch: 'gsd/c' }));
      fs.writeFileSync(path.join(dir, 'README.md'), 'branch side\n');
      value(vcs.commitFiles(dir, { message: 'branch edit', files: ['README.md'] }));
      writeFile(repo, 'README.md', 'trunk side\n');
      value(vcs.commitFiles(repo.main, { message: 'trunk edit', files: ['README.md'] }));

      const merged = value(vcs.merge(repo.main, 'gsd/c'));
      assert.deepEqual(merged.conflicts, ['README.md']);
      assert.equal(value(vcs.isClean(repo.main)), false);
      assert.equal(refusal(vcs.commitMerge(repo.main, { message: 'merge c' })).indeterminate, false);
    });
  });

  test('createCheckout refuses a non-empty directory', () => {
    const dir = path.join(repo.root, 'busy');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'k');
    const r = refusal(withFossilEnv(repo, () => vcs.createCheckout({ repository: repo.repository, dir })));
    assert.equal(r.indeterminate, false);
    assert.ok(fs.existsSync(path.join(dir, 'keep.txt')));
  });

  test('removeCheckout refuses uncommitted work unless forced, then closes and deletes', () => {
    const dir = path.join(repo.root, 'exec-03');
    withFossilEnv(repo, () => {
      value(vcs.createCheckout({ repository: repo.repository, dir }));
      fs.writeFileSync(path.join(dir, 'README.md'), 'unsaved\n');
      assert.equal(refusal(vcs.removeCheckout(dir)).indeterminate, false);
      assert.ok(fs.existsSync(dir));

      value(vcs.removeCheckout(dir, { force: true }));
      assert.equal(fs.existsSync(dir), false);
      assert.equal(value(vcs.listCheckouts(repo.main)).some(c => c.root === dir), false);
    });
  });

  test('listCheckouts reports every checkout and marks a deleted one as stale', () => {
    const other = openCheckout(repo, 'second');
    const gone = openCheckout(repo, 'gone');
    cleanup(gone);
    const list = value(withFossilEnv(repo, () => vcs.listCheckouts(repo.main)));
    const byRoot = new Map(list.map(c => [c.root, c.exists]));
    assert.equal(byRoot.get(repo.main), true);
    assert.equal(byRoot.get(other), true);
    assert.equal(byRoot.get(gone), false);
  });
});

describe('vcs: indeterminate vs genuine failure (scripted runner)', () => {
  const base = { stdout: '', stderr: '', signal: null, error: null, timedOut: false };

  test('a timeout is indeterminate', () => {
    const exec = () => ({ ...base, exitCode: 1, timedOut: true, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
    const r = vcs.currentBranch('/x', { exec });
    assert.equal(r.ok, false);
    assert.equal(r.indeterminate, true);
  });

  test('fossil missing from PATH is indeterminate', () => {
    const exec = () => ({ ...base, exitCode: 127, stderr: 'fossil: not found', error: Object.assign(new Error('e'), { code: 'ENOENT' }) });
    assert.equal(vcs.headId('/x', { exec }).indeterminate, true);
  });

  test('a clean non-zero exit is a genuine negative', () => {
    const exec = () => ({ ...base, exitCode: 1, stderr: 'current directory is not within an open check-out' });
    assert.equal(vcs.repoRoot('/x', { exec }).indeterminate, false);
  });

  test('defaultBranch parses a set main-branch and falls back to trunk when unset', () => {
    const set = () => ({ ...base, exitCode: 0, stdout: 'main-branch          (local)  develop' });
    const unset = () => ({ ...base, exitCode: 0, stdout: 'main-branch' });
    assert.deepEqual(vcs.defaultBranch('/x', { exec: set }), { ok: true, value: 'develop' });
    assert.deepEqual(vcs.defaultBranch('/x', { exec: unset }), { ok: true, value: vcs.DEFAULT_BRANCH });
  });
});

describe('vcs: names, prefixes and counts', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('relativePrefix: empty at the root, slash-terminated below it', () => {
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.relativePrefix(repo.main)), '');
      const deep = path.join(repo.main, 'a', 'b');
      fs.mkdirSync(deep, { recursive: true });
      assert.equal(value(vcs.relativePrefix(deep)), 'a/b/');
    });
  });

  test('isCheckin: true for a check-in, a clean false for an unknown name', () => {
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.isCheckin(repo.main, 'trunk')), true);
      assert.equal(value(vcs.isCheckin(repo.main, 'deadbeefdeadbeef')), false);
    });
  });

  test('checkinCount counts check-ins reachable from `to` but not `from`', () => {
    const first = withFossilEnv(repo, () => value(vcs.headId(repo.main)));
    writeFile(repo, 'a.txt', '1');
    commitAll(repo, 'a', ['a.txt']);
    writeFile(repo, 'b.txt', '2');
    const last = commitAll(repo, 'b', ['b.txt']);
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.checkinCount(repo.main, first, last)), 2);
      assert.equal(value(vcs.checkinCount(repo.main, last, first)), 0);
      assert.equal(value(vcs.checkinCount(repo.main, last, last)), 0);
    });
  });

  test('version reports a fossil version line', () => {
    assert.match(value(vcs.version()), /fossil version \d+\.\d+/i);
  });
});

describe('vcs: ignore globs', () => {
  test('matchesIgnoreGlobs: a glob matches the path or any parent directory, * crosses /', () => {
    const globs = ['build', '*.log', '.planning/*', 'tmp/[ab]?.txt'];
    assert.equal(vcs.matchesIgnoreGlobs('build/x/f.o', globs), true);
    assert.equal(vcs.matchesIgnoreGlobs('src/deep/a.log', globs), true);
    assert.equal(vcs.matchesIgnoreGlobs('.planning/phases/01/PLAN.md', globs), true);
    assert.equal(vcs.matchesIgnoreGlobs('tmp/a1.txt', globs), true);
    assert.equal(vcs.matchesIgnoreGlobs('tmp/c1.txt', globs), false);
    assert.equal(vcs.matchesIgnoreGlobs('src/build.ts', globs), false);
    assert.equal(vcs.matchesIgnoreGlobs('./keep.txt', globs), false);
  });

  test('isIgnored agrees with fossil extras', { skip }, () => {
    const repo = createFossilRepo();
    try {
      fossilOrThrow(repo, ['settings', 'ignore-glob', 'build,*.log']);
      for (const f of ['build/x/f.o', 'a.log', 'keep.txt']) writeFile(repo, f, 'x');
      const extras = fossilOrThrow(repo, ['extras', '--dotfiles']).split(/\r?\n/).filter(Boolean);
      withFossilEnv(repo, () => {
        for (const f of ['build/x/f.o', 'a.log', 'keep.txt']) {
          assert.equal(value(vcs.isIgnored(repo.main, f)), !extras.includes(f), f);
        }
      });
    } finally {
      cleanupFossilRepo(repo);
    }
  });

  test('a versioned .fossil-settings/ignore-glob overrides the setting', { skip }, () => {
    const repo = createFossilRepo();
    try {
      writeFile(repo, '.fossil-settings/ignore-glob', 'dist\n*.tmp\n');
      withFossilEnv(repo, () => assert.deepEqual(value(vcs.ignoreGlobs(repo.main)), ['dist', '*.tmp']));
    } finally {
      cleanupFossilRepo(repo);
    }
  });
});

describe('vcs: executor checkout marker', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('createCheckout with mainRoot writes a marker that checkoutLayout reads', () => {
    const dir = path.join(repo.root, 'exec-1');
    withFossilEnv(repo, () => value(vcs.createCheckout({ repository: repo.repository, dir, branch: 'gsd/p01', mainRoot: repo.main, plan: '01-01' })));
    const marker = vcs.readCheckoutMarker(dir);
    assert.deepEqual(marker, { main: path.resolve(repo.main), branch: 'gsd/p01', plan: '01-01' });
    const layout = vcs.checkoutLayout(path.join(dir));
    assert.equal(fs.realpathSync(layout.worktreeRoot), fs.realpathSync(dir));
    assert.equal(fs.realpathSync(layout.repoRoot), fs.realpathSync(repo.main));
  });

  test('a malformed marker reads as none', () => {
    const dir = openCheckout(repo, 'plain');
    fs.writeFileSync(path.join(dir, vcs.CHECKOUT_MARKER), '{"main": "relative/path"}');
    assert.equal(vcs.readCheckoutMarker(dir), null);
    fs.writeFileSync(path.join(dir, vcs.CHECKOUT_MARKER), 'not json');
    assert.equal(vcs.readCheckoutMarker(dir), null);
  });

  test('removeCheckout still succeeds with the marker present', () => {
    const dir = path.join(repo.root, 'exec-2');
    withFossilEnv(repo, () => {
      value(vcs.createCheckout({ repository: repo.repository, dir, branch: 'gsd/p02', mainRoot: repo.main }));
      value(vcs.removeCheckout(dir));
    });
    assert.equal(fs.existsSync(dir), false);
  });
});
