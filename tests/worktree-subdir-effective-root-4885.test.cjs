'use strict';

/**
 * #4885: run from a SUBDIRECTORY of an executor checkout, the effective project root resolved to the main
 * checkout, so `commit` (and every planning write) landed in the wrong checkout. The cwd has no
 * `.planning/` of its own, so the resolver skipped the local-planning shortcut and remapped to
 * the main checkout named by the `.gsd-checkout.json` marker. The executor checkout's OWN root holds
 * the `.planning/` the caller means, so it must win before the remap. Since #6043 the one resolver is
 * resolveProjectContext. Real Fossil repositories, no mocks.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { cleanup } = require('./helpers.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const vcs = require('../gsd-core/bin/lib/vcs.cjs');

function currentCheckin(fx, cwd) {
  const m = /artifact:\s*([0-9a-f]+)/.exec(fossilOrThrow(fx, ['whatis', 'current'], cwd));
  assert.ok(m, 'fossil whatis current names an artifact');
  return m[1];
}

function currentComment(fx, cwd) {
  const m = /^comment:\s*(.*?)\s*(?:\(user:.*)?$/m.exec(fossilOrThrow(fx, ['info'], cwd));
  assert.ok(m, 'fossil info prints a comment');
  return m[1];
}

describe('#4885 effective root from a subdirectory of an executor checkout', { skip: skipUnless('fossil') }, () => {
  let fx;
  let main;
  let wt;

  beforeEach(() => {
    fx = createFossilRepo({ prefix: 'gsd-4885-' });
    main = fx.main;
    wt = path.join(fx.root, 'wt');
    writeFile(fx, '.planning/STATE.md', '# State\n');
    commitAll(fx, 'init', ['.planning/STATE.md']);
    const info = withFossilEnv(fx, () => vcs.checkoutInfo(main));
    assert.ok(info.ok, info.reason);
    const made = withFossilEnv(fx, () =>
      vcs.createCheckout({ repository: info.value.repository, dir: wt, branch: 'feature', mainRoot: main }));
    assert.ok(made.ok, made.reason);
  });
  afterEach(() => cleanupFossilRepo(fx));

  test('a subdirectory of an executor checkout that carries .planning at its root resolves to the checkout root', () => {
    const sub = path.join(wt, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    const ctx = withFossilEnv(fx, () => resolveProjectContext(sub));
    assert.equal(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(wt), `resolved ${ctx.projectRoot} (${ctx.provenance.source})`);
    assert.equal(fs.realpathSync.native(ctx.worktreeRoot), fs.realpathSync.native(wt));
    assert.notEqual(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(main), 'must not remap to the main checkout');
  });

  test('the checkout root itself still resolves to itself', () => {
    const ctx = withFossilEnv(fx, () => resolveProjectContext(wt));
    assert.equal(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(wt));
  });

  test('an executor checkout with NO .planning anywhere still falls back to the main checkout (the intended design)', () => {
    cleanup(path.join(wt, '.planning'));
    const sub = path.join(wt, 'src');
    fs.mkdirSync(sub, { recursive: true });
    const ctx = withFossilEnv(fx, () => resolveProjectContext(sub));
    assert.equal(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(main));
    assert.equal(ctx.provenance.source, 'main-checkout');
    assert.equal(fs.realpathSync.native(ctx.worktreeRoot), fs.realpathSync.native(wt));
  });

  test('a subdirectory of the main checkout is unchanged', () => {
    const sub = path.join(main, 'pkg');
    fs.mkdirSync(sub);
    const ctx = withFossilEnv(fx, () => resolveProjectContext(sub));
    assert.equal(ctx.isLinkedWorktree, false);
    assert.equal(fs.realpathSync.native(ctx.projectRoot), fs.realpathSync.native(main));
  });

  test('gsd-tools commit run from the subdirectory lands in the executor checkout, not the main checkout', () => {
    const sub = path.join(wt, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    fs.appendFileSync(path.join(wt, '.planning', 'STATE.md'), 'more\n');
    const mainBefore = currentCheckin(fx, main);
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const r = spawnSync(process.execPath, [tools, 'commit', 'docs: state', '--files', '.planning/STATE.md'], {
      cwd: sub,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      env: { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user },
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.equal(currentCheckin(fx, main), mainBefore, 'the main checkout must not move');
    assert.equal(fs.readFileSync(path.join(main, '.planning', 'STATE.md'), 'utf8'), '# State\n', 'the main checkout files are untouched');
    assert.equal(currentComment(fx, wt), 'docs: state', 'the executor checkout receives the commit');
  });
});
