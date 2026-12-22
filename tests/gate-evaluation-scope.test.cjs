'use strict';

/**
 * Evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4 second bullet).
 *
 * Behavioral tests against real Fossil repositories (tests/helpers/fossil-repo.cjs): the scope is the
 * UNION of the unit's own check-ins' file sets (never a range), only check-ins reachable from the ref
 * count, an empty union degrades loudly, and everything the union drops is named by path. Fossil
 * failure is injected through the resolver's `execFossil` seam (never a mode-bit trick).
 */

const { describe, test, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, commitAll, fossilOrThrow, FIXTURE_USER } = require('./helpers/fossil-repo.cjs');
const {
  resolveEvaluationScope,
  evaluateEvaluationScope,
  extractTaskCommitRefs,
  planSubjectPattern,
  qualifiedPlanSubjectPattern,
  isSafeRefArgument,
  parseCommittedSince,
  SCOPE_EXCLUSION_GLOBS,
} = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { execFossil: realExecFossil } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

const skip = skipUnless('fossil');
const PHASE_DIR = '.planning/phases/03-scope';

// Code under test spawns fossil with the inherited env: one isolated FOSSIL_HOME for the file.
const HOME = createTempDir('gsd-scope-home-');
const savedEnv = { FOSSIL_HOME: process.env.FOSSIL_HOME, FOSSIL_USER: process.env.FOSSIL_USER };
process.env.FOSSIL_HOME = HOME;
process.env.FOSSIL_USER = FIXTURE_USER;
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  cleanup(HOME);
});

const fixtures = [];
const dirs = [];
afterEach(() => {
  while (fixtures.length > 0) cleanupFossilRepo(fixtures.pop());
  while (dirs.length > 0) cleanup(dirs.pop());
});

function write(dir, rel, content) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

/**
 * A repository whose checkout is `repo.dir`, on trunk. Fossil makes a branch at commit time, so
 * `branch(repo, name)` names the branch the NEXT commit starts.
 */
function makeRepo({ deferScaffold = false } = {}) {
  const fixture = createFossilRepo({ prefix: 'gsd-scope-', commit: false });
  fixtures.push(fixture);
  const repo = { dir: fixture.main, fixture, nextBranch: null };
  repo.fossil = (...args) => fossilOrThrow(fixture, args, fixture.main);
  repo.scaffold = () => {
    write(repo.dir, '.planning/config.json', '{}');
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    return commitFiles(repo, ['.planning/config.json', `${PHASE_DIR}/03-CONTEXT.md`], 'docs(03): scaffold phase');
  };
  if (!deferScaffold) repo.scaffold();
  return repo;
}

function commitFiles(repo, files, message) {
  const opts = repo.nextBranch ? { branch: repo.nextBranch } : {};
  repo.nextBranch = null;
  return commitAll(repo.fixture, message, files, opts);
}

/** Commit one real file; returns the full hash. */
function commit(repo, rel, message, content = `${rel}\n`) {
  write(repo.dir, rel, content);
  return commitFiles(repo, [rel], message);
}

function branch(repo, name, from) {
  if (from) update(repo, from);
  repo.nextBranch = name;
}

function update(repo, name) {
  repo.fossil('update', name, '--nosync');
}

function commitWhole(repo, message) {
  const out = repo.fossil('commit', '-m', message, '--no-warnings', '--nosync', '--hash');
  return /New_Version:\s*([0-9a-f]+)/i.exec(out)[1];
}

/** Merge each named branch into the checkout, apply `edits` (rel → content), and commit; returns the merge hash. */
function merge(repo, names, message, edits = {}) {
  for (const name of [].concat(names)) repo.fossil('merge', name, '--nosync');
  for (const [rel, content] of Object.entries(edits)) write(repo.dir, rel, content);
  return commitWhole(repo, message);
}

function remove(repo, rel, message) {
  repo.fossil('rm', '--hard', rel);
  return commitWhole(repo, message);
}

/** Write a SUMMARY whose `## Task Commits` rows name `shas`, and commit it. */
function summarize(repo, shas, name = '03-01-SUMMARY.md') {
  const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
  commit(repo, `${PHASE_DIR}/${name}`, 'docs(03-01): summary', `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
}

const phase3 = (repo, options) => resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' }, options);
const plan = (repo, planId, options) => resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId }, options);

describe('resolveEvaluationScope — phase unit', { skip }, () => {
  test('[happy] scope is the union of the task commits\' own file sets', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.equal(scope.reason, null);
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.commits.map((c) => c.sha), [a, b]);
    assert.deepEqual(scope.commits[0].files, ['src/a.js']);
    assert.deepEqual(scope.unreachable, []);
  });

  test('[happy] an abbreviated task commit id resolves to the full hash', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a.slice(0, 10)]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.commits.map((c) => c.sha), [a]);
  });

  test('[regression #3926] interleaved non-phase commits stay out of scope and are named', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/quick-task.js', 'fix(quick): unrelated work');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = phase3(repo);
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.outsideUnion, ['other/quick-task.js']);
  });

  test('[regression #3926] post-phase work landed after the last task commit is not in scope', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    commit(repo, 'src/later-phase.js', 'feat(04-01): next phase');
    assert.deepEqual(phase3(repo).files, ['src/a.js']);
  });

  test('[hostile] a task commit that lives only on another branch is named and excluded', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    branch(repo, 'side');
    const side = commit(repo, 'src/side.js', 'feat(03-01): side only');
    update(repo, 'trunk');
    summarize(repo, [a, side]);
    const scope = phase3(repo);
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.deepEqual(scope.unreachable, [side]);
  });

  test('[negative] no SUMMARY degrades to the phase range and says why', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-summary');
    assert.equal(scope.source, 'phase-range');
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.notEqual(scope.rangeBase, null);
  });

  test('[negative] a SUMMARY with no task rows degrades', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, `${PHASE_DIR}/03-01-SUMMARY.md`, 'docs(03-01): summary', '# Summary\n\n## Task Commits\n\nnone\n\n## Next\n');
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-task-commit-rows');
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[negative] ids no check-in answers to degrade, named, never an empty resolved scope', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const ghost = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    summarize(repo, [ghost]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-reachable-task-commits');
    assert.deepEqual(scope.unreachable, [ghost]);
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[negative] a planning-only phase never becomes an empty scope that reviews nothing', () => {
    const repo = makeRepo();
    const planning = commit(repo, `${PHASE_DIR}/03-01-NOTES.md`, 'docs(03-01): notes');
    summarize(repo, [planning]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'empty-after-exclusions');
    assert.equal(scope.source, 'phase-range');
  });

  test('[negative] a phase directory fossil never saw has no anchor: unresolvable, not empty', () => {
    const repo = makeRepo();
    write(repo.dir, '.planning/phases/04-fresh/04-CONTEXT.md', 'unmanaged\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '4' });
    assert.equal(scope.status, 'unresolvable');
    assert.match(scope.reason, /no-phase-start-anchor$/);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] an unknown phase is unresolvable', () => {
    const repo = makeRepo();
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '9' });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'phase-dir-not-found');
  });

  test('[negative] scoped paths deleted later are named, not silently counted', () => {
    const repo = makeRepo();
    const keep = commit(repo, 'src/keep.js', 'feat(03-01): keep');
    const gone = commit(repo, 'src/gone.js', 'feat(03-01): gone');
    remove(repo, 'src/gone.js', 'chore: later removal');
    summarize(repo, [keep, gone]);
    const scope = phase3(repo);
    assert.deepEqual(scope.changedFiles, ['src/gone.js', 'src/keep.js']);
    assert.deepEqual(scope.files, ['src/keep.js']);
    assert.deepEqual(scope.missingOnDisk, ['src/gone.js']);
  });

  test('[boundary #5751] a phase branch merged into its base contributes only its task commits, not the clean merge', () => {
    const repo = makeRepo();
    branch(repo, 'side');
    const task = commit(repo, 'src/merged.js', 'feat(03-01): on side');
    update(repo, 'trunk');
    commit(repo, 'src/main-only.js', 'feat(03-01): on main');
    const m = merge(repo, 'side', 'feat(03-01): merge side');
    summarize(repo, [task, m]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/merged.js']);
    assert.deepEqual(scope.commits[1].files, []);
  });

  test('[boundary] `since` drops that commit and its ancestors (wave scoping)', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const scope = phase3(repo, { since: a });
    assert.deepEqual(scope.files, ['src/b.js']);
    assert.equal(scope.rangeBase, a);
  });

  test('[independence] exclusions never reach the scope', () => {
    const repo = makeRepo();
    write(repo.dir, 'package-lock.json', '{}\n');
    write(repo.dir, 'src/a.js', 'a\n');
    const id = commitFiles(repo, ['package-lock.json', 'src/a.js'], 'feat(03-01): a and lockfile');
    summarize(repo, [id]);
    assert.deepEqual(phase3(repo).files, ['src/a.js']);
    assert.ok(SCOPE_EXCLUSION_GLOBS.includes('package-lock.json'));
  });

  test('[boundary] a project below the checkout root reports root-relative paths and only its own subtree', () => {
    const fixture = createFossilRepo({ prefix: 'gsd-scope-sub-', commit: false });
    fixtures.push(fixture);
    const repo = { dir: fixture.main, fixture, nextBranch: null };
    write(repo.dir, 'app/.planning/config.json', '{}');
    write(repo.dir, `app/${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    commitFiles(repo, ['app/.planning/config.json', `app/${PHASE_DIR}/03-CONTEXT.md`], 'docs(03): scaffold');
    write(repo.dir, 'app/src/a.js', 'a\n');
    write(repo.dir, 'elsewhere/b.js', 'b\n');
    const id = commitFiles(repo, ['app/src/a.js', 'elsewhere/b.js'], 'feat(03-01): a and b');
    commit(repo, `app/${PHASE_DIR}/03-01-SUMMARY.md`, 'docs: summary', `## Task Commits\n\n1. **Task 1: a** - \`${id}\`\n`);
    const scope = resolveEvaluationScope(resolveProjectContext(path.join(repo.dir, 'app')), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['app/src/a.js']);
    assert.deepEqual(scope.files, ['app/src/a.js']);
  });
});

