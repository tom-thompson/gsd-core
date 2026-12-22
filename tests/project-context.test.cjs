'use strict';

/**
 * #6043 (ADR-4908 §1-§3), ported to Fossil (ADR-XXXX): resolveProjectContext is
 * the only root resolver. Fixtures are real Fossil repositories
 * (tests/helpers/fossil-repo.cjs). An executor checkout is made by
 * vcs.createCheckout with `mainRoot`, so it carries the GSD marker that names
 * the main checkout, the same way `gsd-tools checkout create` makes one.
 * IO / fossil failure is injected via deps.execFossil, never chmod.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const { cleanup } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, withFossilEnv, fossilOrThrow } = require('./helpers/fossil-repo.cjs');

const { resolveProjectContext, readCheckoutLayout } = require('../gsd-core/bin/lib/project-context.cjs');
const vcs = require('../gsd-core/bin/lib/vcs.cjs');

const fossilSkip = skipUnless('fossil');

function real(p) {
  return fs.realpathSync.native(p);
}

function write(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function subdir(root, depth) {
  const parts = Array.from({ length: depth }, (_, i) => `d${i + 1}`);
  const dir = path.join(root, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function mkTmp(t, prefix = 'gsd-6043-') {
  const dir = real(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => cleanup(dir));
  return dir;
}

/** A fixture repo whose main checkout optionally holds a .planning/. */
function mkRepo(t, { planning = false } = {}) {
  const fx = createFossilRepo({ prefix: 'gsd-6043-' });
  t.after(() => cleanupFossilRepo(fx));
  fx.main = real(fx.main);
  if (planning) write(path.join(fx.main, '.planning', 'PROJECT.md'), '# project\n');
  return fx;
}

/** An executor checkout of `fx` in `<fx.root>/<name>` on a new branch, marker naming the main checkout. */
function mkExecutorCheckout(fx, name, branch = `gsd/${name}`) {
  const dir = path.join(fx.root, name);
  const made = withFossilEnv(fx, () => vcs.createCheckout({ repository: fx.repository, dir, branch, mainRoot: fx.main }));
  assert.ok(made.ok, made.ok ? '' : made.reason);
  return real(dir);
}

