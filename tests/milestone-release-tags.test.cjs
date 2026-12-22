/**
 * Repository-scoped release tags (#5705, epic #3628 Phase 1).
 *
 * Behavioral tests over real temporary Fossil checkouts: each sub-repo is its
 * own repository file, opened in `<project>/<name>`, with FOSSIL_HOME isolated
 * per project. The single injected seam is `{ execFossil }` (timeouts, a failing
 * tag write and the zero-fossil-call assertions); every other row drives the
 * real fossil binary.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fc = require('fast-check');
const { cleanup } = require('./helpers.cjs');
const { GSD_TOOLS_CLI_MODERATE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { fossilOrThrow, withFossilEnv, FIXTURE_USER } = require('./helpers/fossil-repo.cjs');

const TOOLS_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const CONTEXT_PATH = path.join(__dirname, '..', 'CONTEXT.md');

const mod = require('../gsd-core/bin/lib/milestone-release-tags.cjs');
const { execFossil: realExecFossil } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const {
  preflightReleaseTags,
  createReleaseTags,
  RELEASE_TAG_REASONS,
  MAX_RELEASE_TAG_ENTRIES,
} = mod;

const skip = skipUnless('fossil');

// ─── helpers ────────────────────────────────────────────────────────────────

/** Per-project store outside the project root: FOSSIL_HOME and the repository files. */
function makeStore(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-reltags-store-')));
  t.after(() => cleanup(root));
  const store = { root, home: path.join(root, 'home'), seq: 0 };
  fs.mkdirSync(store.home);
  return store;
}

function fossil(store, dir, ...args) {
  return fossilOrThrow(store, args, dir);
}

/** A fresh repository opened in `dir`, with one check-in holding a.txt. Returns that check-in's hash. */
function initRepo(store, dir) {
  fs.mkdirSync(dir, { recursive: true });
  store.seq += 1;
  const repo = path.join(store.root, `r${store.seq}.fossil`);
  fossil(store, store.root, 'init', '--admin-user', FIXTURE_USER, repo);
  fossil(store, dir, 'open', repo, '--nosync');
  return addCommit(store, dir, 'a.txt');
}

function addCommit(store, dir, name) {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  fossil(store, dir, 'add', name);
  const out = fossil(store, dir, 'commit', '-m', name, '--no-warnings', '--nosync', '--hash', '--', name);
  return /New_Version:\s*([0-9a-f]+)/i.exec(out)[1];
}

function sql(store, dir, query) {
  return fossil(store, dir, 'sql', query).replace(/\r\n/g, '\n');
}

/** Check-ins carrying the symbolic tag, newest first. */
function taggedCheckins(store, dir, tag) {
  return sql(store, dir,
    'SELECT blob.uuid FROM tagxref JOIN tag ON tag.tagid=tagxref.tagid JOIN blob ON blob.rid=tagxref.rid ' +
    `WHERE tag.tagname='sym-${tag}' AND tagxref.tagtype>0`).split('\n').filter(Boolean);
}

function tagExists(store, dir, tag) {
  return taggedCheckins(store, dir, tag).length > 0;
}

function tagValue(store, dir, tag) {
  return sql(store, dir,
    'SELECT tagxref.value FROM tagxref JOIN tag ON tag.tagid=tagxref.tagid ' +
    `WHERE tag.tagname='sym-${tag}' AND tagxref.tagtype>0`);
}

/** Every user-added symbolic tag in the repository (branch tags excluded). */
function userTags(store, dir) {
  return sql(store, dir,
    "SELECT tagname FROM tag JOIN tagxref ON tag.tagid=tagxref.tagid WHERE tagname GLOB 'sym-*' " +
    "AND tagname<>'sym-trunk' AND tagxref.tagtype>0").split('\n').filter(Boolean);
}

function writeConfig(root, subRepos) {
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.planning', 'config.json'),
    JSON.stringify({ sub_repos: subRepos }),
  );
  fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), '# State\n');
}

