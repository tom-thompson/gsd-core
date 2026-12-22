'use strict';

// ADR-XXXX Phase 7: `gsd-tools vcs init-project` (src/vcs-init-project.cts) on real temp
// directories with a real fossil. FOSSIL_HOME points into the temp tree so the user's
// global config-db never records these checkouts.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { withFossilEnv } = require('./helpers/fossil-repo.cjs');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const {
  initProject, resolveRepositoryPath, repositoryNameFor, migrationHint, LOCAL_IGNORE_GLOBS,
} = require('../gsd-core/bin/lib/vcs-init-project.cjs');
const { findCheckoutRoot } = require('../gsd-core/bin/lib/vcs.cjs');

const skip = skipUnless('fossil');

describe('vcs-init-project pure helpers', () => {
  test('repository file sits beside the project by default', () => {
    const dir = path.resolve('/work/my-app');
    assert.equal(resolveRepositoryPath({ dir }), path.join(path.resolve('/work'), 'my-app.fossil'));
    assert.equal(resolveRepositoryPath({ dir, name: 'other' }), path.join(path.resolve('/work'), 'other.fossil'));
    assert.equal(resolveRepositoryPath({ dir, repoDir: '/repos' }), path.join(path.resolve('/repos'), 'my-app.fossil'));
    assert.equal(resolveRepositoryPath({ dir, repository: '/x/y.fossil' }), path.resolve('/x/y.fossil'));
  });
  test('repository names are shell- and fossil-safe', () => {
    assert.equal(repositoryNameFor('My App (v2)'), 'My-App-v2');
    assert.equal(repositoryNameFor('...'), 'project');
  });
  test('migration hint is the git fast-export | fossil import --git pipeline', () => {
    assert.equal(migrationHint('/r/a.fossil'), 'git fast-export --all | fossil import --git "/r/a.fossil" && fossil open --keep "/r/a.fossil"');
  });
});

describe('vcs init-project on real directories', { skip }, () => {
  let tmp;
  let fx;
  let proj;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-init-project-'));
    fx = { home: path.join(tmp, 'home') };
    fs.mkdirSync(fx.home);
    proj = path.join(tmp, 'app');
    fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'README.md'), 'keep me\n');
  });
  afterEach(() => { cleanup(tmp); });

  const run = (opts) => withFossilEnv(fx, () => initProject({ dir: proj, ...opts }));
  const fossil = (args, cwd = proj) => withFossilEnv(fx, () => spawnSync('fossil', args, { cwd, encoding: 'utf8', env: process.env, timeout: SEAM_DEFAULT_TIMEOUT_MS }));

  test('creates <parent>/<name>.fossil, opens it here, keeps files, sets local ignores', () => {
    const r = run();
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.value.action, 'created');
    assert.equal(r.value.created, true);
    assert.equal(r.value.repository, path.join(tmp, 'app.fossil'));
    assert.ok(fs.existsSync(path.join(tmp, 'app.fossil')));
    assert.equal(findCheckoutRoot(proj), proj);
    assert.equal(fs.readFileSync(path.join(proj, 'README.md'), 'utf8'), 'keep me\n');
    assert.deepEqual(r.value.ignored, [...LOCAL_IGNORE_GLOBS]);
    const ig = fossil(['settings', 'ignore-glob']).stdout;
    for (const g of LOCAL_IGNORE_GLOBS) assert.ok(ig.includes(g), ig);
  });

  test('second run reports existing and is idempotent', () => {
    run();
    const again = run();
    assert.equal(again.value.action, 'existing');
    assert.equal(again.value.created, false);
    assert.equal(again.value.repository.replace(/\\/g, '/').toLowerCase(), path.join(tmp, 'app.fossil').replace(/\\/g, '/').toLowerCase());
  });

  test('nested inside another checkout: nothing created', () => {
    run();
    const sub = path.join(proj, 'pkg');
    fs.mkdirSync(sub);
    const r = withFossilEnv(fx, () => initProject({ dir: sub }));
    assert.equal(r.value.action, 'nested');
    assert.equal(r.value.created, false);
    assert.equal(r.value.checkout_root, proj);
    assert.ok(!fs.existsSync(path.join(proj, 'pkg.fossil')));
  });

  test('git project: reported with the migration hint, git never run, nothing created', () => {
    fs.mkdirSync(path.join(proj, '.git'));
    const r = run();
    assert.equal(r.value.action, 'git_project');
    assert.equal(r.value.git_present, true);
    assert.equal(r.value.migration_hint, migrationHint(path.join(tmp, 'app.fossil')));
    assert.equal(findCheckoutRoot(proj), null);
    assert.ok(!fs.existsSync(path.join(tmp, 'app.fossil')));
  });

  test('git project with --ignore-git starts an empty repository', () => {
    fs.mkdirSync(path.join(proj, '.git'));
    const r = run({ ignoreGit: true });
    assert.equal(r.value.action, 'created');
    assert.equal(r.value.git_present, true);
  });

  test('existing repository file: refused unless useExisting, which opens it', () => {
    fs.writeFileSync(path.join(proj, 'x.txt'), 'x\n');
    run();
    fossil(['close', '--force']);
    assert.equal(findCheckoutRoot(proj), null);
    const refused = run();
    assert.equal(refused.value.action, 'repository_exists');
    assert.equal(refused.value.created, false);
    const opened = run({ useExisting: true });
    assert.equal(opened.value.action, 'opened');
    assert.equal(findCheckoutRoot(proj), proj);
  });

  test('--repo-dir places the repository file elsewhere', () => {
    const r = run({ repoDir: path.join(tmp, 'repos'), name: 'Cool App' });
    assert.equal(r.value.repository, path.join(tmp, 'repos', 'Cool-App.fossil'));
    assert.ok(fs.existsSync(r.value.repository));
  });

  test('through the gsd-tools CLI', () => {
    const r = withFossilEnv(fx, () => runGsdTools(['vcs', 'init-project', '--name', 'app'], proj));
    assert.equal(r.success, true, r.error);
    const json = JSON.parse(r.output);
    assert.equal(json.ok, true);
    assert.equal(json.action, 'created');
    const raw = withFossilEnv(fx, () => runGsdTools(['vcs', 'init-project', '--raw'], proj));
    assert.equal(raw.output.trim(), 'existing');
  });
});
