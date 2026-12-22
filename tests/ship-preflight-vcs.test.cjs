'use strict';

// Ship preflight branch checks after the Fossil port (ADR-XXXX Phase 6), rebuilt from the
// ship cases of the retired tests/git-base-branch.test.cjs (#3552, #3648). The step-3 bash
// block of ship.md's preflight_checks runs with gsd_run stubbed: the protected-branch
// predicate is now `gsd_run vcs default-branch --is-protected`, and the strategy is read from
// `vcs.branching_strategy`.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { extractBashBlockContaining } = require('./helpers/bash-block.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const SHIP_MD = path.join(__dirname, '..', 'gsd-core', 'workflows', 'ship.md');
const ship = fs.readFileSync(SHIP_MD, 'utf8');
const preflight = ship.slice(ship.indexOf('<step name="preflight_checks">'), ship.indexOf('</step>', ship.indexOf('<step name="preflight_checks">')));
// The preflight items are a numbered list, so their fences are indented three spaces.
const block = extractBashBlockContaining(preflight.replace(/^ {3}/gm, ''), '--is-protected');

const STUB = [
  'gsd_run() {',
  '  case "$1 $2" in',
  '    "vcs branch") [ -n "$BRANCH_FAIL" ] && return 1; printf "%s\\n" "$CURRENT_BRANCH_VALUE";;',
  '    "query config-get") printf "%s\\n" "${STRATEGY:-none}";;',
  '    "vcs default-branch") [ -n "$DIAGNOSTIC_TEXT" ] && printf "%s\\n" "$DIAGNOSTIC_TEXT" >&2; [ -n "$PROTECTED_FAIL" ] && return 1; printf "%s\\n" "$PROTECTED_RESULT";;',
  '  esac',
  '}',
].join('\n');

function run(env) {
  const r = spawnSync('bash', ['-c', `set -e\n${STUB}\nBASE_BRANCH=trunk\n${block}\necho continued`], {
    encoding: 'utf8',
    timeout: SEAM_DEFAULT_TIMEOUT_MS,
    env: { ...process.env, CURRENT_BRANCH_VALUE: 'gsd/phase-03', STRATEGY: 'phase', PROTECTED_RESULT: 'false', ...env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('ship preflight: branch and protected-branch checks (Fossil)', { skip: skipUnless('bash') }, () => {
  test('the block uses the vcs verbs, not git', () => {
    assert.match(block, /gsd_run vcs branch --raw/);
    assert.match(block, /gsd_run vcs default-branch --is-protected "\$CURRENT_BRANCH" --raw/);
    assert.match(block, /config-get vcs\.branching_strategy/);
    assert.doesNotMatch(block, /\bgit /);
  });

  test('#3552 warns on a protected branch under a branching strategy, silent otherwise', () => {
    const match = run({ CURRENT_BRANCH_VALUE: 'release', PROTECTED_RESULT: 'true' });
    const control = run({ CURRENT_BRANCH_VALUE: 'gsd/phase-03', PROTECTED_RESULT: 'false' });
    assert.equal(match.status, 0, match.stderr);
    assert.equal(control.status, 0, control.stderr);
    assert.match(match.stdout, /continued\n$/);
    assert.match(match.stderr, /protected branch/i);
    assert.doesNotMatch(control.stderr, /protected branch/i);
  });

  test('strategy none ships from the protected default branch without a warning (on-trunk mode)', () => {
    const r = run({ CURRENT_BRANCH_VALUE: 'trunk', PROTECTED_RESULT: 'true', STRATEGY: 'none' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /protected branch/i);
    assert.match(preflight, /branching_strategy is `none`: shipping from `BASE_BRANCH` is the normal path; offer to create a branch now/,
      'the none-strategy branch offer stays');
  });

  test('#3648 Minor 2: the predicate result is bound to IS_PROTECTED', () => {
    assert.match(run({ PROTECTED_RESULT: 'true' }).stdout, /^IS_PROTECTED=true$/m);
    assert.match(run({ PROTECTED_RESULT: 'false' }).stdout, /^IS_PROTECTED=false$/m);
  });

  test('#3648 Blocker 4: the predicate diagnostic reaches the user', () => {
    const surfaced = run({ PROTECTED_RESULT: 'true', DIAGNOSTIC_TEXT: 'could not verify the base branch' });
    const control = run({ PROTECTED_RESULT: 'true' });
    assert.match(surfaced.stderr, /could not verify the base branch/);
    assert.doesNotMatch(control.stderr, /could not verify the base branch/);
    assert.match(surfaced.stderr, /protected branch/i);
  });

  test('#3648 round-4: a failed predicate degrades visibly and does not abort under set -e', () => {
    const failed = run({ PROTECTED_FAIL: '1' });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stdout, /continued\n$/);
    assert.match(failed.stderr, /Could not determine whether 'gsd\/phase-03' is protected/);
    assert.doesNotMatch(failed.stderr, /is a protected branch/);
  });

  test('an unreadable current branch stops the ship', () => {
    const r = run({ BRANCH_FAIL: '1' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Could not read the current branch/);
  });

  test('SHIP_MODE follows the branch: merge off the default branch, on-trunk on it', () => {
    const merge = spawnSync('bash', ['-c', `${STUB}\nBASE_BRANCH=trunk\n${block}\necho "MODE=$SHIP_MODE"`], { encoding: 'utf8', timeout: SEAM_DEFAULT_TIMEOUT_MS, env: { ...process.env, CURRENT_BRANCH_VALUE: 'gsd/phase-03', PROTECTED_RESULT: 'false' } });
    const onTrunk = spawnSync('bash', ['-c', `${STUB}\nBASE_BRANCH=trunk\n${block}\necho "MODE=$SHIP_MODE"`], { encoding: 'utf8', timeout: SEAM_DEFAULT_TIMEOUT_MS, env: { ...process.env, CURRENT_BRANCH_VALUE: 'trunk', PROTECTED_RESULT: 'true' } });
    assert.match(merge.stdout, /MODE=merge/);
    assert.match(onTrunk.stdout, /MODE=on-trunk/);
  });
});