/** A project root with the named sub-repos opened as Fossil checkouts. */
function makeProject(t, repoNames, { init = true } = {}) {
  const store = makeStore(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-reltags-')));
  t.after(() => cleanup(root));
  const shas = {};
  for (const name of repoNames) {
    if (init) shas[name] = initRepo(store, path.join(root, name));
  }
  writeConfig(root, repoNames);
  return { root, shas, store };
}

/** Run module code with the project's FOSSIL_HOME. */
function inEnv(p, fn) {
  return withFossilEnv(p.store, fn);
}

function counting(real) {
  const calls = [];
  const fn = (args, opts) => {
    calls.push({ args, opts });
    return real ? real(args, opts) : { exitCode: 0, stdout: '', stderr: '', signal: null, error: null, timedOut: false };
  };
  fn.calls = calls;
  return fn;
}

function timeoutResult() {
  const error = Object.assign(new Error('spawnSync fossil ETIMEDOUT'), { code: 'ETIMEDOUT' });
  return { exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error, timedOut: true };
}

function runCli(p, cwd, args) {
  const r = spawnSync(process.execPath, [TOOLS_PATH, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: GSD_TOOLS_CLI_MODERATE_TIMEOUT_MS,
    env: { ...process.env, FOSSIL_HOME: p.store.home, FOSSIL_USER: FIXTURE_USER },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function writeMap(root, entries, name = 'map.json') {
  const file = path.join(root, name);
  fs.writeFileSync(file, JSON.stringify(entries));
  return file;
}

const create = (p, entries, options) => inEnv(p, () => createReleaseTags(resolveProjectContext(p.root), entries, options));
const preflight = (p, entries, options) => inEnv(p, () => preflightReleaseTags(resolveProjectContext(p.root), entries, options));

// ─── tests ──────────────────────────────────────────────────────────────────

describe('release tags: creation (rows 1, 2, 7, 9, 16)', { skip }, () => {
  test('creates tags in each repo, the message as the tag value (row 1)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const res = create(p, [
      { repo: 'api', tag: 'v1.2.0' },
      { repo: 'web', tag: 'v3.4.0', message: 'web release' },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.phase, 'apply');
    assert.equal(res.repos.api.status, 'created');
    assert.equal(res.repos.api.tag, 'v1.2.0');
    assert.equal(res.repos.api.commit, p.shas.api);
    assert.equal(res.repos.web.status, 'created');
    assert.deepEqual([...res.created].sort(), ['api:v1.2.0', 'web:v3.4.0']);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(taggedCheckins(p.store, path.join(p.root, 'api'), 'v1.2.0'), [p.shas.api]);
    assert.equal(tagValue(p.store, path.join(p.root, 'web'), 'v3.4.0'), 'web release');
    assert.equal(tagValue(p.store, path.join(p.root, 'api'), 'v1.2.0'), 'v1.2.0');
  });

  test('skip entry writes nothing (row 2)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const res = create(p, [
      { repo: 'api', tag: 'v1.0.0' },
      { repo: 'web', skip: true },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.repos.web.status, 'skipped');
    assert.deepEqual(userTags(p.store, path.join(p.root, 'web')), []);
    assert.deepEqual(res.created, ['api:v1.0.0']);
    // A skip entry with no tag fields at all is not preflighted.
    const exec = counting();
    const only = create(p, [{ repo: 'web', skip: true }], { execFossil: exec });
    assert.equal(only.ok, true);
    assert.equal(only.repos.web.status, 'skipped');
    assert.equal(exec.calls.length, 0);
  });

  test('resolves ref, default the current check-in (row 7)', (t) => {
    const p = makeProject(t, ['api']);
    const repo = path.join(p.root, 'api');
    const second = addCommit(p.store, repo, 'b.txt');

    const def = create(p, [{ repo: 'api', tag: 'tdefault' }]);
    assert.equal(def.repos.api.commit, second);

    const prev = create(p, [{ repo: 'api', tag: 'tprev', ref: 'prev' }]);
    assert.equal(prev.ok, true);
    assert.equal(prev.repos.api.commit, p.shas.api);
    assert.deepEqual(taggedCheckins(p.store, repo, 'tprev'), [p.shas.api]);

    const byBranch = create(p, [{ repo: 'api', tag: 'tbranch', ref: 'trunk' }]);
    assert.equal(byBranch.repos.api.commit, second);
  });

  test('idempotent when the tag is already on the check-in (row 9)', (t) => {
    const p = makeProject(t, ['api']);
    const repo = path.join(p.root, 'api');
    fossil(p.store, repo, 'tag', 'add', 'v1.0.0', 'current', 'pre');

    const pre = preflight(p, [{ repo: 'api', tag: 'v1.0.0' }]);
    assert.equal(pre.ok, true);
    assert.equal(pre.repos.api.status, 'already_tagged');

    const res = create(p, [{ repo: 'api', tag: 'v1.0.0' }]);
    assert.equal(res.ok, true);
    assert.equal(res.repos.api.status, 'already_tagged');
    assert.equal(res.repos.api.commit, p.shas.api);
    assert.deepEqual(res.created, []);
    assert.equal(tagValue(p.store, repo, 'v1.0.0'), 'pre');
  });

  test('dry run writes nothing (row 16)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const res = create(p, [{ repo: 'api', tag: 'v1.0.0' }, { repo: 'web', tag: 'v2.0.0' }], { dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.phase, 'dry_run');
    assert.equal(res.repos.api.status, 'would_create');
    assert.equal(res.repos.api.commit, p.shas.api);
    assert.equal(res.repos.web.status, 'would_create');
    assert.deepEqual(res.created, []);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1.0.0'), false);
    assert.equal(tagExists(p.store, path.join(p.root, 'web'), 'v2.0.0'), false);
  });

  test('uncommitted changes are not an error', (t) => {
    const p = makeProject(t, ['api']);
    fs.writeFileSync(path.join(p.root, 'api', 'a.txt'), 'dirty\n');
    const res = create(p, [{ repo: 'api', tag: 'vdirty' }]);
    assert.equal(res.ok, true);
    assert.equal(res.repos.api.status, 'created');
  });
});