// ─── #5751: a merge check-in contributes only what the merge itself changed ───

/**
 * phase branch with one task commit, base with `src/base.js`; returns the repo and the task hash. The
 * phase directory is scaffolded ON the phase branch, after the fork point, so `rangeBase` is the fork
 * check-in and a catch-up merge forks at the phase start (#5751).
 */
function divergedRepo() {
  const repo = makeRepo({ deferScaffold: true });
  commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
  branch(repo, 'phase');
  repo.scaffold();
  const task = commit(repo, 'src/phase.js', 'feat(03-01): phase work');
  update(repo, 'trunk');
  commit(repo, 'src/base.js', 'feat: base work');
  update(repo, 'phase');
  return { repo, task };
}

/** A catch-up merge of trunk into `phase` that resolved a conflict on src/shared.js; returns the merge hash. */
function resolvedCatchUp(repo) {
  update(repo, 'trunk');
  commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
  update(repo, 'phase');
  commit(repo, 'src/shared.js', 'feat(03-01): phase edits shared', 'phase\n');
  return merge(repo, 'trunk', 'chore: catch up with main', { 'src/shared.js': 'resolved\n' });
}

describe('resolveEvaluationScope — merge check-ins contribute only their own changes (#5751)', { skip }, () => {
  test('[regression] a clean catch-up merge (base merged INTO the phase) adds none of the base files', () => {
    const { repo, task } = divergedRepo();
    const m = merge(repo, 'trunk', 'chore: catch up with main');
    summarize(repo, [task, m]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.deepEqual(scope.commits[1].files, []);
  });

  test('[regression] a catch-up merge that resolved a conflict contributes the resolved file only', () => {
    const { repo, task } = divergedRepo();
    const m = resolvedCatchUp(repo);
    summarize(repo, [task, m]);
    const scope = phase3(repo);
    assert.deepEqual(scope.commits[1].files, ['src/shared.js']);
    assert.deepEqual(scope.changedFiles, ['src/phase.js', 'src/shared.js']);
    assert.ok(!scope.changedFiles.includes('src/base.js'));
  });

  test('[independence] both merge orientations of the same clean history give the same answer', () => {
    const catchUp = divergedRepo();
    summarize(catchUp.repo, [catchUp.task, merge(catchUp.repo, 'trunk', 'chore: catch up')]);
    const intoBase = divergedRepo();
    update(intoBase.repo, 'trunk');
    summarize(intoBase.repo, [intoBase.task, merge(intoBase.repo, 'phase', 'chore: land phase')]);
    const a = phase3(catchUp.repo);
    const b = phase3(intoBase.repo);
    assert.deepEqual(a.changedFiles, ['src/phase.js']);
    assert.deepEqual(b.changedFiles, a.changedFiles);
  });

  test('[independence] a plan-subject unit reads a merge the same way', () => {
    const { repo } = divergedRepo();
    merge(repo, 'trunk', 'feat(03-01): merge main');
    assert.deepEqual(plan(repo, '03-01', { includeFiles: true }).changedFiles, ['src/phase.js']);
  });

  test('[boundary] a clean octopus merge contributes nothing', () => {
    const repo = makeRepo();
    const tasks = [];
    for (const name of ['o1', 'o2']) {
      branch(repo, name, 'trunk');
      tasks.push(commit(repo, `src/${name}.js`, `feat(03-01): ${name}`));
    }
    update(repo, 'trunk');
    commit(repo, 'src/main-only.js', 'feat: main');
    const m = merge(repo, ['o1', 'o2'], 'chore: octopus');
    summarize(repo, [tasks[0], m]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.commits[1].files, []);
    assert.deepEqual(scope.changedFiles, ['src/o1.js']);
  });

  test('[independence] non-merge commits and path exclusions behave as before', () => {
    const { repo, task } = divergedRepo();
    write(repo.dir, 'package-lock.json', '{}\n');
    write(repo.dir, 'src/second.js', 's\n');
    const second = commitFiles(repo, ['package-lock.json', 'src/second.js'], 'feat(03-01): second and lockfile');
    summarize(repo, [task, second]);
    assert.deepEqual(phase3(repo).changedFiles, ['src/phase.js', 'src/second.js']);
  });

  test('[independence] exclusions apply to a conflict resolution in a merge', () => {
    const { repo, task } = divergedRepo();
    update(repo, 'trunk');
    commit(repo, 'package-lock.json', 'chore: base lock', '{"a":1}\n');
    update(repo, 'phase');
    commit(repo, 'package-lock.json', 'chore: phase lock', '{"b":2}\n');
    const m = merge(repo, 'trunk', 'chore: catch up', { 'package-lock.json': '{}\n' });
    summarize(repo, [task, m]);
    assert.deepEqual(phase3(repo).changedFiles, ['src/phase.js']);
  });
});

function spreadBody(top, bottom) {
  return `${top}\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n${bottom}\n`;
}

const TIMED_OUT = { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true };

/** A fossil runner that records every argv and delegates to the real fossil unless `force` answers. */
function spyFossil(force) {
  const calls = [];
  const run = (args, opts) => {
    calls.push(args);
    const forced = force ? force(args) : undefined;
    return forced ?? realExecFossil(args, opts);
  };
  run.calls = calls;
  return run;
}

const isSql = (args, fragment) => args[0] === 'sql' && String(args[1]).includes(fragment);

describe('resolveEvaluationScope — outsideUnion and merge-only scopes (#5751)', { skip }, () => {
  test('[regression] a listed clean catch-up merge does not put the base delta in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    commit(repo, 'src/unlisted.js', 'feat: phase work no SUMMARY lists');
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js']);
    assert.deepEqual(scope.outsideUnion, ['src/unlisted.js']);
  });

  test('[regression] a listed resolved catch-up merge does not put the base delta in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    summarize(repo, [task, resolvedCatchUp(repo)]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.changedFiles, ['src/phase.js', 'src/shared.js']);
    assert.deepEqual(scope.outsideUnion, []);
  });

  test('[independence] a phase branch merged into its base still names the base work no SUMMARY lists', () => {
    const { repo, task } = divergedRepo();
    update(repo, 'trunk');
    summarize(repo, [task, merge(repo, 'phase', 'chore: land phase')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.outsideUnion, ['src/base.js']);
  });

  test('[boundary] a SUMMARY listing only a clean phase-into-base merge degrades to the phase range', () => {
    const { repo } = divergedRepo();
    update(repo, 'trunk');
    summarize(repo, [merge(repo, 'phase', 'chore: land phase')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'merge-only-task-commits');
    assert.equal(scope.source, 'phase-range');
    assert.ok(scope.files.includes('src/phase.js'));
  });

  test('[boundary] a SUMMARY listing only a conflict-resolving merge degrades, not resolved to the resolution alone', () => {
    const { repo } = divergedRepo();
    summarize(repo, [resolvedCatchUp(repo)]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'merge-only-task-commits');
    assert.ok(scope.files.includes('src/phase.js'));
  });

  test('[negative] the verb reports a merge-only SUMMARY as advisory, never pass', () => {
    const { repo } = divergedRepo();
    update(repo, 'trunk');
    summarize(repo, [merge(repo, 'phase', 'chore: land phase')]);
    const result = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '3'] });
    assert.equal(result.outcome, 'advisory');
    assert.equal(result.payload.reason, 'merge-only-task-commits');
    assert.equal(result.payload.status, 'degraded');
  });

  test('[boundary] a lockfile-only task commit beside a clean merge is not merge-only', () => {
    const { repo } = divergedRepo();
    const lock = commit(repo, 'package-lock.json', 'feat(03-01): lockfile', '{"a":1}\n');
    summarize(repo, [lock, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'empty-after-exclusions');
  });

  test('[boundary] a lockfile-only task commit beside a conflict-resolving merge resolves to the resolution', () => {
    const { repo } = divergedRepo();
    const lock = commit(repo, 'package-lock.json', 'feat(03-01): lockfile', '{"a":1}\n');
    summarize(repo, [lock, resolvedCatchUp(repo)]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.changedFiles, ['src/shared.js']);
  });

  test('[regression] unlisted phase work on a sub-branch merged into the phase stays in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    branch(repo, 'sub');
    commit(repo, 'src/sub.js', 'feat(03-01): sub-branch work no SUMMARY lists');
    update(repo, 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    summarize(repo, [task, merge(repo, 'sub', 'chore: merge sub-branch')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/sub.js'));
    assert.ok(scope.outsideUnion.includes('src/phase-two.js'));
  });

  test('[regression] a sub-branch forked from an UNLISTED phase commit is never subtracted (fork-point rule)', () => {
    const { repo, task } = divergedRepo();
    commit(repo, 'src/unlisted.js', 'feat(03-01): unlisted phase commit');
    branch(repo, 'sub');
    commit(repo, 'src/sub.js', 'feat(03-01): sub-branch work no SUMMARY lists');
    update(repo, 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    summarize(repo, [task, merge(repo, 'sub', 'chore: merge sub-branch')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/sub.js'), 'the fork point is phase work, so the side is phase work');
    assert.ok(scope.outsideUnion.includes('src/unlisted.js'));
  });

  test('[boundary] the first catch-up forks at the phase start and is subtracted; a second catch-up is reported (accepted cost)', () => {
    const { repo, task } = divergedRepo();
    const first = merge(repo, 'trunk', 'chore: first catch up');
    update(repo, 'trunk');
    commit(repo, 'src/base-two.js', 'feat: more base work');
    update(repo, 'phase');
    summarize(repo, [task, first, merge(repo, 'trunk', 'chore: second catch up')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'the first catch-up forks at the phase start');
    // The second catch-up forks at the first catch-up's trunk check-in, after the phase start: the
    // resolver cannot tell it from a sub-branch, so it errs toward reporting (advisory false positive).
    assert.ok(scope.outsideUnion.includes('src/base-two.js'));
  });

  test('[boundary] a phase directory scaffolded before the fork (anchor: the initial check-in) subtracts nothing', () => {
    const repo = makeRepo();
    branch(repo, 'phase');
    const task = commit(repo, 'src/phase.js', 'feat(03-01): phase work');
    update(repo, 'trunk');
    commit(repo, 'src/base.js', 'feat: base work');
    update(repo, 'phase');
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/base.js'));
  });

  test('[boundary] a merge-base check that times out subtracts nothing', () => {
    const { repo, task } = divergedRepo();
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo, { execFossil: spyFossil((args) => (args[0] === 'merge-base' ? TIMED_OUT : undefined)) });
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/base.js'));
  });

  test('[regression] an unlisted phase edit to a file the base also touched stays in outsideUnion after a catch-up merge', () => {
    const { repo, task } = divergedRepo();
    const body = 'a\n1\n2\n3\n4\n5\n6\n7\nz\n';
    update(repo, 'trunk');
    commit(repo, 'src/many.js', 'feat: base adds many', body);
    update(repo, 'phase');
    merge(repo, 'trunk', 'chore: first catch up');
    update(repo, 'trunk');
    commit(repo, 'src/many.js', 'feat: base appends to many', `${body}base-tail\n`);
    update(repo, 'phase');
    commit(repo, 'src/many.js', 'feat: unlisted phase edit of many', body.replace('a\n', 'phase-head\n'));
    summarize(repo, [task, merge(repo, 'trunk', 'chore: second catch up')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    // Both sides edited many.js, so the merged content differs from both parents: Fossil has no
    // remerge-diff, and the listed merge itself carries the file (over-inclusion, never hidden).
    assert.ok(scope.changedFiles.includes('src/many.js') || scope.outsideUnion.includes('src/many.js'));
  });

  test('[regression] an unlisted phase edit made AFTER the catch-up merge stays in outsideUnion', () => {
    const { repo, task } = divergedRepo();
    update(repo, 'trunk');
    commit(repo, 'src/shared.js', 'feat: base edits shared', 'base\n');
    update(repo, 'phase');
    const catchUp = merge(repo, 'trunk', 'chore: catch up with main');
    commit(repo, 'src/shared.js', 'feat: unlisted edit of shared after the catch-up', 'phase-edit\n');
    const later = commit(repo, 'src/phase2.js', 'feat(03-01): phase work 2');
    summarize(repo, [task, catchUp, later]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/shared.js'), 'the unlisted post-merge edit is named');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'a base file no phase commit touched is still subtracted');
  });

  test('[independence] a catch-up with a later unlisted edit to a non-base file still subtracts the base delta', () => {
    const { repo, task } = divergedRepo();
    const catchUp = merge(repo, 'trunk', 'chore: catch up with main');
    commit(repo, 'src/unlisted.js', 'feat: unlisted phase edit of a non-base file');
    const later = commit(repo, 'src/phase2.js', 'feat(03-01): phase work 2');
    summarize(repo, [task, catchUp, later]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'the base delta is still subtracted');
    assert.ok(scope.outsideUnion.includes('src/unlisted.js'), 'the unlisted phase edit is named');
  });

  test('[independence] a plan unit whose only matches are merges says merge-only', () => {
    const repo = makeRepo();
    commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
    branch(repo, 'phase');
    commit(repo, 'src/phase.js', 'chore: phase work');
    update(repo, 'trunk');
    commit(repo, 'src/base.js', 'feat: base work');
    update(repo, 'phase');
    merge(repo, 'trunk', 'feat(03-01): merge main');
    const scope = plan(repo, '03-01', { includeFiles: true });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.changedFiles, []);
    assert.equal(scope.reason, 'merge-only');
  });

  test('[independence] a plan unit whose commits are not merges keeps empty-after-exclusions', () => {
    const repo = makeRepo();
    commit(repo, 'package-lock.json', 'feat(03-01): lockfile only', '{}\n');
    assert.equal(plan(repo, '03-01', { includeFiles: true }).reason, 'empty-after-exclusions');
  });

  test('[boundary] a failing diff of a listed check-in is unresolvable and names the operation', () => {
    const { repo, task } = divergedRepo();
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo, { execFossil: spyFossil((args) => (args[0] === 'diff'
      ? { exitCode: 1, stdout: '', stderr: 'no such check-in', signal: null, error: null, timedOut: false }
      : undefined)) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'fossil-failed:diff');
  });
});

describe('resolveEvaluationScope — phase-side merges and per-merge failure isolation (#5751)', { skip }, () => {
  test('[regression] an unlisted phase-side merge\'s own edit to a file the base later touches stays in outsideUnion', () => {
    const repo = makeRepo({ deferScaffold: true });
    commit(repo, 'src/shared.js', 'chore: shared', 'v0\n');
    commit(repo, 'src/G.js', 'chore: G', spreadBody('t0', 'b0'));
    branch(repo, 'phase');
    repo.scaffold();
    const task = commit(repo, 'src/p.js', 'feat(03-01): p');
    branch(repo, 'sub');
    commit(repo, 'src/other.js', 'feat: sub other');
    update(repo, 'phase');
    commit(repo, 'src/q.js', 'feat: phase q');
    merge(repo, 'sub', 'chore: merge sub (with an edit of G)', { 'src/G.js': spreadBody('t0', 'b-evil') });
    update(repo, 'trunk');
    commit(repo, 'src/G.js', 'feat: base edits G', spreadBody('t-base', 'b0'));
    update(repo, 'phase');
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    // G differs from both parents of the listed catch-up, so the merge carries it (no remerge-diff in
    // Fossil); either way it is named, never subtracted as base work.
    assert.ok(scope.changedFiles.includes('src/G.js') || scope.outsideUnion.includes('src/G.js'), 'the unlisted merge edited G on the phase side');
    assert.ok(!scope.outsideUnion.includes('src/base.js'), 'a base-only file is still subtracted');
  });

  /** A listed clean catch-up merge; with no failure injected `src/base.js` is not in outsideUnion. */
  function catchUpRepo() {
    const { repo, task } = divergedRepo();
    summarize(repo, [task, merge(repo, 'trunk', 'chore: catch up with main')]);
    return repo;
  }

  test('[independence] with no failure injected the catch-up delta is subtracted', () => {
    assert.ok(!phase3(catchUpRepo()).outsideUnion.includes('src/base.js'));
  });

  // The merge check's walks are the only queries carrying an exclusion CTE (`excl(`), in order:
  // second side, second-parent ancestry, the phase window. The merge-vs-first-parent diff is the
  // second diff of that pair (the first is the merge's own file set).
  const counted = (pred, nth) => () => { let n = 0; return (args) => pred(args) && (n += 1) === nth; };
  const failing = [
    ['the second-side walk', counted((args) => isSql(args, 'excl('), 1)],
    ['the second-parent ancestry walk', counted((args) => isSql(args, 'excl('), 2)],
    ['the merge-base', () => (args) => args[0] === 'merge-base'],
    ['the phase-window walk', counted((args) => isSql(args, 'excl('), 3)],
    ['the phase-side file listing', () => (args) => isSql(args, 'FROM mlink m JOIN filename f ON f.fnid=m.fnid OR')],
  ];
  for (const [label, makeMatcher] of failing) {
    test(`[boundary] a timeout in ${label} subtracts nothing for that merge and does not fail the scope`, () => {
      const repo = catchUpRepo();
      const matches = makeMatcher();
      let hit = 0;
      const runner = spyFossil((args) => {
        if (matches(args)) { hit += 1; return TIMED_OUT; }
        return undefined;
      });
      const scope = phase3(repo, { execFossil: runner });
      assert.ok(hit > 0, 'the injected call was reached');
      assert.equal(scope.status, 'resolved');
      assert.ok(scope.outsideUnion.includes('src/base.js'));
    });
  }

  test('[regression] a listed non-merge commit that is an ancestor of the second parent still blocks subtraction', () => {
    const { repo, task } = divergedRepo();
    branch(repo, 'sub');
    const subTask = commit(repo, 'src/sub.js', 'feat(03-01): sub work');
    update(repo, 'phase');
    commit(repo, 'src/phase-two.js', 'feat(03-01): second phase commit');
    summarize(repo, [task, subTask, merge(repo, 'sub', 'chore: merge sub')]);
    const scope = phase3(repo);
    assert.equal(scope.status, 'resolved');
    assert.ok(scope.outsideUnion.includes('src/phase-two.js'));
  });
});

describe('extractTaskCommitRefs', () => {
  test('[hostile] a sha in prose, on the metadata line or outside the section is not a task commit', () => {
    const doc = [
      '`1111111` quoted before the section',
      '## Task Commits',
      '',
      'Prose quoting `2222222` is not a row.',
      '**Plan metadata:** `3333333`',
      '1. **Task 1: real** - `4444444`',
      '- **Task 2: two commits** - `5555555` `6666666`',
      '## Next',
      '1. **Task 3: after the section** - `7777777`',
    ].join('\n');
    assert.deepEqual(extractTaskCommitRefs(doc), ['4444444', '5555555', '6666666']);
  });

  test('[property] only hex tokens on task rows inside the section contribute', () => {
    const hex = fc.stringMatching(/^[0-9a-f]{7,40}$/);
    const line = fc.oneof(
      fc.record({ kind: fc.constant('row'), hashes: fc.array(hex, { minLength: 1, maxLength: 3 }) }),
      fc.record({ kind: fc.constant('prose'), hashes: fc.array(hex, { minLength: 1, maxLength: 2 }) }),
      fc.record({ kind: fc.constant('meta'), hashes: fc.array(hex, { minLength: 1, maxLength: 1 }) }),
    );
    fc.assert(fc.property(fc.array(line, { maxLength: 12 }), fc.array(hex, { maxLength: 3 }), (lines, outside) => {
      const body = lines.map((entry, i) => {
        const ticks = entry.hashes.map((h) => `\`${h}\``).join(' ');
        if (entry.kind === 'row') return `${i + 1}. **Task ${i + 1}: t** - ${ticks}`;
        if (entry.kind === 'prose') return `see ${ticks}`;
        return `**Plan metadata:** ${ticks}`;
      });
      const before = outside.map((h, i) => `${i + 1}. **Task ${i + 1}: before** - \`${h}\``);
      const doc = [...before, '## Task Commits', ...body, '## End'].join('\n');
      const expected = lines.filter((e) => e.kind === 'row').flatMap((e) => e.hashes);
      assert.deepEqual(extractTaskCommitRefs(doc), expected);
    }), { seed: 5164, numRuns: 100 });
  });

  test('[property positive control] a document with only prose shas yields none', () => {
    assert.deepEqual(extractTaskCommitRefs('## Task Commits\nsee `abcdef1`\n## End\n'), []);
  });
});

describe('resolveEvaluationScope — plan and quick units', { skip }, () => {
  test('[happy] subjects match anchored, tolerant of zero padding, `!` and any type', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'tests/a.test.js', 'test(3-1): red');
    commit(repo, 'src/c.js', 'fix(03-01)!: breaking');
    const scope = plan(repo, '03-01');
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'plan-subjects');
    assert.deepEqual(scope.commits.map((c) => c.subject).sort(), ['feat(03-01): a', 'fix(03-01)!: breaking', 'test(3-1): red']);
  });

  test('[boundary] the id boundary: 03-010 and 03-02 and a body line do not match 03-01', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'src/b.js', 'feat(03-010): not this plan');
    commit(repo, 'src/c.js', 'feat(03-02): not this plan');
    commit(repo, 'src/d.js', 'chore: body mention\n\nfeat(03-01): quoted in a body line');
    assert.deepEqual(plan(repo, '03-01').commits.map((c) => c.subject), ['feat(03-01): a']);
  });

  test('[happy] includeBody carries the comment after the subject line', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a\n\nRefs: D-01');
    const scope = plan(repo, '03-01', { includeBody: true });
    assert.equal(scope.commits[0].subject, 'feat(03-01): a');
    assert.equal(scope.commits[0].body, 'Refs: D-01');
  });

  test('[hostile] ERE metacharacters in a plan id cannot widen the pattern', () => {
    // An id that is not `<phase>-<plan>` is matched LITERALLY, never as a pattern.
    const wildcard = new RegExp(planSubjectPattern('x.*'));
    assert.ok(wildcard.test('test(x.*): red'));
    assert.ok(!wildcard.test('test(xyz): red'), 'a plan named `x.*` is not satisfied by unrelated commits');
    const bracket = new RegExp(planSubjectPattern('a[b]'));
    assert.ok(bracket.test('feat(a[b]): g'));
    assert.ok(!bracket.test('feat(ab): g'));
    const dotted = new RegExp(planSubjectPattern('3.1-2'));
    assert.ok(dotted.test('feat(3.1-2): x'));
    assert.ok(!dotted.test('feat(3x1-2): x'));
    // An empty, over-long or whitespace-bearing id is refused outright.
    assert.equal(planSubjectPattern(''), null);
    assert.equal(planSubjectPattern('a b'), null);
    assert.equal(planSubjectPattern('x'.repeat(201)), null);
    assert.notEqual(planSubjectPattern('x'.repeat(200)), null);
    // The length bound is on the WHOLE id, so a coded id is refused on the same boundary — the
    // configured prefix does not buy back the characters it adds (#5271).
    assert.equal(planSubjectPattern(`PRJ-${'x'.repeat(197)}`, 'PRJ'), null, 'a 201-char coded id');
    assert.notEqual(planSubjectPattern(`PRJ-${'x'.repeat(196)}`, 'PRJ'), null, '200 chars is accepted');
    assert.notEqual(planSubjectPattern(`PRJ-${'x'.repeat(195)}`, 'PRJ'), null, '199 chars is accepted');
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(abc-1): unrelated');
    const literal = plan(repo, '.*-1');
    assert.equal(literal.status, 'resolved');
    assert.deepEqual(literal.commits, [], '`.*-1` must not match feat(abc-1)');
    assert.equal(plan(repo, '').reason, 'invalid-plan-id');
  });

  test('[regression] a project-coded plan id resolves the plan\'s own commits (#5271)', () => {
    const repo = makeRepo();
    commit(repo, '.planning/config.json', 'docs(config): set project_code', JSON.stringify({ project_code: 'PRJ' }));
    commit(repo, 'src/a.js', 'feat(01-01): a');
    commit(repo, 'src/b.js', 'fix(01-01)!: breaking');
    commit(repo, 'src/c.js', 'feat(01-02): another plan');
    commit(repo, 'src/d.js', 'feat(01-010): not this plan');
    const scope = plan(repo, 'PRJ-01-01');
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'plan-subjects');
    assert.deepEqual(scope.commits.map((c) => c.subject).sort(), ['feat(01-01): a', 'fix(01-01)!: breaking']);
    const bare = plan(repo, '01-01');
    assert.deepEqual(scope.commits.map((c) => c.sha).sort(), bare.commits.map((c) => c.sha).sort());
  });

  test('[regression] a coded plan id matches a commit spelled either way (#5271)', () => {
    const matches = (planId, subject, code) => new RegExp(planSubjectPattern(planId, code)).test(subject);
    assert.ok(matches('PRJ-01-01', 'feat(01-01): a', 'PRJ'), 'the executor writes the BARE phase token');
    assert.ok(matches('PRJ-01-01', 'feat(PRJ-01-01): a', 'PRJ'), 'and the coded spelling still resolves');
    assert.ok(matches('PRJ-01-01', 'fix(PRJ-1-1)!: breaking', 'PRJ'), 'zero padding stays tolerant under the code');
    assert.ok(!matches('PRJ-01-01', 'feat(OTHER-01-01): a', 'PRJ'), 'a DIFFERENT project code is a different plan');
    assert.ok(!matches('PRJ-01-01', 'feat(01-010): a', 'PRJ'), 'and the id boundary is unchanged');
    assert.ok(matches('PROJ_V2-03-01', 'feat(03-01): a', 'PROJ_V2'), 'an underscore-bearing code is the project_code grammar');
    assert.ok(!matches('PRJ-01-01', 'feat(01-01): a', null), 'with NO configured code the coded id stays literal (#5271)');
  });

  test('[regression] only the CONFIGURED code is stripped; a lookalike id stays literal (#5271)', () => {
    // The phase-id grammar `^[A-Z][A-Z0-9_]*-(?=\d)`/`i` recognises ANY letter prefix. Stripping it
    // here made `AUTH-01-02` and `setup-1-2` resolve ANOTHER plan's commits (#5271).
    const matches = (planId, subject) => new RegExp(planSubjectPattern(planId, 'PRJ')).test(subject);
    assert.ok(matches('AUTH-01-02', 'feat(AUTH-01-02): its own'), 'a different code matches its own commit');
    assert.ok(!matches('AUTH-01-02', 'feat(01-02): unrelated'), 'and NOT another plan\'s bare commits');
    assert.ok(!matches('AUTH-01-02', 'feat(1-2):'), 'nor the unpadded spelling');
    assert.ok(matches('setup-1-2', 'feat(setup-1-2): its own'), 'a hyphenated plan-file id stays literal');
    assert.ok(!matches('setup-1-2', 'feat(1-2): unrelated'), 'and does not resolve a numbered plan either');
    assert.ok(!matches('setup-1-2', 'feat(01-02): unrelated'), 'nor a padded one');
    assert.ok(!matches('prj-01-01', 'feat(01-01): a'), 'the code match is CASE-SENSITIVE');
    assert.ok(matches('prj-01-01', 'feat(prj-01-01): a'), 'so a lowercase code is matched literally');
    assert.ok(!matches('PRJ-01', 'feat(01): a'), 'a code WITHOUT a plan segment takes the direct split (phase PRJ, plan 01), so it never strips the code');
  });

  test('[regression] the milestone-prefixed coded shape resolves both spellings (#5271)', () => {
    // `PRJ-01-02-03` strips to `01-02-03`, whose plan half still carries a dash, so the literal
    // fall-through previously emitted `PRJ-01-02-03` alone and never the bare spelling.
    const matches = (planId, subject) => new RegExp(planSubjectPattern(planId, 'PRJ')).test(subject);
    assert.equal(planSubjectPattern('PRJ-01-02-03', 'PRJ'), '^[a-z]+\\((PRJ-)?01-02-03\\)!?:',
      'the fall-through literal keeps the OPTIONAL code group, so it is not bare `PRJ-01-02-03`');
    assert.ok(matches('PRJ-01-02-03', 'feat(PRJ-01-02-03): a'), 'the coded spelling resolves');
    assert.ok(matches('PRJ-01-02-03', 'feat(01-02-03): a'), 'and so does the BARE spelling, as for every other shape');
    assert.ok(!matches('PRJ-01-02-03', 'feat(01-02-04): a'), 'but a different sub-phase does not');
    assert.ok(matches('PRJ-01-01-extra', 'feat(PRJ-01-01-extra): a'), 'a trailing suffix is still literal, and resolves');
  });

  test('[regression] a coded id with no commits resolves empty (#5271)', () => {
    const repo = makeRepo();
    commit(repo, '.planning/config.json', 'docs(config): set project_code', JSON.stringify({ project_code: 'PRJ' }));
    commit(repo, 'src/other.js', 'feat(02-01): another phase');
    for (const planId of ['PRJ-01-09', 'PRJ-1-1', 'PRJ-01-02-03']) {
      const scope = plan(repo, planId);
      assert.equal(scope.status, 'resolved', `${planId} resolves`);
      assert.deepEqual(scope.commits, [], `${planId} has no commits of its own`);
    }
  });

  // #5271: the OPTIONAL code group rode on the bare literal fall-through, so a remainder
  // that is not a plan number kept it and the pattern widened past the pre-#5271 literal.
  test('[regression] a coded id whose remainder is not a plan number stays literal (#5271)', () => {
    assert.equal(planSubjectPattern('PRJ-', 'PRJ'), '^[a-z]+\\(PRJ-\\)!?:',
      '`PRJ-` strips to an empty remainder, so the OPTIONAL group would match a bare `feat():`');
    assert.equal(planSubjectPattern('PRJ-a.b', 'PRJ'), '^[a-z]+\\(PRJ-a\\.b\\)!?:',
      'a non-numeric remainder keeps the whole id literal, not `(PRJ-)?a\\.b`');
    for (const [planId, subject] of [
      ['PRJ-', 'feat(): a subject no plan assigns'],
      ['PRJ-a.b', 'feat(a.b): another plan\'s literal id'],
    ]) {
      const pattern = planSubjectPattern(planId, 'PRJ');
      assert.ok(!new RegExp(pattern).test(subject), `${planId} must not match ${subject}`);
    }
    // A hyphenated code leaves a remainder the phase/plan split cannot parse; only the full
    // N-segment shape may take the optional group, never a bare number or a dangling dash.
    for (const planId of ['AUTH-X-1', 'AUTH-X-01-', 'AUTH-X-01-01-']) {
      const pattern = planSubjectPattern(planId, 'AUTH-X');
      assert.ok(!new RegExp(pattern).test('feat(1): another plan'), `${planId} must not match a bare feat(1):`);
      assert.ok(!new RegExp(pattern).test('feat(01-): another plan'), `${planId} must not match a bare feat(01-):`);
    }
    // The shapes that legitimately take the group are unchanged by the narrowing.
    assert.equal(planSubjectPattern('PRJ-01-01', 'PRJ'), '^[a-z]+\\((PRJ-)?0*1-0*1\\)!?:');
    assert.equal(planSubjectPattern('PRJ-01-02-03', 'PRJ'), '^[a-z]+\\((PRJ-)?01-02-03\\)!?:',
      'the milestone-prefixed coded shape still takes the group: its remainder starts with the phase number');
  });

  test('[regression] a configured project_code is validated by a safe-character check (#5271)', () => {
    const subjectsFor = (value, planId) => {
      const repo = makeRepo();
      commit(repo, '.planning/config.json', 'docs(config): set project_code',
        typeof value === 'string' && value.startsWith('{') ? value : JSON.stringify({ project_code: value }));
      commit(repo, 'src/coded.js', 'feat(01-01): the bare spelling');
      const scope = plan(repo, planId);
      assert.equal(scope.status, 'resolved');
      return scope.commits.map((c) => c.subject);
    };
    for (const code of ['gsd', 'AUTH-X']) {
      assert.deepEqual(subjectsFor(code, `${code}-01-01`), ['feat(01-01): the bare spelling'], `${code}: the coded id resolves the bare spelling`);
    }
    assert.deepEqual(subjectsFor('gsd', 'GSD-01-01'), [], 'GSD-01-01 is not the configured gsd');
    assert.deepEqual(subjectsFor('a b', 'PRJ-01-01'), [], 'an unusable code reads as absent');
    assert.deepEqual(subjectsFor('{ not json', 'PRJ-01-01'), [], 'an unparseable config reads as absent, never as a wider pattern');
  });

  // #5271: hand-picked ids over a fixed fixture read as coverage. The transform's own
  // invariant is the property: whatever the code and the id, the coded spelling adds exactly the
  // CREDITS of its own commits, and a NON-configured prefix is never a substitute for one.
  test('[property] a coded id resolves the same subjects as its bare id, plus the coded spelling (#5271)', () => {
    const pad = (n) => String(n).padStart(2, '0');
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/),
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 0, max: 40 }),
        fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/),
        (code, phase, plan, otherCode) => {
          // An "other" code equal to the configured one is the coded spelling itself, not another project's.
          fc.pre(otherCode !== code);
          const bareId = `${pad(phase)}-${pad(plan)}`;
          const codedId = `${code}-${bareId}`;
          const corpus = [
            `feat(${bareId}): padded spelling`,
            `fix(${bareId})!: padded with the breaking marker`,
            `test(${phase}-${plan}): unpadded spelling`,
            `feat(${codedId}): the coded spelling`,
            `fix(${codedId})!: the coded spelling with the breaking marker`,
            `feat(${otherCode}-${bareId}): another project's code`,
            `feat(${otherCode}-${phase}-${plan}): another project's code, unpadded`,
          ];
          const matched = (pattern) => corpus.filter((subject) => new RegExp(pattern).test(subject));
          const bareMatches = matched(planSubjectPattern(bareId));
          const codedMatches = matched(planSubjectPattern(codedId, code));
          assert.ok(
            bareMatches.every((subject) => codedMatches.includes(subject)),
            `${codedId} must match every subject ${bareId} matches`,
          );
          for (const subject of codedMatches) {
            assert.ok(
              bareMatches.includes(subject) || subject.startsWith(`feat(${codedId})`) || subject.startsWith(`fix(${codedId})`),
              `${codedId} may add only its OWN coded spelling, but it also matched ${subject}`,
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test('[regression] a plan commit that lives only on another branch is not returned', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): green');
    branch(repo, 'side');
    commit(repo, 'tests/red.test.js', 'test(03-01): red on a side branch');
    update(repo, 'trunk');
    assert.deepEqual(plan(repo, '03-01').commits.map((c) => c.subject), ['feat(03-01): green']);
  });

  test('[happy] allBranches finds a commit on an unmerged branch and reports the newest time (#6117)', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): green');
    branch(repo, 'side');
    commit(repo, 'tests/red.test.js', 'test(03-01): red on a side branch');
    update(repo, 'trunk');
    const scope = plan(repo, '03-01', { allBranches: true, commitsOnly: true });
    assert.deepEqual(scope.commits.map((c) => c.subject).sort(), ['feat(03-01): green', 'test(03-01): red on a side branch']);
    assert.equal(typeof scope.latestCommitTime, 'number');
    assert.ok(Math.abs(scope.latestCommitTime - Date.now() / 1000) < 600, 'a unix time in seconds');
  });

  test('[boundary] maxCommits at limit-1, limit and limit+1', () => {
    const repo = makeRepo();
    for (const n of ['a', 'b', 'c']) commit(repo, `src/${n}.js`, `feat(03-01): ${n}`);
    const count = (maxCommits) => plan(repo, '03-01', { maxCommits }).commits.length;
    assert.deepEqual([count(2), count(3), count(4)], [2, 3, 3]);
  });

  test('[happy] pathspecs restrict to commits touching them (the RED-commit lookup)', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): impl');
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    assert.deepEqual(plan(repo, '03-01', { pathspecs: ['tests/'] }).commits.map((c) => c.subject), ['test(03-01): red']);
    assert.deepEqual(plan(repo, '03-01', { pathspecs: ['*.test.js'] }).commits.map((c) => c.subject), ['test(03-01): red']);
    assert.equal(plan(repo, '03-01', { pathspecs: ['.'] }).commits.length, 2);
    assert.equal(plan(repo, '03-01', { pathspecs: [':!src'] }).reason, 'unsupported-pathspec');
  });

  test('[boundary] milestoneBound drops commits older than the latest tag', () => {
    const repo = makeRepo();
    commit(repo, 'src/old.js', 'feat(03-01): before the tag');
    repo.fossil('tag', 'add', 'v1.0.0', 'current');
    commit(repo, 'src/new.js', 'feat(03-01): after the tag');
    assert.equal(plan(repo, '03-01').commits.length, 2);
    assert.deepEqual(plan(repo, '03-01', { milestoneBound: true }).commits.map((c) => c.subject), ['feat(03-01): after the tag']);
  });

  test('[happy] a quick unit is the union of the commits naming its id', () => {
    const repo = makeRepo();
    commit(repo, 'src/q1.js', 'fix(quick-260101-abc): one');
    commit(repo, 'other/n.js', 'fix: unrelated');
    commit(repo, 'src/q2.js', 'docs(quick-260101-abc): two');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'quick', id: '260101-abc' });
    assert.equal(scope.source, 'quick-subjects');
    assert.deepEqual(scope.files, ['src/q1.js', 'src/q2.js']);
  });

  test('[boundary] committedSince keeps recent commits and drops none made just now', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    assert.equal(plan(repo, '03-01', { committedSince: '1 hour ago' }).commits.length, 1);
    assert.equal(plan(repo, '03-01', { committedSince: '2999-01-01' }).commits.length, 0);
    assert.equal(plan(repo, '03-01', { committedSince: 'last tuesday' }).reason, 'unparseable-committed-since');
  });
});

