'use strict';

// config-loader isVcsIgnored (ADR-XXXX Fossil port of `git check-ignore`): whether a
// project-relative path matches the checkout's ignore-glob, and the #4071 commit_docs
// auto-detect that reads it. Real Fossil checkouts; FOSSIL_HOME isolated.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { createFossilProject, cleanupFossilProject, commitFiles, withFossilEnv } = require('./helpers/fossil-project.cjs');
const { fossilOrThrow } = require('./helpers/fossil-repo.cjs');

const configLoader = require('../gsd-core/bin/lib/config-loader.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const { isVcsIgnored, loadConfig, _vcsIgnoredCache } = configLoader;

describe('isVcsIgnored', { skip: skipUnless('fossil') }, () => {
  let fx;
  beforeEach(() => { fx = createFossilProject({ prefix: 'gsd-vcs-ignore-' }); _vcsIgnoredCache.clear(); });
  afterEach(() => { _vcsIgnoredCache.clear(); cleanupFossilProject(fx); });

  const ignored = (dir, p) => withFossilEnv(fx, () => isVcsIgnored(resolveProjectContext(dir), p));

  test('no ignore-glob: nothing is ignored', () => {
    assert.equal(ignored(fx.dir, '.planning/'), false);
  });

  test('a local ignore-glob of `.planning` ignores `.planning` and `.planning/`', () => {
    fossilOrThrow(fx, ['settings', 'ignore-glob', '.planning']);
    assert.equal(ignored(fx.dir, '.planning/'), true);
    _vcsIgnoredCache.clear();
    assert.equal(ignored(fx.dir, '.planning'), true);
  });

  test('a versioned `.planning/*` glob ignores the directory, and a path that does not exist yet', () => {
    commitFiles(fx, 'ignore', { '.fossil-settings/ignore-glob': '.planning/*\n' });
    assert.equal(ignored(fx.dir, '.planning/'), true);
    _vcsIgnoredCache.clear();
    assert.equal(ignored(fx.dir, '.planning/never/created.md'), true);
  });

  test('a glob for a sub-path does not ignore the directory itself', () => {
    fossilOrThrow(fx, ['settings', 'ignore-glob', '.planning/cache/*']);
    assert.equal(ignored(fx.dir, '.planning/'), false);
  });

  test('a project below the checkout root matches with its checkout-relative prefix', () => {
    fs.mkdirSync(path.join(fx.dir, 'pkg', '.planning'), { recursive: true });
    fossilOrThrow(fx, ['settings', 'ignore-glob', 'pkg/.planning']);
    assert.equal(ignored(path.join(fx.dir, 'pkg'), '.planning/'), true);
    _vcsIgnoredCache.clear();
    assert.equal(ignored(fx.dir, '.planning/'), false, 'the root project is not the ignored one');
  });

  test('#4071: an ignored .planning/ auto-resolves commit_docs to false when the project sets nothing', () => {
    // A config.json that leaves commit_docs unset (no config at all is pure defaults);
    // a fresh context per read, since loadConfig memoizes on the context.
    fs.writeFileSync(path.join(fx.dir, '.planning', 'config.json'), '{}\n');
    const commitDocs = () => withFossilEnv(fx, () => loadConfig(resolveProjectContext(fx.dir))).commit_docs;
    assert.equal(commitDocs(), true);
    fossilOrThrow(fx, ['settings', 'ignore-glob', '.planning']);
    _vcsIgnoredCache.clear();
    assert.equal(commitDocs(), false);
  });
});

describe('isVcsIgnored outside a checkout', () => {
  test('is false, never a throw', (t) => {
    const dir = createTempDir('gsd-vcs-ignore-none-');
    t.after(() => cleanup(dir));
    _vcsIgnoredCache.clear();
    assert.equal(isVcsIgnored(resolveProjectContext(dir), '.planning/'), false);
  });
});