describe('release tags: preflight rejections (rows 3-6, 8, 10, 11, 17)', { skip }, () => {
  test('rejects unconfigured repo, writes nothing (row 3)', (t) => {
    const p = makeProject(t, ['api']);
    initRepo(p.store, path.join(p.root, 'nested', 'stray'));
    const res = create(p, [
      { repo: 'api', tag: 'v1.0.0' },
      { repo: 'nested/stray', tag: 'v1.0.0' },
    ]);
    assert.equal(res.ok, false);
    assert.equal(res.phase, 'preflight');
    assert.ok(res.errors.some((e) => e.repo === 'nested/stray' && e.reason === 'repo_not_configured'));
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1.0.0'), false);
    assert.equal(tagExists(p.store, path.join(p.root, 'nested', 'stray'), 'v1.0.0'), false);
    assert.deepEqual(res.created, []);
  });

  test('normalizes ./ prefix and trailing slash for configuration match (row 3)', (t) => {
    const p = makeProject(t, ['api']);
    const res = preflight(p, [{ repo: './api/', tag: 'v1.0.0' }]);
    assert.equal(res.ok, true);
    assert.equal(res.repos.api.status, 'would_create');
  });

  test('rejects escaping paths (row 4)', (t) => {
    const p = makeProject(t, ['a']);
    for (const bad of ['../x', '/abs', 'a\\..\\b', './a/..', 'a/../..', '..\\x', 'C:\\x']) {
      const exec = counting();
      const res = create(p, [{ repo: bad, tag: 'v1' }], { execFossil: exec });
      assert.equal(res.ok, false, bad);
      assert.equal(res.errors.length, 1, bad);
      assert.equal(res.errors[0].reason, 'repo_path_invalid', bad);
      assert.equal(exec.calls.length, 0, `no fossil call for ${bad}`);
    }
  });

  test('a deleted repo and one that lost its checkout write nothing (row 5)', (t) => {
    const p = makeProject(t, ['gone', 'plain', 'okrepo']);
    cleanup(path.join(p.root, 'gone'));
    for (const db of ['.fslckout', '_FOSSIL_']) {
      const f = path.join(p.root, 'plain', db);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    const res = create(p, [
      { repo: 'gone', tag: 'v1' },
      { repo: 'plain', tag: 'v1' },
      { repo: 'okrepo', tag: 'v1' },
    ]);
    assert.equal(res.ok, false);
    // The config sync may drop either from sub_repos (unconfigured); kept, they fail their own checks.
    assert.ok(['repo_not_configured', 'repo_missing'].includes(res.repos.gone.reason), res.repos.gone.reason);
    assert.ok(['repo_not_configured', 'not_a_checkout'].includes(res.repos.plain.reason), res.repos.plain.reason);
    assert.equal(tagExists(p.store, path.join(p.root, 'okrepo'), 'v1'), false);
  });

  test('a configured repo whose directory vanishes after config load is repo_missing (row 5)', (t) => {
    const p = makeProject(t, ['ghost', 'okrepo']);
    const original = fs.statSync;
    t.after(() => { fs.statSync = original; });
    fs.statSync = function patched(file, ...rest) {
      if (String(file).endsWith(`${path.sep}ghost`)) {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      }
      return original.call(this, file, ...rest);
    };
    let res;
    try {
      res = create(p, [{ repo: 'ghost', tag: 'v1' }, { repo: 'okrepo', tag: 'v1' }]);
    } finally {
      fs.statSync = original;
    }
    assert.equal(res.ok, false);
    assert.equal(res.repos.ghost.reason, 'repo_missing');
    assert.equal(tagExists(p.store, path.join(p.root, 'okrepo'), 'v1'), false);
  });

  test('a plain directory inside a checkout project is not a checkout root (row 5)', (t) => {
    const p = makeProject(t, ['plain'], { init: false });
    initRepo(p.store, p.root);
    fs.mkdirSync(path.join(p.root, 'plain'), { recursive: true });
    const res = preflight(p, [{ repo: 'plain', tag: 'v1' }]);
    assert.equal(res.ok, false);
    assert.equal(res.repos.plain.reason, 'not_a_checkout');
  });

  test('validates tag names (row 6)', (t) => {
    const p = makeProject(t, ['api']);
    for (const bad of ['', '-x', 'a b', '--force', 'sym-x', 'a"b', "a'b"]) {
      const res = preflight(p, [{ repo: 'api', tag: bad }]);
      assert.equal(res.ok, false, JSON.stringify(bad));
      assert.equal(res.repos.api.reason, 'tag_invalid', JSON.stringify(bad));
    }
    for (const good of ['v1.0', 'release/1.2']) {
      const res = preflight(p, [{ repo: 'api', tag: good }]);
      assert.equal(res.ok, true, good);
      assert.equal(res.repos.api.status, 'would_create', good);
    }
    const slashed = create(p, [{ repo: 'api', tag: 'release/1.2' }]);
    assert.equal(slashed.ok, true);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'release/1.2'), true);
  });

  test('a message starting with "-" is refused before any write (fossil has no end-of-options marker)', (t) => {
    const p = makeProject(t, ['api']);
    const res = create(p, [{ repo: 'api', tag: 'v1', message: '-rf' }]);
    assert.equal(res.ok, false);
    assert.equal(res.repos.api.reason, 'tag_invalid');
    assert.deepEqual(userTags(p.store, path.join(p.root, 'api')), []);
  });

  test('rejects unresolved ref (row 8)', (t) => {
    const p = makeProject(t, ['api']);
    const repo = path.join(p.root, 'api');
    // A file artifact's hash resolves to an artifact, not a check-in.
    const fileArtifact = sql(p.store, repo,
      "SELECT b.uuid FROM mlink m JOIN filename f ON f.fnid=m.fnid JOIN blob b ON b.rid=m.fid WHERE f.name='a.txt'").trim();
    assert.match(fileArtifact, /^[0-9a-f]{40,64}$/);
    for (const ref of ['no-such-ref', fileArtifact, '-evil']) {
      const res = create(p, [{ repo: 'api', tag: 'v9', ref }]);
      assert.equal(res.ok, false, ref);
      assert.equal(res.repos.api.reason, 'ref_unresolved', ref);
      assert.equal(tagExists(p.store, repo, 'v9'), false, ref);
    }
  });

  test('never moves a tag already on a different check-in (row 10)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const apiRepo = path.join(p.root, 'api');
    const second = addCommit(p.store, apiRepo, 'b.txt');
    fossil(p.store, apiRepo, 'tag', 'add', 'v1.0.0', p.shas.api, 'old');

    const res = create(p, [{ repo: 'api', tag: 'v1.0.0' }, { repo: 'web', tag: 'v1.0.0' }]);
    assert.equal(res.ok, false);
    assert.equal(res.phase, 'preflight');
    assert.equal(res.repos.api.reason, 'tag_conflict');
    assert.equal(res.repos.api.existing_commit, p.shas.api);
    assert.equal(res.repos.api.requested_commit, second);
    assert.deepEqual(taggedCheckins(p.store, apiRepo, 'v1.0.0'), [p.shas.api]);
    assert.equal(tagExists(p.store, path.join(p.root, 'web'), 'v1.0.0'), false);
    assert.deepEqual(res.created, []);
  });

  test('rejects duplicate entries (row 11)', (t) => {
    const p = makeProject(t, ['api']);
    const res = create(p, [{ repo: 'api', tag: 'v1.0.0' }, { repo: 'api', tag: 'v1.0.0' }]);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.reason === 'duplicate_entry'));
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1.0.0'), false);
  });

  test('one repo may receive two different tags, keyed repo:tag (row 11 negative space)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const res = create(p, [
      { repo: 'api', tag: 'v1.0.0' },
      { repo: 'api', tag: 'stable' },
      { repo: 'web', tag: 'v2.0.0' },
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.repos['api:v1.0.0'].status, 'created');
    assert.equal(res.repos['api:stable'].status, 'created');
    assert.equal(res.repos['api:stable'].commit, p.shas.api);
    assert.equal(res.repos.web.status, 'created');
    assert.deepEqual([...res.created].sort(), ['api:stable', 'api:v1.0.0', 'web:v2.0.0']);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1.0.0'), true);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'stable'), true);
  });

  test('errors without sub_repos (row 17)', (t) => {
    const p = makeProject(t, []);
    initRepo(p.store, path.join(p.root, 'api'));
    const exec = counting();
    const res = create(p, [{ repo: 'api', tag: 'v1' }], { execFossil: exec });
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].reason, 'no_sub_repos');
    assert.equal(exec.calls.length, 0);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1'), false);
  });
});

