'use strict';

// vcs.cts operations added while porting the GSD modules to Fossil (ADR-XXXX).
// Each runs against a real Fossil repository (tests/helpers/fossil-repo.cjs).
// Other module ports append their own describe blocks below.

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

describe('vcs: release tags (isValidTagName, checkinsWithTag, tagCheckin)', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('isValidTagName accepts release names and refuses option-shaped or internal ones', () => {
    for (const ok of ['v1.0', 'release/2026-01', 'v2.0.0-rc.1', 'pkg@1.2']) assert.equal(vcs.isValidTagName(ok), true, ok);
    for (const bad of ['', '-x', 'a b', "a'b", 'sym-x', 'wiki-x', 'tkt-1', 'x\0y']) assert.equal(vcs.isValidTagName(bad), false, bad);
  });

  test('a tag added to a check-in is found on exactly that check-in, with its value', () => {
    writeFile(repo, 'a.txt', 'a');
    const id = commitAll(repo, 'add a', ['a.txt']);
    withFossilEnv(repo, () => {
      assert.deepEqual(value(vcs.checkinsWithTag(repo.main, 'v1.0')), []);
      value(vcs.tagCheckin(repo.main, 'v1.0', id, 'first release'));
      assert.deepEqual(value(vcs.checkinsWithTag(repo.main, 'v1.0')), [id]);
    });
    const v = fossilOrThrow(repo, ['sql', "SELECT value FROM tagxref JOIN tag USING(tagid) WHERE tagname='sym-v1.0'"]);
    assert.equal(v, 'first release');
  });

  test('tagCheckin refuses an invalid name, a dash-led check-in, or a dash-led value without spawning', () => {
    let spawned = 0;
    const deps = { exec: () => { spawned += 1; return { exitCode: 0, stdout: '', stderr: '', signal: null, error: null, timedOut: false }; } };
    for (const r of [
      vcs.tagCheckin(repo.main, '-x', 'current', undefined, deps),
      vcs.tagCheckin(repo.main, 'v1', '--force', undefined, deps),
      vcs.tagCheckin(repo.main, 'v1', 'current', '-m', deps),
      vcs.checkinsWithTag(repo.main, "x' OR 1=1 --", deps),
    ]) {
      assert.equal(r.ok, false);
      assert.equal(r.indeterminate, false);
    }
    assert.equal(spawned, 0);
  });
});

describe('vcs: hasUnpushed', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('a repository with no remote has nothing to push', () => {
    withFossilEnv(repo, () => assert.equal(value(vcs.hasUnpushed(repo.main)), false));
  });

  test('a clone is clean until it commits, then has unpushed artifacts', () => {
    const clone = path.join(repo.root, 'clone.fossil');
    const dir = path.join(repo.root, 'clone');
    fossilOrThrow(repo, ['clone', repo.repository, clone], repo.root);
    require('node:fs').mkdirSync(dir);
    fossilOrThrow(repo, ['open', clone, '--nosync'], dir);
    withFossilEnv(repo, () => assert.equal(value(vcs.hasUnpushed(dir)), false));
    writeFile(repo, 'b.txt', 'b', dir);
    commitAll(repo, 'add b', ['b.txt'], { checkout: dir });
    withFossilEnv(repo, () => assert.equal(value(vcs.hasUnpushed(dir)), true));
  });

  test('outside a checkout is a failure, not false', () => {
    const r = withFossilEnv(repo, () => vcs.hasUnpushed(repo.root));
    assert.equal(r.ok, false);
  });
});

describe('vcs: file history (fileVersions, artifactContent, fileAtCheckin)', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('fileVersions lists distinct versions newest first; artifactContent returns their exact bytes', () => {
    writeFile(repo, 'cfg/f.md', 'one\n');
    commitAll(repo, 'v1', ['cfg/f.md']);
    writeFile(repo, 'cfg/f.md', 'two\r\n');
    commitAll(repo, 'v2', ['cfg/f.md']);
    writeFile(repo, 'other.txt', 'x');
    commitAll(repo, 'unrelated', ['other.txt']);
    withFossilEnv(repo, () => {
      const ids = value(vcs.fileVersions(repo.main, 'cfg/f.md'));
      assert.equal(ids.length, 2);
      assert.deepEqual(ids.map((id) => value(vcs.artifactContent(repo.main, id)).toString()), ['two\r\n', 'one\n']);
      assert.equal(value(vcs.fileVersions(repo.main, 'cfg/f.md', 1)).length, 1);
      assert.deepEqual(value(vcs.fileVersions(repo.main, 'never.md')), []);
    });
  });

  test('fileVersions takes a path relative to a subdirectory cwd', () => {
    writeFile(repo, 'cfg/f.md', 'one\n');
    commitAll(repo, 'v1', ['cfg/f.md']);
    withFossilEnv(repo, () => assert.equal(value(vcs.fileVersions(path.join(repo.main, 'cfg'), 'f.md')).length, 1));
  });

  test('fileAtCheckin reads the checked-out version byte-exactly, not the working file', () => {
    writeFile(repo, 'f.txt', 'committed\n\n');
    const first = commitAll(repo, 'v1', ['f.txt']);
    writeFile(repo, 'f.txt', 'second\n');
    commitAll(repo, 'v2', ['f.txt']);
    writeFile(repo, 'f.txt', 'edited, uncommitted');
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.fileAtCheckin(repo.main, 'f.txt')).toString(), 'second\n');
      assert.equal(value(vcs.fileAtCheckin(repo.main, 'f.txt', first)).toString(), 'committed\n\n');
      const missing = vcs.fileAtCheckin(repo.main, 'nope.txt');
      assert.equal(missing.ok, false);
    });
  });
});