describe('parseCommittedSince', () => {
  test('[boundary] relative and ISO dates; anything else is null', () => {
    const now = Date.UTC(2026, 9, 1, 12, 0, 0);
    assert.equal(parseCommittedSince('1 hour ago', now), now / 1000 - 3600);
    assert.equal(parseCommittedSince('2 days ago', now), now / 1000 - 172800);
    assert.equal(parseCommittedSince('2026-10-01', now), Date.UTC(2026, 9, 1) / 1000);
    assert.equal(parseCommittedSince('2026-10-01T06:00:00Z', now), Date.UTC(2026, 9, 1, 6) / 1000);
    for (const bad of ['yesterday', '1 fortnight ago', '10/01/2026', '']) assert.equal(parseCommittedSince(bad, now), null);
  });
});

describe('resolveEvaluationScope — failure is never an empty scope', () => {
  const fail = (result) => () => result;

  test('[negative] fossil missing is unresolvable, with the reason', () => {
    const scope = resolveEvaluationScope(stubProjectContext('/nonexistent'), { kind: 'plan', planId: '03-01' },
      { execFossil: fail({ exitCode: 127, stdout: '', stderr: 'fossil: not found', signal: null, error: null, timedOut: false }) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'fossil-unavailable');
    assert.deepEqual(scope.files, []);
  });

  test('[negative] a fossil timeout is unresolvable, not a throw', () => {
    const scope = resolveEvaluationScope(stubProjectContext('/nonexistent'), { kind: 'plan', planId: '03-01' },
      { execFossil: fail({ exitCode: 1, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true }) });
    assert.equal(scope.reason, 'fossil-timeout');
  });

  test('[negative] a directory that is not a checkout is unresolvable', { skip }, () => {
    const dir = createTempDir('gsd-scope-nocheckout-');
    dirs.push(dir);
    const scope = resolveEvaluationScope(resolveProjectContext(dir), { kind: 'plan', planId: '03-01' });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'not-a-checkout');
  });

  test('[negative] a ref the repository does not know is unresolvable', { skip }, () => {
    const repo = makeRepo();
    assert.equal(plan(repo, '03-01', { ref: 'no-such-branch' }).reason, 'ref-not-found');
    assert.equal(plan(repo, '03-01', { since: 'no-such-branch' }).reason, 'since-not-found');
  });

  test('[hostile] option-shaped or whitespace refs are refused before any fossil call', () => {
    const calls = [];
    const spy = (args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '', signal: null, error: null, timedOut: false }; };
    assert.equal(resolveEvaluationScope(stubProjectContext('/x'), { kind: 'plan', planId: '03-01' }, { ref: '--output=x', execFossil: spy }).reason, 'unsafe-ref');
    assert.equal(resolveEvaluationScope(stubProjectContext('/x'), { kind: 'plan', planId: '03-01' }, { since: 'a b', execFossil: spy }).reason, 'unsafe-since');
    assert.deepEqual(calls, []);
    assert.ok(!isSafeRefArgument('-x'));
    assert.ok(isSafeRefArgument('trunk'));
  });
});