describe('release tags: partial failure and retry (rows 13, 14)', { skip }, () => {
  /** A runner whose `tag add` fails in the `web` checkout while `broken.on` is true. */
  function failingWeb() {
    const broken = { on: true };
    const exec = (args, opts) => {
      if (broken.on && args[0] === 'tag' && opts.cwd.endsWith(`${path.sep}web`)) {
        return { exitCode: 1, stdout: '', stderr: 'simulated tag failure', signal: null, error: null, timedOut: false };
      }
      return realExecFossil(args, opts);
    };
    return { exec, broken };
  }

  test('partial failure reports created tags (row 13)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const { exec } = failingWeb();
    const res = create(p, [{ repo: 'api', tag: 'v2' }, { repo: 'web', tag: 'v2' }], { execFossil: exec });
    assert.equal(res.ok, false);
    assert.equal(res.phase, 'apply');
    assert.equal(res.repos.api.status, 'created');
    assert.equal(res.repos.web.status, 'failed');
    assert.equal(res.repos.web.reason, 'tag_create_failed');
    assert.deepEqual(res.created, ['api:v2']);
    assert.ok(res.errors.some((e) => e.repo === 'web' && e.reason === 'tag_create_failed'));
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v2'), true);
  });

  test('retry after partial failure (row 14)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const { exec, broken } = failingWeb();
    const map = [{ repo: 'api', tag: 'v2' }, { repo: 'web', tag: 'v2' }];
    const first = create(p, map, { execFossil: exec });
    assert.equal(first.ok, false);
    broken.on = false;
    const second = create(p, map, { execFossil: exec });
    assert.equal(second.ok, true);
    assert.equal(second.repos.api.status, 'already_tagged');
    assert.equal(second.repos.web.status, 'created');
    assert.deepEqual(second.created, ['web:v2']);
  });

  test('failure of an earlier repo does not stop later repos (row 13)', (t) => {
    const p = makeProject(t, ['web', 'api']);
    const { exec } = failingWeb();
    const res = create(p, [{ repo: 'web', tag: 'v2' }, { repo: 'api', tag: 'v2' }], { execFossil: exec });
    assert.equal(res.ok, false);
    assert.equal(res.repos.web.status, 'failed');
    assert.equal(res.repos.api.status, 'created');
    assert.deepEqual(res.created, ['api:v2']);
  });
});

