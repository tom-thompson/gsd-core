/**
 * Quick task branching tests
 *
 * Validates that /gsd-quick exposes branch_name from init and that the Step 2.5
 * "Handle quick-task branching" block:
 *   1. Reuses an existing branch as-is (no update onto another tip).
 *   2. When the branch does not exist, creates it from the tip of the project's
 *      default branch — never off the previous task's check-in (#2916).
 *
 * Assertions are behavioral (run the bash block in a fixture Fossil repository
 * and inspect its state) and structural (parse the markdown for the step's bash
 * block). No `.includes()` / regex grepping of raw markdown content — see
 * CONTRIBUTING.md "no-source-grep" testing standard.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanup, readFileNormalized } = require('./helpers.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS, SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const FOSSIL_SKIP = skipUnless('fossil');

const QUICK_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');

/**
 * Structurally extract the bash code under the "Step 2.5: Handle quick-task
 * branching" heading. We:
 *   1. Locate the Step 2.5 heading.
 *   2. Find the next horizontal rule (`---`) that ends the section.
 *   3. Concatenate every fenced ```bash block in between.
 *
 * No `.includes()` content checks — fenced code blocks are parsed the same way
 * a markdown parser would.
 */
function extractStep25Bash() {
  const content = readFileNormalized(QUICK_PATH);
  const lines = content.split('\n');

  let start = -1;
  let end = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (start === -1 && /^\*\*Step 2\.5:\s*Handle quick-task branching\*\*\s*$/.test(lines[i])) {
      start = i + 1;
    } else if (start !== -1 && /^---\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (start === -1) {
    throw new Error('quick.md does not contain a "Step 2.5: Handle quick-task branching" section');
  }
  if (end === -1) end = lines.length;

  const bashBlocks = [];
  let inBash = false;
  let buffer = [];
  for (let i = start; i < end; i += 1) {
    const line = lines[i];
    if (!inBash && /^```bash\s*$/.test(line)) {
      inBash = true;
      buffer = [];
      continue;
    }
    if (inBash && /^```\s*$/.test(line)) {
      bashBlocks.push(buffer.join('\n'));
      inBash = false;
      continue;
    }
    if (inBash) buffer.push(line);
  }
  if (bashBlocks.length === 0) {
    throw new Error('Step 2.5 contains no ```bash code blocks to execute');
  }
  return bashBlocks.join('\n');
}

const envOf = (fx) => ({ ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, GSD_TOOLS_TEST: TOOLS });

/** `gsd-tools vcs <op> --raw` in the fixture's checkout. */
function vcs(fx, ...args) {
  const r = spawnSync(process.execPath, [TOOLS, 'vcs', ...args, '--raw'], { cwd: fx.main, encoding: 'utf8', env: envOf(fx), timeout: SEAM_DEFAULT_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`vcs ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** The full id of the parent of check-in `rev`. */
function parentOf(fx, rev) {
  const m = /^parent:\s*([0-9a-f]+)/m.exec(fossilOrThrow(fx, ['info', rev]));
  return m ? vcs(fx, 'resolve', m[1]) : '';
}

/**
 * Build a fixture: a Fossil repository whose default branch is `trunk` (or the
 * main-branch setting when `defaultBranch` differs), with a checked-out
 * previous-task branch carrying its own unmerged check-in — the #2916 scenario.
 */
function setupFixture(defaultBranch = 'trunk') {
  const fx = createFossilRepo({ prefix: 'gsd-quick-branching-' });
  if (defaultBranch !== 'trunk') {
    writeFile(fx, 'base.txt', 'base\n');
    commitAll(fx, 'start the default branch', ['base.txt'], { branch: defaultBranch });
    fossilOrThrow(fx, ['settings', 'main-branch', defaultBranch]);
  }
  writeFile(fx, 'prev.txt', 'prev work\n');
  commitAll(fx, 'prev quick task work', ['prev.txt'], { branch: 'quick/01-prev-task' });
  return { fx, defaultBranch };
}

function runStep(bash, fx, branchName) {
  // Write the script to a sibling tempdir, not inside the checkout — an extra
  // file there would steer the step into its uncommitted-changes path.
  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-quick-step-'));
  const scriptPath = path.join(scriptDir, 'step25.sh');
  const script = `#!/usr/bin/env bash\nset -uo pipefail\ngsd_run() { node "$GSD_TOOLS_TEST" "$@"; }\nbranch_name="${branchName}"\n${bash}\n`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  try {
    // A bash fan-out (several fossil and gsd-tools calls under one interpreter): the
    // HOOK_FANOUT_TIMEOUT_MS class (./helpers/timeouts.cjs), not a single-call bound. #3144.
    const r = runHook(scriptPath, [], { interpreter: 'bash', cwd: fx.main, env: envOf(fx), timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    throwIfFailed(r, `runStep: bash ${scriptPath}`);
    return r.stdout;
  } finally {
    cleanup(scriptDir);
  }
}

describe('quick workflow: branching support', () => {
  test('workflow file exists', () => {
    assert.ok(fs.existsSync(QUICK_PATH), 'workflows/quick.md should exist');
  });

  test('init parse list includes branch_name', () => {
    // Structural: the workflow's init step (Step 2) must declare branch_name as
    // a parseable field of the init JSON. Restrict the scan to the init step's
    // section only — a global walk over every bash fence could be fooled by an
    // unrelated step that happens to mention branch_name (#2921 CR).
    const content = fs.readFileSync(QUICK_PATH, 'utf-8');
    const lines = content.split(/\r?\n/);

    // Locate the "Step 2: Initialize" heading and the next "Step N" heading
    // that ends the section. We match the markdown bold-step convention used
    // throughout quick.md: `**Step N[.M]: Title**`.
    let start = -1;
    let end = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (start === -1 && /^\*\*Step 2:\s*Initialize\*\*\s*$/.test(lines[i])) {
        start = i + 1;
      } else if (start !== -1 && /^\*\*Step \d+(?:\.\d+)?:\s/.test(lines[i])) {
        end = i;
        break;
      }
    }
    assert.notEqual(start, -1, 'quick.md should contain a "Step 2: Initialize" section');
    if (end === -1) end = lines.length;

    // Within that section, look for the branch_name token inside fenced bash
    // blocks AND in the surrounding markdown prose that documents the JSON
    // fields. Both are part of the init contract.
    let found = false;
    for (let i = start; i < end; i += 1) {
      if (/\bbranch_name\b/.test(lines[i])) { found = true; break; }
    }
    assert.ok(
      found,
      'Step 2 (Initialize) of quick workflow should expose branch_name as part of the init contract'
    );
  });

  test('Step 2.5 section is present and contains executable bash', () => {
    const bash = extractStep25Bash();
    assert.ok(bash.length > 0, 'Step 2.5 should contain at least one bash block');
  });

  test('Step 2.5 runs before Step 3 (task directory creation)', () => {
    const content = fs.readFileSync(QUICK_PATH, 'utf-8');
    const branchingIndex = content.indexOf('Step 2.5: Handle quick-task branching');
    const createDirIndex = content.indexOf('Step 3: Create task directory');
    assert.ok(
      branchingIndex !== -1 && createDirIndex !== -1,
      'workflow should contain both branching and directory steps'
    );
    assert.ok(
      branchingIndex < createDirIndex,
      'branching should happen before quick task directories and commits'
    );
  });

  // Both the stock `trunk` and a main-branch setting naming another branch: the step
  // must ask for the default branch, never assume one.
  for (const defaultBranch of ['main', 'trunk']) {
    test(`new quick-task branch forks off the tip of ${defaultBranch} (#2916)`, { skip: FOSSIL_SKIP }, () => {
      const bash = extractStep25Bash();
      const { fx } = setupFixture(defaultBranch);
      try {
        const tip = vcs(fx, 'resolve', defaultBranch);
        assert.equal(vcs(fx, 'branch'), 'quick/01-prev-task');
        assert.notEqual(vcs(fx, 'head'), tip, 'fixture sits one check-in off the default branch');

        runStep(bash, fx, 'quick/02-new-task');

        assert.equal(vcs(fx, 'branch'), 'quick/02-new-task', 'Step 2.5 should switch to the new quick-task branch');
        // `fossil branch new` records the branch with an empty check-in whose parent is the start point.
        assert.equal(parentOf(fx, vcs(fx, 'head')), tip,
          `new quick-task branch must fork off the tip of ${defaultBranch}, not the previous task's check-in`);
        assert.ok(!fs.existsSync(path.join(fx.main, 'prev.txt')), 'the previous task\'s work must not be inherited');
      } finally {
        cleanupFossilRepo(fx);
      }
    });
  }

  test('Step 2.5 reuses an existing quick-task branch instead of forking again', { skip: FOSSIL_SKIP }, () => {
    const bash = extractStep25Bash();
    const { fx } = setupFixture();
    try {
      // Pre-create the target branch with its own check-in, then walk away to a
      // different branch — the step must switch back to it.
      fossilOrThrow(fx, ['update', 'trunk']);
      writeFile(fx, 'task02.txt', 'task 2 work\n');
      const task02 = commitAll(fx, 'task 02 wip', ['task02.txt'], { branch: 'quick/02-new-task' });
      fossilOrThrow(fx, ['update', 'quick/01-prev-task']);

      runStep(bash, fx, 'quick/02-new-task');

      assert.equal(vcs(fx, 'branch'), 'quick/02-new-task');
      assert.equal(vcs(fx, 'head'), vcs(fx, 'resolve', task02), 'existing-branch tip must be preserved (no new fork)');
    } finally {
      cleanupFossilRepo(fx);
    }
  });
});