const TIMED_OUT = Object.freeze({ exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', error: null, timedOut: true });

describe('project-context: main checkout', { skip: fossilSkip }, () => {
  test('main checkout root', (t) => {
    const { main } = mkRepo(t, { planning: true });
    const ctx = resolveProjectContext(main);
    assert.equal(ctx.projectRoot, main);
    assert.equal(ctx.worktreeRoot, main);
    assert.equal(ctx.repoRoot, main);
    assert.equal(ctx.planningRoot, real(path.join(main, '.planning')));
    assert.equal(ctx.isLinkedWorktree, false);
    assert.equal(ctx.provenance.source, 'ancestor');
    assert.equal(ctx.provenance.layout, 'filesystem');
    assert.equal(ctx.provenance.reason, 'ok');
    assert.equal(ctx.provenance.degraded, false);
    assert.deepEqual(ctx.provenance.warnings, []);
    assert.equal('gitCommonDir' in ctx, false);
    assert.equal(Object.isFrozen(ctx), true, 'ProjectContext is frozen');
  });

  test('main subdirectory', (t) => {
    const { main } = mkRepo(t, { planning: true });
    for (const depth of [1, 3]) {
      const ctx = resolveProjectContext(subdir(main, depth));
      assert.equal(ctx.projectRoot, main, `depth ${depth}`);
      assert.equal(ctx.worktreeRoot, main, `depth ${depth}`);
      assert.equal(ctx.repoRoot, main, `depth ${depth}`);
      assert.equal(ctx.isLinkedWorktree, false, `depth ${depth}`);
    }
  });
});

describe('project-context: executor checkout', { skip: fossilSkip }, () => {
  test('executor checkout root: its own top, the main checkout as repoRoot', (t) => {
    const fx = mkRepo(t, { planning: true });
    const co = mkExecutorCheckout(fx, 'exec-a');
    write(path.join(co, '.planning', 'PROJECT.md'), '# project\n');
    const ctx = resolveProjectContext(co);
    assert.equal(ctx.projectRoot, co);
    assert.equal(ctx.worktreeRoot, co);
    assert.equal(ctx.repoRoot, fx.main);
    assert.equal(ctx.isLinkedWorktree, true);
  });

  test('executor checkout subdirectory (#4885)', (t) => {
    const fx = mkRepo(t, { planning: true });
    const co = mkExecutorCheckout(fx, 'exec-a');
    for (const depth of [1, 2, 3]) {
      const ctx = resolveProjectContext(subdir(co, depth));
      assert.equal(ctx.worktreeRoot, co, `depth ${depth}`);
      assert.equal(ctx.repoRoot, fx.main, `depth ${depth}`);
      assert.equal(ctx.isLinkedWorktree, true, `depth ${depth}`);
    }
  });

  test('a checkout without planning falls back to the main checkout', (t) => {
    const fx = mkRepo(t, { planning: true });
    const co = mkExecutorCheckout(fx, 'exec-a');
    const ctx = resolveProjectContext(subdir(co, 2));
    assert.equal(ctx.projectRoot, fx.main);
    assert.equal(ctx.planningRoot, real(path.join(fx.main, '.planning')));
    assert.equal(ctx.worktreeRoot, co);
    assert.equal(ctx.repoRoot, fx.main);
    assert.equal(ctx.provenance.source, 'main-checkout');
  });

  test('a plain second `fossil open` (no GSD marker) is its own main checkout', (t) => {
    const fx = mkRepo(t);
    const other = path.join(fx.root, 'plain');
    fs.mkdirSync(other);
    withFossilEnv(fx, () => vcs.createCheckout({ repository: fx.repository, dir: other }));
    const ctx = resolveProjectContext(other);
    assert.equal(ctx.worktreeRoot, real(other));
    assert.equal(ctx.repoRoot, real(other));
    assert.equal(ctx.isLinkedWorktree, false);
  });

  test('a marker naming a main checkout that is gone is ignored', (t) => {
    const fx = mkRepo(t);
    const co = mkExecutorCheckout(fx, 'exec-a');
    fs.writeFileSync(path.join(co, vcs.CHECKOUT_MARKER), JSON.stringify({ main: path.join(fx.root, 'no-such-dir') }));
    const ctx = resolveProjectContext(co);
    assert.equal(ctx.repoRoot, co);
    assert.equal(ctx.isLinkedWorktree, false);
  });

  test('the executor marker never shows as unmanaged work', (t) => {
    const fx = mkRepo(t);
    const co = mkExecutorCheckout(fx, 'exec-a');
    const clean = withFossilEnv(fx, () => vcs.isClean(co));
    assert.deepEqual(clean, { ok: true, value: true });
  });
});

describe('project-context: planning store', { skip: fossilSkip }, () => {
  test('symlinked planning store (#4815)', (t) => {
    const fx = mkRepo(t);
    const store = path.join(mkTmp(t), 'external-store');
    write(path.join(store, 'planning', 'PROJECT.md'), '# external\n');
    try {
      fs.symlinkSync(path.join(store, 'planning'), path.join(fx.main, '.planning'), 'junction');
    } catch (e) {
      t.skip(`cannot create a directory link here: ${e.code}`);
      return;
    }
    const ctx = resolveProjectContext(subdir(fx.main, 1));
    assert.equal(ctx.projectRoot, fx.main);
    assert.equal(ctx.planningRoot, real(path.join(store, 'planning')));
    assert.equal(ctx.worktreeRoot, fx.main);
  });

  test('nested checkout boundary kept (#2843)', (t) => {
    const outer = mkRepo(t, { planning: true });
    const inner = mkRepo(t);
    // Move the inner checkout under the outer one: a nested project.
    const child = path.join(outer.main, 'child');
    fs.mkdirSync(child);
    // fossil refuses to open inside another checkout without --nested.
    fossilOrThrow(inner, ['open', inner.repository, '--nested', '--nosync'], child);
    const start = subdir(real(child), 1);
    const ctx = resolveProjectContext(start);
    assert.notEqual(ctx.projectRoot, outer.main, 'must not cross into the outer project');
    assert.equal(ctx.projectRoot, start);
    assert.equal(ctx.provenance.source, 'none');
    assert.equal(ctx.worktreeRoot, real(child));
  });

  test('workspace sub_repos executor checkout (#4908 comment)', (t) => {
    const fx = mkRepo(t);
    const ws = path.join(mkTmp(t), 'workspace');
    write(path.join(ws, '.planning', 'config.json'), JSON.stringify({ planning: { sub_repos: ['wt-a'] } }));
    const dir = path.join(ws, 'wt-a');
    const made = withFossilEnv(fx, () => vcs.createCheckout({ repository: fx.repository, dir, branch: 'feat-ws', mainRoot: fx.main }));
    assert.ok(made.ok, made.ok ? '' : made.reason);
    const ctx = resolveProjectContext(subdir(real(dir), 1));
    assert.equal(ctx.projectRoot, real(ws));
    assert.equal(ctx.worktreeRoot, real(dir));
    assert.equal(ctx.repoRoot, fx.main);
    assert.equal(ctx.provenance.source, 'workspace');
  });
});

describe('project-context: explicit project dir', { skip: fossilSkip }, () => {
  test('explicit project dir', (t) => {
    const fx = mkRepo(t, { planning: true });
    const elsewhere = mkTmp(t);
    const ctx = resolveProjectContext(elsewhere, { explicit: fx.main });
    assert.equal(ctx.projectRoot, fx.main);
    assert.equal(ctx.worktreeRoot, fx.main);
    assert.equal(ctx.repoRoot, fx.main);
    assert.equal(ctx.provenance.source, 'explicit');
  });

  test('explicit dir inside an executor checkout', (t) => {
    const fx = mkRepo(t, { planning: true });
    const co = mkExecutorCheckout(fx, 'exec-a');
    const ctx = resolveProjectContext(mkTmp(t), { explicit: co });
    assert.equal(ctx.projectRoot, co);
    assert.equal(ctx.worktreeRoot, co);
    assert.equal(ctx.repoRoot, fx.main);
    assert.equal(ctx.isLinkedWorktree, true);
    assert.equal(ctx.provenance.source, 'explicit');
  });
});

describe('project-context: outside a checkout and fossil degradation', () => {
  test('not a checkout: the start directory, not degraded, no process started', (t) => {
    const root = mkTmp(t);
    write(path.join(root, '.planning', 'config.json'), '{}');
    const calls = [];
    const ctx = resolveProjectContext(root, { deps: { execFossil: (args) => { calls.push(args); return TIMED_OUT; } } });
    assert.equal(ctx.worktreeRoot, root);
    assert.equal(ctx.repoRoot, root);
    assert.equal(ctx.provenance.reason, 'not_checkout');
    assert.equal(ctx.provenance.degraded, false);
    assert.equal(ctx.provenance.layout, 'filesystem');
    assert.equal(ctx.projectRoot, root, 'the planning walk-up still runs outside a checkout');
    assert.deepEqual(calls, []);
  });

  test('when the reader declines, a fossil timeout degrades', (t) => {
    const start = mkTmp(t);
    const calls = [];
    const ctx = resolveProjectContext(start, {
      deps: { readCheckoutLayout: () => null, execFossil: (args, opts) => { calls.push({ args, opts }); return TIMED_OUT; } },
    });
    assert.equal(ctx.provenance.layout, 'fossil');
    assert.equal(ctx.provenance.reason, 'fossil_timed_out');
    assert.equal(ctx.provenance.degraded, true);
    assert.equal(ctx.worktreeRoot, start);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.cwd, start, 'fossil runs from the start directory');
    assert.equal(typeof calls[0].opts.timeout, 'number', 'the fossil call is bounded');
  });

  test('when the reader declines, a spawn failure degrades', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readCheckoutLayout: () => null,
        execFossil: () => ({ exitCode: 127, stdout: '', stderr: '', signal: null, error: new Error('spawn fossil ENOENT'), timedOut: false }),
      },
    });
    assert.equal(ctx.provenance.reason, 'fossil_unavailable');
    assert.equal(ctx.provenance.degraded, true);
  });

  test('when the reader declines, "not within an open checkout" is not_checkout and not degraded', (t) => {
    const start = mkTmp(t);
    const ctx = resolveProjectContext(start, {
      deps: {
        readCheckoutLayout: () => null,
        execFossil: () => ({ exitCode: 1, stdout: '', stderr: 'current directory is not within an open checkout\n', signal: null, error: null, timedOut: false }),
      },
    });
    assert.equal(ctx.provenance.reason, 'not_checkout');
    assert.equal(ctx.provenance.degraded, false);
  });

  test('when the reader declines, fossil answers through vcs.checkoutInfo', { skip: fossilSkip }, (t) => {
    const fx = mkRepo(t, { planning: true });
    const co = mkExecutorCheckout(fx, 'exec-a');
    const ctx = withFossilEnv(fx, () => resolveProjectContext(subdir(co, 1), { deps: { readCheckoutLayout: () => null } }));
    assert.equal(ctx.provenance.layout, 'fossil');
    assert.equal(ctx.worktreeRoot, co);
    assert.equal(ctx.repoRoot, fx.main);
  });
});