describe('release tags: cwd independence, bounds, argv safety (rows 15, 18, 19)', { skip }, () => {
  test('cwd independent (row 15)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    fs.mkdirSync(path.join(p.root, 'nested', 'deeper'), { recursive: true });
    const map = (name) => writeMap(p.root, [{ repo: 'api', tag: name }, { repo: 'web', tag: name }], `map-${name}.json`);
    const cwds = [
      ['from-root', p.root],
      ['from-nested', path.join(p.root, 'nested', 'deeper')],
      ['from-subrepo', path.join(p.root, 'api')],
    ];
    for (const [name, cwd] of cwds) {
      const r = runCli(p, cwd, ['milestone', 'release-tags', '--map', map(name)]);
      assert.equal(r.status, 0, `${name}: ${r.stderr}${r.stdout}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.ok, true, name);
      assert.equal(out.repos.api.commit, p.shas.api, name);
      assert.equal(out.repos.web.commit, p.shas.web, name);
      assert.equal(tagExists(p.store, path.join(p.root, 'api'), name), true, name);
      assert.equal(tagExists(p.store, path.join(p.root, 'web'), name), true, name);
    }
  });

  test('every fossil call runs in the repo directory with a 15s bound (row 15)', (t) => {
    const p = makeProject(t, ['api']);
    const exec = counting(realExecFossil);
    const res = create(p, [{ repo: 'api', tag: 'vc' }], { execFossil: exec });
    assert.equal(res.ok, true);
    assert.ok(exec.calls.length > 0);
    for (const call of exec.calls) {
      assert.equal(call.opts.cwd, path.join(p.root, 'api'), `fossil ${call.args.join(' ')}`);
      assert.equal(call.opts.timeout, 15000);
    }
  });

  test('bounds fossil subprocesses (row 18)', (t) => {
    const p = makeProject(t, ['api', 'web']);
    // Every fossil call times out: preflight reports vcs_timeout per repo, never throws.
    const pre = create(p, [{ repo: 'api', tag: 'v1' }, { repo: 'web', tag: 'v1' }], { execFossil: () => timeoutResult() });
    assert.equal(pre.ok, false);
    assert.equal(pre.repos.api.reason, 'vcs_timeout');
    assert.equal(pre.repos.web.reason, 'vcs_timeout');

    // Only the tag write times out: apply reports failed/vcs_timeout; later repos still attempted.
    const tagTimesOutInApi = (args, opts) => {
      if (args[0] === 'tag' && opts.cwd.endsWith(`${path.sep}api`)) return timeoutResult();
      return realExecFossil(args, opts);
    };
    const res = create(p, [{ repo: 'api', tag: 'v2' }, { repo: 'web', tag: 'v2' }], { execFossil: tagTimesOutInApi });
    assert.equal(res.ok, false);
    assert.equal(res.repos.api.status, 'failed');
    assert.equal(res.repos.api.reason, 'vcs_timeout');
    assert.equal(res.repos.web.status, 'created');
    assert.deepEqual(res.created, ['web:v2']);
  });

  test('message passed as argv (row 19)', (t) => {
    const p = makeProject(t, ['api']);
    const marker = path.join(p.root, 'PWNED');
    const message = `"quoted" $(touch ${marker}) \`touch ${marker}\` 'single'\nsecond line`;
    const res = create(p, [{ repo: 'api', tag: 'vm', message }]);
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(tagValue(p.store, path.join(p.root, 'api'), 'vm'), message);
  });
});

describe('release tags: request size and shape (row 20)', { skip }, () => {
  function bigProject(t) {
    const names = Array.from({ length: MAX_RELEASE_TAG_ENTRIES + 1 }, (_, i) => `r${i}`);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-reltags-')));
    t.after(() => cleanup(root));
    writeConfig(root, names);
    return { root, names, store: makeStore(t) };
  }

  test('MAX_RELEASE_TAG_ENTRIES is 256', () => {
    assert.equal(MAX_RELEASE_TAG_ENTRIES, 256);
  });

  test('255 and 256 entries accepted, 257 rejected before any fossil call', (t) => {
    const p = bigProject(t);
    for (const n of [MAX_RELEASE_TAG_ENTRIES - 1, MAX_RELEASE_TAG_ENTRIES]) {
      const exec = counting();
      const res = create(p, p.names.slice(0, n).map((repo) => ({ repo, skip: true })), { execFossil: exec });
      assert.equal(res.ok, true, `n=${n}`);
      assert.equal(Object.keys(res.repos).length, n);
      assert.equal(exec.calls.length, 0, `n=${n}`);
    }
    const exec = counting();
    const over = create(p, p.names.map((repo) => ({ repo, skip: true })), { execFossil: exec });
    assert.equal(over.ok, false);
    assert.equal(over.errors[0].reason, 'too_many_entries');
    assert.equal(exec.calls.length, 0);
  });

  test('malformed requests are invalid_request before any fossil call', (t) => {
    const p = makeProject(t, ['api']);
    const bad = [
      { not: 'an array' },
      'string',
      null,
      [null],
      ['api'],
      [{ tag: 'v1' }],
      [{ repo: 5, tag: 'v1' }],
      [{ repo: 'api', tag: 5 }],
      [{ repo: 'api', tag: 'v1', ref: 5 }],
      [{ repo: 'api', tag: 'v1', message: 5 }],
    ];
    for (const req of bad) {
      const exec = counting();
      const res = create(p, req, { execFossil: exec });
      assert.equal(res.ok, false, JSON.stringify(req));
      assert.equal(res.errors[0].reason, 'invalid_request', JSON.stringify(req));
      assert.equal(exec.calls.length, 0, JSON.stringify(req));
    }
  });
});

describe('release tags: invariant property (row 21)', { skip }, () => {
  test('fc: preflight failure implies zero writes', (t) => {
    const KINDS = ['valid', 'badtag', 'badref', 'skip', 'absent'];
    // The three checkouts are built once; a passing run leaves its tags, so the
    // property only asserts on runs that failed preflight (which must write none).
    const p = makeProject(t, ['p0', 'p1', 'p2']);
    const names = ['p0', 'p1', 'p2'];
    let run = 0;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...KINDS), { minLength: 3, maxLength: 3 }),
        fc.boolean(),
        (kinds, duplicate) => {
          run += 1;
          const tag = `vprop${run}`;
          const entries = [];
          kinds.forEach((kind, i) => {
            const repo = names[i];
            if (kind === 'absent') return;
            if (kind === 'skip') entries.push({ repo, skip: true });
            else if (kind === 'badtag') entries.push({ repo, tag: 'bad tag' });
            else if (kind === 'badref') entries.push({ repo, tag, ref: 'no-such-ref' });
            else entries.push({ repo, tag });
          });
          if (duplicate && entries.length > 0) entries.push({ ...entries[0] });
          const res = create(p, entries);
          if (res.phase === 'preflight' && res.ok === false) {
            for (const n of names) {
              if (tagExists(p.store, path.join(p.root, n), tag)) return false;
            }
          }
          return true;
        },
      ),
      { seed: 5705, numRuns: 25 },
    );
  });
});

