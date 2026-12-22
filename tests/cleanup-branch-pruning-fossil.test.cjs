'use strict';

// /gsd-cleanup closes merged executor branches (#40, Fossil port): runs the shipped prune_local_branches bash block of
// cleanup.md against a real Fossil repository and checks that only open gsd/* branches fully merged into the default
// branch are closed, never the default branch, the current branch, or an unmerged branch, and that a closed branch
// keeps its check-ins (closed, never deleted).

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, openCheckout, fossilOrThrow } = require('./helpers/fossil-repo.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const GSD_TOOLS = path.join(REPO_ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const WORKFLOW = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'cleanup.md');

function pruneScript() {
  const text = fs.readFileSync(WORKFLOW, 'utf8');
  const start = text.indexOf('<step name="prune_local_branches">');
  const step = text.slice(start, text.indexOf('</step>', start));
  const lines = splitLines(step);
  const open = lines.findIndex((l) => l.trim() === '```bash');
  const close = lines.findIndex((l, i) => i > open && l.trim() === '```');
  assert.ok(open !== -1 && close !== -1, 'prune_local_branches has a bash block');
  return lines.slice(open + 1, close).join('\n');
}

function openBranches(fixture) {
  return fossilOrThrow(fixture, ['branch', 'list']).split('\n').map((l) => l.replace(/^[* ]*/, '').trim()).filter(Boolean);
}

describe('cleanup prune_local_branches on a real Fossil repository', { skip: skipUnless('bash', 'fossil') }, () => {
  let fixture;
  let current;
  let mergedTip;
  let result;

  before(() => {
    fixture = createFossilRepo({ prefix: 'gsd-cleanup-prune-' });
    writeFile(fixture, '.planning/config.json', '{}\n');
    commitAll(fixture, 'planning', ['.planning/config.json']);
    // gsd/merged: one check-in, merged into trunk.
    writeFile(fixture, 'a.txt', 'a\n');
    mergedTip = commitAll(fixture, 'merged work', ['a.txt'], { branch: 'gsd/merged' });
    // gsd/current: merged too, but it is the branch the running checkout is on.
    fossilOrThrow(fixture, ['update', 'trunk']);
    writeFile(fixture, 'c.txt', 'c\n');
    commitAll(fixture, 'current work', ['c.txt'], { branch: 'gsd/current' });
    // gsd/unmerged: never merged.
    fossilOrThrow(fixture, ['update', 'trunk']);
    writeFile(fixture, 'u.txt', 'u\n');
    commitAll(fixture, 'unmerged work', ['u.txt'], { branch: 'gsd/unmerged' });
    // feature/merged: merged, but not an executor branch.
    fossilOrThrow(fixture, ['update', 'trunk']);
    writeFile(fixture, 'f.txt', 'f\n');
    commitAll(fixture, 'feature work', ['f.txt'], { branch: 'feature/merged' });
    fossilOrThrow(fixture, ['update', 'trunk']);
    for (const b of ['gsd/merged', 'gsd/current', 'feature/merged']) fossilOrThrow(fixture, ['merge', b]);
    fossilOrThrow(fixture, ['commit', '-m', 'merge', '--no-warnings', '--nosync']);
    current = openCheckout(fixture, 'current', 'gsd/current');

    const script = `gsd_run() { node "${GSD_TOOLS.replace(/\\/g, '/')}" "$@"; }\n${pruneScript()}\n`;
    const r = requireExited(runHook('-c', [script], {
      interpreter: 'bash',
      cwd: current,
      env: { ...process.env, FOSSIL_HOME: fixture.home, FOSSIL_USER: fixture.user },
    }), 'cleanup prune_local_branches');
    result = { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  });

  after(() => cleanupFossilRepo(fixture));

  test('the block runs cleanly', () => {
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  });

  test('a gsd/* branch merged into the default branch is closed', () => {
    assert.ok(!openBranches(fixture).includes('gsd/merged'), JSON.stringify(openBranches(fixture)));
  });

  test('a closed branch keeps its check-ins (closed, never deleted)', () => {
    assert.match(fossilOrThrow(fixture, ['info', mergedTip]), new RegExp(`^hash:\\s+${mergedTip.slice(0, 16)}`, 'm'));
    const closed = fossilOrThrow(fixture, ['branch', 'list', '--closed']).split('\n').map((l) => l.replace(/^[* ]*/, '').trim());
    assert.ok(closed.includes('gsd/merged'), JSON.stringify(closed));
  });

  test('an unmerged gsd/* branch stays open', () => {
    assert.ok(openBranches(fixture).includes('gsd/unmerged'));
  });

  test('the current branch stays open even when merged', () => {
    assert.ok(openBranches(fixture).includes('gsd/current'));
  });

  test('the default branch stays open', () => {
    assert.ok(openBranches(fixture).includes('trunk'));
  });

  test('a merged branch outside gsd/* stays open', () => {
    assert.ok(openBranches(fixture).includes('feature/merged'));
  });
});