describe('evaluateEvaluationScope — the check verb', () => {
  test('[negative] argv validation returns a usage failure naming the problem', () => {
    const messageOf = (args) => evaluateEvaluationScope({ ctx: stubProjectContext('/x'), args }).failure.message;
    assert.match(messageOf([]), /exactly one of --phase/);
    assert.match(messageOf(['--phase', '3', '--plan', '03-01']), /exactly one of --phase/);
    assert.match(messageOf(['--bogus']), /unknown argument: --bogus/);
    assert.match(messageOf(['--phase']), /--phase requires a value/);
  });

  test('[happy] a verdict carries the scope payload in a pinned key order; outcome follows status', { skip }, () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const resolved = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '3'] });
    assert.deepEqual(Object.keys(resolved.payload), [
      'unit', 'status', 'source', 'reason', 'commits', 'changedFiles', 'files',
      'missingOnDisk', 'outsideUnion', 'unreachable', 'unparsedSummaries', 'rangeBase',
    ]);
    assert.equal(resolved.outcome, 'pass');
    assert.equal(resolved.block, false);
    const unresolvable = evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '9'] });
    assert.equal(unresolvable.outcome, 'unreadable');
    assert.equal(unresolvable.block, false);
    assert.equal(unresolvable.payload.status, 'unresolvable');
    const bare = makeRepo();
    commit(bare, 'src/z.js', 'feat(03-01): z');
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(bare.dir), args: ['--phase', '3'] }).outcome, 'advisory');
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(bare.dir), args: ['--plan', '09-09'] }).outcome, 'advisory');
  });

  test('[boundary] --max-commits accepts 1 and the 1000 ceiling, refuses 0 and 1001', () => {
    const verdict = (value) => evaluateEvaluationScope({ ctx: stubProjectContext('/x'), args: ['--plan', '03-01', '--max-commits', value] });
    assert.match(verdict('0').failure.message, /--max-commits must be an integer from 1 to 1000/);
    assert.match(verdict('1001').failure.message, /--max-commits must be an integer from 1 to 1000/);
    assert.equal(verdict('1').failure, undefined);
    assert.equal(verdict('1000').failure, undefined);
  });
});

