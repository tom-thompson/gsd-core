'use strict';

// ADR-XXXX §1: the vcs.cts operations added for the commit verbs of
// src/commands.cts, run against real Fossil repositories.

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
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');

const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));

const skip = skipUnless('fossil');

function value(result) {
  assert.equal(result.ok, true, `expected ok, got: ${result.ok ? '' : result.reason}`);
  return result.value;
}

describe('vcs: commit verbs', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));
  const inRepo = (fn) => withFossilEnv(repo, fn);

  test('commitPaths: an unchanged path is ok({ id: null }), a change is the new full hash', () => {
    inRepo(() => {
      assert.deepEqual(value(vcs.commitPaths(repo.main, { message: 'none', files: ['README.md'] })), { id: null });
      writeFile(repo, 'README.md', '# changed\n');
      const { id } = value(vcs.commitPaths(repo.main, { message: 'change', files: ['README.md'] }));
      assert.equal(id, value(vcs.headId(repo.main)));
    });
  });

  test('commitPaths: an unmanaged file fails without prompting; --branch creates the branch', () => {
    inRepo(() => {
      writeFile(repo, 'new.txt', 'n');
      const unknown = vcs.commitPaths(repo.main, { message: 'x', files: ['new.txt'] });
      assert.equal(unknown.ok, false);
      assert.equal(unknown.indeterminate, false);
      value(vcs.addFiles(repo.main, ['new.txt']));
      value(vcs.commitPaths(repo.main, { message: 'x', files: ['new.txt'], branch: 'feature-x' }));
      assert.equal(value(vcs.currentBranch(repo.main)), 'feature-x');
    });
  });

  test('commitPaths: noVerify skips a rejecting before-commit hook', { skip: skipUnless('fossil', 'bash') }, () => {
    const script = path.join(repo.root, 'reject.sh');
    fs.writeFileSync(script, '#!/usr/bin/env bash\nexit 1\n');
    inRepo(() => {
      value(vcs.addHook(repo.main, { type: 'before-commit', command: `bash "${script.replace(/\\/g, '/')}" %A` }));
      writeFile(repo, 'README.md', '# hooked\n');
      assert.equal(vcs.commitPaths(repo.main, { message: 'x', files: ['README.md'] }).ok, false);
      assert.ok(value(vcs.commitPaths(repo.main, { message: 'x', files: ['README.md'], noVerify: true })).id);
    });
  });

  test('forgetFiles leaves the disk alone and the removal lands with the next commit', () => {
    writeFile(repo, 'gone.txt', 'g');
    commitAll(repo, 'gone', ['gone.txt']);
    inRepo(() => {
      value(vcs.forgetFiles(repo.main, ['gone.txt']));
      assert.equal(fs.existsSync(path.join(repo.main, 'gone.txt')), true);
      value(vcs.commitPaths(repo.main, { message: 'drop', files: ['gone.txt'] }));
      assert.ok(!value(vcs.trackedFiles(repo.main)).includes('gone.txt'));
    });
  });

  test('checkinComment and historySummary read the checked-out version', () => {
    writeFile(repo, 'a.txt', 'a');
    commitAll(repo, 'second check-in', ['a.txt']);
    inRepo(() => {
      assert.equal(value(vcs.checkinComment(repo.main)), 'second check-in');
      const h = value(vcs.historySummary(repo.main));
      assert.equal(h.count, 3); // fossil's initial empty check-in, the README one, this one
      assert.match(h.firstDate, /^\d{4}-\d{2}-\d{2}$/);
    });
  });

  test('branchExists sees closed branches; pathHasHistory follows the ancestry', () => {
    fossilOrThrow(repo, ['branch', 'new', 'old', 'current', '--nosync']);
    fossilOrThrow(repo, ['branch', 'close', 'old']);
    writeFile(repo, 'dir/f.txt', 'f');
    commitAll(repo, 'dir', ['dir/f.txt']);
    inRepo(() => {
      assert.equal(value(vcs.branchExists(repo.main, 'old')), true);
      assert.equal(value(vcs.branchExists(repo.main, 'never')), false);
      assert.equal(value(vcs.pathHasHistory(repo.main, 'dir')), true);
      assert.equal(value(vcs.pathHasHistory(repo.main, 'nowhere')), false);
    });
  });

  test('remoteUrl is null when none is set', () => {
    inRepo(() => assert.equal(value(vcs.remoteUrl(repo.main)), null));
  });

  test('listHooks / addHook / deleteHooks round-trip', () => {
    inRepo(() => {
      assert.deepEqual(value(vcs.listHooks(repo.main)), []);
      value(vcs.addHook(repo.main, { type: 'before-commit', command: 'true', sequence: 7 }));
      const [h] = value(vcs.listHooks(repo.main));
      assert.equal(h.type, 'before-commit');
      assert.equal(h.command, 'true');
      assert.equal(h.sequence, 7);
      value(vcs.deleteHooks(repo.main, [h.id]));
      assert.deepEqual(value(vcs.listHooks(repo.main)), []);
    });
  });
});

describe('vcs: isTimeout (#3886, #3911)', () => {
  const timedOut = () => ({ exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), timedOut: true });
  const refused = () => ({ exitCode: 1, stdout: 'nothing has changed; use --allow-empty to override', stderr: '', signal: null, error: null, timedOut: false });

  test('a killed commit is a timeout, indeterminate', () => {
    const r = vcs.commitPaths('.', { message: 'x', files: ['a'] }, { exec: timedOut });
    assert.equal(r.ok, false);
    assert.equal(r.indeterminate, true);
    assert.equal(vcs.isTimeout(r), true);
  });

  test("fossil's own 'nothing has changed' is an answer, never a timeout", () => {
    assert.deepEqual(vcs.commitPaths('.', { message: 'x', files: ['a'] }, { exec: refused }), { ok: true, value: { id: null } });
  });
});
