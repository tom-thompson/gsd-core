'use strict';

// ADR-XXXX §2: `gsd-tools checkout create|merge|remove|list` and the worker-record verbs,
// run through the real CLI dispatcher against real Fossil repositories.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, withFossilEnv, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { runGsdTools, cleanup } = require('./helpers.cjs');

const skip = skipUnless('fossil');

function cli(repo, args, cwd = repo.main) {
  const r = withFossilEnv(repo, () => runGsdTools(['checkout', ...args], cwd));
  let json = null;
  try { json = JSON.parse(r.output); } catch { /* usage refusals print nothing */ }
  return { ...r, json };
}

describe('gsd-tools checkout', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('create, then list shows the main checkout and the marked executor checkout', () => {
    const created = cli(repo, ['create', '--plan', '01-01']);
    assert.equal(created.success, true, created.error);
    assert.equal(created.json.branch, 'gsd/01-01');
    assert.ok(fs.existsSync(created.json.checkout_path));

    const listed = cli(repo, ['list']);
    assert.equal(listed.json.ok, true);
    const exec = listed.json.checkouts.find((c) => !c.main);
    assert.equal(exec.branch, 'gsd/01-01');
    assert.equal(exec.marker.plan, '01-01');
    assert.equal(listed.json.checkouts.filter((c) => c.main).length, 1);
  });

  test('two checkouts commit in parallel, then both merge into trunk', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    const b = cli(repo, ['create', '--plan', '01-02']).json.checkout_path;
    withFossilEnv(repo, () => {
      for (let i = 0; i < 3; i += 1) {
        writeFile(repo, `a${i}.txt`, `${i}\n`, a);
        writeFile(repo, `b${i}.txt`, `${i}\n`, b);
        commitAll(repo, `a${i}`, [`a${i}.txt`], { checkout: a });
        commitAll(repo, `b${i}`, [`b${i}.txt`], { checkout: b });
      }
    });
    const ma = cli(repo, ['merge', '--plan', '01-01']);
    assert.equal(ma.json.ok, true, JSON.stringify(ma.json));
    assert.equal(ma.json.into, 'trunk');
    const mb = cli(repo, ['merge', '--branch', 'gsd/01-02']);
    assert.equal(mb.json.ok, true, JSON.stringify(mb.json));
    for (let i = 0; i < 3; i += 1) {
      assert.ok(fs.existsSync(path.join(repo.main, `a${i}.txt`)));
      assert.ok(fs.existsSync(path.join(repo.main, `b${i}.txt`)));
    }
    assert.match(fossilOrThrow(repo, ['branch', 'current']), /^trunk$/);

    assert.equal(cli(repo, ['remove', '--plan', '01-01', '--close-branch']).json.branch_closed, true);
    assert.equal(fs.existsSync(a), false);
  });

  test('a conflicting merge is stopped and reverted, leaving trunk untouched', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    writeFile(repo, 'README.md', 'executor\n', a);
    writeFile(repo, 'README.md', 'trunk\n');
    withFossilEnv(repo, () => {
      commitAll(repo, 'exec', ['README.md'], { checkout: a });
      commitAll(repo, 'trunk', ['README.md']);
    });
    const before = fossilOrThrow(repo, ['info']).match(/checkout:\s+(\S+)/)[1];
    const r = cli(repo, ['merge', '--plan', '01-01']);
    assert.equal(r.success, false);
    assert.equal(r.json.reason, 'merge_conflict');
    assert.deepEqual(r.json.conflicts, ['README.md']);
    assert.equal(r.json.halt, false);
    assert.equal(fs.readFileSync(path.join(repo.main, 'README.md'), 'utf8'), 'trunk\n');
    assert.equal(fossilOrThrow(repo, ['info']).match(/checkout:\s+(\S+)/)[1], before);
    assert.equal(fossilOrThrow(repo, ['changes', '--hash']), '');
  });

  test('merge refuses while the main checkout has uncommitted changes', () => {
    cli(repo, ['create', '--plan', '01-01']);
    writeFile(repo, 'README.md', 'local\n');
    const r = cli(repo, ['merge', '--plan', '01-01']);
    assert.equal(r.json.reason, 'main_checkout_dirty');
    assert.equal(fs.readFileSync(path.join(repo.main, 'README.md'), 'utf8'), 'local\n');
  });

  test('remove refuses uncommitted work unless --force, and never removes the main checkout', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    writeFile(repo, 'wip.txt', 'wip\n', a);
    assert.equal(cli(repo, ['remove', '--plan', '01-01']).json.reason, 'uncommitted_work');
    assert.ok(fs.existsSync(path.join(a, 'wip.txt')));
    assert.equal(cli(repo, ['remove', '--path', repo.main]).json.reason, 'refused_main_checkout');
    assert.equal(cli(repo, ['remove', '--plan', '01-01', '--force']).json.ok, true);
    assert.equal(fs.existsSync(a), false);
  });

  test('remove of a directory deleted without fossil close forgets its record', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    cleanup(a);
    assert.equal(cli(repo, ['remove', '--plan', '01-01']).json.reason, 'stale_entry_forgotten');
    assert.equal(cli(repo, ['list']).json.checkouts.length, 1);
  });

  test('create with --manifest records the entry cleanup-wave reads', () => {
    const manifest = path.join(repo.root, 'wave.json');
    fs.writeFileSync(manifest, JSON.stringify({ orchestrator_root: repo.main, checkouts: [] }));
    const r = cli(repo, ['create', '--plan', '01-03', '--manifest', manifest, '--agent-id', 'exec-3', '--files', 'src']);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    const entries = JSON.parse(fs.readFileSync(manifest, 'utf8')).checkouts;
    assert.deepEqual(entries.map((e) => [e.agent_id, e.branch, e.files_modified]), [['exec-3', 'gsd/01-03', ['src']]]);
    const wave = cli(repo, ['cleanup-wave', '--manifest', manifest]);
    assert.equal(wave.json.ok, true, JSON.stringify(wave.json));
    assert.equal(wave.json.result.entries[0].status, 'merged_removed');
  });

  test('a bad manifest refuses create before any checkout exists', () => {
    const manifest = path.join(repo.root, 'bad.json');
    fs.writeFileSync(manifest, '{');
    const r = cli(repo, ['create', '--plan', '01-04', '--manifest', manifest, '--agent-id', 'x']);
    assert.equal(r.json.reason, 'invalid_manifest_json');
    assert.equal(fs.existsSync(path.join(path.dirname(repo.main), '.gsd-checkouts', 'main', '01-04')), false);
  });

  test('worker-record, worker-status and worker-complete round-trip beside the checkout', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    const rec = cli(repo, ['worker-record', '--path', a, '--pid', String(process.pid), '--plan', '01-01', '--summary-path', path.join(a, 'S.md')]);
    assert.equal(rec.json.ok, true);
    assert.equal(cli(repo, ['worker-record', '--path', a, '--pid', '1', '--plan', '01-01', '--summary-path', 'x']).json.reason, 'already_running');
    assert.equal(cli(repo, ['worker-status', '--path', a]).json.workers[0].pidAlive, true);
    assert.equal(cli(repo, ['worker-complete', '--path', a, '--exit-code', '0']).json.record.state, 'complete');
  });

  test('an unknown subcommand is refused', () => {
    assert.equal(cli(repo, ['frobnicate']).success, false);
  });
});