describe('resolveEvaluationScope — limits at limit-1, limit and limit+1', { skip }, () => {
  test('[boundary] the id chunk size never changes the answer (chunk 2/3/4 over 3 task commits; 1 is clamped to 2)', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/noise.js', 'fix: noise');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    const c = commit(repo, 'src/c.js', 'feat(03-01): c');
    summarize(repo, [a, b, c]);
    const at = (shaChunk) => {
      const scope = phase3(repo, { shaChunk });
      return { files: scope.files, outside: scope.outsideUnion, shas: scope.commits.map((x) => x.sha) };
    };
    const expected = { files: ['src/a.js', 'src/b.js', 'src/c.js'], outside: ['other/noise.js'], shas: [a, b, c] };
    assert.deepEqual(at(2), expected, 'limit-1: the task commits span two chunks');
    assert.deepEqual(at(3), expected, 'limit: exactly one chunk');
    assert.deepEqual(at(4), expected, 'limit+1: one chunk with room to spare');
    assert.deepEqual(at(1), expected, 'a chunk of one is clamped to two — it would never shrink the tip reduction');
  });

  test('[boundary] the pathspec cap: 19 and 20 pass through; 21 is refused, not truncated', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const run = (count) => {
      const spy = spyFossil();
      const specs = Array.from({ length: count }, (_, i) => `src/p${i}/`);
      return { scope: plan(repo, '03-01', { pathspecs: specs, commitsOnly: true, execFossil: spy }), calls: spy.calls };
    };
    assert.equal(run(19).scope.status, 'resolved');
    assert.equal(run(20).scope.status, 'resolved');
    const over = run(21);
    assert.equal(over.scope.status, 'unresolvable');
    assert.equal(over.scope.reason, 'too-many-pathspecs');
    assert.ok(!over.calls.some((args) => isSql(args, 'ORDER BY e.mtime DESC')), 'no history walk was issued with a truncated filter list');
  });

  test('[boundary] maxCommits is clamped to 1..1000 by one helper', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'src/b.js', 'feat(03-01): b');
    const count = (maxCommits) => plan(repo, '03-01', { maxCommits, commitsOnly: true }).commits.length;
    assert.deepEqual([count(0), count(1), count(5000)], [1, 1, 2]);
  });
});

