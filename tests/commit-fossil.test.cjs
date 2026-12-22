'use strict';

// ADR-XXXX: the commit verbs of src/commands.cts (commit, commit-to-subrepo,
// pr-subrepo, check-commit, commit-docs-guard, stats) run against real Fossil
// repositories (tests/helpers/fossil-repo.cjs). Replaces the git-index suites
// (commit-files-pathspec, commit-files-deletion, git-location-env-scrub) and the
// git-bound blocks of commands.test.cjs: Fossil has no index, so what remains is
// scope (only named paths land), skip-missing (#2014), declared removals (#4208),
// nothing_to_commit without running hooks (#3776), timeouts (#3886) and branching.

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
  FOSSIL_FIXTURE_TIMEOUT_MS,
} = require('./helpers/fossil-repo.cjs');
const { runGsdTools, TEST_ENV_BASE, delay } = require('./helpers.cjs');
const { runFossil } = require('./helpers/process-seam.cjs');

const vcs = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));
const REPO_ROOT = path.join(__dirname, '..');

const skip = skipUnless('fossil');
const skipHooks = skipUnless('fossil', 'bash');

/** A checkout with `.planning/PROJECT.md` committed, plus an optional config. */
function makeProject(config) {
  const repo = createFossilRepo({ prefix: 'gsd-commit-fossil-' });
  fs.mkdirSync(path.join(repo.main, '.planning', 'phases'), { recursive: true });
  writeFile(repo, '.planning/PROJECT.md', '# Project\n');
  if (config) writeFile(repo, '.planning/config.json', JSON.stringify(config));
  commitAll(repo, 'planning', config ? ['.planning/PROJECT.md', '.planning/config.json'] : ['.planning/PROJECT.md']);
  return repo;
}

function gsd(repo, args, cwd = repo.main) {
  return withFossilEnv(repo, () => runGsdTools(args, cwd, { FOSSIL_HOME: repo.home, FOSSIL_USER: repo.user }));
}

function json(result) {
  assert.ok(result.success, `command failed: ${result.error}`);
  return JSON.parse(result.output);
}

function head(repo, cwd = repo.main) {
  return withFossilEnv(repo, () => vcs.headId(cwd)).value;
}

function catAtHead(repo, rel, cwd = repo.main) {
  return fossilOrThrow(repo, ['cat', rel, '-r', 'current'], cwd);
}

function pending(repo, cwd = repo.main) {
  const s = withFossilEnv(repo, () => vcs.status(cwd));
  assert.equal(s.ok, true, s.reason);
  return s.value;
}