describe('release tags: CLI verb (row 22)', { skip }, () => {
  test('cli verb contract: JSON shape and exit codes', (t) => {
    const p = makeProject(t, ['api', 'web']);
    const goodMap = writeMap(p.root, [{ repo: 'api', tag: 'v1.0.0' }, { repo: 'web', skip: true }]);

    const dry = runCli(p, p.root, ['milestone', 'release-tags', '--map', goodMap, '--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.ok, true);
    assert.equal(dryOut.phase, 'dry_run');
    assert.equal(dryOut.repos.api.status, 'would_create');
    assert.equal(dryOut.repos.web.status, 'skipped');
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1.0.0'), false);

    const real = runCli(p, p.root, ['milestone', 'release-tags', '--map', goodMap]);
    assert.equal(real.status, 0, real.stderr);
    const out = JSON.parse(real.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.phase, 'apply');
    assert.equal(out.repos.api.status, 'created');
    assert.equal(out.repos.api.commit, p.shas.api);
    assert.deepEqual(out.created, ['api:v1.0.0']);
    assert.deepEqual(out.errors, []);

    const again = runCli(p, p.root, ['milestone', 'release-tags', '--map', goodMap]);
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).repos.api.status, 'already_tagged');

    addCommit(p.store, path.join(p.root, 'api'), 'c.txt');
    const failed = runCli(p, p.root, ['milestone', 'release-tags', '--map', goodMap]);
    assert.notEqual(failed.status, 0);
    const failedOut = JSON.parse(failed.stdout);
    assert.equal(failedOut.ok, false);
    assert.equal(failedOut.repos.api.reason, 'tag_conflict');
  });

  test('cli verb rejects unknown flag, missing map, unreadable and oversized map', (t) => {
    const p = makeProject(t, ['api']);
    const goodMap = writeMap(p.root, [{ repo: 'api', tag: 'vx' }]);

    const unknown = runCli(p, p.root, ['milestone', 'release-tags', '--map', goodMap, '--bogus']);
    assert.notEqual(unknown.status, 0);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'vx'), false);

    assert.notEqual(runCli(p, p.root, ['milestone', 'release-tags']).status, 0);
    assert.notEqual(runCli(p, p.root, ['milestone', 'release-tags', '--map', path.join(p.root, 'nope.json')]).status, 0);

    const garbage = path.join(p.root, 'garbage.json');
    fs.writeFileSync(garbage, '{not json');
    assert.notEqual(runCli(p, p.root, ['milestone', 'release-tags', '--map', garbage]).status, 0);

    const huge = path.join(p.root, 'huge.json');
    fs.writeFileSync(huge, `[${'1,'.repeat(700000)}1]`);
    assert.notEqual(runCli(p, p.root, ['milestone', 'release-tags', '--map', huge]).status, 0);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'vx'), false);

    assert.notEqual(runCli(p, p.root, ['milestone', 'nonsense']).status, 0);
  });
});