describe('resolveEvaluationScope — a hung fossil is unresolvable on EVERY call path, never "unreachable"', { skip }, () => {
  test('[negative] a timeout in the ancestry walk', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = phase3(repo, { execFossil: spyFossil((args) => (isSql(args, 'RECURSIVE anc(') ? TIMED_OUT : undefined)) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'fossil-timeout');
    assert.deepEqual(scope.unreachable, []);
  });

  test('[negative] a timeout resolving the task commit ids', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = phase3(repo, { execFossil: spyFossil((args) => (isSql(args, 'WITH p(v)') ? TIMED_OUT : undefined)) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'fossil-timeout');
    assert.deepEqual(scope.unreachable, []);
  });

  test('[negative] a timeout finding the milestone tag', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const scope = plan(repo, '03-01', { milestoneBound: true, execFossil: spyFossil((args) => (isSql(args, 'tagxref') ? TIMED_OUT : undefined)) });
    assert.equal(scope.status, 'unresolvable');
    assert.equal(scope.reason, 'fossil-timeout');
  });

  test('[control] a plain "not an ancestor" is still named unreachable, so the distinction can fail', () => {
    const repo = makeRepo();
    branch(repo, 'side');
    const side = commit(repo, 'src/side.js', 'feat(03-01): side only');
    update(repo, 'trunk');
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a, side]);
    assert.deepEqual(phase3(repo).unreachable, [side]);
  });

  test('[negative] an ambiguous short id is named unreachable, and does not poison the phase', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const ambiguous = 'abcdef0';
    // Two check-ins answering one prefix: the prefix query reports both.
    const spy = (args, opts) => {
      const real = realExecFossil(args, opts);
      if (!isSql(args, 'WITH p(v)')) return real;
      const hex = (text) => Buffer.from(text, 'utf8').toString('hex').toUpperCase();
      const fake = (n) => `${hex(ambiguous)}.${hex(`${ambiguous}${String(n).repeat(57)}`)}\n`;
      return { ...real, stdout: `${real.stdout}\n${fake(1)}${fake(2)}` };
    };
    write(repo.dir, `${PHASE_DIR}/03-02-SUMMARY.md`, `## Task Commits\n\n1. **Task 1: x** - \`${ambiguous}\`\n\n## Next\n`);
    const scope = phase3(repo, { execFossil: spy });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.unreachable, [ambiguous]);
    assert.deepEqual(scope.files, ['src/a.js']);
  });
});

