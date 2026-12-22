'use strict';

/**
 * Consumers of the evaluation-scope resolver (#5164, epic #5056, ADR-5057 §4): the two gates that
 * derived their own commit range (`ui-safety-gate`: `HEAD~1..HEAD`; `tdd-review-checkpoint`: a
 * repo-wide message grep) and the `check evaluation-scope` verb the workflows call. Real Fossil
 * fixtures; the verb is driven through the real CLI.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { computeUiSafetyGate, evaluateUiSafetyGate } = require('../gsd-core/bin/lib/gate-ui-safety.cjs');
const { evaluateEvaluationScope } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { evaluateTddReviewCheckpoint } = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');
const { evaluateDecisionCoverageVerify } = require('../gsd-core/bin/lib/gate-decision-coverage-verify.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const FOSSIL_SKIP = skipUnless('fossil');
const PHASE_DIR = '.planning/phases/03-dashboard';
const ROADMAP = [
  '# Roadmap', '', '## Milestone v1', '',
  '### Phase 3: Frontend dashboard UI components', '',
  '**Goal**: Ship the React frontend UI', '',
].join('\n');

// Fossil fixtures: the code under test (in-process and the CLI child, which inherits process.env)
// spawns fossil, so FOSSIL_HOME/FOSSIL_USER point at the newest fixture for the test's duration.
const fixtures = [];
let savedEnv = null;
afterEach(() => {
  if (savedEnv) {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv = null;
  }
  while (fixtures.length > 0) cleanupFossilRepo(fixtures.pop());
});

function write(dir, rel, content) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

function makeRepo({ plans = {} } = {}) {
  const fx = createFossilRepo({ prefix: 'gsd-scope-consumers-' });
  fixtures.push(fx);
  if (!savedEnv) savedEnv = { FOSSIL_HOME: process.env.FOSSIL_HOME, FOSSIL_USER: process.env.FOSSIL_USER };
  process.env.FOSSIL_HOME = fx.home;
  process.env.FOSSIL_USER = fx.user;
  const files = {
    '.planning/config.json': '{}',
    '.planning/ROADMAP.md': ROADMAP,
    [`${PHASE_DIR}/03-CONTEXT.md`]: 'context\n',
  };
  for (const [name, content] of Object.entries(plans)) files[`${PHASE_DIR}/${name}`] = content;
  for (const [rel, content] of Object.entries(files)) writeFile(fx, rel, content);
  commitAll(fx, 'docs(03): scaffold phase', Object.keys(files));
  return { dir: fx.main, fx };
}

function commit(repo, rel, message, opts = {}) {
  write(repo.dir, rel, `${rel}\n`);
  return commitAll(repo.fx, message, [rel], opts);
}

function summarize(repo, shas) {
  const rows = shas.map((sha, i) => `${i + 1}. **Task ${i + 1}: work** - \`${sha}\``).join('\n');
  const rel = `${PHASE_DIR}/03-01-SUMMARY.md`;
  write(repo.dir, rel, `# Summary\n\n## Task Commits\n\n${rows}\n\n## Next\n`);
  commitAll(repo.fx, 'docs(03-01): summary', [rel]);
}

describe('ui-safety-gate reads the phase\'s evaluation scope, not the last commit', { skip: FOSSIL_SKIP }, () => {
  test('[happy] a UI file in a task commit with no UI-SPEC blocks, however old the commit', () => {
    const repo = makeRepo();
    const ui = commit(repo, 'src/components/Panel.tsx', 'feat(03-01): panel');
    commit(repo, 'src/server.js', 'feat(03-01): server');
    commit(repo, 'docs/notes.md', 'docs: later note');
    summarize(repo, [ui]);
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.hasUiFiles, true);
    assert.equal(result.block, true);
    assert.equal(result.scopeStatus, undefined);
  });

  test('[regression] a UI file landed by an interleaved non-phase commit does not trip the gate', () => {
    const repo = makeRepo();
    const server = commit(repo, 'src/server.js', 'feat(03-01): server');
    commit(repo, 'src/components/Unrelated.tsx', 'fix(quick): somebody else');
    summarize(repo, [server]);
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.hasUiFiles, false);
    assert.equal(result.block, false);
  });

  test('[negative] a phase with no recorded task commits is reported degraded, never silently clean', () => {
    const repo = makeRepo();
    commit(repo, 'src/components/Panel.tsx', 'feat(03-01): panel');
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '3');
    assert.equal(result.scopeStatus, 'degraded');
    assert.equal(result.scopeReason, 'no-summary');
    assert.equal(result.hasUiFiles, true);
  });

  test('[negative] an unknown phase is reported unresolvable and does not block', () => {
    const repo = makeRepo();
    const result = computeUiSafetyGate(resolveProjectContext(repo.dir), '9');
    assert.equal(result.scopeStatus, 'unresolvable');
    assert.equal(result.scopeReason, 'phase-dir-not-found');
    assert.equal(result.block, false);
  });

  test('[negative] the verdict for an unreadable scope is `unreadable` — "could not look" is never a `pass`', () => {
    const repo = makeRepo();
    const unreadable = evaluateUiSafetyGate({ ctx: resolveProjectContext(repo.dir), args: ['9'] });
    assert.equal(unreadable.outcome, 'unreadable');
    assert.equal(unreadable.block, false);
    const read = evaluateUiSafetyGate({ ctx: resolveProjectContext(repo.dir), args: ['3'] });
    assert.equal(read.outcome, 'pass', 'a readable (here degraded) scope with no UI-SPEC need keeps the pass outcome');
  });
});

describe('tdd-review-checkpoint reads the plan\'s commits from this branch only', { skip: FOSSIL_SKIP }, () => {
  const tddPlan = '---\ntype: tdd\nphase: 3\nslug: 03-01\n---\n# Plan\n';

  function rowOf(repo) {
    const verdict = evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(repo.dir), args: ['3'] });
    return verdict.payload.rows[0];
  }

  test('[happy] RED and GREEN on this branch pass; REFACTOR is reported', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/a.test.js', 'test(03-01): red');
    commit(repo, 'src/a.js', 'feat(03-01): green');
    commit(repo, 'src/a2.js', 'refactor(3-1): tidy');
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green, row.refactor, row.status], [true, true, true, 'Pass']);
  });

  test('[regression] a RED commit that lives only on another branch does not satisfy the gate', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'src/a.js', 'feat(03-01): green');
    commit(repo, 'tests/a.test.js', 'test(03-01): red on a side branch', { branch: 'side' });
    fossilOrThrow(repo.fx, ['update', 'trunk']);
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green, row.status, row.missing], [false, true, 'FAIL', ['RED']]);
  });

  test('[boundary] a different plan\'s commits do not count (03-010 is not 03-01)', () => {
    const repo = makeRepo({ plans: { '03-01-PLAN.md': tddPlan } });
    commit(repo, 'tests/b.test.js', 'test(03-010): not this plan');
    commit(repo, 'src/b.js', 'feat(03-010): not this plan');
    const row = rowOf(repo);
    assert.deepEqual([row.red, row.green], [false, false]);
  });
});

describe('decision-coverage-verify reads the phase\'s own commit messages', { skip: FOSSIL_SKIP }, () => {
  function verify(repo) {
    return evaluateDecisionCoverageVerify({ ctx: resolveProjectContext(repo.dir), args: [PHASE_DIR, `${PHASE_DIR}/03-CONTEXT.md`] });
  }

  test('[regression] a decision honored only by an interleaved non-phase commit message is not honored', () => {
    const repo = makeRepo();
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, '## Decisions\n\n- **D-01:** Use sqlite for the zebra cache\n');
    commitAll(repo.fx, 'docs(03): context', [`${PHASE_DIR}/03-CONTEXT.md`]);
    const own = commit(repo, 'src/a.js', 'feat(03-01): add the cache layer');
    commit(repo, 'src/z.js', 'fix(quick): use sqlite for the zebra cache');
    summarize(repo, [own]);
    const payload = verify(repo).payload;
    assert.equal(payload.honored, 0, JSON.stringify(payload));
  });

  test('[happy] a decision honored by one of the phase\'s own commit messages is honored', () => {
    const repo = makeRepo();
    write(repo.dir, `${PHASE_DIR}/03-CONTEXT.md`, '## Decisions\n\n- **D-01:** Use sqlite for the zebra cache\n');
    commitAll(repo.fx, 'docs(03): context', [`${PHASE_DIR}/03-CONTEXT.md`]);
    const own = commit(repo, 'src/a.js', 'feat(03-01): use sqlite for the zebra cache');
    summarize(repo, [own]);
    assert.equal(verify(repo).payload.honored, 1);
  });
});

describe('`check evaluation-scope` through the CLI', { skip: FOSSIL_SKIP }, () => {
  test('[happy] prints the scope as JSON; files are the union, the interleaved file is named', () => {
    const repo = makeRepo();
    const a = commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'other/n.js', 'fix: noise');
    const b = commit(repo, 'src/b.js', 'feat(03-01): b');
    summarize(repo, [a, b]);
    const result = runTools(['check', 'evaluation-scope', '--phase', '3', '--raw'], repo.dir);
    assert.equal(result.exitCode, 0, result.stderr);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.status, 'resolved');
    assert.deepEqual(scope.files, ['src/a.js', 'src/b.js']);
    assert.deepEqual(scope.outsideUnion, ['other/n.js']);
  });

  test('[happy] a plan unit with --commits-only and --max-commits', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    commit(repo, 'src/b.js', 'test(03-01): b');
    const result = runTools(['check', 'evaluation-scope', '--plan', '03-01', '--commits-only', '--max-commits', '1', '--raw'], repo.dir);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.commits.length, 1);
    assert.deepEqual(scope.files, []);
  });

  test('[negative] an unresolvable scope exits UNAVAILABLE (69) and still prints the JSON with the reason (#5170)', () => {
    const repo = makeRepo();
    const result = runTools(['check', 'evaluation-scope', '--phase', '9', '--raw'], repo.dir);
    assert.equal(result.exitCode, 69, result.stderr);
    const scope = JSON.parse(result.stdout);
    assert.equal(scope.status, 'unresolvable');
    assert.equal(typeof scope.reason, 'string');
    assert.deepEqual(scope, JSON.parse(JSON.stringify(evaluateEvaluationScope({ ctx: resolveProjectContext(repo.dir), args: ['--phase', '9'] }).payload)));
  });

  test('[independence] a degraded scope is a delivered answer: exit 0', () => {
    const repo = makeRepo();
    commit(repo, 'src/a.js', 'feat(03-01): a');
    const result = runTools(['check', 'evaluation-scope', '--phase', '3', '--raw'], repo.dir);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'degraded');
  });

  test('[negative] invalid arguments fail with a usage error naming the problem', () => {
    const repo = makeRepo();
    const none = runTools(['check', 'evaluation-scope', '--raw'], repo.dir);
    assert.notEqual(none.exitCode, 0);
    assert.match(none.stderr, /exactly one of --phase/);
    const bad = runTools(['check', 'evaluation-scope', '--phase', '3', '--max-commits', '0', '--raw'], repo.dir);
    assert.notEqual(bad.exitCode, 0);
    assert.match(bad.stderr, /--max-commits must be an integer/);
  });

  test('[independence] the unknown-verb error lists the new verb', () => {
    const repo = makeRepo();
    const result = runTools(['check', 'no-such-verb', '--raw'], repo.dir);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /decision-coverage-verify, evaluation-scope, gap-analysis-plan-post/);
  });
});