// The merge target follows vcs.branching_strategy (or --into), so waves run in parallel under every strategy.
describe('gsd-tools checkout merge target and base-check', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  function useStrategy(strategy) {
    writeFile(repo, '.planning/config.json', JSON.stringify({ vcs: { branching_strategy: strategy } }));
  }

  function moveMainToNewBranch(name) {
    withFossilEnv(repo, () => {
      fossilOrThrow(repo, ['branch', 'new', name, 'trunk']);
      fossilOrThrow(repo, ['update', name]);
    });
  }

  test('base-check passes on the default branch tip and --mode harness-worktree is checked the same way', () => {
    for (const mode of ['orchestrator-worktree', 'harness-worktree']) {
      const r = cli(repo, ['base-check', '--mode', mode]);
      assert.equal(r.json.shouldDegrade, false, JSON.stringify(r.json));
      assert.equal(r.json.reason, 'head-matches-trunk');
      assert.equal(r.json.trunkRef, 'trunk');
      assert.equal(r.json.targetSource, 'default-branch');
    }
  });

  test('under the phase strategy the main checkout on the phase branch is a valid base, and merge lands there, not on trunk', () => {
    useStrategy('phase');
    moveMainToNewBranch('gsd/phase-01-setup');
    const check = cli(repo, ['base-check']);
    assert.equal(check.json.shouldDegrade, false, JSON.stringify(check.json));
    assert.equal(check.json.trunkRef, 'gsd/phase-01-setup');
    assert.equal(check.json.targetSource, 'current-branch');

    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    writeFile(repo, 'a.txt', 'a\n', a);
    withFossilEnv(repo, () => commitAll(repo, 'a', ['a.txt'], { checkout: a }));
    const merged = cli(repo, ['merge', '--plan', '01-01']);
    assert.equal(merged.json.ok, true, JSON.stringify(merged.json));
    assert.equal(merged.json.into, 'gsd/phase-01-setup');
    const onTrunk = withFossilEnv(repo, () => fossilOrThrow(repo, ['ls', '-r', 'trunk']));
    assert.equal(/a\.txt/.test(onTrunk), false, 'trunk must not receive the phase work');
  });

  function phaseWorkMerged(plan) {
    useStrategy('phase');
    moveMainToNewBranch('gsd/phase-01-setup');
    const dir = cli(repo, ['create', '--plan', plan]).json.checkout_path;
    writeFile(repo, `${plan}.txt`, 'x\n', dir);
    withFossilEnv(repo, () => commitAll(repo, plan, [`${plan}.txt`], { checkout: dir }));
    const merged = cli(repo, ['merge', '--plan', plan]);
    assert.equal(merged.json.into, 'gsd/phase-01-setup', JSON.stringify(merged.json));
    return dir;
  }

  test('remove --close-branch closes a branch merged into the phase branch (not yet on trunk)', () => {
    phaseWorkMerged('01-01');
    const r = cli(repo, ['remove', '--plan', '01-01', '--close-branch']);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.equal(r.json.branch_closed, true, JSON.stringify(r.json));
  });

  test('remove --close-branch leaves an unmerged branch open and names the targets it checked', () => {
    useStrategy('phase');
    moveMainToNewBranch('gsd/phase-01-setup');
    const dir = cli(repo, ['create', '--plan', '01-02']).json.checkout_path;
    writeFile(repo, 'u.txt', 'x\n', dir);
    withFossilEnv(repo, () => commitAll(repo, 'u', ['u.txt'], { checkout: dir }));
    const r = cli(repo, ['remove', '--plan', '01-02', '--close-branch']);
    assert.equal(r.json.branch_closed, false);
    assert.match(r.json.branch_close_detail, /gsd\/phase-01-setup or trunk/);
  });

  test('reap-orphans reaps an old, clean checkout merged into the phase branch', () => {
    const dir = phaseWorkMerged('01-03');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(path.join(dir, '.gsd-checkout.json'), old, old);
    const r = cli(repo, ['reap-orphans']);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    const entry = r.json.entries.find((e) => path.resolve(e.path).toLowerCase() === path.resolve(dir).toLowerCase());
    assert.equal(entry && entry.status, 'reaped', JSON.stringify(r.json));
    assert.equal(fs.existsSync(dir), false);
  });

  test('without a strategy, the main checkout parked off trunk still degrades', () => {
    moveMainToNewBranch('side');
    writeFile(repo, 'side.txt', 'x\n');
    withFossilEnv(repo, () => commitAll(repo, 'side', ['side.txt']));
    const r = cli(repo, ['base-check']);
    assert.equal(r.json.shouldDegrade, true);
    assert.equal(r.json.trunkRef, 'trunk');
  });

  test('merge --into creates a missing target branch from the default branch and merges there', () => {
    const a = cli(repo, ['create', '--plan', '01-01']).json.checkout_path;
    writeFile(repo, 'a.txt', 'a\n', a);
    withFossilEnv(repo, () => commitAll(repo, 'a', ['a.txt'], { checkout: a }));
    const merged = cli(repo, ['merge', '--plan', '01-01', '--into', 'release-x']);
    assert.equal(merged.json.ok, true, JSON.stringify(merged.json));
    assert.equal(merged.json.into, 'release-x');
    assert.match(withFossilEnv(repo, () => fossilOrThrow(repo, ['branch', 'current'])), /^release-x$/);
  });

  test('cleanup-wave --into merges the wave into the named branch', () => {
    const manifest = path.join(repo.root, 'wave.json');
    fs.writeFileSync(manifest, JSON.stringify({ orchestrator_root: repo.main, checkouts: [] }));
    const created = cli(repo, ['create', '--plan', '01-01', '--manifest', manifest, '--agent-id', 'exec-1', '--files', 'a.txt']);
    assert.equal(created.success, true, created.error);
    const a = created.json.checkout_path;
    writeFile(repo, 'a.txt', 'a\n', a);
    withFossilEnv(repo, () => commitAll(repo, 'a', ['a.txt'], { checkout: a }));
    const r = cli(repo, ['cleanup-wave', '--manifest', manifest, '--into', 'wave-target']);
    assert.equal(r.json.into, 'wave-target', JSON.stringify(r.json));
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.equal(r.json.result.entries[0].status, 'merged_removed');
    assert.match(withFossilEnv(repo, () => fossilOrThrow(repo, ['branch', 'current'])), /^wave-target$/);
  });

  test('--pick reads a field of a checkout verb\'s JSON', () => {
    cli(repo, ['create', '--plan', '01-01']);
    const r = withFossilEnv(repo, () => runGsdTools(['checkout', 'list', '--pick', 'ok'], repo.main));
    assert.equal(r.success, true, r.error);
    assert.equal(r.output.trim(), 'true');
  });
});
