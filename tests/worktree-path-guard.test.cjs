'use strict';

// gsd-worktree-path-guard.js + hooks/lib/checkout-containment.js + vcs.committedFile
// (Fossil port, ADR-XXXX). An executor runs in its own `fossil open` checkout
// holding .gsd-checkout.json; an absolute write that lands in another checkout
// (#260) or on a checkout database (the `.git/` analog) is blocked; a write
// outside every checkout (#1342) and any write from a non-executor checkout pass.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, openCheckout, writeFile, commitAll, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { checkContainment, CHECKOUT_DB_FILE_RE } = require('../hooks/lib/checkout-containment.js');
const vcs = require('../gsd-core/bin/lib/vcs.cjs');

const HOOK = path.join(__dirname, '..', 'hooks', 'gsd-worktree-path-guard.js');
const FOSSIL_SKIP = skipUnless('fossil');
const dbOf = (dir) => ['.fslckout', '_FOSSIL_'].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));

describe('gsd-worktree-path-guard (fossil executor checkouts)', { skip: FOSSIL_SKIP }, () => {
  let fx;
  let exec;
  let plain;
  let outside;
  before(() => {
    fx = createFossilRepo({ prefix: 'gsd-path-guard-' });
    exec = openCheckout(fx, 'exec');
    fs.writeFileSync(path.join(exec, '.gsd-checkout.json'), JSON.stringify({ main: fx.main, branch: 'gsd/x', plan: '01-01' }));
    plain = openCheckout(fx, 'plain');
    outside = createTempDir('gsd-path-guard-outside-');
  });
  after(() => { cleanupFossilRepo(fx); cleanup(outside); });

  const guard = (filePath, cwd, toolName = 'Write') => runHook(HOOK, [], {
    input: JSON.stringify({ tool_name: toolName, tool_input: { file_path: filePath, content: 'x' } }),
    cwd,
  });

  test('blocks an absolute write into the main checkout from an executor checkout (#260)', () => {
    const r = guard(path.join(fx.main, 'README.md'), exec);
    assert.equal(r.exitCode, 2, r.stderr);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
    assert.match(r.stderr, /differs from the active checkout root/);
  });

  test('blocks a write to the checkout database, its own or another', () => {
    for (const target of [dbOf(exec), dbOf(fx.main), `${dbOf(exec)}-journal`]) {
      const r = guard(target, exec);
      assert.equal(r.exitCode, 2, `${target}: ${r.stderr}`);
      assert.match(r.stderr, /Fossil checkout database/);
    }
  });

  test('allows writes inside the executor checkout, relative paths and writes outside every checkout', () => {
    for (const [target, label] of [
      [path.join(exec, 'src', 'new.js'), 'absolute inside'],
      ['src/new.js', 'relative'],
      [path.join(outside, 'scratch.txt'), 'outside every checkout (#1342)'],
    ]) {
      const r = guard(target, exec);
      assert.equal(r.exitCode, 0, `${label}: ${r.stderr}`);
    }
  });

  test('a checkout without the marker (not GSD-managed) is never blocked', () => {
    const r = guard(path.join(fx.main, 'README.md'), plain);
    assert.equal(r.exitCode, 0, r.stderr);
  });

  test('Kimi WriteFile path is authoritative (#2547)', () => {
    const r = runHook(HOOK, [], {
      input: JSON.stringify({ tool_name: 'WriteFile', tool_input: { path: path.join(fx.main, 'README.md'), file_path: '', content: 'x' } }),
      cwd: exec,
    });
    assert.equal(r.exitCode, 2, r.stderr);
  });

  test('checkContainment verdicts (in-process, no spawn)', () => {
    assert.equal(checkContainment({ activeDir: exec, filePath: path.join(fx.main, 'a'), executorOnly: true }).why, 'different-checkout');
    assert.equal(checkContainment({ activeDir: exec, filePath: path.join(exec, 'a'), executorOnly: true }).why, 'same-checkout');
    assert.equal(checkContainment({ activeDir: plain, filePath: path.join(fx.main, 'a'), executorOnly: true }).why, 'not-executor-checkout');
    assert.equal(checkContainment({ activeDir: plain, filePath: path.join(fx.main, 'a') }).verdict, 'block');
    assert.equal(checkContainment({ activeDir: outside, filePath: path.join(fx.main, 'a') }).why, 'no-checkout');
    assert.equal(checkContainment({ activeDir: exec, filePath: path.join(exec, 'a'), vcs: null }).verdict, 'unknown');
    assert.equal(CHECKOUT_DB_FILE_RE.test('_FOSSIL_-wal'), true);
    assert.equal(CHECKOUT_DB_FILE_RE.test('my_FOSSIL_.txt'), false);
  });
});

describe('vcs.committedFile reads the checkout database (secret-read exemption probe)', { skip: FOSSIL_SKIP }, () => {
  let fx;
  before(() => {
    fx = createFossilRepo({ prefix: 'gsd-committed-file-' });
    writeFile(fx, 'sub/tpl.env', 'K=V\n');
    commitAll(fx, 'tpl', ['sub/tpl.env']);
    writeFile(fx, 'added.env', 'x');
    fossilOrThrow(fx, ['add', 'added.env']);
  });
  after(() => cleanupFossilRepo(fx));

  test('committed regular file, added-only file, unknown path, and unsafe paths', () => {
    assert.deepEqual(vcs.committedFile(fx.main, 'sub/tpl.env'), { executable: false, symlink: false });
    assert.equal(vcs.committedFile(fx.main, 'added.env'), null, 'scheduled but never committed');
    assert.equal(vcs.committedFile(fx.main, 'nope.env'), null);
    for (const bad of ['', '/etc/passwd', '../x', 'sub/../sub/tpl.env']) assert.equal(vcs.committedFile(fx.main, bad), null, bad);
    assert.equal(vcs.committedFile(os.tmpdir(), 'x'), null, 'not a checkout');
  });

  test('checkoutBranch reads the branch with no spawn', () => {
    assert.equal(vcs.checkoutBranch(fx.main), 'trunk');
  });
});
