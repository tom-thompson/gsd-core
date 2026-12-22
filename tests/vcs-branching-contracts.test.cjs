'use strict';

/**
 * Workflow contracts for branching on a Fossil project, rebuilt after the git-era
 * base-branch test file was retired:
 *
 *   (a) execute-phase `handle_branching` (#2916): init reports `vcs.branching_strategy`, and the
 *       step's bash block forks a NEW phase branch off the configured base branch
 *       (`vcs.base_branch`) — not off the check-in the main checkout happens to be on — and
 *       reuses an existing branch as-is.
 *   (b) the gsd-executor step-0 protected-branch guard: its IS_PROTECTED lines answer from
 *       `vcs.protected_branches`, so a listed branch refuses and an unlisted one passes.
 *
 * Behavioral: the real fenced bash is lifted from the Markdown and run with bash against a real
 * Fossil repository and the real gsd-tools. No source text is searched for substrings beyond
 * locating the block.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readFileNormalized, createTempDir, cleanup } = require('./helpers.cjs');
const { createFossilRepo, cleanupFossilRepo, fossilOrThrow, writeFile, commitAll } = require('./helpers/fossil-repo.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const ROOT = path.join(__dirname, '..');
const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const EXECUTE_PHASE_MD = path.join(ROOT, 'gsd-core', 'workflows', 'execute-phase.md');
const EXECUTOR_MD = path.join(ROOT, 'agents', 'gsd-executor.md');

const skip = skipUnless('fossil', 'bash');

function lines(file) {
  return readFileNormalized(file).split('\n');
}

/** The single ```bash fence inside `<step name="handle_branching">`. */
function handleBranchingBlock() {
  const all = lines(EXECUTE_PHASE_MD);
  const start = all.findIndex((l) => l.startsWith('<step name="handle_branching">'));
  assert.notEqual(start, -1, 'execute-phase.md has a handle_branching step');
  const end = all.findIndex((l, i) => i > start && l.startsWith('</step>'));
  const body = all.slice(start, end);
  const open = body.findIndex((l) => /^```bash\s*$/.test(l));
  const close = body.findIndex((l, i) => i > open && /^```\s*$/.test(l));
  assert.ok(open !== -1 && close > open, 'handle_branching carries one bash block');
  return body.slice(open + 1, close).join('\n');
}

/** The executor's step-0 IS_PROTECTED lines (query + fallback), as an executable fragment. */
function executorProtectedFragment() {
  const all = lines(EXECUTOR_MD);
  const from = all.findIndex((l) => l.startsWith('IS_PROTECTED=$(gsd_run '));
  const to = all.findIndex((l, i) => i > from && l.startsWith('if [ "$IS_PROTECTED" != "false" ]'));
  assert.ok(from !== -1 && to > from, 'executor step 0 carries the IS_PROTECTED query and fallback');
  return all.slice(from, to).join('\n');
}

