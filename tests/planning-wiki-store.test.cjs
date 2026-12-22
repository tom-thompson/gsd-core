'use strict';

/**
 * Phase 7b (ADR-XXXX §3): planning docs in the Fossil wiki — PlanningStore seam,
 * path classification, write-through mirror (pull/push/--check/import), stale-write
 * refusal, generated branch/tag pages, GSD/Index, and the PostToolUse/SessionStart hook.
 * Real fossil repositories (tests/helpers/fossil-repo.cjs), skipped without fossil.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo, cleanupFossilRepo, withFossilEnv, fossilOrThrow, openCheckout, FIXTURE_USER,
} = require('./helpers/fossil-repo.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { cleanup } = require('./helpers.cjs');
const { runHook: runHookSeam, requireExited } = require('./helpers/process-seam.cjs');

const ROOT = path.join(__dirname, '..');
const store = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'planning-store.cjs'));
const wiki = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'planning-store-wiki.cjs'));
const vcs = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'vcs.cjs'));
const HOOK = path.join(ROOT, 'hooks', 'gsd-planning-wiki-sync.js');

const skip = skipUnless('fossil');

function writePlanning(dir, rel, text) {
  const abs = path.join(dir, '.planning', ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

function readPlanning(dir, rel) {
  return fs.readFileSync(path.join(dir, '.planning', ...rel.split('/')), 'utf8');
}

describe('classifyPlanningPath / page names (no fossil)', () => {
  test('markdown planning artifacts go to the wiki', () => {
    for (const rel of ['PROJECT.md', 'ROADMAP.md', 'STATE.md', 'REQUIREMENTS.md', 'phases/03-auth/03-01-PLAN.md',
      'phases/03-auth/03-VERIFICATION.md', 'milestones/v1.0-ROADMAP.md', 'todos/pending/x.md', 'threads/t.md',
      'workstreams/api/ROADMAP.md', 'codebase/STACK.md']) {
      assert.equal(store.classifyPlanningPath(rel), 'wiki', rel);
    }
  });

  test('config, machine-local state and generated caches stay local', () => {
    for (const rel of ['config.json', '.wiki-index.json', 'graphs/graph.json', 'graphs/REPORT.md', 'intel/stack.md',
      'sessions/s.md', 'locks/state.md', 'STATE.md.lock', '.milestone-claim.md', '.active-workstream', 'active-workstream',
      'workstreams/api/intel/x.md', 'phases/03/notes.txt', '../escape.md', '', 'Index.md']) {
      assert.equal(store.classifyPlanningPath(rel), 'local', rel);
    }
  });

  test('pageNameFor / relPathForPage round-trip; Windows separators and a .planning/ prefix are accepted', () => {
    assert.equal(store.pageNameFor('phases/03-auth/03-01-PLAN.md'), 'GSD/phases/03-auth/03-01-PLAN');
    assert.equal(store.pageNameFor('phases\\03-auth\\03-01-PLAN.md'), 'GSD/phases/03-auth/03-01-PLAN');
    assert.equal(store.pageNameFor('.planning/STATE.md'), 'GSD/STATE');
    assert.equal(store.pageNameFor('config.json'), null);
    assert.equal(store.relPathForPage('GSD/phases/03-auth/03-01-PLAN'), 'phases/03-auth/03-01-PLAN.md');
    assert.equal(store.relPathForPage('GSD/Index'), null);
    assert.equal(store.relPathForPage('branch/gsd/03-01'), null);
  });

  test('planIdFromBranch and attachedLinks pick a plan\'s PLAN/SUMMARY and its phase VERIFICATION', () => {
    assert.equal(wiki.planIdFromBranch('gsd/03-01'), '03-01');
    assert.equal(wiki.planIdFromBranch('gsd/03.1-02'), '03.1-02');
    assert.equal(wiki.planIdFromBranch('feature/x'), null);
    const pages = ['GSD/phases/03-auth/03-01-PLAN', 'GSD/phases/03-auth/03-01-SUMMARY', 'GSD/phases/03-auth/03-02-PLAN',
      'GSD/phases/03-auth/03-VERIFICATION', 'GSD/ROADMAP'];
    assert.deepEqual(wiki.attachedLinks(pages, { branch: 'gsd/03-01' }).sort(),
      ['GSD/phases/03-auth/03-01-PLAN', 'GSD/phases/03-auth/03-01-SUMMARY', 'GSD/phases/03-auth/03-VERIFICATION']);
  });

  test('normalizeWikiContent matches what fossil wiki export returns', () => {
    assert.equal(vcs.normalizeWikiContent('a\r\nb\n\n  '), 'a\nb\n');
    assert.equal(vcs.normalizeWikiContent('no-nl'), 'no-nl\n');
    assert.equal(vcs.normalizeWikiContent('  \n'), '');
  });
});

describe('WikiPlanningStore and the mirror on a real repository', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo({ prefix: 'gsd-wiki-store-' }); });
  afterEach(() => cleanupFossilRepo(repo));
  const inRepo = (fn) => withFossilEnv(repo, fn);

  test('round trip: write, read, list, exists, artifactId, remove', () => inRepo(() => {
    const s = new wiki.WikiPlanningStore(repo.main);
    assert.deepEqual(s.read('STATE.md'), { ok: true, value: null });
    const w = s.write('phases/03-auth/03-01-PLAN.md', '# Plan\n\nbody');
    assert.equal(w.ok, true, w.reason);
    assert.match(w.value, /^[0-9a-f]{40,64}$/);
    assert.equal(s.artifactId('phases/03-auth/03-01-PLAN.md').value, w.value);
    assert.equal(s.read('phases/03-auth/03-01-PLAN.md').value, '# Plan\n\nbody\n');
    assert.equal(s.exists('phases/03-auth/03-01-PLAN.md').value, true);
    s.write('STATE.md', 'state');
    assert.deepEqual(s.list().value, ['STATE.md', 'phases/03-auth/03-01-PLAN.md']);
    assert.equal(s.write('config.json', '{}').ok, false, 'local paths are refused by the wiki store');
    assert.equal(s.remove('STATE.md').ok, true);
    assert.equal(s.exists('STATE.md').value, false);
    assert.deepEqual(s.list().value, ['phases/03-auth/03-01-PLAN.md']);
    // The raw page name is the documented one.
    assert.match(fossilOrThrow(repo, ['wiki', 'export', 'GSD/phases/03-auth/03-01-PLAN']), /# Plan/);
  }));

  test('write with a stale expectedArtifactId is refused (stale_page)', () => inRepo(() => {
    const s = new wiki.WikiPlanningStore(repo.main);
    const first = s.write('ROADMAP.md', 'v1').value;
    const second = s.write('ROADMAP.md', 'v2', { expectedArtifactId: first });
    assert.equal(second.ok, true);
    const stale = s.write('ROADMAP.md', 'v3', { expectedArtifactId: first });
    assert.equal(stale.ok, false);
    assert.match(stale.reason, /^stale_page/);
    assert.equal(s.read('ROADMAP.md').value, 'v2\n');
    assert.match(s.write('NEW.md', 'x', { expectedArtifactId: null }).value, /^[0-9a-f]+$/);
    assert.match(s.write('NEW.md', 'y', { expectedArtifactId: null }).reason, /^stale_page/);
  }));

  test('import uploads the tree, turns the store on, sets the ignore-glob and writes GSD/Index', () => inRepo(() => {
    writePlanning(repo.main, 'PROJECT.md', '# Project\n');
    writePlanning(repo.main, 'phases/01-a/01-01-PLAN.md', '# P\n');
    writePlanning(repo.main, 'config.json', '{"mode":"yolo"}\n');
    writePlanning(repo.main, 'graphs/graph.json', '{}');
    assert.equal(wiki.resolveStoreMode(repo.main), 'files');
    const r = wiki.importTree({ projectRoot: repo.main });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.created.sort(), ['PROJECT.md', 'phases/01-a/01-01-PLAN.md']);
    assert.equal(wiki.resolveStoreMode(repo.main), 'wiki');
    const cfg = JSON.parse(readPlanning(repo.main, 'config.json'));
    assert.equal(cfg.planning.store, 'wiki');
    assert.equal(cfg.mode, 'yolo', 'other config keys are kept');
    assert.equal(r.ignore_glob, '.planning');
    assert.match(fossilOrThrow(repo, ['settings', 'ignore-glob']), /\.planning\b/);
    const names = vcs.wikiList(repo.main).value;
    assert.ok(names.includes('GSD/Index'));
    assert.ok(!names.some(n => /config|graph/.test(n)), 'local files never reach the wiki');
    assert.match(vcs.wikiExport(repo.main, 'GSD/Index').value, /phases\/01-a\/01-01-PLAN/);
    // Fossil status does not report the mirror.
    assert.deepEqual(vcs.untrackedFiles(repo.main).value.filter(f => f.startsWith('.planning')), []);
  }));

  test('pull fills a second checkout\'s mirror; push writes back; push --check reports drift', () => inRepo(() => {
    writePlanning(repo.main, 'ROADMAP.md', '# Roadmap\n');
    wiki.importTree({ projectRoot: repo.main });
    const other = openCheckout(repo, 'other');
    fs.mkdirSync(path.join(other, '.planning'));
    const pulled = wiki.pull({ projectRoot: other });
    assert.equal(pulled.ok, true, JSON.stringify(pulled));
    assert.deepEqual(pulled.pulled, ['ROADMAP.md']);
    assert.equal(readPlanning(other, 'ROADMAP.md'), '# Roadmap\n');

    assert.equal(wiki.push({ projectRoot: other }, { check: true }).ok, true, 'in sync after pull');
    writePlanning(other, 'ROADMAP.md', '# Roadmap\n\n- phase 1\n');
    const drift = wiki.push({ projectRoot: other }, { check: true });
    assert.equal(drift.ok, false);
    assert.deepEqual(drift.drift, ['ROADMAP.md']);
    const pushed = wiki.push({ projectRoot: other });
    assert.equal(pushed.ok, true, JSON.stringify(pushed));
    assert.deepEqual(pushed.pushed, ['ROADMAP.md']);
    assert.equal(vcs.wikiExport(repo.main, 'GSD/ROADMAP').value, '# Roadmap\n\n- phase 1\n', 'visible from the main checkout at once');
    assert.equal(wiki.push({ projectRoot: other }, { check: true }).ok, true);
    // A page that exists only in the wiki is drift for the main checkout's mirror until pulled.
    assert.deepEqual(wiki.push({ projectRoot: repo.main }, { check: true }).drift, ['ROADMAP.md']);
    assert.equal(wiki.pull({ projectRoot: repo.main }).ok, true);
    assert.equal(wiki.push({ projectRoot: repo.main }, { check: true }).ok, true);
  }));

  test('stale write: two pulls, two pushes — the second is refused and the wiki keeps the first', () => inRepo(() => {
    writePlanning(repo.main, 'STATE.md', 'base\n');
    wiki.importTree({ projectRoot: repo.main });
    const a = openCheckout(repo, 'a');
    const b = openCheckout(repo, 'b');
    for (const dir of [a, b]) {
      fs.mkdirSync(path.join(dir, '.planning'));
      assert.equal(wiki.pull({ projectRoot: dir }).ok, true);
    }
    writePlanning(a, 'STATE.md', 'from a\n');
    writePlanning(b, 'STATE.md', 'from b\n');
    assert.deepEqual(wiki.push({ projectRoot: a }).pushed, ['STATE.md']);
    const second = wiki.push({ projectRoot: b });
    assert.equal(second.ok, false);
    assert.deepEqual(second.stale, ['STATE.md']);
    assert.equal(vcs.wikiExport(repo.main, 'GSD/STATE').value, 'from a\n');
    // b's pull does not clobber its unpushed edit: reported as a conflict.
    const p = wiki.pull({ projectRoot: b });
    assert.deepEqual(p.conflicts, ['STATE.md']);
    assert.equal(readPlanning(b, 'STATE.md'), 'from b\n');
  }));

  test('push holds the planning lock: a second writer in the same checkout waits and, past the budget, writes nothing', () => inRepo(() => {
    writePlanning(repo.main, 'STATE.md', 'base\n');
    wiki.importTree({ projectRoot: repo.main });
    const indexBefore = fs.readFileSync(path.join(repo.main, '.planning', wiki.MIRROR_INDEX), 'utf8');
    writePlanning(repo.main, 'STATE.md', 'edited\n');
    // Another writer (this live process) holds .planning/.lock.
    const lockPath = path.join(repo.main, '.planning', '.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, cwd: repo.main, acquired: new Date().toISOString() }));
    let t = Date.now();
    let waited = 0;
    const lockClock = {
      now: () => t, nowIso: () => new Date(t).toISOString(), today: () => '2026-01-01', localToday: () => '2026-01-01',
      sleep: (ms) => { t += ms; waited += ms; },
    };
    const blocked = wiki.push({ projectRoot: repo.main }, { lockClock });
    assert.equal(blocked.ok, false);
    assert.match(blocked.errors.join('\n'), /^planning_lock: /);
    assert.ok(waited >= 10000, `push waited on the lock (${waited}ms)`);
    assert.equal(vcs.wikiExport(repo.main, 'GSD/STATE').value, 'base\n', 'no page written while the lock is held');
    assert.equal(fs.readFileSync(path.join(repo.main, '.planning', wiki.MIRROR_INDEX), 'utf8'), indexBefore, 'index untouched');
    assert.ok(fs.existsSync(lockPath), 'a live holder\'s lock is never stolen');
    // --check reads only and does not take the lock.
    assert.deepEqual(wiki.push({ projectRoot: repo.main }, { check: true, lockClock }).drift, ['STATE.md']);
    // Holder releases: the push goes through and releases the lock itself.
    fs.unlinkSync(lockPath);
    const r = wiki.push({ projectRoot: repo.main });
    assert.deepEqual(r.pushed, ['STATE.md']);
    assert.equal(vcs.wikiExport(repo.main, 'GSD/STATE').value, 'edited\n');
    assert.equal(fs.existsSync(lockPath), false, 'lock released after the push');
  }));

  test('a mirror file deleted locally removes its page on push', () => inRepo(() => {
    writePlanning(repo.main, 'todos/pending/t1.md', 'todo\n');
    wiki.importTree({ projectRoot: repo.main });
    fs.unlinkSync(path.join(repo.main, '.planning', 'todos', 'pending', 't1.md'));
    const r = wiki.push({ projectRoot: repo.main });
    assert.deepEqual(r.removed, ['todos/pending/t1.md']);
    assert.equal(vcs.wikiExport(repo.main, 'GSD/todos/pending/t1').value, null);
  }));

  test('attach writes branch/<executor-branch> and tag/<milestone> pages linking the GSD pages', () => inRepo(() => {
    writePlanning(repo.main, 'phases/03-auth/03-01-PLAN.md', '# plan\n');
    writePlanning(repo.main, 'phases/03-auth/03-01-SUMMARY.md', '# summary\n');
    writePlanning(repo.main, 'phases/03-auth/03-VERIFICATION.md', '# verification\n');
    writePlanning(repo.main, 'phases/03-auth/03-02-PLAN.md', '# other plan\n');
    writePlanning(repo.main, 'milestones/v1.0-MILESTONE-AUDIT.md', 'Milestone went well.\n');
    writePlanning(repo.main, 'MILESTONES.md', '# milestones\n');
    wiki.importTree({ projectRoot: repo.main });

    const b = wiki.attach({ projectRoot: repo.main }, { branch: 'gsd/03-01' });
    assert.equal(b.ok, true, b.reason);
    assert.equal(b.page, 'branch/gsd/03-01');
    const text = vcs.wikiExport(repo.main, 'branch/gsd/03-01').value;
    assert.match(text, /03-01-PLAN/);
    assert.match(text, /03-01-SUMMARY/);
    assert.match(text, /03-VERIFICATION/);
    assert.doesNotMatch(text, /03-02-PLAN/);
    assert.ok(vcs.wikiList(repo.main, { all: true }).value.includes('branch/gsd/03-01'));

    const t = wiki.attach({ projectRoot: repo.main }, { tag: 'v1.0' });
    assert.equal(t.ok, true, t.reason);
    const tagText = vcs.wikiExport(repo.main, 'tag/v1.0').value;
    assert.match(tagText, /Milestone went well/);
    assert.match(tagText, /MILESTONES/);
  }));

  test('new project in a Fossil checkout: config-new-project sets planning.store "wiki"; planning import creates the mirror index', () => inRepo(() => {
    const made = runTools(['config-new-project', '{}'], repo.main);
    assert.equal(made.exitCode, 0, made.stderr);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo.main, '.planning', 'config.json'), 'utf8'));
    assert.equal(cfg.planning.store, 'wiki');
    writePlanning(repo.main, 'PROJECT.md', '# Project\n');
    const imp = JSON.parse(runTools(['planning', 'import'], repo.main).stdout);
    assert.equal(imp.ok, true, JSON.stringify(imp));
    assert.ok(fs.existsSync(path.join(repo.main, '.planning', wiki.MIRROR_INDEX)), 'mirror index written');
    assert.equal(vcs.wikiExport(repo.main, 'GSD/PROJECT').value, '# Project\n');
    // An explicit choice wins; outside a checkout the key stays unset.
    const other = openCheckout(repo, 'other');
    assert.equal(runTools(['config-new-project', '{"planning":{"store":"files"}}'], other).exitCode, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(other, '.planning', 'config.json'), 'utf8')).planning.store, 'files');
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gsd-no-checkout-')));
    try {
      assert.equal(runTools(['config-new-project', '{}'], plain).exitCode, 0);
      const plainCfg = JSON.parse(fs.readFileSync(path.join(plain, '.planning', 'config.json'), 'utf8'));
      assert.equal(plainCfg.planning?.store, undefined);
    } finally { cleanup(plain); }
  }));

  test('CLI: planning status / push --check / attach through gsd-tools', () => inRepo(() => {
    writePlanning(repo.main, 'ROADMAP.md', '# r\n');
    const imp = JSON.parse(runTools(['planning', 'import'], repo.main).stdout);
    assert.equal(imp.ok, true, JSON.stringify(imp));
    const st = JSON.parse(runTools(['planning', 'status'], repo.main).stdout);
    assert.equal(st.mode, 'wiki');
    assert.equal(st.in_sync, 1);
    writePlanning(repo.main, 'ROADMAP.md', '# r2\n');
    const chk = runTools(['planning', 'push', '--check'], repo.main);
    assert.notEqual(chk.exitCode, 0);
    assert.deepEqual(JSON.parse(chk.stdout).drift, ['ROADMAP.md']);
    const pushed = runTools(['planning', 'push'], repo.main);
    assert.equal(pushed.exitCode, 0, pushed.stderr);
    assert.equal(runTools(['planning', 'push', '--check'], repo.main).exitCode, 0);
    assert.equal(runTools(['planning', 'attach'], repo.main).exitCode, 2, 'attach needs --branch or --tag');
  }));

  test('store "files" makes pull/push no-ops', () => inRepo(() => {
    writePlanning(repo.main, 'config.json', JSON.stringify({ planning: { store: 'files' } }));
    writePlanning(repo.main, 'ROADMAP.md', '# r\n');
    assert.equal(wiki.resolveStoreMode(repo.main), 'files');
    const r = wiki.runPlanningWikiCommand({ projectRoot: repo.main }, 'push', []);
    assert.equal(r.skipped, true);
    assert.equal(vcs.wikiList(repo.main).value.length, 0);
  }));
});

describe('gsd-planning-wiki-sync hook', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo({ prefix: 'gsd-wiki-hook-' }); });
  afterEach(() => cleanupFossilRepo(repo));

  function runHook(payload) {
    const r = requireExited(runHookSeam(HOOK, [], {
      input: JSON.stringify(payload),
      env: { ...process.env, FOSSIL_HOME: repo.home, FOSSIL_USER: FIXTURE_USER },
    }), 'planning-wiki-sync hook');
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  test('a PostToolUse Edit under .planning/ updates the wiki page', () => {
    writePlanning(repo.main, 'ROADMAP.md', '# r\n');
    withFossilEnv(repo, () => wiki.importTree({ projectRoot: repo.main }));
    const file = writePlanning(repo.main, 'ROADMAP.md', '# r\n\nedited by agent\n');
    const r = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: repo.main, tool_input: { file_path: file } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(withFossilEnv(repo, () => vcs.wikiExport(repo.main, 'GSD/ROADMAP').value), '# r\n\nedited by agent\n');
  });

  test('a new file written under .planning/ creates its page; config.json and store "files" are left alone', () => {
    writePlanning(repo.main, 'ROADMAP.md', '# r\n');
    withFossilEnv(repo, () => wiki.importTree({ projectRoot: repo.main }));
    const file = writePlanning(repo.main, 'phases/02-x/02-01-PLAN.md', '# new plan\n');
    assert.equal(runHook({ hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: repo.main, tool_input: { file_path: file } }).status, 0);
    assert.equal(withFossilEnv(repo, () => vcs.wikiExport(repo.main, 'GSD/phases/02-x/02-01-PLAN').value), '# new plan\n');

    const cfg = path.join(repo.main, '.planning', 'config.json');
    const before = withFossilEnv(repo, () => vcs.wikiList(repo.main).value);
    assert.equal(runHook({ hook_event_name: 'PostToolUse', tool_name: 'Write', cwd: repo.main, tool_input: { file_path: cfg } }).status, 0);
    assert.deepEqual(withFossilEnv(repo, () => vcs.wikiList(repo.main).value), before);
  });

  test('a stale page is not overwritten and the agent is told to pull', () => {
    writePlanning(repo.main, 'STATE.md', 'base\n');
    withFossilEnv(repo, () => {
      wiki.importTree({ projectRoot: repo.main });
      vcs.wikiWrite(repo.main, 'GSD/STATE', 'changed elsewhere\n');
    });
    const file = writePlanning(repo.main, 'STATE.md', 'local edit\n');
    const r = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: repo.main, tool_input: { file_path: file } });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /stale_page/);
    assert.equal(withFossilEnv(repo, () => vcs.wikiExport(repo.main, 'GSD/STATE').value), 'changed elsewhere\n');
  });

  test('SessionStart pulls the mirror', () => {
    writePlanning(repo.main, 'ROADMAP.md', '# r\n');
    withFossilEnv(repo, () => {
      wiki.importTree({ projectRoot: repo.main });
      vcs.wikiWrite(repo.main, 'GSD/ROADMAP', '# r\n\nfrom another checkout\n');
    });
    const r = runHook({ hook_event_name: 'SessionStart', source: 'startup', cwd: repo.main });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readPlanning(repo.main, 'ROADMAP.md'), '# r\n\nfrom another checkout\n');
  });

  test('outside a checkout the hook is a silent no-op', () => {
    const r = runHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: repo.root, tool_input: { file_path: path.join(repo.root, '.planning', 'x.md') } });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '');
  });
});
