/**
 * Process-contract cases of the state suite (#6334, ADR-6315 item 16).
 *
 * `state_head` is the check-in a STATE.md was written against, read from a
 * real Fossil checkout, so the subject of these cases is fossil itself: they
 * build checkouts with real fossil (tests/helpers/fossil-repo.cjs, FOSSIL_HOME
 * isolated) and assert what the library reads back. Everything else about
 * state is tested in-process in tests/state.test.cjs.
 */

const { test, describe, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempProject } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  fossilOrThrow,
  withFossilEnv,
  FIXTURE_USER,
} = require('./helpers/fossil-repo.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const skip = skipUnless('fossil');

/** Full hash of the checkout's current check-in. */
function headOf(repo, checkout = repo.main) {
  return /artifact:\s*([0-9a-f]+)/.exec(fossilOrThrow(repo, ['whatis', 'current'], checkout))[1];
}

/** Open a second, unrelated repository in `dir` (same FOSSIL_HOME), with one check-in of `file`. */
function openOwnRepo(repo, dir, file) {
  fs.mkdirSync(dir, { recursive: true });
  const repository = path.join(repo.root, `${path.basename(dir)}.fossil`);
  fossilOrThrow(repo, ['init', '--admin-user', FIXTURE_USER, repository], repo.root);
  // A child checkout inside the outer one needs --nested.
  fossilOrThrow(repo, ['open', repository, '--nosync', '--nested'], dir);
  writeFile(repo, file, 'x\n', dir);
  commitAll(repo, 'child', [file], { checkout: dir });
}

// ─── #2573: state_head commit provenance on the write seam ───────────────────

describe('syncStateFrontmatter — state_head commit provenance (#2573)', { skip }, () => {
  const { syncStateFrontmatter } = require('../gsd-core/bin/lib/state.cjs');
  const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');

  const repos = [];
  const dirs = [];
  const fossilProject = () => { const r = createFossilRepo({ prefix: 'gsd-2573-' }); repos.push(r); return r; };
  const track = (d) => { dirs.push(d); return d; };
  afterEach(() => {
    while (repos.length) cleanupFossilRepo(repos.pop());
    while (dirs.length) cleanup(dirs.pop());
  });

  const MINIMAL_STATE = [
    '---',
    'status: executing',
    '---',
    '',
    '# Session State',
    '',
    'Status: executing',
    '',
  ].join('\n');

  const sync = (repo, content, dir = repo.main) =>
    withFossilEnv(repo, () => syncStateFrontmatter(content, resolveProjectContext(dir)));

  test('stamps state_head with the full hash of the project checkout', () => {
    const repo = fossilProject();
    const fm = extractFrontmatter(sync(repo, MINIMAL_STATE));
    assert.strictEqual(fm.state_head, headOf(repo),
      'state_head must record the check-in STATE.md was written against');
  });

  test('omits state_head entirely when the project is not a checkout (degrade, never throw)', () => {
    // trek-e's approval condition 3: degrade to no-signal rather than throwing
    // when the check-in is unresolvable. A non-checkout is the canonical case.
    const dir = track(createTempProject('gsd-2573-plain-'));

    let synced;
    assert.doesNotThrow(() => { synced = syncStateFrontmatter(MINIMAL_STATE, resolveProjectContext(dir)); },
      'a project outside a checkout must not throw');
    const fm = extractFrontmatter(synced);

    assert.ok(!('state_head' in fm),
      `state_head must be absent outside a checkout, got ${JSON.stringify(fm.state_head)}`);
  });

  test('drops a PRE-EXISTING state_head when the check-in becomes unresolvable (never carried forward)', () => {
    // This fixture carries a stamp, so it reaches the #2202 carry-forward loop.
    // state-transition.cts classifies state_head as { preservation: 'derive' }:
    // a carried-forward value would assert provenance the file no longer has.
    const STAMPED_STATE = [
      '---',
      'status: executing',
      'state_head: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      '---',
      '',
      '# Session State',
      '',
      'Status: executing',
      '',
    ].join('\n');

    const dir = track(createTempProject('gsd-2573-stale-stamp-'));

    let synced;
    assert.doesNotThrow(() => { synced = syncStateFrontmatter(STAMPED_STATE, resolveProjectContext(dir)); },
      'a project outside a checkout must not throw even with a pre-existing stamp');
    const fm = extractFrontmatter(synced);

    assert.ok(!('state_head' in fm),
      `a stale state_head must be DROPPED, not carried forward, when the check-in is unresolvable — got ${JSON.stringify(fm.state_head)}`);
  });

  test('restamps state_head to the new check-in after a commit (freshness proxy resets on write)', () => {
    // Goodhart guard: the counter resets as a side effect of ANY state write, so
    // state_head means "written at this check-in", never "STATE's content is accurate".
    const repo = fossilProject();
    const first = extractFrontmatter(sync(repo, MINIMAL_STATE)).state_head;

    writeFile(repo, 'unrelated.txt', 'change\n');
    const newHead = commitAll(repo, 'unrelated', ['unrelated.txt']);
    const second = extractFrontmatter(sync(repo, MINIMAL_STATE)).state_head;

    assert.notStrictEqual(second, first, 'a new check-in must produce a new state_head');
    assert.strictEqual(second, newHead, 'state_head must track the current check-in');
  });

  test('carries a body-absent last_activity forward instead of dropping it (#2622 B1)', () => {
    // #2622 B1: the #2202 carry-forward loop skips `source: 'free'` fields
    // (state_head) but must NOT skip `last_activity` ({source:'body'}). A project
    // outside a checkout keeps this on the carry-forward path and needs no subprocess.
    const STATE_WITH_ACTIVITY = [
      '---',
      'status: executing',
      'last_activity: 2026-01-15',
      '---',
      '',
      '# Session State',
      '',
      'Status: executing',
      '',
    ].join('\n');

    const dir = track(createTempProject('gsd-2622-b1-'));
    const fm = extractFrontmatter(syncStateFrontmatter(STATE_WITH_ACTIVITY, resolveProjectContext(dir)));

    assert.strictEqual(fm.last_activity, '2026-01-15',
      'a body-absent last_activity must carry forward, not be dropped by the state_head narrowing');
  });
});

// ─── #2573: property invariants for the state_head fence ─────────────────────
//
// `state_head` is read from disk and then passed to fossil AS AN ARGUMENT, which
// makes this a parser with a security-relevant fence — the class the repo's
// testing standards require fast-check coverage for. Each run spawns fossil, so
// the property runs are capped below the suite's global default.

describe('readStateHeadFreshness — property invariants (#2573)', { skip }, () => {
  const fc = require('./helpers/fast-check-setup.cjs');
  const { readStateHeadFreshness } = require('../gsd-core/bin/lib/state.cjs');
  const RUNS = { numRuns: 30 };

  const repos = [];
  after(() => { while (repos.length) cleanupFossilRepo(repos.pop()); });
  const newRepo = (prefix) => { const r = createFossilRepo({ prefix }); repos.push(r); return r; };

  const HEX_RE = /^[0-9a-f]{4,64}$/i;

  let repo;
  let ctx;
  const fresh = (value, c = ctx, r = repo) => withFossilEnv(r, () => readStateHeadFreshness(c, value));
  const setup = () => {
    if (repo) return;
    repo = newRepo('gsd-2573-prop-');
    ctx = withFossilEnv(repo, () => resolveProjectContext(repo.main));
  };

  test('(a) total function — never throws for arbitrary input', () => {
    setup();
    fc.assert(fc.property(fc.anything(), (value) => { fresh(value); return true; }), RUNS);
  });

  test('(b) fence — non-hex input never yields a stamp', () => {
    setup();
    fc.assert(
      fc.property(fc.string(), (s) => {
        const r = fresh(s);
        if (HEX_RE.test(s.trim())) return true; // valid shape: out of scope here
        return r.state_head === null && r.commits_behind === null && r.commit_stale === null;
      }),
      RUNS,
    );
  });

  test('(c) tri-state integrity — unknown never reads as known-fresh', () => {
    setup();
    fc.assert(
      fc.property(fc.string(), (s) => {
        const r = fresh(s);
        const validTri = r.commit_stale === null || r.commit_stale === true || r.commit_stale === false;
        const unknownIsNull = r.commits_behind === null ? r.commit_stale === null : true;
        const agreement = typeof r.commits_behind === 'number' ? r.commit_stale === (r.commits_behind > 0) : true;
        return validTri && unknownIsNull && agreement;
      }),
      RUNS,
    );
  });

  test('(d) no fossil-argument injection — dash-led values are rejected by the fence', () => {
    setup();
    fc.assert(
      fc.property(
        fc.constantFrom('--all', '-n', '--not', '--output=/tmp/pwn', '--help', '-- --all', '-R', '--repository'),
        fc.string(),
        (flag, tail) => {
          const r = fresh(`${flag}${tail}`);
          return r.state_head === null && r.commits_behind === null && r.commit_stale === null;
        },
      ),
      RUNS,
    );
  });

  test('(e) the current check-in always resolves to zero commits behind', () => {
    setup();
    const head = headOf(repo);
    const r = fresh(head);
    assert.strictEqual(r.commits_behind, 0);
    assert.strictEqual(r.commit_stale, false);
    assert.strictEqual(r.state_head, head.slice(0, 7));
  });

  test('(e2) a stamp N check-ins back counts N', () => {
    const r2 = newRepo('gsd-2573-count-');
    const base = headOf(r2);
    for (const f of ['b.txt', 'c.txt']) {
      writeFile(r2, f, `${f}\n`);
      commitAll(r2, f, [f]);
    }
    const c2 = withFossilEnv(r2, () => resolveProjectContext(r2.main));
    const r = fresh(base, c2, r2);
    assert.strictEqual(r.commits_behind, 2);
    assert.strictEqual(r.commit_stale, true);
  });

  test('(f) a NON-ANCESTOR stamp resolves to unknown, never to "known fresh"', () => {
    // A checkout moved back past the stamp (fossil update to an older check-in):
    // a distance would read as "known fresh" for a codebase that was rewound.
    const d = newRepo('gsd-2573-nonanc-');
    const base = headOf(d);
    writeFile(d, 'b.txt', 'b\n');
    const tip = commitAll(d, 'c1', ['b.txt']);
    fossilOrThrow(d, ['update', base, '--nosync']);

    const c = withFossilEnv(d, () => resolveProjectContext(d.main));
    const r = fresh(tip, c, d);
    assert.strictEqual(r.commits_behind, null, 'a non-ancestor stamp has no meaningful distance');
    assert.strictEqual(r.commit_stale, null, 'unknown must NOT report as false ("known fresh")');
  });

  test('(g) a project whose nearest checkout is an ANCESTOR directory resolves to unknown', () => {
    // #2573 degrade path D5. Fossil walks UP from cwd to the nearest checkout
    // database — nothing pins that checkout to the project. The stamp below IS
    // that ancestor checkout's current check-in.
    const outer = newRepo('gsd-2573-ancestor-');
    const outerHead = headOf(outer);

    // The project itself holds no checkout — it merely sits inside one.
    const project = path.join(outer.main, 'nested-project');
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });

    const c = withFossilEnv(outer, () => resolveProjectContext(project));
    const r = fresh(outerHead, c, outer);
    assert.strictEqual(r.commit_stale, null,
      'a stamp resolved against an ancestor checkout is UNKNOWN — it must not report false ("known fresh")');
    assert.strictEqual(r.commits_behind, null,
      'distance measured against an unrelated checkout is not a meaningful count');
  });

  test('(i) a sub_repos workspace resolves to unknown even though it owns its own checkout', () => {
    // #2573 D5, sub_repos flavor: the outer workspace owns BOTH .planning/ and a
    // checkout, yet every code check-in lands in a child checkout and the outer
    // one never moves — its stamp would read as "known fresh" forever.
    const outer = newRepo('gsd-2573-subrepos-');
    writeFile(outer, '.planning/config.json', JSON.stringify({ planning: { sub_repos: ['frontend'] } }, null, 2));
    writeFile(outer, 'wrapper.txt', 'x\n');
    commitAll(outer, 'outer', ['wrapper.txt']);
    const outerHead = headOf(outer);
    openOwnRepo(outer, path.join(outer.main, 'frontend'), 'app.js');

    const c = withFossilEnv(outer, () => resolveProjectContext(outer.main));
    const r = fresh(outerHead, c, outer);
    assert.strictEqual(r.commit_stale, null,
      'a sub_repos workspace cannot substantiate a freshness claim from the outer checkout — it must report unknown');
    assert.strictEqual(r.commits_behind, null,
      'a distance measured against the wrapper checkout is not a meaningful count');
  });

  test('(j) a plain single-checkout project is NOT degraded by the sub_repos check', () => {
    // Over-tightening guard for (i): an empty sub_repos must leave the normal path untouched.
    const dir = newRepo('gsd-2573-plain-');
    writeFile(dir, '.planning/config.json', JSON.stringify({ planning: { sub_repos: [] } }, null, 2));
    const head = headOf(dir);

    const c = withFossilEnv(dir, () => resolveProjectContext(dir.main));
    const r = fresh(head, c, dir);
    assert.strictEqual(r.commit_stale, false,
      'an empty sub_repos list is a normal single-checkout project — it must resolve');
    assert.strictEqual(r.commits_behind, 0);
  });
});
