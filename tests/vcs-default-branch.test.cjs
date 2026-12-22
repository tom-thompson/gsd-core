'use strict';

/**
 * #1146 default-branch resolver, ported to Fossil (src/vcs-default-branch.cts, ADR-XXXX).
 *
 * Ladder: `vcs.base_branch` config override → the repository's `main-branch`
 * setting → `trunk`. When fossil cannot answer, the answer is `trunk` with
 * `verified: false`, and `--is-protected` fails closed (#3057 B4). Also covers
 * the protected-branch policy (#3552, #3819), the readFile config seam (#3648),
 * the checkout probe (#1268) and the refactor-trigger adapters (#1953).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { ExitError } = require('../gsd-core/bin/lib/cli-exit.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const defaultBranch = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs-default-branch.cjs'));

const skip = skipUnless('fossil');

const base = { stdout: '', stderr: '', signal: null, error: null, timedOut: false };
/** A fossil that answers `settings main-branch` with `name` (or unset when null). */
const mainBranchIs = (name) => () => ({ ...base, exitCode: 0, stdout: name ? `main-branch          (local)  ${name}\n` : 'main-branch\n' });
const timesOut = () => ({ ...base, exitCode: 1, timedOut: true, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
const missing = () => ({ ...base, exitCode: 127, stderr: 'spawn fossil ENOENT', error: Object.assign(new Error('e'), { code: 'ENOENT' }) });
const noConfig = { loadConfig: () => ({}) };

/** Run cmdVcsDefaultBranch, capturing stdout and stderr writes. */
function runCmd(ctx, args, deps) {
  let out = '';
  let err = '';
  const returned = defaultBranch.cmdVcsDefaultBranch(ctx, args, {
    ...deps, write: (s) => { out += s; }, writeDiagnostic: (s) => { err += s; },
  });
  return { returned, out, err };
}

describe('#1146 resolver ladder against a real Fossil repository', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('no main-branch setting → trunk, verified', () => {
    withFossilEnv(repo, () => {
      const r = defaultBranch.resolveBaseBranchDiagnostics(resolveProjectContext(repo.main), noConfig);
      assert.deepEqual(r, { branch: 'trunk', verified: true });
    });
  });

  test('the repository main-branch setting is the default branch', () => {
    fossilOrThrow(repo, ['settings', 'main-branch', 'develop']);
    withFossilEnv(repo, () => {
      assert.equal(defaultBranch.resolveBaseBranch(resolveProjectContext(repo.main), noConfig), 'develop');
    });
  });

  test('a vcs.base_branch override wins without asking fossil', () => {
    const exec = () => { throw new Error('fossil must not run'); };
    const r = defaultBranch.resolveBaseBranchDiagnostics(stubProjectContext('/repo'), {
      exec, loadConfig: () => ({ base_branch: '  release  ' }),
    });
    assert.deepEqual(r, { branch: 'release', verified: true });
  });
});

describe('#3057 B4: verified vs unverified fallback (scripted fossil)', () => {
  test('a fossil that times out or cannot be spawned → trunk, UNVERIFIED', () => {
    for (const exec of [timesOut, missing]) {
      const r = defaultBranch.resolveBaseBranchDiagnostics(stubProjectContext('/repo'), { exec, ...noConfig });
      assert.deepEqual(r, { branch: 'trunk', verified: false });
    }
  });

  test('a fossil that answers "unset" → trunk, VERIFIED', () => {
    const r = defaultBranch.resolveBaseBranchDiagnostics(stubProjectContext('/repo'), { exec: mainBranchIs(null), ...noConfig });
    assert.deepEqual(r, { branch: 'trunk', verified: true });
  });

  test('the CLI warns on stderr only when unverified; stdout is the branch either way', () => {
    const bad = runCmd(stubProjectContext('/repo'), [], { exec: timesOut, ...noConfig });
    assert.equal(bad.out, 'trunk\n');
    assert.match(bad.err, /^⚠ vcs-default-branch: defaulted to 'trunk' WITHOUT verifying/);
    const good = runCmd(stubProjectContext('/repo'), [], { exec: mainBranchIs('develop'), ...noConfig });
    assert.equal(good.out, 'develop\n');
    assert.equal(good.returned, 'develop');
    assert.equal(good.err, '');
  });

  test('#3648: --is-protected fails CLOSED when unverified, and a verified non-match is false', () => {
    const bad = runCmd(stubProjectContext('/repo'), ['--is-protected', 'topic'], { exec: timesOut, ...noConfig });
    assert.equal(bad.out, 'true\n');
    assert.match(bad.err, /could not verify repository branch metadata/);
    const good = runCmd(stubProjectContext('/repo'), ['--is-protected', 'topic'], { exec: mainBranchIs(null), ...noConfig });
    assert.equal(good.out, 'false\n');
    assert.equal(good.err, '');
  });
});

describe('#3552 / #3819: protected-branch policy', () => {
  const status = (current, config) =>
    defaultBranch.resolveProtectedBranchStatus(stubProjectContext('/repo'), current, { loadConfig: () => config });

  test('configured names protect, the base is always protected, duplicates collapse', () => {
    const match = status('develop', { base_branch: 'trunk', protected_branches: ['develop', 'next', 'develop'] });
    assert.deepEqual(match, {
      baseBranch: 'trunk',
      protectedBranches: ['trunk', 'develop', 'next'],
      rejectedProtectedBranches: [],
      isProtected: true,
      verified: true,
      allowDefaultBranchCommits: false,
    });
    assert.equal(status('topic', { base_branch: 'trunk', protected_branches: ['develop'] }).isProtected, false);
  });

  test('a bad element drops only itself and is reported; a non-array contributes nothing', () => {
    for (const bad of [42, '   ', null]) {
      const r = status('develop', { base_branch: 'trunk', protected_branches: ['develop', bad] });
      assert.equal(r.isProtected, true);
      assert.deepEqual(r.protectedBranches, ['trunk', 'develop']);
      assert.equal(r.rejectedProtectedBranches.length, 1);
    }
    const notAList = status('develop', { base_branch: 'trunk', protected_branches: 'develop' });
    assert.equal(notAList.isProtected, false);
    assert.deepEqual(notAList.rejectedProtectedBranches, ['"develop"']);
    assert.deepEqual(status('trunk', { base_branch: 'trunk', protected_branches: [] }).rejectedProtectedBranches, []);
  });

  test('allow_default_branch_commits unprotects only the base, never a configured name', () => {
    const cfg = { base_branch: 'trunk', protected_branches: ['develop'], allow_default_branch_commits: true };
    assert.equal(status('trunk', cfg).isProtected, false);
    assert.equal(status('develop', cfg).isProtected, true);
    assert.equal(status('trunk', { ...cfg, allow_default_branch_commits: false }).isProtected, true);
  });

  test('--is-protected names rejected entries in a sanitized diagnostic; a clean list is silent', () => {
    const noisy = runCmd(stubProjectContext('/repo'), ['--is-protected', 'develop'], {
      loadConfig: () => ({ base_branch: 'trunk', protected_branches: ['develop', 42, { x: 'bad\x1b[31m' }] }),
    });
    assert.equal(noisy.out, 'true\n');
    assert.match(noisy.err, /vcs\.protected_branches/);
    assert.match(noisy.err, /42/);
    assert.equal(noisy.err.includes('\x1b'), false);
    const clean = runCmd(stubProjectContext('/repo'), ['--is-protected', 'develop'], {
      loadConfig: () => ({ base_branch: 'trunk', protected_branches: ['develop'] }),
    });
    assert.equal(clean.err, '');
  });

  test('#3648: an empty branch answers false silently; a missing argument is reported; bad usage exits 1', () => {
    const cfg = { loadConfig: () => ({ base_branch: 'trunk', protected_branches: ['develop'] }) };
    const empty = runCmd(stubProjectContext('/repo'), ['--is-protected', ''], cfg);
    assert.equal(empty.out, 'false\n');
    assert.equal(empty.err, '');
    const missingArg = runCmd(stubProjectContext('/repo'), ['--is-protected'], cfg);
    assert.equal(missingArg.out, 'false\n');
    assert.match(missingArg.err, /without a branch argument/);
    for (const args of [['--is-protectd', 'develop'], ['--is-protected', 'develop', 'extra']]) {
      assert.throws(() => defaultBranch.cmdVcsDefaultBranch(stubProjectContext('/repo'), args, cfg),
        (err) => err instanceof ExitError && err.code === 1, args.join(' '));
    }
  });
});

describe('#3648 readFile seam: vcs section, legacy flat key, and the git → vcs migration', () => {
  const CWD = path.join(path.sep, 'gsd-seam');
  const readWith = (raw) => defaultBranch.resolveProtectedBranchStatus(stubProjectContext(CWD), 'topic', {
    exec: mainBranchIs(null), readFile: () => raw,
  });

  test('unusable files and blank values fall through to the repository answer', () => {
    for (const raw of ['{ not json', 'null', '"x"', '[]', '', null, '{}', '{"vcs":{"base_branch":"  "}}', '{"base_branch":true}']) {
      assert.equal(readWith(raw).baseBranch, 'trunk', String(raw));
    }
  });

  test('vcs.base_branch is trimmed and outranks the legacy flat key', () => {
    assert.equal(readWith('{"vcs":{"base_branch":"  develop  "}}').baseBranch, 'develop');
    assert.equal(readWith('{"base_branch":"release"}').baseBranch, 'release');
    assert.equal(readWith('{"vcs":{"base_branch":"nested"},"base_branch":"flat"}').baseBranch, 'nested');
  });

  test('an old git section is read through the migration; vcs wins when both are set', () => {
    const old = readWith('{"git":{"base_branch":"legacy","protected_branches":["develop"]}}');
    assert.equal(old.baseBranch, 'legacy');
    assert.deepEqual(old.protectedBranches, ['legacy', 'develop']);
    assert.equal(readWith('{"git":{"base_branch":"old"},"vcs":{"base_branch":"new"}}').baseBranch, 'new');
  });

  test('the nested/flat readers agree with the loader helpers', () => {
    const configLoader = require('../gsd-core/bin/lib/config-loader.cjs');
    for (const fixture of [
      { vcs: { base_branch: 'nested', protected_branches: ['d'] }, base_branch: 'flat' },
      { vcs: 'not-an-object', base_branch: 'flat' },
    ]) {
      assert.equal(defaultBranch._readVcsKey(fixture, 'base_branch'),
        configLoader._getConfigValue(fixture, 'base_branch', { section: 'vcs', field: 'base_branch' }));
      assert.deepEqual(defaultBranch._readVcsNested(fixture, 'protected_branches'),
        configLoader._getConfigNested(fixture, 'vcs', 'protected_branches'));
    }
  });
});

describe('#1268 checkoutInfoInternal', { skip }, () => {
  test('inside a checkout → its root; outside → not inside', () => {
    const repo = createFossilRepo();
    const outside = createTempDir('gsd-no-checkout-');
    try {
      withFossilEnv(repo, () => {
        assert.deepEqual(defaultBranch.checkoutInfoInternal(resolveProjectContext(repo.main)), { inside: true, worktreeRoot: repo.main });
        assert.deepEqual(defaultBranch.checkoutInfoInternal(stubProjectContext(outside)), { inside: false, worktreeRoot: null });
      });
    } finally {
      cleanupFossilRepo(repo);
      cleanup(outside);
    }
  });
});

describe('#1953 phaseStartCommit / changedFilesSince', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('the anchor is the check-in that added a PLAN; touched files are listed since it', () => {
    writeFile(repo, '.planning/phases/01-feat/01-01-PLAN.md', 'plan');
    const anchor = commitAll(repo, 'plan', ['.planning/phases/01-feat/01-01-PLAN.md']);
    writeFile(repo, 'src/a.js', 'a');
    commitAll(repo, 'work', ['src/a.js']);
    withFossilEnv(repo, () => {
      const ctx = resolveProjectContext(repo.main);
      assert.equal(defaultBranch.phaseStartCommit(ctx, '.planning\\phases\\01-feat'), anchor);
      assert.deepEqual(defaultBranch.changedFilesSince(ctx, anchor), ['src/a.js']);
      assert.deepEqual(defaultBranch.changedFilesSince(ctx, 'current'), []);
      assert.equal(defaultBranch.phaseStartCommit(ctx, '.planning/phases/09-none'), null);
    });
  });

  test('an unsafe check-in name is refused without spawning', () => {
    const exec = () => { throw new Error('fossil must not run'); };
    for (const ref of ['', '-x', '--from=x', 'a b', 'a..b', 'a*', 'a\nb']) {
      assert.equal(defaultBranch.changedFilesSince(stubProjectContext('/repo'), ref, { exec }), null, JSON.stringify(ref));
    }
  });

  test('a fossil that cannot run degrades both adapters to null', () => {
    for (const exec of [timesOut, missing]) {
      assert.equal(defaultBranch.changedFilesSince(stubProjectContext('/repo'), 'trunk', { exec }), null);
      assert.equal(defaultBranch.phaseStartCommit(stubProjectContext('/repo'), '.planning/phases/01-feat', { exec }), null);
    }
  });
});
