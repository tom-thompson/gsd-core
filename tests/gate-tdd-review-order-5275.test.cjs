'use strict';

/**
 * #5275: `check tdd-review-checkpoint` reported `Pass` for a `type: tdd` plan whose `feat(...)` commit
 * came BEFORE its `test(...)` commit, because it only tested set membership of the commit kinds.
 * tdd.md says the review checks RED -> GREEN order. A GREEN counts only when it descends from a
 * RED commit (ancestry, never log position or commit date); a plan with GREEN before RED is a
 * violation with its own reason, distinct from a missing RED or GREEN.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, fossilOrThrow, withFossilEnv } = require('./helpers/fossil-repo.cjs');

const { evaluateTddReviewCheckpoint } = require('../gsd-core/bin/lib/gate-tdd-review-checkpoint.cjs');
const { commitIsAncestor } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const skip = skipUnless('fossil');

let commitCounter = 0;
/**
 * A check-in that touches a file of its own. `date` (ISO) overrides the check-in time; `branch`
 * starts a new branch with it.
 */
function commit(repo, message, { date, branch } = {}) {
  const file = `c-${commitCounter++}.txt`;
  fs.writeFileSync(path.join(repo.main, file), `${message}\n`);
  fossilOrThrow(repo, ['add', '--', file]);
  const args = ['commit', '-m', message, '--no-warnings', '--nosync', '--hash'];
  if (date) args.push('--allow-older', '--date-override', date);
  if (branch) args.push('--branch', branch);
  fossilOrThrow(repo, [...args, '--', file]);
}

function update(repo, name) {
  fossilOrThrow(repo, ['update', name, '--nosync']);
}

function mergeInto(repo, name, message) {
  fossilOrThrow(repo, ['merge', name, '--nosync']);
  fossilOrThrow(repo, ['commit', '-m', message, '--no-warnings', '--nosync', '--hash']);
}

const plan = (id, { type = 'tdd', dependsOn } = {}) =>
  `---\nphase: 1\nplan: ${id}\ntype: ${type}\n${dependsOn ? `depends_on: [${dependsOn}]\n` : ''}---\n# Plan\n`;

