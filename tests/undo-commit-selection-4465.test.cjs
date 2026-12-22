// This file reads .md product files whose deployed text IS what the runtime loads, so
// testing text content tests the deployed contract. Suppression is SITE-scoped, not
// file-wide (CONTRIBUTING.md: the marker must sit within MAX_MARKER_LOOKAHEAD_LINES = 8
// of the line it covers, with nothing but blanks and comments between) — so the
// `allow-test-rule` markers live next to the read sites below, not up here.

/**
 * #4465 — /gsd:undo commit selection must be milestone-bounded and reachable from the
 * current check-in. Ported to Fossil (ADR-XXXX Phase 5).
 *
 * The defect: `--phase` selected with an unbounded, every-branch subject grep, so a backout
 * applied a previous milestone's changes. The fix anchors both `--phase` and `--plan` on the
 * phase directory's first file add (#3995), refuses archived, reused and foreign phase
 * directories, and fails closed instead of widening.
 *
 * Two halves. The first pins the SHAPE of undo.md's fences. The second EXECUTES those fences
 * against a real Fossil fixture and the real `gsd-tools.cjs`, so a fence that matches the
 * expected text but does not do the expected thing still fails.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const UNDO_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'undo.md');

/** Return the raw text of every ```bash fenced block in `content`. */
function extractBashBlocks(content) {
  const lines = content.split(/\r?\n/);
  const blocks = [];
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    if ((block.infoString || '').trim().toLowerCase() !== 'bash') continue;
    blocks.push(lines.slice(block.openLineIdx, block.closeLineIdx + 1).join('\n'));
  }
  return blocks;
}

const codeOnly = (b) => b.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