describe('resolveEvaluationScope — what a scope says when it finds little', { skip }, () => {
  test('[negative] no matching commits is a resolved "none" with a reason, not an unread scope', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(09-09): another plan');
    for (const options of [{}, { commitsOnly: true }]) {
      const scope = plan(repo, '03-01', options);
      assert.equal(scope.status, 'resolved');
      assert.equal(scope.reason, 'no-matching-commits');
      assert.deepEqual(scope.commits, []);
    }
    assert.equal(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'quick', id: 'nope-123' }).reason, 'no-matching-commits');
  });

  test('[negative] commits whose every path is excluded are an empty scope that says so', () => {
    const repo = makeRepo();
    commit(repo, `${PHASE_DIR}/03-01-NOTES.md`, 'docs(03-01): notes only');
    const scope = plan(repo, '03-01');
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.reason, 'empty-after-exclusions');
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] `since` removing every task commit is not "unreachable"', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a]);
    const scope = phase3(repo, { since: a });
    assert.equal(scope.status, 'degraded');
    assert.equal(scope.reason, 'no-task-commits-since');
  });

  test('[boundary] a phase directory that arrived with the first check-in still includes that check-in\'s files', () => {
    const fixture = createFossilRepo({ prefix: 'gsd-scope-root-', commit: false });
    fixtures.push(fixture);
    write(fixture.main, `${PHASE_DIR}/03-CONTEXT.md`, 'context\n');
    write(fixture.main, 'src/root.js', 'root\n');
    commitAll(fixture, 'feat(03-01): everything in the first check-in', [`${PHASE_DIR}/03-CONTEXT.md`, 'src/root.js']);
    const scope = resolveEvaluationScope(resolveProjectContext(fixture.main), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'degraded');
    assert.deepEqual(scope.files, ['src/root.js']);
  });
});

describe('check evaluation-scope — the CLI surface for a coded plan id (#5271)', { skip }, () => {
  const { runTools } = require('./helpers/gsd-tools-cli.cjs');

  function codedRepo(code = 'PRJ') {
    const repo = makeRepo({ deferScaffold: true });
    commit(repo, '.planning/config.json', 'docs(config): set project_code', JSON.stringify({ project_code: code }));
    return repo;
  }

  test('a coded id resolves the plan\'s commits and exits 0', () => {
    const repo = codedRepo();
    commit(repo, 'src/coded.js', 'feat(01-01): bare spelling, what the executor writes');
    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-01', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, `expected exit 0, got ${res.exitCode}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'resolved');
    assert.equal(payload.reason, null);
    assert.deepEqual(payload.commits.map((c) => c.subject), ['feat(01-01): bare spelling, what the executor writes']);
  });

  test('a coded id with no commits is ADVISORY at exit 0, not a silent pass', () => {
    const repo = codedRepo();
    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-09', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, `an empty-but-resolved scope is not a failure, got ${res.exitCode}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'resolved');
    assert.equal(payload.reason, 'no-matching-commits');
    assert.equal(evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--plan', 'PRJ-01-09'] }).outcome, 'advisory');
  });

  test('a differently-cased id than the configured code stays LITERAL at the CLI', () => {
    const repo = codedRepo('prj');
    commit(repo, 'src/bare.js', 'feat(01-01): still resolvable by its bare spelling');
    const res = runTools(['check', 'evaluation-scope', '--plan', 'PRJ-01-01', '--raw'], repo.dir);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).reason, 'no-matching-commits');
  });
});

describe('qualifiedPlanSubjectPattern — one builder for every plan-id spelling (#5271, #5177)', () => {
  // The bare id, the id carrying the configured project code and the workstream-qualified id that
  // #5177 proposes (`<ws>-<phase>-<plan>`) are three spellings of one grammar. planSubjectPattern
  // must build the first two through the shared builder; the third has no resolver yet, so it is
  // driven through the same builder that resolver would call. If planSubjectPattern stops routing
  // through it, or the builder changes shape for one spelling, the equalities below fail.
  const fragmentOf = (bareId) => {
    const m = /^\^\[a-z\]\+\\\((.*)\\\)!\?:$/.exec(planSubjectPattern(bareId));
    assert.ok(m, `bare pattern for ${bareId} has the subject shape`);
    return m[1];
  };
  const PLAN_NUMBER = fc.integer({ min: 1, max: 120 }).map((n) => String(n).padStart(2, '0'));
  // A workstream name is a path segment: no `/`, `\` or `..`, and it may carry `.` and `-`.
  const WORKSTREAM = fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}(\.[a-z0-9]{1,3})?$/);

  test('the bare and coded ids are built by the shared builder', () => {
    assert.equal(planSubjectPattern('01-01'), qualifiedPlanSubjectPattern('0*1-0*1'));
    assert.equal(planSubjectPattern('PRJ-01-01', 'PRJ'), qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ'));
  });

  test('the qualifier group is a real POSIX-ERE capture group and is escaped', () => {
    assert.equal(qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ'), '^[a-z]+\\((PRJ-)?0*1-0*1\\)!?:');
    assert.equal(qualifiedPlanSubjectPattern('0*1-0*1', 'ws.b'), '^[a-z]+\\((ws\\.b-)?0*1-0*1\\)!?:');
    assert.ok(!qualifiedPlanSubjectPattern('0*1-0*1', 'PRJ').includes('(?:'), 'no non-capturing group on the git side');
  });

  test('[property] bare, coded and workstream-qualified spellings resolve the same plan', () => {
    fc.assert(fc.property(PLAN_NUMBER, PLAN_NUMBER, WORKSTREAM, (phase, plan, ws) => {
      const bare = `${phase}-${plan}`;
      const fragment = fragmentOf(bare);
      const coded = planSubjectPattern(`PRJ-${bare}`, 'PRJ');
      assert.equal(coded, qualifiedPlanSubjectPattern(fragment, 'PRJ'), 'coded id goes through the builder');
      const codedRe = new RegExp(coded);
      const wsRe = new RegExp(qualifiedPlanSubjectPattern(fragment, ws));
      for (const re of [codedRe, wsRe]) {
        assert.ok(re.test(`feat(${bare}): bare spelling`), `${re} accepts the bare spelling`);
        assert.ok(!re.test(`feat(${phase}-${plan}0): x`), `${re} rejects a longer plan number`);
      }
      assert.ok(codedRe.test(`fix(PRJ-${bare})!: coded`), 'coded spelling accepted');
      assert.ok(wsRe.test(`fix(${ws}-${bare})!: qualified`), 'workstream-qualified spelling accepted');
      assert.ok(!wsRe.test(`feat(zz${ws}-${bare}): other workstream`), 'another workstream is rejected');
      if (ws.includes('.')) {
        assert.ok(!wsRe.test(`feat(${ws.replace('.', 'X')}-${bare}): x`), 'a `.` in the name is literal');
      }
    }), { numRuns: 100 });
  });

  test('a workstream-qualified pattern from the builder resolves through a real history', { skip }, () => {
    const repo = makeRepo();
    commit(repo, 'src/b.js', 'feat(ws.b-01-01): qualified spelling');
    commit(repo, 'src/bare.js', 'feat(01-01): bare spelling');
    commit(repo, 'src/a.js', 'feat(wsXb-01-01): another workstream');
    const re = new RegExp(qualifiedPlanSubjectPattern('0*1-0*1', 'ws.b'));
    const subjects = plan(repo, '01-01', { allBranches: false, commitsOnly: true }).commits.map((c) => c.subject);
    assert.deepEqual(subjects, ['feat(01-01): bare spelling']);
    assert.deepEqual(['feat(ws.b-01-01): qualified spelling', 'feat(01-01): bare spelling', 'feat(wsXb-01-01): another workstream'].filter((s) => re.test(s)).sort(),
      ['feat(01-01): bare spelling', 'feat(ws.b-01-01): qualified spelling']);
  });
});