function withProject(plans, build, fn) {
  const repo = createFossilRepo({ prefix: 'gate-tdd-order-' });
  try {
    for (const [name, content] of Object.entries(plans)) {
      const file = path.join(repo.main, '.planning', 'phases', '01-x', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    build(repo);
    const result = withFossilEnv(repo, () => evaluateTddReviewCheckpoint({ ctx: resolveProjectContext(repo.main), args: ['1'] }));
    assert.equal(result.failure, undefined, 'not a usage failure');
    return fn(result.payload);
  } finally {
    cleanupFossilRepo(repo);
  }
}

const ONE = { '01-01-PLAN.md': plan('1') };

describe('#5275 RED must precede GREEN by ancestry', { skip }, () => {
  test('test then feat passes (unchanged)', () => {
    withProject(ONE, (d) => { commit(d, 'test(01-01): red'); commit(d, 'feat(01-01): green'); }, (out) => {
      assert.equal(out.violations, 0);
      assert.equal(out.rows[0].status, 'Pass');
    });
  });

  test('feat before test is a violation with its own reason, and blocks', () => {
    withProject(ONE, (d) => { commit(d, 'feat(01-01): green first'); commit(d, 'test(01-01): red later'); }, (out) => {
      assert.equal(out.violations, 1);
      assert.equal(out.block, true);
      const row = out.rows[0];
      assert.equal(row.status, 'FAIL');
      assert.equal(row.reason, 'green_before_red');
      assert.deepEqual(row.missing, [], 'both commits exist: nothing is missing, the order is wrong');
      assert.ok(
        out.table.includes('Plan 01-01 GREEN precedes RED: no feat(...) or fix(...) commit descends from a test(...) commit.'),
        out.table,
      );
      assert.ok(!out.table.includes('missing:'), 'an order violation is not reported as a missing commit');
    });
  });

  test('fix before test is a violation too (#5274 x #5275)', () => {
    withProject(ONE, (d) => { commit(d, 'fix(01-01): green first'); commit(d, 'test(01-01): red later'); }, (out) => {
      assert.equal(out.violations, 1);
      assert.equal(out.block, true);
      assert.equal(out.rows[0].status, 'FAIL');
      assert.equal(out.rows[0].reason, 'green_before_red');
      assert.deepEqual(out.rows[0].missing, []);
      assert.ok(
        out.table.includes('Plan 01-01 GREEN precedes RED: no feat(...) or fix(...) commit descends from a test(...) commit.'),
        out.table,
      );
      assert.ok(
        out.table.includes('Expected commit pattern: test(01-01): ... → feat(01-01): ... or fix(01-01): ...'),
        out.table,
      );
    });
  });

  test('a missing RED or GREEN keeps its existing reason, distinct from the order violation', () => {
    withProject(ONE, (d) => { commit(d, 'test(01-01): red only'); }, (out) => {
      assert.equal(out.rows[0].reason, undefined, 'a missing commit is told by missing, not by a reason');
      assert.deepEqual(out.rows[0].missing, ['GREEN']);
    });
    withProject(ONE, (d) => { commit(d, 'feat(01-01): green only'); }, (out) => {
      assert.equal(out.rows[0].reason, undefined, 'a missing commit is told by missing, not by a reason');
      assert.deepEqual(out.rows[0].missing, ['RED']);
    });
  });

  test('several cycles: one GREEN after the earliest RED satisfies the plan', () => {
    withProject(ONE, (d) => {
      commit(d, 'feat(01-01): stray early green');
      commit(d, 'test(01-01): red');
      commit(d, 'feat(01-01): green');
    }, (out) => {
      assert.equal(out.violations, 0);
    });
    withProject(ONE, (d) => {
      commit(d, 'test(01-01): red 1'); commit(d, 'feat(01-01): green 1');
      commit(d, 'test(01-01): red 2'); commit(d, 'feat(01-01): green 2');
    }, (out) => {
      assert.equal(out.violations, 0);
    });
  });

  test('order is decided by ancestry, not by commit date', () => {
    // RED is the ancestor but carries a LATER date than its GREEN child: still in order.
    withProject(ONE, (d) => {
      commit(d, 'test(01-01): red', { date: '2031-01-01T00:00:00' });
      commit(d, 'feat(01-01): green', { date: '2020-01-01T00:00:00' });
    }, (out) => {
      assert.equal(out.violations, 0, 'GREEN descends from RED even though it is dated earlier');
    });
    // GREEN is the ancestor but carries a LATER date: out of order.
    withProject(ONE, (d) => {
      commit(d, 'feat(01-01): green', { date: '2031-01-01T00:00:00' });
      commit(d, 'test(01-01): red', { date: '2020-01-01T00:00:00' });
    }, (out) => {
      assert.equal(out.rows[0].reason, 'green_before_red');
    });
  });

  test('an executor branch merged in the correct order still passes', () => {
    withProject(ONE, (d) => {
      commit(d, 'chore: base');
      commit(d, 'test(01-01): red on an executor branch', { branch: 'wt-red' });
      update(d, 'trunk');
      mergeInto(d, 'wt-red', 'merge wt-red');
      commit(d, 'feat(01-01): green after the merge');
    }, (out) => {
      assert.equal(out.violations, 0);
    });
  });

  test('a GREEN on a branch that never descends from the RED is not credited', () => {
    withProject(ONE, (d) => {
      commit(d, 'chore: base');
      commit(d, 'feat(01-01): green on a side branch', { branch: 'side' });
      update(d, 'trunk');
      commit(d, 'test(01-01): red on the main line');
      mergeInto(d, 'side', 'merge side');
    }, (out) => {
      assert.equal(out.rows[0].reason, 'green_before_red');
    });
  });

  test('cross-plan GREEN (#4867) must also come after the RED', () => {
    const plans = {
      '01-01-PLAN.md': plan('1'),
      '01-02-PLAN.md': plan('2', { type: 'execute', dependsOn: '01-01' }),
    };
    withProject(plans, (d) => { commit(d, 'test(01-01): red probe'); commit(d, 'feat(01-02): fix in the dependent plan'); }, (out) => {
      assert.equal(out.violations, 0);
      assert.deepEqual(out.rows[0].greenFrom, ['01-02']);
    });
    withProject(plans, (d) => { commit(d, 'feat(01-02): fix in the dependent plan'); commit(d, 'test(01-01): red probe later'); }, (out) => {
      assert.equal(out.rows[0].status, 'FAIL');
      assert.equal(out.rows[0].reason, 'green_before_red');
    });
  });
});

describe('#5275 commitIsAncestor maps fossil answers to true / false / null', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const C = 'c'.repeat(64);
  const out = (stdout) => ({ exitCode: 0, stdout, stderr: '', signal: null, error: null, timedOut: false });
  /** A scripted fossil: `whatis` resolves each name to itself, `merge-base` answers `pivot`. */
  const scripted = (pivot) => (args) => {
    if (args[0] === 'whatis') return out(`artifact:     ${args[1]}\ntype:         check-in\n`);
    if (args[0] === 'merge-base') return out(`pivot=${pivot}\n`);
    return { exitCode: 1, stdout: '', stderr: 'unexpected', signal: null, error: null, timedOut: false };
  };
  const ask = (runner, sha = A, of = B) => commitIsAncestor(resolveProjectContext(process.cwd()), sha, of, runner);

  test('a merge-base equal to the first check-in is an ancestor; any other pivot is not', () => {
    assert.equal(ask(scripted(A)), true);
    assert.equal(ask(scripted(C)), false);
  });

  test('a fossil that cannot answer (unknown check-in, timeout, missing fossil) is null, never false', () => {
    assert.equal(ask(() => ({ exitCode: 1, stdout: '', stderr: 'not found', signal: null, error: null, timedOut: false })), null);
    assert.equal(ask(() => ({ exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true })), null);
    assert.equal(ask(() => ({ exitCode: 127, stdout: '', stderr: '', signal: null, error: null, timedOut: false })), null);
  });

  test('an argument that could read as an option is refused without asking fossil', () => {
    let asked = false;
    const runner = () => { asked = true; return out(''); };
    assert.equal(ask(runner, '--all'), null);
    assert.equal(asked, false);
  });
});