describe('commit: scope and outcomes', { skip }, () => {
  let repo;
  beforeEach(() => { repo = makeProject(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('skips when commit_docs is false', () => {
    writeFile(repo, '.planning/config.json', JSON.stringify({ commit_docs: false }));
    const out = json(gsd(repo, ['commit', 'test message']));
    assert.equal(out.committed, false);
    assert.equal(out.skipped, true);
    assert.equal(out.reason, 'skipped_commit_docs_false');
  });

  test('skips when .planning is matched by the repository ignore-glob', () => {
    // A bare directory glob: fossil.exe on Windows expands a `*` in its own argv.
    fossilOrThrow(repo, ['settings', 'ignore-glob', '.planning']);
    const out = json(gsd(repo, ['commit', 'test message']));
    assert.equal(out.committed, false);
    assert.equal(out.reason, 'skipped_gitignored');
  });

  test('an unchanged named file is nothing_to_commit and records no check-in', () => {
    const before = head(repo);
    const out = json(gsd(repo, ['commit', 'nothing', '--files', '.planning/PROJECT.md']));
    assert.equal(out.committed, false);
    assert.equal(out.reason, 'nothing_to_commit');
    assert.equal(head(repo), before);
  });

  test('commits a new file and reports the full check-in hash', () => {
    writeFile(repo, '.planning/STATE.md', '# State\n');
    const out = json(gsd(repo, ['commit', 'docs: add state', '--files', '.planning/STATE.md']));
    assert.equal(out.committed, true);
    assert.equal(out.reason, 'committed');
    assert.equal(out.hash, head(repo));
    assert.equal(catAtHead(repo, '.planning/STATE.md'), '# State');
  });

  test('#2112: only the named paths land; other edits stay pending', () => {
    writeFile(repo, '.planning/STATE.md', '# State\n');
    writeFile(repo, 'README.md', '# edited elsewhere\n');
    json(gsd(repo, ['commit', 'docs: state only', '--files', '.planning/STATE.md']));
    assert.equal(catAtHead(repo, 'README.md'), '# fixture');
    assert.deepEqual(pending(repo).map(f => `${f.status} ${f.path}`), ['EDITED README.md']);
  });

  test('#2014/#4454: a missing --files path is skipped and reported', () => {
    writeFile(repo, '.planning/STATE.md', '# State\n');
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/STATE.md', '.planning/GONE.md']));
    assert.equal(out.committed, true);
    assert.deepEqual(out.skipped_files, ['.planning/GONE.md']);
  });

  test('#4454: every named path missing is nothing_to_commit with skipped_files', () => {
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/GONE.md']));
    assert.equal(out.reason, 'nothing_to_commit');
    assert.deepEqual(out.skipped_files, ['.planning/GONE.md']);
  });

  test('the default sweep commits new and deleted .planning files, nothing outside', () => {
    writeFile(repo, '.planning/STATE.md', '# State\n');
    writeFile(repo, 'outside.txt', 'x');
    fs.unlinkSync(path.join(repo.main, '.planning', 'PROJECT.md'));
    const out = json(gsd(repo, ['commit', 'docs: sweep']));
    assert.equal(out.committed, true);
    const managed = withFossilEnv(repo, () => vcs.trackedFiles(repo.main)).value;
    assert.ok(managed.includes('.planning/STATE.md'));
    assert.ok(!managed.includes('.planning/PROJECT.md'), 'the deletion is committed');
    assert.ok(!managed.includes('outside.txt'));
  });

  test('--amend records a new check-in that reuses the previous comment', () => {
    writeFile(repo, '.planning/STATE.md', '# State\n');
    json(gsd(repo, ['commit', 'docs: first', '--files', '.planning/STATE.md']));
    writeFile(repo, '.planning/STATE.md', '# State v2\n');
    const out = json(gsd(repo, ['commit', '', '--files', '.planning/STATE.md', '--amend']));
    assert.equal(out.committed, true);
    assert.equal(out.amend, 'new_checkin');
    assert.equal(withFossilEnv(repo, () => vcs.checkinComment(repo.main)).value, 'docs: first');
  });

  test('a pending merge refuses a partial commit and reports it, never widening the scope', () => {
    fossilOrThrow(repo, ['branch', 'new', 'feat', 'current', '--nosync']);
    fossilOrThrow(repo, ['update', 'feat', '--nosync']);
    writeFile(repo, 'feat.txt', 'f');
    commitAll(repo, 'feat', ['feat.txt']);
    fossilOrThrow(repo, ['update', 'trunk', '--nosync']);
    fossilOrThrow(repo, ['merge', 'feat', '--nosync']);
    writeFile(repo, '.planning/STATE.md', '# State\n');
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/STATE.md']));
    assert.equal(out.committed, false);
    assert.equal(out.reason, 'commit_failed');
    assert.match(out.error, /partial commit/i);
  });

  test('#6043: outside any checkout the commit is refused', () => {
    const outside = path.join(repo.root, 'plain');
    fs.mkdirSync(path.join(outside, '.planning'), { recursive: true });
    writeFile(repo, 'x.md', 'x', path.join(outside, '.planning'));
    const res = gsd(repo, ['commit', 'docs', '--files', '.planning/x.md'], outside);
    assert.equal(res.success, false);
    assert.match(res.error, /not inside a Fossil checkout/);
  });
});

describe('commit --files-removed (#4208)', { skip }, () => {
  let repo;
  beforeEach(() => {
    repo = makeProject();
    writeFile(repo, '.planning/todos/a.md', 'a');
    writeFile(repo, '.planning/todos/b.md', 'b');
    commitAll(repo, 'todos', ['.planning/todos/a.md', '.planning/todos/b.md']);
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('a removed file is committed as a deletion; the disk is not touched', () => {
    fs.unlinkSync(path.join(repo.main, '.planning', 'todos', 'a.md'));
    const out = json(gsd(repo, ['commit', 'chore: drop a', '--files-removed', '.planning/todos/a.md']));
    assert.equal(out.committed, true);
    const managed = withFossilEnv(repo, () => vcs.trackedFiles(repo.main)).value;
    assert.ok(!managed.includes('.planning/todos/a.md'));
    assert.ok(managed.includes('.planning/todos/b.md'));
  });

  test('a directory entry removes only the absent managed files under it', () => {
    fs.unlinkSync(path.join(repo.main, '.planning', 'todos', 'a.md'));
    writeFile(repo, '.planning/todos/b.md', 'b edited');
    const out = json(gsd(repo, ['commit', 'chore: move', '--files-removed', '.planning/todos/']));
    assert.equal(out.committed, true);
    assert.equal(catAtHead(repo, '.planning/todos/b.md'), 'b', 'the present file is not swept in');
    assert.deepEqual(pending(repo).map(f => f.path), ['.planning/todos/b.md']);
  });

  test('a FILE entry still on disk fails closed as staging_failed', () => {
    const before = head(repo);
    const out = json(gsd(repo, ['commit', 'chore', '--files-removed', '.planning/todos/a.md']));
    assert.equal(out.committed, false);
    assert.equal(out.reason, 'staging_failed');
    assert.match(out.error, /still present on disk/);
    assert.equal(head(repo), before);
  });

  test('a never-managed path is a no-op', () => {
    const out = json(gsd(repo, ['commit', 'chore', '--files-removed', '.planning/todos/never.md']));
    assert.equal(out.reason, 'nothing_to_commit');
  });

  test('a staging failure rolls back the adds this call made', () => {
    writeFile(repo, '.planning/new.md', 'n');
    const out = json(gsd(repo, ['commit', 'chore', '--files', '.planning/new.md', '--files-removed', '.planning/todos/a.md']));
    assert.equal(out.reason, 'staging_failed');
    assert.deepEqual(pending(repo).map(f => `${f.status} ${f.path}`), ['EXTRA .planning/new.md']);
  });
});

describe('commit: before-commit hooks, --no-verify and timeouts (#3776, #3886)', { skip: skipHooks }, () => {
  let repo;
  beforeEach(() => { repo = makeProject(); });
  afterEach(() => cleanupFossilRepo(repo));

  function addHook(body) {
    const script = path.join(repo.root, 'hook.sh');
    fs.writeFileSync(script, `#!/usr/bin/env bash\n${body}\n`);
    fossilOrThrow(repo, ['hook', 'add', '--type', 'before-commit', '--command', `bash "${script.replace(/\\/g, '/')}" %A`]);
  }

  test('a rejecting hook is commit_failed; --no-verify skips it', () => {
    addHook('echo "rejected by hook" >&2; exit 1');
    writeFile(repo, '.planning/STATE.md', '# State\n');
    const refused = json(gsd(repo, ['commit', 'docs', '--files', '.planning/STATE.md']));
    assert.equal(refused.reason, 'commit_failed');
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/STATE.md', '--no-verify']));
    assert.equal(out.committed, true);
  });

  test('#3776: nothing to commit is decided before the hook runs', () => {
    addHook('echo ran > "$(dirname "$0")/hook-ran"; exit 1');
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/PROJECT.md']));
    assert.equal(out.reason, 'nothing_to_commit');
    assert.equal(fs.existsSync(path.join(repo.root, 'hook-ran')), false);
  });

  test('#3886: a commit killed by vcs.commit_timeout_ms reports commit_timeout', async () => {
    writeFile(repo, '.planning/config.json', JSON.stringify({ commit_docs: true, vcs: { commit_timeout_ms: 1500 } }));
    commitAll(repo, 'config', ['.planning/config.json']);
    addHook('sleep 4');
    writeFile(repo, '.planning/STATE.md', '# State\n');
    const out = json(gsd(repo, ['commit', 'docs', '--files', '.planning/STATE.md']));
    // Killing fossil leaves the hook's `sleep` running (Windows does not kill grandchildren);
    // let it finish so the fixture directory is not still in use at cleanup.
    await delay(4000);
    assert.equal(out.reason, 'commit_timeout');
    assert.equal(out.timed_out, true);
    assert.match(out.error, /fossil commit timed out after 1\.5s/);
  });
});

describe('commit: branching_strategy (#1278, #3207, #4055, #3734)', { skip }, () => {
  let repo;
  const config = {
    commit_docs: true,
    vcs: { branching_strategy: 'phase', phase_branch_template: 'gsd/phase-{phase}-{slug}' },
  };
  beforeEach(() => {
    repo = makeProject(config);
    writeFile(repo, '.planning/ROADMAP.md', '# Roadmap\n\n## Milestone v1.0: Test\n\n### Phase 1: Setup\n**Goal:** g\n');
    commitAll(repo, 'roadmap', ['.planning/ROADMAP.md']);
    fs.mkdirSync(path.join(repo.main, '.planning', 'phases', '01-setup'), { recursive: true });
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('the first phase commit creates the phase branch and moves onto it', () => {
    writeFile(repo, '.planning/phases/01-setup/01-PLAN.md', '# Plan\n');
    const res = gsd(repo, ['commit', 'docs(01): plan', '--files', '.planning/phases/01-setup/01-PLAN.md']);
    const out = json(res);
    assert.equal(out.committed, true);
    const branch = withFossilEnv(repo, () => vcs.currentBranch(repo.main)).value;
    assert.equal(branch, 'gsd/phase-01-setup');
  });

  test('an existing phase branch is never switched to', () => {
    fossilOrThrow(repo, ['branch', 'new', 'gsd/phase-01-setup', 'current', '--nosync']);
    writeFile(repo, '.planning/phases/01-setup/01-PLAN.md', '# Plan\n');
    json(gsd(repo, ['commit', 'docs(01): plan', '--files', '.planning/phases/01-setup/01-PLAN.md']));
    assert.equal(withFossilEnv(repo, () => vcs.currentBranch(repo.main)).value, 'trunk');
  });

  test('#4055: a phase directory with committed history does not get a branch', () => {
    writeFile(repo, '.planning/phases/01-setup/01-PLAN.md', '# Plan\n');
    commitAll(repo, 'earlier', ['.planning/phases/01-setup/01-PLAN.md']);
    writeFile(repo, '.planning/phases/01-setup/01-SUMMARY.md', '# Summary\n');
    json(gsd(repo, ['commit', 'docs(01): summary', '--files', '.planning/phases/01-setup/01-SUMMARY.md']));
    assert.equal(withFossilEnv(repo, () => vcs.currentBranch(repo.main)).value, 'trunk');
    assert.equal(withFossilEnv(repo, () => vcs.branchExists(repo.main, 'gsd/phase-01-setup')).value, false);
  });

  test('#3734: a 999.x backlog sentinel never creates a branch', () => {
    fs.mkdirSync(path.join(repo.main, '.planning', 'phases', '999.1-later'), { recursive: true });
    writeFile(repo, '.planning/phases/999.1-later/NOTE.md', 'n');
    json(gsd(repo, ['commit', 'docs: backlog', '--files', '.planning/phases/999.1-later/NOTE.md']));
    assert.equal(withFossilEnv(repo, () => vcs.currentBranch(repo.main)).value, 'trunk');
  });
});

describe('check-commit (#3588)', { skip }, () => {
  let repo;
  afterEach(() => cleanupFossilRepo(repo));

  function manifest(lines) {
    const file = path.join(repo.root, 'commit-description.txt');
    fs.writeFileSync(file, ['checkout ' + repo.main.replace(/\\/g, '/') + '/', 'user gsd-test', 'branch trunk', ...lines, 'checkin-comment', 'EDITED fake-in-comment'].join('\n') + '\n');
    return file;
  }

  function check(manifestFile) {
    const prev = process.env.GSD_COMMIT_MANIFEST;
    if (manifestFile) process.env.GSD_COMMIT_MANIFEST = manifestFile;
    else delete process.env.GSD_COMMIT_MANIFEST;
    try {
      return gsd(repo, ['check-commit']);
    } finally {
      if (prev === undefined) delete process.env.GSD_COMMIT_MANIFEST;
      else process.env.GSD_COMMIT_MANIFEST = prev;
    }
  }

  test('refuses a check-in carrying .planning files when commit_docs is false', () => {
    repo = makeProject({ commit_docs: false });
    const res = check(manifest(['EDITED     .planning/STATE.md', 'EDITED     src/a.js']));
    assert.equal(res.success, false);
    assert.match(res.error, /commit_docs is false but 1 \.planning\/ file/);
  });

  test('allows when commit_docs is true, and when no .planning file is included', () => {
    repo = makeProject({ commit_docs: true });
    assert.equal(json(check(manifest(['EDITED     .planning/STATE.md']))).reason, 'commit_docs_enabled');
    assert.equal(json(check(manifest(['EDITED     src/a.js']))).reason, 'no_planning_files_staged');
  });

  test('C4/C5: a per-phase phase_commit_docs override wins over the project setting', () => {
    repo = makeProject({ commit_docs: true, phase_commit_docs: { '03': false } });
    const blocked = check(manifest(['ADDED      .planning/phases/03-widgets/SUMMARY.md']));
    assert.equal(blocked.success, false);
    assert.match(blocked.error, /03-widgets\/SUMMARY\.md/);
    fs.writeFileSync(path.join(repo.main, '.planning', 'config.json'), JSON.stringify({ commit_docs: false, phase_commit_docs: { '01': true } }));
    assert.equal(json(check(manifest(['ADDED      .planning/phases/01-first/SUMMARY.md']))).reason, 'phase_commit_docs_true');
  });

  test('F2: a non-ASCII or spaced .planning path in the manifest is still detected', () => {
    repo = makeProject({ commit_docs: false });
    const res = check(manifest(['ADDED      .planning/café notes.md']));
    assert.equal(res.success, false);
    assert.match(res.error, /café notes\.md/);
  });

  test('without a manifest it judges the pending changes to managed files', () => {
    repo = makeProject({ commit_docs: false });
    writeFile(repo, '.planning/PROJECT.md', '# edited\n');
    const res = check(null);
    assert.equal(res.success, false);
    assert.match(res.error, /\.planning\/PROJECT\.md/);
  });
});

describe('commit-docs-guard enable/disable (#3588)', { skip }, () => {
  let repo;
  beforeEach(() => { repo = makeProject(); });
  afterEach(() => cleanupFossilRepo(repo));

  const hooks = () => withFossilEnv(repo, () => vcs.listHooks(repo.main)).value;

  test('enable writes the script beside the repository and registers one before-commit hook; idempotent', () => {
    const first = json(gsd(repo, ['commit-docs-guard', 'enable']));
    assert.equal(first.action, 'written');
    assert.equal(first.path, repo.repository + '.gsd-commit-docs-guard.sh');
    const script = fs.readFileSync(first.path, 'utf8');
    assert.match(script, /# gsd-core:commit-docs-guard/);
    assert.ok(!script.includes('\r'), 'A2: LF only — a CRLF shebang is not executable under Git Bash');
    assert.equal(hooks().filter(h => h.type === 'before-commit').length, 1);
    const second = json(gsd(repo, ['commit-docs-guard', 'enable']));
    assert.equal(second.action, 'already_enabled');
    assert.equal(hooks().length, 1);
  });

  test('another before-commit hook is left in place', () => {
    fossilOrThrow(repo, ['hook', 'add', '--type', 'before-commit', '--command', 'true']);
    json(gsd(repo, ['commit-docs-guard', 'enable']));
    json(gsd(repo, ['commit-docs-guard', 'disable']));
    assert.deepEqual(hooks().map(h => h.command), ['true']);
  });

  test('disable removes hook and script; a second disable is a no-op', () => {
    json(gsd(repo, ['commit-docs-guard', 'enable']));
    const off = json(gsd(repo, ['commit-docs-guard', 'disable']));
    assert.equal(off.action, 'removed');
    assert.equal(fs.existsSync(off.path), false);
    assert.equal(hooks().length, 0);
    assert.equal(json(gsd(repo, ['commit-docs-guard', 'disable'])).action, 'noop');
  });

  test('a script at our path without the marker is never overwritten or removed', () => {
    const script = repo.repository + '.gsd-commit-docs-guard.sh';
    fs.writeFileSync(script, '#!/bin/sh\necho mine\n');
    assert.equal(gsd(repo, ['commit-docs-guard', 'enable']).success, false);
    assert.equal(gsd(repo, ['commit-docs-guard', 'disable']).success, false);
    assert.equal(fs.readFileSync(script, 'utf8'), '#!/bin/sh\necho mine\n');
  });
});

describe('commit-docs-guard real fossil commit wiring (#3588 D1-D3)', { skip: skipHooks }, () => {
  let repo;
  beforeEach(() => {
    repo = makeProject();
    json(gsd(repo, ['commit-docs-guard', 'enable']));
  });
  afterEach(() => cleanupFossilRepo(repo));

  function fossilCommit(message, files) {
    // RUNTIME_DIR pins the hook's gsd_run resolution to this checkout's own gsd-tools.
    const env = { ...process.env, ...TEST_ENV_BASE, FOSSIL_HOME: repo.home, FOSSIL_USER: repo.user, RUNTIME_DIR: REPO_ROOT };
    return runFossil(['commit', '-m', message, '--no-warnings', '--nosync', '--hash', '--', ...files], { cwd: repo.main, env, timeoutMs: FOSSIL_FIXTURE_TIMEOUT_MS });
  }

  function setCommitDocs(value) {
    writeFile(repo, '.planning/config.json', JSON.stringify({ commit_docs: value }));
    fossilOrThrow(repo, ['add', '.planning/config.json']);
    fossilOrThrow(repo, ['commit', '-m', 'config', '--no-warnings', '--nosync', '--hash', '--no-verify', '--', '.planning/config.json']);
  }

  test('D1: a check-in with .planning files is refused when commit_docs is false', () => {
    setCommitDocs(false);
    writeFile(repo, '.planning/PROJECT.md', '# edited\n');
    const before = head(repo);
    const r = fossilCommit('should be refused', ['.planning/PROJECT.md']);
    assert.notEqual(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.equal(head(repo), before);
  });

  test('D2: the same check-in succeeds when commit_docs is true', () => {
    setCommitDocs(true);
    writeFile(repo, '.planning/PROJECT.md', '# edited\n');
    const r = fossilCommit('should succeed', ['.planning/PROJECT.md']);
    assert.equal(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
  });

  test('D3: disable unwires the hook', () => {
    json(gsd(repo, ['commit-docs-guard', 'disable']));
    setCommitDocs(false);
    writeFile(repo, '.planning/PROJECT.md', '# edited\n');
    const r = fossilCommit('allowed after disable', ['.planning/PROJECT.md']);
    assert.equal(r.exitCode, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
  });
});

describe('commit-to-subrepo and pr-subrepo', { skip }, () => {
  // The project root is the fixture root; its checkout `main/` is the sub-repo.
  let repo;
  beforeEach(() => {
    repo = createFossilRepo({ prefix: 'gsd-subrepo-fossil-' });
    writeFile(repo, 'feature.js', '// initial\n');
    commitAll(repo, 'feature', ['feature.js']);
    fs.mkdirSync(path.join(repo.root, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(repo.root, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: ['main'] } }));
  });
  afterEach(() => cleanupFossilRepo(repo));

  test('commit-to-subrepo commits the named files in their sub-repo', () => {
    writeFile(repo, 'feature.js', 'module.exports = 1;\n');
    writeFile(repo, 'new.js', '// new\n');
    const out = json(gsd(repo, ['commit-to-subrepo', 'feat: sub', '--files', 'main/feature.js', 'main/new.js'], repo.root));
    assert.equal(out.committed, true);
    assert.equal(out.repos.main.hash, head(repo));
    assert.equal(catAtHead(repo, 'new.js'), '// new');
  });

  test('commit-to-subrepo reports nothing_to_commit per repo', () => {
    const out = json(gsd(repo, ['commit-to-subrepo', 'feat: none', '--files', 'main/feature.js'], repo.root));
    assert.equal(out.committed, false);
    assert.equal(out.repos.main.reason, 'nothing_to_commit');
  });

  test('pr-subrepo commits changed managed files onto a new branch and syncs', () => {
    const remote = path.join(repo.root, 'remote.fossil');
    fossilOrThrow(repo, ['clone', repo.repository, remote], repo.root);
    fossilOrThrow(repo, ['remote', `file:${remote.replace(/\\/g, '/')}`]);
    writeFile(repo, 'feature.js', 'module.exports = 42;\n');
    writeFile(repo, 'untracked.js', '// never swept in\n');
    const out = json(gsd(repo, ['pr-subrepo', 'fix(backend): feature', '--repo', 'main', '--branch', 'fix-backend'], repo.root));
    assert.equal(out.committed, true);
    assert.deepEqual(out.files, ['feature.js']);
    assert.equal(out.commit_hash, head(repo));
    assert.equal(out.remote_slug, null);
    assert.equal(withFossilEnv(repo, () => vcs.currentBranch(repo.main)).value, 'fix-backend');
    const remoteHas = fossilOrThrow(repo, ['sql', '-R', remote, "SELECT count(*) FROM tag WHERE tagname='sym-fix-backend'"], repo.root);
    assert.equal(remoteHas.trim(), '1');
  });

  test('pr-subrepo refuses an existing branch and reports nothing to commit', () => {
    assert.equal(json(gsd(repo, ['pr-subrepo', 'x', '--repo', 'main', '--branch', 'b1'], repo.root)).reason, 'nothing_to_commit');
    fossilOrThrow(repo, ['branch', 'new', 'b1', 'current', '--nosync']);
    writeFile(repo, 'feature.js', 'changed\n');
    const res = gsd(repo, ['pr-subrepo', 'x', '--repo', 'main', '--branch', 'b1'], repo.root);
    assert.equal(res.success, false);
    assert.match(res.error, /Branch already exists/);
  });

  test('pr-subrepo keeps the check-in when sync fails and says how to retry', () => {
    writeFile(repo, 'feature.js', 'changed\n');
    const res = gsd(repo, ['pr-subrepo', 'x', '--repo', 'main', '--branch', 'b2'], repo.root);
    assert.equal(res.success, false);
    assert.match(res.error, /created locally on branch b2/);
    assert.equal(withFossilEnv(repo, () => vcs.branchExists(repo.main, 'b2')).value, true);
  });
});

describe('stats: check-in history', { skip }, () => {
  let repo;
  beforeEach(() => { repo = makeProject(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('git_commits counts the check-ins of the checked-out version (documented key names kept)', () => {
    const out = json(gsd(repo, ['stats']));
    // fossil init's empty check-in + initial README check-in + planning check-in
    assert.equal(out.git_commits, 3);
    assert.match(out.git_first_commit_date, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('the table names Fossil check-ins', () => {
    const out = json(gsd(repo, ['stats', 'table']));
    assert.match(out.rendered, /\*\*Fossil:\*\* 3 check-ins/);
  });
});