describe('extractTaskCommitRefs — TDD task shapes (#6215)', () => {
  const section = (...rows) => `# Summary\n\n## Task Commits\n\n${rows.join('\n')}\n\n## Next\n`;

  test('[regression] a qualifier between the task number and the colon is read', () => {
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1 (tracer): b** - `aaaaaaa`')), ['aaaaaaa']);
    assert.deepEqual(extractTaskCommitRefs(section('- **Task 2 RED:** `bbbbbbb`')), ['bbbbbbb']);
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 3 GREEN: c** - `ccccccc`')), ['ccccccc']);
  });

  test('[regression] sub-bullets nested under a task row belong to the row', () => {
    const doc = section(
      '1. **Task 1: b**',
      '   - RED `1111111` test(01-02): failing test',
      '   - GREEN `2222222` feat(01-02): implementation',
      '2. **Task 2: c** - `3333333`',
    );
    assert.deepEqual(extractTaskCommitRefs(doc), ['1111111', '2222222', '3333333']);
  });

  test('[boundary] a sub-bullet is read only directly under a task row and only when nested deeper than it', () => {
    // a list item at the row's own depth is a sibling, not a continuation
    assert.deepEqual(extractTaskCommitRefs(section('- **Task 1: b**', '- RED `1111111`')), []);
    // a blank line ends the row's continuation
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '', '   - RED `1111111`')), []);
    // a nested item under a line that is not a task row is prose, not a commit
    assert.deepEqual(extractTaskCommitRefs(section('Notes', '   - RED `1111111`')), []);
    // prose on the row itself before the closing bold, and the plan-metadata line, stay unread
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: see `9999999`**', '**Plan metadata:** `8888888`')), []);
  });

  test('[property] any mix of row shapes yields exactly the generated ids, in document order', () => {
    const sha = fc.stringMatching(/^[0-9a-f]{7,12}$/);
    const rowShape = fc.record({
      marker: fc.constantFrom('1. ', '- ', '* ', ''),
      qualifier: fc.constantFrom('', ' (tracer)', ' RED', ' GREEN'),
      inline: fc.option(sha, { nil: null }),
      nested: fc.array(sha, { maxLength: 3 }),
    });
    fc.assert(fc.property(fc.array(rowShape, { minLength: 1, maxLength: 5 }), (rows) => {
      const expected = [];
      const lines = rows.map((row, i) => {
        const out = [`${row.marker}**Task ${i + 1}${row.qualifier}: work**${row.inline ? ` - \`${row.inline}\`` : ''}`];
        if (row.inline) expected.push(row.inline);
        for (const nested of row.nested) { out.push(`    - RED \`${nested}\` test`); expected.push(nested); }
        return out.join('\n');
      });
      assert.deepEqual(extractTaskCommitRefs(section(...lines)), expected);
    }), { numRuns: 100 });
  });

  test('[regression] a wrapped description line between a task row and its sub-bullets keeps the row open', () => {
    const doc = section('1. **Task 1: b**', '   wrapped description line', '   - RED `1111111`', '   - GREEN `2222222`');
    assert.deepEqual(extractTaskCommitRefs(doc), ['1111111', '2222222']);
  });

  test('[boundary] only the first nested level is read; metadata and deeper items are not task commits', () => {
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '   - RED `1111111`', '     - reverted by `deadbee`')), ['1111111']);
    assert.deepEqual(extractTaskCommitRefs(section('1. **Task 1: b**', '   - RED `1111111`', '   - **Plan metadata:** `8888888`')), ['1111111']);
  });

  test('[boundary] indentation compares in columns: a tab-indented sub-bullet under a 4-space row is nested', () => {
    assert.deepEqual(extractTaskCommitRefs(section('  - **Task 1: b**', '\t- RED `1111111`')), ['1111111']);
    assert.deepEqual(extractTaskCommitRefs(section('\t- **Task 1: b**', '    - RED `1111111`')), []);
  });

  test('[property] noise between a row and its sub-bullets never adds an id and never hides one', () => {
    const sha = fc.stringMatching(/^[0-9a-f]{7,12}$/);
    const noise = fc.constantFrom('   wrapped prose', '   more prose with no id', '     deeper prose');
    fc.assert(fc.property(fc.array(fc.record({ id: sha, before: fc.array(noise, { maxLength: 2 }) }), { minLength: 1, maxLength: 4 }), (items) => {
      const lines = ['1. **Task 1: b**'];
      for (const item of items) lines.push(...item.before, `   - RED \`${item.id}\``);
      assert.deepEqual(extractTaskCommitRefs(section(...lines)), items.map((item) => item.id));
    }), { numRuns: 100 });
  });
});

describe('resolveEvaluationScope — TDD rows and unparsed SUMMARYs (#6215)', { skip }, () => {
  test('[boundary] long digit and whitespace runs in a Task Commits section are rows of no id, not a hang or a read', () => {
    for (const noise of ['**Task 1' + '1'.repeat(50000), ' '.repeat(50000) + 'x']) {
      assert.deepEqual(extractTaskCommitRefs(`## Task Commits\n\n${noise}\n`), []);
    }
  });

  test('[regression] a SUMMARY with one readable row and one unreadable row is named, not partly dropped', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    commit(repo, `${PHASE_DIR}/03-01-SUMMARY.md`, 'docs(03-01): summary', `# Summary\n\n## Task Commits\n\n1. **Task 1: a** - \`${a}\`\n2. **Task 2 - tracer**\n   - GREEN \`${b}\`\n\n## Next\n`);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.unparsedSummaries, ['03-01-SUMMARY.md']);
  });

  /** A phase with plan 01 in the canonical shape and plan 02 written with `body` as its Task Commits section. */
  function twoPlanPhase(secondSection) {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    const red = commit(repo, 'src/b.test.js', 'test(03-02): red b');
    const green = commit(repo, 'src/b.js', 'feat(03-02): green b');
    summarize(repo, [a], '03-01-SUMMARY.md');
    commit(repo, `${PHASE_DIR}/03-02-SUMMARY.md`, 'docs(03-02): summary', `# Summary\n\n## Task Commits\n\n${secondSection({ red, green })}\n\n## Next\n`);
    return repo;
  }

  test('[regression] a TDD plan written with sub-bullets contributes its files and is not reported', () => {
    const repo = twoPlanPhase(({ red, green }) => `1. **Task 1 (tracer): b**\n   - RED \`${red}\` test\n   - GREEN \`${green}\` feat`);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.source, 'task-commits');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js', 'src/b.test.js']);
    assert.deepEqual(scope.unparsedSummaries, []);
  });

  test('[regression] a SUMMARY whose Task Commits section yields no id is named, never silently dropped', () => {
    const repo = twoPlanPhase(({ red, green }) => `- Task one: \`${red}\` and \`${green}\``);
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/a.js']);
    assert.deepEqual(scope.unparsedSummaries, ['03-02-SUMMARY.md']);
  });

  test('[boundary] a SUMMARY with no Task Commits section is not reported; canonical rows are not reported', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    summarize(repo, [a], '03-01-SUMMARY.md');
    commit(repo, `${PHASE_DIR}/03-02-SUMMARY.md`, 'docs(03-02): summary', '# Summary\n\nNo commits for this plan.\n');
    const scope = resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'phase', phase: '3' });
    assert.deepEqual(scope.unparsedSummaries, []);
    assert.deepEqual(scope.files, ['src/a.js']);
  });

  test('[independence] plan and quick units carry an empty unparsedSummaries', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    assert.deepEqual(resolveEvaluationScope(resolveProjectContext(repo.dir), { kind: 'plan', planId: '03-01' }).unparsedSummaries, []);
  });
});