describe('#4465: undo commit selection is bounded', () => {
  // allow-test-rule: source-text-is-the-product (see #4465)
  const content = fs.readFileSync(UNDO_PATH, 'utf-8');
  const bash = extractBashBlocks(content).join('\n');
  const code = codeOnly(bash);

  test('A: no git command remains in any fence', () => {
    assert.ok(!/(^|[\s;(|&])git\s/m.test(code), `undo.md fences must not run git:\n${code.split('\n').filter((l) => /(^|[\s;(|&])git\s/.test(l)).join('\n')}`);
  });

  test('B: the dead .phase-manifest.json path is gone', () => {
    assert.ok(!/phase-manifest/.test(content),
      'undo.md must not read or assert .planning/.phase-manifest.json — nothing writes it (#4465)');
  });

  test('C: both modes anchor on the phase directory\'s first file add, from the project root', () => {
    const anchors = code.split('\n').filter((l) => /^PHASE_START=\$\(cd "\$\{PROJECT_ROOT:-\.\}" && \[ -n "\$\{PHASE_DIR\}" \] && fossil sql /.test(l)
      && /m\.pid=0 AND m\.fid>0 AND f\.name GLOB '\$\{PHASE_DIR\}\/\*' ORDER BY e\.mtime ASC LIMIT 1/.test(l)
      && /\| tr -d '\\r'\)$/.test(l));
    assert.equal(anchors.length, 2, 'both --phase and --plan must anchor on PHASE_DIR (#4465)');
  });

  test('O: PROJECT_ROOT comes only from planning inspect, and every PHASE_DIR query runs there', () => {
    const roots = (bash.match(/PROJECT_ROOT=\$\(gsd_run query planning inspect --pick generated_from\.cwd --raw/g) || []).length;
    assert.equal(roots, 2, 'both modes must take PROJECT_ROOT from the same owner as find-phase (#4465)');
    const assigns = code.split('\n').filter((l) => /\bPROJECT_ROOT=/.test(l));
    assert.equal(assigns.length, 2, `PROJECT_ROOT may be assigned only from planning inspect; found:\n${assigns.join('\n')}`);
    const scoped = code.split('\n').filter((l) => /\$\{PHASE_DIR\}/.test(l) && /\bfossil (sql|ls)\b/.test(l));
    assert.equal(scoped.length, 6, `expected three PHASE_DIR-scoped fossil queries per mode; found:\n${scoped.join('\n')}`);
    const unrooted = scoped.filter((l) => (l.match(/\bfossil (sql|ls)\b/g) || []).length
      !== (l.match(/cd "\$\{PROJECT_ROOT:-\.\}" && (\[ -n "\$\{PHASE_DIR\}" \] && )?fossil (sql|ls)\b/g) || []).length);
    assert.deepEqual(unrooted, [], 'a PHASE_DIR-scoped fossil query must run from the project root (#4465)');
  });

  test('P: a phase planned in another repository refuses, and an anchor outside current\'s history never opens a window', () => {
    const blocks = extractBashBlocks(content).map(codeOnly);
    const gates = blocks.filter((b) => /PHASE_DIR_FOREIGN=""/.test(b)
      && /_pc_here=\$\(fossil info 2>\/dev\/null \| LC_ALL=C sed -n 's\/\^project-code: \*\/\/p'\)/.test(b)
      && /_pc_root=\$\(cd "\$\{PROJECT_ROOT\}" 2>\/dev\/null && fossil info 2>\/dev\/null \| LC_ALL=C sed -n 's\/\^project-code: \*\/\/p'\)/.test(b)
      && /PHASE_DIR_FOREIGN="\$\{PROJECT_ROOT\}"; PHASE_DIR=""/.test(b));
    assert.equal(gates.length, 2, `both modes must refuse a phase directory in another repository; found ${gates.length}`);
    const hardened = (code.match(/if \[ -n "\$PHASE_START" \] && \[ "\$\(gsd_run vcs is-ancestor "\$PHASE_START" current --raw 2>\/dev\/null\)" != "true" \]; then PHASE_START=""; fi/g) || []).length;
    assert.equal(hardened, 2, 'both modes must blank a PHASE_START outside the current check-in\'s history');
    assert.ok((content.match(/PHASE_DIR_FOREIGN/g) || []).length >= 6, 'the refusal must be documented, not only computed');
  });

  test('D: PHASE_DIR is resolved through find-phase, so it is workstream-correct', () => {
    assert.equal((bash.match(/gsd_run query find-phase/g) || []).length, 2, 'both modes must resolve PHASE_DIR via find-phase (#4465)');
  });

  test('E/J: the window opens AT PHASE_START (included) and closes at the current check-in', () => {
    assert.equal((code.match(/\[ -n "\$PHASE_START" \] && UNDO_RANGE="\$\{PHASE_START\}\.\.current"/g) || []).length, 2,
      'both modes must bound the range at current with PHASE_START included (#4465)');
  });

  test('K/F: selection is bounded to the range and tolerates an empty match', () => {
    const selectionBlocks = extractBashBlocks(content).filter((b) => /COMMITS=\$\(gsd_run query select-revert-commits/.test(b));
    assert.equal(selectionBlocks.length, 2, 'expected one bounded selection pipeline per mode');
    for (const block of selectionBlocks) {
      assert.ok(/select-revert-commits\s+(?:--phase|--plan)\s+"\$\{TARGET_(?:PHASE|PLAN)\}"\s+--range\s+"\$\{UNDO_RANGE\}"/.test(block),
        `every select-revert-commits call must be bounded by \${UNDO_RANGE} (#4465). Block:\n${block}`);
      assert.ok(/--raw \|\| true\)/.test(block), `every selection pipeline must tolerate a non-zero exit. Block:\n${block}`);
      assert.ok(!/--all\b/.test(block), `select-revert-commits must never widen with --all. Block:\n${block}`);
    }
  });

  test('L: both modes stop rather than silently capping a >50 selection', () => {
    assert.equal((content.match(/Report truncation, never truncate silently/g) || []).length, 2);
    const refusals = [...content.matchAll(/selects \$\{N\} commits \(>50\)\. Refusing to revert a partial (phase|plan)\./g)].map((m) => m[1]);
    assert.deepEqual(refusals, ['phase', 'plan']);
    assert.ok(!/\| head -50/.test(code), 'no selection pipeline may silently cap at 50 (#4465)');
  });

  test('G: the workflow fails closed rather than widening when no anchor resolves', () => {
    assert.ok(/do NOT fall back to an unbounded search/i.test(content));
    assert.ok(/An unbounded repository-wide search is never the fallback/i.test(content));
  });

  test('H: dependency_check reads the workstream-resolved planning root', () => {
    assert.ok(/PLANNING_DIR=\$\(gsd_run query planning inspect --pick generated_from\.planning_root/.test(bash));
    assert.ok(!/`\.planning\/ROADMAP\.md`/.test(content));
    assert.ok(!/\.planning\/phases\/\$\{/.test(content));
  });

  test('I: the revert verb is fossil merge --backout + one commit-merge; committed history is never discarded', () => {
    assert.ok(/fossil merge --backout \$\{HASH\}/.test(code), 'undo.md must back out each check-in with fossil merge --backout');
    assert.equal((code.match(/REVERT_HASH=\$\(gsd_run vcs commit-merge --message "revert/g) || []).length, 3,
      'each mode must record the backouts as one check-in via vcs commit-merge');
    assert.ok(/gsd_run vcs is-clean --raw/.test(content), 'the dirty-checkout guard must run before any backout');
    // The only discard is the conflict cleanup of pending backouts.
    const discards = code.split('\n').filter((l) => /vcs revert|fossil revert|fossil undo|fossil purge|scrub/.test(l));
    assert.deepEqual(discards.map((l) => l.trim()), ['gsd_run vcs revert --all']);
  });

  test('M: both modes refuse BOTH archive layouts, and the reuse check asks history, not a layout', () => {
    const guards = extractBashBlocks(content).filter(
      (b) => /PHASE_DIR_ARCHIVED=""/.test(b)
        && /\*\/milestones\/v\[0-9\]\*-phases\/\*\|milestones\/v\[0-9\]\*-phases\/\*/.test(b)
        && /\*\/milestones\/ws-\*\/phases\/\*\|milestones\/ws-\*\/phases\/\*/.test(b),
    );
    assert.equal(guards.length, 2, `undo.md must refuse BOTH archive layouts in BOTH modes; found ${guards.length}`);
    for (const g of guards) {
      const c = codeOnly(g);
      assert.ok(/PHASE_DIR_REUSED=""/.test(c)
        && /m\.fid=0 AND m\.fnid IN \(SELECT fnid FROM filename WHERE name GLOB '\$\{PHASE_DIR\}\/\*'\)/.test(c)
        && /m\.pfnid IN \(SELECT fnid FROM filename WHERE name GLOB '\$\{PHASE_DIR\}\/\*'\)/.test(c)
        && /fossil ls -r "\$_c" "\$\{PHASE_DIR\}"/.test(c),
        `each guard fence must refuse a path that history shows was vacated (#4465):\n${c}`);
      const collision = c.slice(c.indexOf('PHASE_DIR_REUSED=""'));
      assert.ok(!/milestones/.test(collision), 'the collision check must not re-derive the archive layout');
      assert.ok(!/\*\/milestones\/\*/.test(c), 'the guard must not match the bare token milestones');
      assert.ok(/PHASE_DIR=""/.test(g));
      assert.ok(/case "\$\{PHASE_DIR\}" in \*"'"\*\|\*'\*'\*\|\*'\?'\*\|\*'\['\*\) PHASE_DIR="" ;; esac/.test(c),
        'a phase path that could break the SQL GLOB must be refused before it is spliced in');
    }
  });

  test('N: the purpose line no longer advertises the removed phase manifest', () => {
    const open = content.indexOf('<purpose>');
    const close = content.indexOf('</purpose>', open + 1);
    assert.ok(open !== -1 && close !== -1);
    assert.ok(!/manifest/i.test(content.slice(open, close)));
  });
});

// ─── Behavioral half ───────────────────────────────────────────────────────────
//
// The exact ```bash fences the runtime runs are sliced out of undo.md by content anchor,
// glued behind the inputs the workflow would have set, and run with `bash -c` inside a real
// Fossil checkout against the real `gsd-tools.cjs`.

const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { readFileNormalized, cleanup } = require('./helpers.cjs');
const { seedPhase, seedWorkstream } = require('./fixtures/index.cjs');
const { createFossilProject, cleanupFossilProject } = require('./helpers/fossil-project.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, fossilOrThrow } = require('./helpers/fossil-repo.cjs');

const GSD_TOOLS_BIN = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
const skip = skipUnless('fossil') || skipUnless('bash');

function fenceBodies(content) {
  const lines = content.split('\n');
  const bodies = [];
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    if ((block.infoString || '').trim().toLowerCase() !== 'bash') continue;
    bodies.push(lines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n'));
  }
  return bodies;
}

function fenceWhere(bodies, label, pred) {
  const hits = bodies.filter(pred);
  assert.equal(hits.length, 1, `expected exactly one ${label} fence in undo.md, found ${hits.length}`);
  return hits[0];
}

describe('#4465: undo commit selection — executed against a Fossil fixture', { skip }, () => {
  // allow-test-rule: source-text-is-the-product (see #4465)
  const content = readFileNormalized(UNDO_PATH);
  const bodies = fenceBodies(content);
  const phaseResolve = fenceWhere(bodies, 'phase resolve', (b) => b.includes('PHASE_DIR=$(gsd_run query find-phase "${TARGET_PHASE}"'));
  const phaseGuard = fenceWhere(bodies, 'phase guard', (b) => b.includes('PHASE_DIR_ARCHIVED=""') && !b.includes('PLAN_PHASE'));
  const phaseAnchor = fenceWhere(bodies, 'phase anchor', (b) => b.includes('PHASE_START=$(') && !b.includes('PLAN_PHASE'));
  const phaseSelect = fenceWhere(bodies, 'phase select', (b) => b.includes('select-revert-commits --phase "${TARGET_PHASE}"'));
  const planAnchor = fenceWhere(bodies, 'plan resolve+anchor', (b) => b.includes('PLAN_PHASE="${TARGET_PLAN%%-*}"'));
  const planSelect = fenceWhere(bodies, 'plan select', (b) => b.includes('select-revert-commits --plan "${TARGET_PLAN}"'));
  const planningRoot = fenceWhere(bodies, 'planning root', (b) => b.includes('PLANNING_DIR=$(gsd_run query planning inspect'));
  const backout = fenceWhere(bodies, 'backout', (b) => b.includes('fossil merge --backout ${HASH}'));
  const commitPhase = fenceWhere(bodies, 'phase revert commit', (b) => b.includes('revert(${TARGET_PHASE})'));
  const GSD_RUN = 'gsd_run() { node "$GSD_TOOLS_BIN" "$@"; }';

  function runFences(fx, seed, fences, tail = '', runIn = fx.main, extraEnv = {}) {
    const script = [seed, GSD_RUN, ...fences, 'printf \'%s\\n\' "${COMMITS-}"', tail].join('\n');
    const env = { ...process.env, GSD_TOOLS_BIN, FOSSIL_HOME: fx.home, FOSSIL_USER: fx.user, ...extraEnv };
    delete env.GSD_WORKSTREAM;
    delete env.GSD_PROJECT;
    Object.assign(env, extraEnv);
    const r = runHookSeam('-c', [script], { interpreter: 'bash', cwd: runIn, env });
    throwIfFailed(r, 'bash <undo.md fences>');
    return r.stdout.replace(/\r/g, '');
  }

  /** `<id> <subject>` lines → subjects, in order; drops KEY=[...] diagnostics. */
  function subjects(out) {
    return out.split('\n').filter((l) => /^[0-9a-f]{16,} /.test(l)).map((l) => l.replace(/^[0-9a-f]+ /, ''));
  }

  function commitFile(fx, rel, body, message) {
    writeFile(fx, rel, body);
    return commitAll(fx, message, [rel]);
  }

  function commitPlanning(fx, message) {
    const files = fossilOrThrow(fx, ['extras', '--dotfiles']).split(/\r?\n/).filter(Boolean);
    return commitAll(fx, message, files);
  }

  function archive(fx, from, to, message) {
    fs.mkdirSync(path.dirname(path.join(fx.main, to)), { recursive: true });
    fossilOrThrow(fx, ['mv', '--hard', from, to]);
    // fossil mv --hard leaves the emptied source directory behind; git mv removed it.
    cleanup(path.join(fx.main, from));
    fossilOrThrow(fx, ['commit', '-m', message, '--no-warnings', '--nosync', '--hash']);
  }

  // Milestone 1 ships phase 03 and is archived; milestone 2 reuses the number. A dead branch
  // carries a matching scope too.
  function multiMilestoneFixture() {
    const fx = createFossilProject({ prefix: 'gsd-4465-mm-' });
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# auth\n' });
    commitPlanning(fx, 'docs(03-01): v1 plan');
    commitFile(fx, 'src/auth.js', 'auth\n', 'feat(03-01): implement auth endpoint');
    commitFile(fx, 'src/ratelimit.js', 'rl\n', 'feat(03-02): add rate limiter');
    archive(fx, '.planning/phases/03-auth', '.planning/milestones/v1.0-phases/03-auth', 'chore: archive v1.0 milestone files');
    writeFile(fx, 'src/experiment.js', 'x\n');
    commitAll(fx, 'feat(03-02): abandoned experiment', ['src/experiment.js'], { branch: 'abandoned/x' });
    fossilOrThrow(fx, ['update', 'trunk']);
    seedPhase(fx.main, '03-beta', { '03-01-PLAN.md': '# beta\n' });
    commitPlanning(fx, 'docs(03-01): beta plan');
    commitFile(fx, 'src/beta.js', 'beta\n', 'feat(03-01): add beta feature flag');
    return fx;
  }

  function reusedSlugFixture() {
    const fx = createFossilProject({ prefix: 'gsd-4465-slug-' });
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# v1\n' });
    commitPlanning(fx, 'docs(03-01): v1 plan');
    commitFile(fx, 'src/a.js', 'a\n', 'feat(03-01): v1 auth work');
    archive(fx, '.planning/phases/03-auth', '.planning/milestones/v1.0-phases/03-auth', 'chore: archive v1.0');
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# v2\n' });
    commitPlanning(fx, 'docs(03-01): v2 plan');
    commitFile(fx, 'src/b.js', 'b\n', 'feat(03-01): v2 auth work');
    return fx;
  }

  test('--phase and --plan select only the current milestone\'s commits on the current branch', (t) => {
    const fx = multiMilestoneFixture();
    t.after(() => cleanupFossilProject(fx));
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect])),
      ['feat(03-01): add beta feature flag', 'docs(03-01): beta plan']);
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PLAN=03-01', [planAnchor, planSelect])),
      ['feat(03-01): add beta feature flag', 'docs(03-01): beta plan']);
  });

  test('both modes REFUSE an archived resolution', (t) => {
    const fx = createFossilProject({ prefix: 'gsd-4465-arch-' });
    t.after(() => cleanupFossilProject(fx));
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# auth\n' });
    commitPlanning(fx, 'docs(03-01): v1.0 phase plan');
    commitFile(fx, 'src/auth.js', 'auth\n', 'feat(03-01): implement auth endpoint');
    archive(fx, '.planning/phases/03-auth', '.planning/milestones/v1.0-phases/03-auth', 'chore: archive v1.0 milestone files');
    seedPhase(fx.main, '01-setup', { '01-01-PLAN.md': '# setup\n' });
    commitPlanning(fx, 'docs(01-01): v2.0 phase plan');
    const tail = 'printf "ARCHIVED=[%s]\\nUNDO_RANGE=[%s]\\n" "$PHASE_DIR_ARCHIVED" "$UNDO_RANGE"';
    for (const [seed, fences] of [['TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect]], ['TARGET_PLAN=03-01', [planAnchor, planSelect]]]) {
      const out = runFences(fx, seed, fences, tail);
      assert.ok(out.includes('ARCHIVED=[.planning/milestones/v1.0-phases/03-auth]'), `${seed}: ${out}`);
      assert.ok(out.includes('UNDO_RANGE=[]'), `${seed}: ${out}`);
      assert.deepEqual(subjects(out), []);
    }
  });

  test('negative control: WITHOUT the collision guard, a reused slug reaches back into the earlier milestone', (t) => {
    const fx = reusedSlugFixture();
    t.after(() => cleanupFossilProject(fx));
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseAnchor, phaseSelect])), [
      'feat(03-01): v2 auth work', 'docs(03-01): v2 plan', 'feat(03-01): v1 auth work', 'docs(03-01): v1 plan',
    ]);
  });

  test('both modes REFUSE a reused directory name and name the check-in that vacated it', (t) => {
    const fx = reusedSlugFixture();
    t.after(() => cleanupFossilProject(fx));
    const tail = 'printf "REUSED=[%s]\\nLIVE=[%s]\\nUNDO_RANGE=[%s]\\n" "$(gsd_run vcs log --limit 50 --raw | grep "^$PHASE_DIR_REUSED" | sed "s/.*\\] //")" "$PHASE_DIR_LIVE" "$UNDO_RANGE"';
    for (const [seed, fences] of [['TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect]], ['TARGET_PLAN=03-01', [planAnchor, planSelect]]]) {
      const out = runFences(fx, seed, fences, tail);
      assert.ok(out.includes('REUSED=[chore: archive v1.0]'), `${seed}: ${out}`);
      assert.ok(out.includes('LIVE=[.planning/phases/03-auth]'), `${seed}: ${out}`);
      assert.ok(out.includes('UNDO_RANGE=[]'), `${seed}: ${out}`);
      assert.deepEqual(subjects(out), []);
    }
  });

  test('the collision check is not tripped by an ordinary deleted file inside a live phase', (t) => {
    const fx = createFossilProject({ prefix: 'gsd-4465-del-' });
    t.after(() => cleanupFossilProject(fx));
    seedPhase(fx.main, '04-x', { '04-01-PLAN.md': '# a\n', '04-02-PLAN.md': '# b\n' });
    commitPlanning(fx, 'docs(04): plans');
    fossilOrThrow(fx, ['rm', '--hard', '.planning/phases/04-x/04-02-PLAN.md']);
    fossilOrThrow(fx, ['commit', '-m', 'docs(04): drop plan 02', '--no-warnings', '--nosync', '--hash']);
    commitFile(fx, 'src/x.js', 'x\n', 'feat(04-01): work');
    const out = runFences(fx, 'TARGET_PHASE=04', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect], 'echo "REUSED=[${PHASE_DIR_REUSED}]"');
    assert.ok(out.includes('REUSED=[]'), out);
    assert.deepEqual(subjects(out), ['feat(04-01): work', 'docs(04): drop plan 02', 'docs(04): plans']);
  });

  test('limit: a matching commit before PHASE_START is excluded; PHASE_START itself is included; from a subdirectory too', (t) => {
    const fx = createFossilProject({ prefix: 'gsd-4465-limit-' });
    t.after(() => cleanupFossilProject(fx));
    commitFile(fx, 'src/pre.js', 'pre\n', 'feat(03-01): stray pre-phase commit');
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# auth\n' });
    commitPlanning(fx, 'docs(03-01): add phase plan');
    commitFile(fx, 'src/a.js', 'a\n', 'feat(03-01): implement auth endpoint');
    const want = ['feat(03-01): implement auth endpoint', 'docs(03-01): add phase plan'];
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect])), want);
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect], '', path.join(fx.main, 'src'))), want);
  });

  test('first check-in: a phase whose first add is the repository\'s first check-in is fully selected', (t) => {
    const fx = createFossilRepo({ prefix: 'gsd-4465-root-', commit: false });
    t.after(() => cleanupFossilRepo(fx));
    seedPhase(fx.main, '01-seed', { '01-01-PLAN.md': '# seed\n' });
    commitPlanning(fx, 'docs(01-01): add root phase plan');
    commitFile(fx, 'src/a.js', 'a\n', 'feat(01-01): first feature');
    assert.deepEqual(subjects(runFences(fx, 'TARGET_PHASE=01', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect])),
      ['feat(01-01): first feature', 'docs(01-01): add root phase plan']);
  });

  test('fail-closed: an unknown phase or plan resolves no anchor and no range', (t) => {
    const fx = multiMilestoneFixture();
    t.after(() => cleanupFossilProject(fx));
    const tail = 'printf "PHASE_DIR=[%s]\\nUNDO_RANGE=[%s]\\n" "$PHASE_DIR" "$UNDO_RANGE"';
    for (const [seed, fences] of [['TARGET_PHASE=07', [phaseResolve, phaseGuard, phaseAnchor]], ['TARGET_PLAN=07-01', [planAnchor]]]) {
      const out = runFences(fx, seed, fences, tail);
      assert.ok(out.includes('PHASE_DIR=[]') && out.includes('UNDO_RANGE=[]'), `${seed}: ${out}`);
    }
  });

  test('workstream: --phase resolves the ACTIVE workstream\'s phase directory; dependency_check follows it', (t) => {
    const fx = createFossilProject({ prefix: 'gsd-4465-ws-' });
    t.after(() => cleanupFossilProject(fx));
    seedPhase(fx.main, '03-root', { '03-01-PLAN.md': '# root\n' });
    commitPlanning(fx, 'docs(03-01): root plan');
    commitFile(fx, 'src/root.js', 'r\n', 'feat(03-01): root-scope work');
    seedWorkstream(fx.main, { name: 'payments', active: true });
    fs.mkdirSync(path.join(fx.main, '.planning', 'workstreams', 'payments', 'phases', '03-pay'), { recursive: true });
    fs.writeFileSync(path.join(fx.main, '.planning', 'workstreams', 'payments', 'phases', '03-pay', '03-01-PLAN.md'), '# pay\n');
    commitPlanning(fx, 'docs(03-01): payments phase plan');
    commitFile(fx, 'src/pay.js', 'p\n', 'feat(03-01): payments work');
    const out = runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect], 'echo "PHASE_DIR=${PHASE_DIR}"');
    assert.ok(out.includes('PHASE_DIR=.planning/workstreams/payments/phases/03-pay'), out);
    assert.deepEqual(subjects(out), ['feat(03-01): payments work', 'docs(03-01): payments phase plan']);
    const pd = runFences(fx, '', [planningRoot], 'echo "PLANNING_DIR=${PLANNING_DIR}"');
    assert.ok(/PLANNING_DIR=.*[\\/]\.planning[\\/]workstreams[\\/]payments$/m.test(pd), pd);
  });

  test('execute_revert: the backout fence plus the commit fence record one revert check-in that undoes the phase', (t) => {
    const fx = createFossilProject({ prefix: 'gsd-4465-exec-' });
    t.after(() => cleanupFossilProject(fx));
    seedPhase(fx.main, '03-auth', { '03-01-PLAN.md': '# auth\n' });
    commitPlanning(fx, 'docs(03-01): plan');
    commitFile(fx, 'src/a.js', 'a\n', 'feat(03-01): add a');
    commitFile(fx, 'src/b.js', 'b\n', 'feat(03-02): add b');
    const select = runFences(fx, 'TARGET_PHASE=03', [phaseResolve, phaseGuard, phaseAnchor, phaseSelect]);
    const ids = select.split('\n').filter((l) => /^[0-9a-f]{16,} feat/.test(l)).map((l) => l.split(' ')[0]);
    assert.equal(ids.length, 2);
    const loop = ids.map((id) => `HASH=${id}\n${backout}\n[ "$_BACKOUT_RC" -eq 0 ] && [ -z "$_CONFLICTS" ] || { echo CONFLICT; exit 3; }`);
    const out = runFences(fx, 'TARGET_PHASE=03\nREVERT_REASON=test', [...loop, commitPhase], 'echo "REVERT_HASH=[$REVERT_HASH]"');
    assert.match(out, /REVERT_HASH=\[[0-9a-f]{40,64}\]/);
    assert.ok(!fs.existsSync(path.join(fx.main, 'src', 'a.js')) && !fs.existsSync(path.join(fx.main, 'src', 'b.js')));
    const top = fossilOrThrow(fx, ['timeline', '-n', '1', '-t', 'ci', '-F', '%c']).split(/\r?\n/)[0];
    assert.match(top, /^revert\(03\): undo phase 03 — test/);
  });
});