describe('vcs: history queries (matchCheckinPrefixes, checkinMeta, reachableCheckins, tipCheckins, filesTouched, firstCheckinAddingUnder, nearestTaggedAncestor)', { skip }, () => {
  let repo;
  let base;
  let side;
  let tip;
  beforeEach(() => {
    repo = createFossilRepo();
    withFossilEnv(repo, () => { base = value(vcs.headId(repo.main)); });
    writeFile(repo, 'dir/a.txt', 'a\n');
    side = commitAll(repo, 'side work\n\nbody | with a pipe', ['dir/a.txt'], { branch: 'side' });
    fossilOrThrow(repo, ['update', 'trunk', '--nosync']);
    writeFile(repo, 'b.txt', 'b\n');
    commitAll(repo, 'trunk work', ['b.txt']);
    fossilOrThrow(repo, ['merge', 'side', '--nosync']);
    const out = fossilOrThrow(repo, ['commit', '-m', 'merge side', '--no-warnings', '--nosync', '--hash']);
    tip = /New_Version:\s*([0-9a-f]+)/i.exec(out)[1];
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('matchCheckinPrefixes maps each prefix to the check-ins it names; none is an empty list', () => {
    withFossilEnv(repo, () => {
      const m = value(vcs.matchCheckinPrefixes(repo.main, [side.slice(0, 8), 'ffffffffff']));
      assert.deepEqual(m.get(side.slice(0, 8)), [side]);
      assert.deepEqual(m.get('ffffffffff'), []);
      assert.equal(vcs.matchCheckinPrefixes(repo.main, ['not-hex']).ok, false);
    });
  });

  test('checkinMeta reads parents (primary first), a unix time and the whole comment', () => {
    withFossilEnv(repo, () => {
      const [merge, s] = value(vcs.checkinMeta(repo.main, [tip, side]));
      assert.equal(merge.id, tip);
      assert.equal(merge.parents.length, 2);
      assert.equal(merge.parents[1], side, 'the merged-in parent comes second');
      assert.equal(s.comment, 'side work\n\nbody | with a pipe');
      assert.ok(Math.abs(s.time - Date.now() / 1000) < 600);
    });
  });

  test('reachableCheckins walks every parent, honors exclude, and lists newest first', () => {
    withFossilEnv(repo, () => {
      const all = value(vcs.reachableCheckins(repo.main, { from: [tip] })).map((m) => m.id);
      assert.equal(all[0], tip);
      assert.ok(all.includes(side) && all.includes(base));
      const sideOnly = value(vcs.reachableCheckins(repo.main, { from: [tip], exclude: [base], limit: 10 })).map((m) => m.id);
      assert.ok(!sideOnly.includes(base));
      assert.deepEqual(value(vcs.reachableCheckins(repo.main, { from: [side], exclude: [tip] })), []);
      assert.ok(value(vcs.reachableCheckins(repo.main, { from: 'all', since: Date.now() / 1000 + 3600 })).length === 0);
    });
  });

  test('tipCheckins keeps only the ids no other named id descends from', () => {
    withFossilEnv(repo, () => {
      assert.deepEqual(value(vcs.tipCheckins(repo.main, [base, side, tip])), [tip]);
      assert.deepEqual(value(vcs.tipCheckins(repo.main, [base, side])), [side]);
    });
  });

  test('filesTouched and firstCheckinAddingUnder read the file history', () => {
    withFossilEnv(repo, () => {
      assert.deepEqual(value(vcs.filesTouched(repo.main, [side])), ['dir/a.txt']);
      assert.equal(value(vcs.firstCheckinAddingUnder(repo.main, tip, 'dir/')), side);
      assert.equal(value(vcs.firstCheckinAddingUnder(repo.main, tip, 'nowhere/')), null);
      assert.equal(vcs.firstCheckinAddingUnder(repo.main, tip, 'dir').ok, false, 'the prefix must end in /');
    });
  });

  test('nearestTaggedAncestor finds the newest plain tag reachable, never a branch name', () => {
    withFossilEnv(repo, () => {
      assert.equal(value(vcs.nearestTaggedAncestor(repo.main, tip)), null, 'branch names are not tags');
      fossilOrThrow(repo, ['tag', 'add', 'v1', side]);
      assert.deepEqual(value(vcs.nearestTaggedAncestor(repo.main, tip)), { tag: 'v1', id: side });
      assert.equal(value(vcs.nearestTaggedAncestor(repo.main, base)), null);
    });
  });
});