describe('release tags: review-found edge cases', { skip }, () => {
  test('a skip entry and a tag entry for the same repo conflict in either order, writing nothing', (t) => {
    const p = makeProject(t, ['api']);
    const orders = [
      [{ repo: 'api', tag: 'v1' }, { repo: 'api', skip: true }],
      [{ repo: 'api', skip: true }, { repo: 'api', tag: 'v1' }],
    ];
    for (const entries of orders) {
      const res = create(p, entries);
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.reason === 'duplicate_entry'));
      // The repo result must show the error in either order, never `skipped`.
      assert.equal(res.repos.api.status, 'error');
      assert.equal(res.repos.api.reason, 'duplicate_entry');
      assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'v1'), false);
    }
  });

  test('a sub-repo that is a symlink to a checkout outside the project root is rejected', (t) => {
    const p = makeProject(t, []);
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-reltags-out-')));
    t.after(() => cleanup(outside));
    initRepo(p.store, outside);
    try {
      fs.symlinkSync(outside, path.join(p.root, 'ext'), 'dir');
    } catch (e) {
      t.skip(`symlinks unavailable on this platform: ${e.code}`);
      return;
    }
    writeConfig(p.root, ['ext']);
    const res = create(p, [{ repo: 'ext', tag: 'v1' }]);
    assert.equal(res.ok, false);
    assert.equal(res.errors[0].reason, 'repo_path_invalid');
    assert.deepEqual(userTags(p.store, outside), []);
  });

  test('a relative --map resolves against the shell working directory', (t) => {
    const p = makeProject(t, ['api']);
    const deep = path.join(p.root, 'deep');
    fs.mkdirSync(deep);
    writeMap(p.root, [{ repo: 'api', tag: 'vrel' }]);
    const res = runCli(p, deep, ['milestone', 'release-tags', '--map', '../map.json']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).ok, true);
    assert.equal(tagExists(p.store, path.join(p.root, 'api'), 'vrel'), true);
  });

  test('a --map that is a directory is refused', (t) => {
    const p = makeProject(t, ['api']);
    const res = runCli(p, p.root, ['milestone', 'release-tags', '--map', p.root]);
    assert.notEqual(res.status, 0);
    assert.deepEqual(userTags(p.store, path.join(p.root, 'api')), []);
  });
});

describe('release tags: reason-code parity (row 24)', () => {
  test('exported reason codes equal the codes CONTEXT.md lists', () => {
    assert.ok(Object.isFrozen(RELEASE_TAG_REASONS));
    const context = fs.readFileSync(CONTEXT_PATH, 'utf-8');
    const section = context.split(/^### /m).find((s) => s.startsWith('Release Tags Module'));
    assert.ok(section, 'CONTEXT.md must carry a "Release Tags Module" glossary entry');
    const m = /Reason codes \(closed set\): ([^;]{1,500});/.exec(section);
    assert.ok(m, 'glossary entry must list "Reason codes (closed set): ...;"');
    const documented = m[1].split(',').map((s) => s.trim().replace(/`/g, '')).filter(Boolean);
    assert.deepEqual([...documented].sort(), [...RELEASE_TAG_REASONS].sort());
  });
});
