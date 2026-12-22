'use strict';

/**
 * #4783: execute-phase checkpoint handling step 6 told the orchestrator to spawn the continuation
 * agent "using continuation-prompt.md template", a file that does not ship. The placeholders
 * the step lists are the whole contract, so the step must state it itself instead of pointing at a
 * missing file. A workflow may not name a `*-prompt.md` template that does not exist in the package.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readFileNormalized } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..', 'gsd-core');
const EXECUTE = path.join(ROOT, 'workflows', 'execute-phase.md');

function shippedFileNames(dir, out = new Set()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) shippedFileNames(path.join(dir, entry.name), out);
    else out.add(entry.name);
  }
  return out;
}

describe('#4783 execute-phase continuation spawn does not point at a missing template', () => {
  test('step 6 does not reference a *-prompt.md template that does not ship', () => {
    const text = readFileNormalized(EXECUTE);
    const shipped = shippedFileNames(ROOT);
    const dangling = [...new Set(text.match(/\b[a-z][a-z-]*-prompt\.md\b/g) || [])].filter((name) => !shipped.has(name));
    assert.deepEqual(dangling, [], `execute-phase.md names template file(s) that do not ship: ${dangling.join(', ')}`);
  });

  test('step 6 still states the continuation placeholders and the <completed_tasks> tag itself', () => {
    const text = readFileNormalized(EXECUTE);
    const step = /\*\*Spawn continuation agent \(NOT resume[^)]*\)\*\*[\s\S]*?\n7\. /.exec(text);
    assert.ok(step, 'could not locate the continuation spawn step');
    for (const placeholder of ['{completed_tasks_table}', '{resume_task_number}', '{resume_task_name}', '{user_response}', '{resume_instructions}']) {
      assert.ok(step[0].includes(placeholder), `step 6 must state ${placeholder}`);
    }
    assert.ok(step[0].includes('<completed_tasks>'), 'step 6 must name the <completed_tasks> tag the executor keys on');
  });
});

// ─── #6118 — a checkout-isolated continuation keeps the paused plan's commits reachable ───────────────────────────
//
// A paused executor commits on its own unmerged gsd/<plan> branch in its GSD-created Fossil checkout. A fresh
// checkout forked from the main checkout cannot see those commits, so the policy either continues in the SAME
// checkout or creates the continuation's checkout AT the paused branch's tip. The contract is carried by three
// shipped documents (the step, the recovery policy, the executor); the Fossil behaviour is exercised against a real
// repository through the shipped `gsd-tools checkout` verbs.
describe('#6118 checkout-isolated checkpoint continuation', () => {
  const { runNode } = require('./helpers/process-seam.cjs');
  const { TOOLS_PATH } = require('./helpers.cjs');
  const { createFossilRepo, cleanupFossilRepo, fossilOrThrow, writeFile, commitAll } = require('./helpers/fossil-repo.cjs');
  const { skipUnless } = require('./helpers/bash-probe.cjs');
  const { collectSection } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const POLICY = path.join(ROOT, 'workflows', 'execute-phase', 'steps', 'worktree-recovery-policy.md');
  const EXECUTOR = path.join(__dirname, '..', 'agents', 'gsd-executor.md');

  test('step 6 routes a checkout-isolated plan to the recovery policy section', () => {
    const step = /\*\*Spawn continuation agent \(NOT resume[^)]*\)\*\*[\s\S]*?\n7\. /.exec(readFileNormalized(EXECUTE));
    assert.ok(step, 'could not locate the continuation spawn step');
    assert.ok(step[0].includes('checkout-isolated plan'), 'step 6 names the checkout-isolated case');
    assert.ok(step[0].includes('worktree-recovery-policy.md'), 'step 6 points at the policy section that owns the path');
  });

  test('the policy documents resume-in-place, the continuation-at-the-paused-tip route, and the manifest-scoped merge', () => {
    const policy = readFileNormalized(POLICY);
    const section = collectSection(policy, (h) => h.text.startsWith('CHECKPOINT CONTINUATION IN HARNESS-WORKTREE MODE (#6118)'));
    assert.ok(section, 'the policy must carry the #6118 section');
    for (const needle of ['`agent_id`', '`SendMessage`', '<paused_branch>', 'expected_base', "drop A's entry", '--base A', 'checkout reap-orphans', 'manifest-scoped cleanup']) {
      assert.ok(section.body.includes(needle), `the #6118 section must state ${needle}`);
    }
  });

  test('the executor confirms the paused work is in its checkout first and halts instead of rewriting', () => {
    const handling = /<continuation_handling>[\s\S]*?<\/continuation_handling>/.exec(readFileNormalized(EXECUTOR));
    assert.ok(handling, 'executor continuation_handling block');
    assert.ok(handling[0].includes('gsd_run vcs is-ancestor <paused_branch> current --raw'), 'ancestry check against the paused branch');
    assert.ok(handling[0].indexOf('<paused_branch>') < handling[0].indexOf('gsd_run vcs log --limit 5'), 'the check precedes the commit verification');
    assert.ok(/HALT/.test(handling[0]) && /never merge, cherry-pick, update to another check-in or rewrite/.test(handling[0]), 'a failed check halts and never rewrites');
  });

  test('a continuation created at the paused tip merges all the plan\'s commits through cleanup-wave', { skip: skipUnless('fossil') }, (t) => {
    const fx = createFossilRepo({ prefix: 'gsd-6118-' });
    t.after(() => cleanupFossilRepo(fx));
    const env = { ...process.env, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user };
    const tools = (args, cwd = fx.main) => {
      const r = runNode([TOOLS_PATH, ...args], { cwd, env });
      return { status: r.exitCode, out: r.stdout.trim(), err: r.stderr };
    };
    const json = (r) => { assert.equal(r.status, 0, r.err || r.out); return JSON.parse(r.out); };
    const base = tools(['vcs', 'head', '--raw']).out;

    // The paused executor's checkout: two plan commits on its own branch, forked from the main checkout.
    const paused = json(tools(['checkout', 'create', '--plan', '08-02', '--base', base]));
    writeFile(fx, 'one.txt', '1\n', paused.checkout_path);
    commitAll(fx, 'test(08-02): paused task one', ['one.txt'], { checkout: paused.checkout_path });
    writeFile(fx, 'two.txt', '2\n', paused.checkout_path);
    commitAll(fx, 'feat(08-02): paused task two', ['two.txt'], { checkout: paused.checkout_path });
    // The checkout directory is gone (case 2 of the policy); the branch stays in the repository.
    json(tools(['checkout', 'remove', '--path', paused.checkout_path]));

    // The continuation's checkout starts AT the paused branch's tip, so the paused work is in it.
    const cont = json(tools(['checkout', 'create', '--plan', '08-02-cont', '--base', paused.branch]));
    assert.equal(tools(['vcs', 'is-ancestor', paused.branch, 'current', '--raw'], cont.checkout_path).out, 'true');
    writeFile(fx, 'three.txt', '3\n', cont.checkout_path);
    commitAll(fx, 'feat(08-02): continuation task three', ['three.txt'], { checkout: cont.checkout_path });

    // Only the continuation's entry, recorded with the paused entry's expected_base.
    const manifest = path.join(fx.root, 'wave.json');
    fs.writeFileSync(manifest, JSON.stringify({ orchestrator_root: fx.main, checkouts: [
      { agent_id: 'b', checkout_path: cont.checkout_path, branch: cont.branch, expected_base: base },
    ] }));
    const merged = tools(['checkout', 'cleanup-wave', '--manifest', manifest]);
    assert.equal(merged.status, 0, merged.err || merged.out);
    for (const f of ['one.txt', 'two.txt', 'three.txt']) {
      assert.ok(fs.existsSync(path.join(fx.main, f)), `${f} reached the main checkout`);
    }
    assert.equal(fossilOrThrow(fx, ['changes']), '', 'the merge was committed');
  });
});