function writeConfig(fx, vcsConfig) {
  fs.mkdirSync(path.join(fx.main, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(fx.main, '.planning', 'config.json'), JSON.stringify({ vcs: vcsConfig }));
}

function runBash(fx, script) {
  const dir = createTempDir('gsd-vcs-branching-');
  const scriptPath = path.join(dir, 'step.sh');
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\nset -uo pipefail\ngsd_run() { node "${GSD_TOOLS.replace(/\\/g, '/')}" "$@"; }\n${script}\n`, { mode: 0o755 });
  try {
    return runHook(scriptPath, [], {
      interpreter: 'bash',
      cwd: fx.main,
      env: { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, CLAUDE_ENV_FILE: '' },
      timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
  } finally {
    cleanup(dir);
  }
}

function currentBranch(fx) {
  const info = fossilOrThrow(fx, ['info']);
  const tags = /^tags:\s*(.+)$/m.exec(info);
  return tags ? tags[1].split(',')[0].trim() : '';
}

function tipOf(fx, name) {
  return /^hash:\s*([0-9a-f]+)/m.exec(fossilOrThrow(fx, ['info', name]))[1];
}

function parentOfCurrent(fx) {
  return /^parent:\s*([0-9a-f]+)/m.exec(fossilOrThrow(fx, ['info']))[1];
}

describe('(a) execute-phase handle_branching on Fossil (#2916)', { skip }, () => {
  test('init reports the branching strategy from vcs.branching_strategy', () => {
    const fx = createFossilRepo({ prefix: 'gsd-vcs-branching-' });
    try {
      writeConfig(fx, { branching_strategy: 'phase' });
      const r = runBash(fx, 'gsd_run query init.execute-phase 1');
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).branching_strategy, 'phase');
    } finally { cleanupFossilRepo(fx); }
  });

  test('a new phase branch forks from the vcs.base_branch tip, not from the current check-in', () => {
    const fx = createFossilRepo({ prefix: 'gsd-vcs-branching-' });
    try {
      // develop: the configured base, one check-in ahead of trunk.
      fossilOrThrow(fx, ['branch', 'new', 'develop', 'trunk', '--nosync']);
      fossilOrThrow(fx, ['update', 'develop']);
      writeFile(fx, 'develop.txt', 'base\n');
      commitAll(fx, 'develop work', ['develop.txt']);
      const developTip = tipOf(fx, 'develop');
      // The main checkout sits on an unrelated branch with its own check-in (#2916's compounding case).
      fossilOrThrow(fx, ['branch', 'new', 'previous-phase', 'trunk', '--nosync']);
      fossilOrThrow(fx, ['update', 'previous-phase']);
      writeFile(fx, 'previous.txt', 'stale\n');
      commitAll(fx, 'previous phase work', ['previous.txt']);
      writeConfig(fx, { branching_strategy: 'phase', base_branch: 'develop' });

      const r = runBash(fx, `BRANCH_NAME=gsd/phase-02-next\n${handleBranchingBlock()}`);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(currentBranch(fx), 'gsd/phase-02-next');
      // `fossil branch new` makes the branch's first check-in on top of the base tip.
      assert.equal(parentOfCurrent(fx), developTip);
      assert.ok(fs.existsSync(path.join(fx.main, 'develop.txt')), 'the base branch content is present');
      assert.ok(!fs.existsSync(path.join(fx.main, 'previous.txt')), 'the previous check-in is not carried over');
    } finally { cleanupFossilRepo(fx); }
  });

  test('an existing phase branch is reused as-is', () => {
    const fx = createFossilRepo({ prefix: 'gsd-vcs-branching-' });
    try {
      fossilOrThrow(fx, ['branch', 'new', 'gsd/phase-03-x', 'trunk', '--nosync']);
      fossilOrThrow(fx, ['update', 'gsd/phase-03-x']);
      writeFile(fx, 'phase.txt', 'mine\n');
      commitAll(fx, 'phase work', ['phase.txt']);
      const phaseTip = tipOf(fx, 'gsd/phase-03-x');
      fossilOrThrow(fx, ['update', 'trunk']);
      writeConfig(fx, { branching_strategy: 'phase' });

      const r = runBash(fx, `BRANCH_NAME=gsd/phase-03-x\n${handleBranchingBlock()}`);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(currentBranch(fx), 'gsd/phase-03-x');
      assert.equal(tipOf(fx, 'current'), phaseTip, 'no new check-in: the branch is reused, not recreated');
    } finally { cleanupFossilRepo(fx); }
  });
});

describe('(b) gsd-executor protected-branch guard reads vcs.protected_branches', { skip }, () => {
  function answer(fx, branch) {
    const r = runBash(fx, `ACTUAL_BRANCH="${branch}"\n${executorProtectedFragment()}\nprintf '%s' "$IS_PROTECTED"`);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  }

  test('a branch listed in vcs.protected_branches is protected; an unlisted feature branch is not', () => {
    const fx = createFossilRepo({ prefix: 'gsd-vcs-branching-' });
    try {
      writeConfig(fx, { protected_branches: ['release-candidate'] });
      assert.equal(answer(fx, 'release-candidate'), 'true');
      assert.equal(answer(fx, 'gsd/phase-01-feature'), 'false');
    } finally { cleanupFossilRepo(fx); }
  });

  test('the default branch is protected unless vcs.allow_default_branch_commits is true', () => {
    const fx = createFossilRepo({ prefix: 'gsd-vcs-branching-' });
    try {
      writeConfig(fx, {});
      assert.equal(answer(fx, 'trunk'), 'true');
      writeConfig(fx, { allow_default_branch_commits: true });
      assert.equal(answer(fx, 'trunk'), 'false');
    } finally { cleanupFossilRepo(fx); }
  });
});