describe('readCheckoutLayout', { skip: fossilSkip }, () => {
  test('agrees with fossil info on the checkout root, from any depth', (t) => {
    const fx = mkRepo(t);
    for (const depth of [0, 1, 4]) {
      const start = subdir(fx.main, depth);
      const facts = readCheckoutLayout(start);
      const info = withFossilEnv(fx, () => vcs.checkoutInfo(start));
      assert.ok(info.ok);
      assert.equal(facts.worktreeRoot, real(info.value.root), `depth ${depth}`);
    }
  });

  test('an unreadable start declines (null) so fossil is asked', () => {
    assert.equal(readCheckoutLayout(path.join(os.tmpdir(), 'gsd-6043-does-not-exist-' + process.pid)), null);
  });
});

describe('project-context: invariants property', { skip: fossilSkip }, () => {
  test('invariants hold for main/executor checkouts at any depth', (t) => {
    const fx = mkRepo(t);
    const co = mkExecutorCheckout(fx, 'exec-p');
    fc.assert(
      fc.property(
        fc.record({ linked: fc.boolean(), planningAt: fc.constantFrom('main', 'co', 'none'), depth: fc.integer({ min: 0, max: 4 }) }),
        ({ linked, planningAt, depth }) => {
          for (const p of [fx.main, co]) cleanup(path.join(p, '.planning'));
          if (planningAt === 'main') write(path.join(fx.main, '.planning', 'config.json'), '{}');
          if (planningAt === 'co') write(path.join(linked ? co : fx.main, '.planning', 'config.json'), '{}');
          const start = subdir(linked ? co : fx.main, depth);
          const ctx = resolveProjectContext(start);
          assert.equal(ctx.isLinkedWorktree, ctx.worktreeRoot !== ctx.repoRoot);
          assert.equal(ctx.isLinkedWorktree, linked);
          assert.ok(start === ctx.worktreeRoot || start.startsWith(ctx.worktreeRoot + path.sep), 'worktreeRoot contains the start');
          if (ctx.provenance.source === 'none') assert.equal(ctx.projectRoot, start);
          else assert.ok(fs.existsSync(path.join(ctx.projectRoot, '.planning')), 'projectRoot holds .planning');
          if (planningAt === 'none') assert.equal(ctx.provenance.source, 'none');
        },
      ),
      { seed: 6043, numRuns: 25 },
    );
  });
});
