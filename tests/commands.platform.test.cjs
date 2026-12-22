'use strict';

/**
 * Platform-sensitive tests split out of tests/commands.test.cjs (#5074).
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier. The tests below carry the platform signal, so
 * they live here; tests/commands.test.cjs stays signal-free and runs on Linux only.
 * Linux lanes run both files. Add a new platform-sensitive test HERE, not in the
 * base file — the generator fails if a split base regains a platform signal.
 *
 * Moved tests and why each needs a real OS:
 * - "[#4652] a symlink inside pending/ whose target is a real file outside the todos root is rejected — the outside target is untouched" — creates a real symlink via fs.symlinkSync (symlink-keyword)
 * - "PATH-NORMALIZATION: resolved under project root via realpath → no false positive" — exercises realpath-style symlink path normalization (symlink-keyword)
 * - "home-default effort config gap: applies home-level effort when project config has no effort section" — overrides HOME/USERPROFILE to test home-directory config resolution (windows-env-var)
 * - "B12 (negative proof): symlinked .toml — skipped, target byte-identical after" — creates a real symlink via fs.symlinkSync (symlink-keyword)
 * - "#5682: symlinked keyed dir refused" — creates a real directory symlink at the keyed dispatch-isolation path; creation needs privilege on Windows (symlink-keyword)
 */

const { test, describe, beforeEach, afterEach } = require('node:test');

// #5017: pinned GSD_HOME (next to HOME) is put back after each test so it never leaks into the next one.
const __ORIG_GSD_HOME = process.env.GSD_HOME;
require('node:test').afterEach(() => {
  if (__ORIG_GSD_HOME === undefined) delete process.env.GSD_HOME;
  else process.env.GSD_HOME = __ORIG_GSD_HOME;
});
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  runGsdTools,
  createTempProject,
  createTempDir,
  cleanup,
  captureFdSync,
} = require('./helpers.cjs');
const { runWithTimedOutCommit: runTimedOut } = require('./helpers/commit-timeout-probe.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, withFossilEnv } = require('./helpers/fossil-repo.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

// ─────────────────────────────────────────────────────────────────────────────
// todo complete — containment boundary (#4327)
// ─────────────────────────────────────────────────────────────────────────────

describe('todo complete — containment boundary (#4327)', () => {
  let tmpDir;
  let pendingDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    pendingDir = path.join(tmpDir, '.planning', 'todos', 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('[#4652] a symlink inside pending/ whose target is a real file outside the todos root is rejected — the outside target is untouched', (t) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-todo-outside-'));
    const linkPath = path.join(pendingDir, 'linked.md');
    try {
      const outsideFile = path.join(outsideDir, 'real-target.md');
      const sentinel = '---\nstatus: pending\n---\nSENTINEL-SYMLINK\n';
      fs.writeFileSync(outsideFile, sentinel);
      try {
        fs.symlinkSync(outsideFile, linkPath, 'file');
      } catch (e) {
        if (e.code === 'EPERM') {
          t.skip('symlink creation is not permitted on this platform (EPERM)');
          return;
        }
        throw e;
      }

      const result = runGsdTools(['todo', 'complete', 'linked.md'], tmpDir);

      assert.strictEqual(result.success, false, 'a symlink pointing outside the todos root must be rejected');
      assert.ok(fs.existsSync(outsideFile), 'the outside symlink target must still exist');
      assert.strictEqual(
        fs.readFileSync(outsideFile, 'utf-8'),
        sentinel,
        'the outside symlink target content must be byte-for-byte untouched',
      );
    } finally {
      cleanup(outsideDir);
      try { fs.unlinkSync(linkPath); } catch { /* not created, or already gone */ }
    }
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-1754-cli-skew-detection.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────

{
  const { checkCliSkew } = require('../gsd-core/bin/lib/cli-skew-check.cjs');

  describe('#1754: checkCliSkew — pure path-comparison skew detection', () => {
    test('PATH-NORMALIZATION: resolved under project root via realpath → no false positive', () => {
      // Even if the resolved path differs in symlink resolution, if it's under the
      // project root, it's not a skew. The caller normalizes paths before calling.
      const warning = checkCliSkew({
        resolvedPath: path.resolve('/home/user/my-project/.claude/gsd-core/bin/gsd-tools.cjs'),
        projectRoot: path.resolve('/home/user/my-project'),
        projectLocalExists: true,
      });
      assert.strictEqual(warning, null, 'No warning when resolved path is under project root (even with realpath normalization)');
    });
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/feat-488-effort-sync.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────

{
  function makeTmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }

  // output() in core.cjs uses fs.writeSync(1, data) — intercept fd=1 writes.
  // Pass raw=false so output() emits JSON (raw=true emits the plain rawValue string).
  function captureOutput(fn) {
    return JSON.parse(captureFdSync(1, fn));
  }

  function makeAgentsDir(tmpDir) {
    const agentsDir = path.join(tmpDir, 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    return agentsDir;
  }

  const AGENT_WITH_EFFORT = `---
name: gsd-planner
description: Plans phases for GSD milestones
effort: medium
---
Body of the agent.
`;

  describe('feat-488: effort sync command', () => {
    test('home-default effort config gap: applies home-level effort when project config has no effort section', () => {
      // The key #488 scenario: user changed ~/.gsd/defaults.json effort settings
      // after install, but the project .planning/config.json has no effort section.
      // cmdEffortSync must pick up the home config (via readGsdEffectiveEffortConfig),
      // not fall back to 'high' (which loadConfig would return).
      //
      // readGsdEffectiveEffortConfig calls os.homedir() directly, and os.homedir()
      // is live (respects process.env.HOME).  We redirect HOME to an isolated
      // tmpHome so the test is hermetic and can assert the real outcome.
      const tmpHome = makeTmpDir('effort-sync-homecfg-');
      const tmpDir = makeTmpDir('effort-sync-project-');
      const agentsDir = makeAgentsDir(tmpDir);
      const agentPath = path.join(agentsDir, 'gsd-planner.md');
      fs.writeFileSync(agentPath, AGENT_WITH_EFFORT); // current: effort: medium

      // Project has .planning/config.json with NO effort section
      const planningDir = path.join(tmpDir, '.planning');
      fs.mkdirSync(planningDir, { recursive: true });
      fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ model_profile: 'balanced' }));

      // Home defaults set the heavy tier effort to low. (#3531: a bare home
      // effort.default would no longer reach gsd-planner — the merged tier
      // ladder answers for tiered agents — so the home fixture pins the tier,
      // which is what this test's claim actually exercises: home-level effort
      // applies when the project config has no effort section.)
      const gsdDir = path.join(tmpHome, '.gsd');
      fs.mkdirSync(gsdDir, { recursive: true });
      fs.writeFileSync(path.join(gsdDir, 'defaults.json'), JSON.stringify({ effort: { routing_tier_defaults: { heavy: 'low' } } }));

      // Isolate HOME (and USERPROFILE for Windows parity) so
      // readGsdEffectiveEffortConfig reads our fixture, not the
      // developer's real ~/.gsd/defaults.json.
      const origHome = process.env.HOME;
      const origUserProfile = process.env.USERPROFILE;
      process.env.HOME = tmpHome;
      process.env.GSD_HOME = tmpHome; // #5017: the defaults store root follows HOME
      process.env.USERPROFILE = tmpHome;

      const { cmdEffortSync } = require('../gsd-core/bin/lib/commands.cjs');
      let result;
      try {
        result = captureOutput(() =>
          cmdEffortSync(resolveProjectContext(tmpDir), false, { dryRun: false, configDir: tmpDir, runtime: 'claude' })
        );
      } finally {
        if (origHome === undefined) {
          delete process.env.HOME;
        } else {
          process.env.HOME = origHome;
        }
        if (origUserProfile === undefined) {
          delete process.env.USERPROFILE;
        } else {
          process.env.USERPROFILE = origUserProfile;
        }
      }

      // With home heavy-tier effort 'low' and the agent currently at 'medium',
      // cmdEffortSync must sync exactly 1 agent and set it to 'low'.
      assert.equal(result.synced, 1, 'should sync 1 agent whose effort differs from home default');
      assert.equal(result.changes[0].agent, 'gsd-planner');
      assert.equal(result.changes[0].from, 'medium');
      assert.equal(result.changes[0].to, 'low', 'effort must be updated to the home-default value');
      assert.ok(
        fs.readFileSync(agentPath, 'utf8').includes('effort: low'),
        'agent file must be rewritten with the home-default effort value'
      );

      cleanup(tmpHome);
      cleanup(tmpDir);
    });
  });

  describe('#3243 (ADR-2313 D7): Codex .toml effort sync', () => {
    function syncCodex(tmpDir, dryRun) {
      const { cmdEffortSync } = require('../gsd-core/bin/lib/commands.cjs');
      return captureOutput(() =>
        cmdEffortSync(resolveProjectContext(tmpDir), false, { dryRun, configDir: tmpDir, runtime: 'codex' })
      );
    }

    test('B12 (negative proof): symlinked .toml — skipped, target byte-identical after', (t) => {
      const tmpDir = makeTmpDir('codex-sync-b12-');
      const agentsDir = makeAgentsDir(tmpDir);
      const targetPath = path.join(tmpDir, 'outside-target.toml');
      const targetContent = 'model = "sonnet"\n';
      fs.writeFileSync(targetPath, targetContent);
      const symlinkPath = path.join(agentsDir, 'gsd-linked.toml');
      try {
        fs.symlinkSync(targetPath, symlinkPath, 'file');
      } catch (error) {
        if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
          t.skip('symlink creation is not available on this platform');
          cleanup(tmpDir);
          return;
        }
        throw error;
      }

      const result = syncCodex(tmpDir, false);

      assert.equal(result.synced, 0);
      assert.ok(
        !result.changes.some(c => c.agent === 'gsd-linked'),
        'a symlinked agent must never be reported as synced',
      );
      assert.equal(fs.readFileSync(targetPath, 'utf8'), targetContent, 'the symlink target must never be written through');

      cleanup(tmpDir);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// #3776: query commit --files reports an empty diff as nothing_to_commit
// ─────────────────────────────────────────────────────────────────────────────

// #5231: `vcs.commit_timeout_ms` must reach the sub-repo commit sites too. Both read it
// through `loadConfig`. The sub-repo is the fixture's Fossil checkout `main/` under the project root.
describe('#5231: vcs.commit_timeout_ms reaches commit-to-subrepo and pr-subrepo', { skip: skipUnless('fossil') }, () => {
  let repo;
  let rootDir;
  afterEach(() => { if (repo) cleanupFossilRepo(repo); repo = undefined; rootDir = undefined; });

  function setup(vcsSection) {
    repo = createFossilRepo({ prefix: 'gsd-5231-' });
    rootDir = repo.root;
    fs.mkdirSync(path.join(rootDir, '.planning'), { recursive: true });
    const cfg = { planning: { sub_repos: ['main'] } };
    if (vcsSection) cfg.vcs = vcsSection;
    fs.writeFileSync(path.join(rootDir, '.planning', 'config.json'), JSON.stringify(cfg));
    writeFile(repo, 'seed.js', '// seed\n');
    commitAll(repo, 'seed', ['seed.js']);
    writeFile(repo, 'seed.js', '// changed\n');
  }

  function setTimeoutConfig(ms) {
    fs.writeFileSync(path.join(rootDir, '.planning', 'config.json'),
      JSON.stringify({ planning: { sub_repos: ['main'] }, vcs: { commit_timeout_ms: ms } }));
  }

  const runWithTimedOutCommit = (t, args, cwd) => withFossilEnv(repo, () => runTimedOut(t, args, cwd));

  const commitArgs = ['commit-to-subrepo', 'chore: probe', '--files', 'main/seed.js'];
  const prArgs = (branch) => ['query', 'pr-subrepo', 'fix: probe', '--repo', 'main', '--branch', branch];

  // The sub-repo commands print a JSON report on stdout; assert its shape with the raw text before any access.
  function backendReport(run) {
    const report = JSON.parse(run.output);
    assert.ok(report && report.repos && report.repos.main, `no repos.main in stdout: ${run.output}`);
    return report.repos.main;
  }

  test('commit-to-subrepo passes the configured timeout to fossil commit', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const r = runWithTimedOutCommit(t, commitArgs, rootDir);
    assert.strictEqual(r.timeout, 60000, `stderr: ${r.error}`);
    const backend = backendReport(r);
    assert.strictEqual(backend.reason, 'commit_timeout');
    assert.strictEqual(backend.timed_out, true);
  });

  test('commit-to-subrepo timeout message follows the configured value', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const longer = backendReport(runWithTimedOutCommit(t, commitArgs, rootDir)).error;
    setTimeoutConfig(30000);
    const shorter = backendReport(runWithTimedOutCommit(t, commitArgs, rootDir)).error;
    // Only the configured value differs between the runs, so a differing message shows it reaches the text (ADR-456: no expected text from the owner).
    assert.notStrictEqual(longer, shorter);
  });

  test('commit-to-subrepo accepts the 3600000 ceiling', (t) => {
    setup({ commit_timeout_ms: 3600000 });
    const r = runWithTimedOutCommit(t, commitArgs, rootDir);
    assert.strictEqual(r.timeout, 3600000, `stderr: ${r.error}`);
  });

  const FALLBACK_CASES = [['unset', undefined], ['0', { commit_timeout_ms: 0 }], ['"abc"', { commit_timeout_ms: 'abc' }],
    ['1500.5', { commit_timeout_ms: 1500.5 }], ['ceiling+1', { commit_timeout_ms: 3600001 }],
    ['the quoted number "60000"', { commit_timeout_ms: '60000' }]];
  for (const [label, git] of FALLBACK_CASES) {
    test(`commit-to-subrepo falls back to 30s when vcs.commit_timeout_ms is ${label}`, (t) => {
      setup(git);
      assert.strictEqual(runWithTimedOutCommit(t, commitArgs, rootDir).timeout, 30000);
    });
    test(`pr-subrepo falls back to 30s when vcs.commit_timeout_ms is ${label}`, (t) => {
      setup(git);
      assert.strictEqual(runWithTimedOutCommit(t, prArgs('fix-5231-default'), rootDir).timeout, 30000);
    });
  }

  test('pr-subrepo accepts the 3600000 ceiling', (t) => {
    setup({ commit_timeout_ms: 3600000 });
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-ceiling'), rootDir);
    assert.strictEqual(r.timeout, 3600000, `stderr: ${r.error}`);
  });

  test('pr-subrepo passes the configured timeout to fossil commit', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-timeout'), rootDir);
    assert.strictEqual(r.timeout, 60000, `stderr: ${r.error}`);
  });

  test('pr-subrepo timeout message follows the configured value', (t) => {
    setup({ commit_timeout_ms: 60000 });
    const longer = runWithTimedOutCommit(t, ['--json-errors', ...prArgs('fix-5231-msg-a')], rootDir);
    setTimeoutConfig(30000);
    const shorter = runWithTimedOutCommit(t, ['--json-errors', ...prArgs('fix-5231-msg-b')], rootDir);
    // Only the configured value differs between the runs, so a differing message shows it reaches the text (ADR-456: no expected text from the owner).
    const message = (run) => {
      const parsed = JSON.parse(run.error);
      assert.ok(parsed && typeof parsed.message === 'string', `no string message in stderr: ${run.error}`);
      return parsed.message;
    };
    assert.notStrictEqual(message(longer), message(shorter));
  });

  test('pr-subrepo leaves a legacy-shaped config byte-identical (persist:false)', (t) => {
    setup();
    const cfgPath = path.join(rootDir, '.planning', 'config.json');
    // Hand-written spacing unlike JSON.stringify: any rewrite of the file changes the bytes.
    fs.writeFileSync(cfgPath, '{"base_branch": "develop", "planning": {"sub_repos": ["main"]}}\n');
    const before = fs.readFileSync(cfgPath);
    const r = runWithTimedOutCommit(t, prArgs('fix-5231-legacy'), rootDir);
    // Positive control: the config was read and the commit was reached.
    assert.strictEqual(r.timeout, 30000, `stderr: ${r.error}`);
    assert.deepStrictEqual(fs.readFileSync(cfgPath), before);
  });
});

describe('record-dispatch-isolation keyed per-dispatch records (#5682)', () => {
  let project;
  let outside;
  beforeEach(() => {
    project = createTempProject();
    outside = createTempDir('gsd-5682-outside-');
  });
  afterEach(() => {
    cleanup(project);
    cleanup(outside);
  });

  const KEYED_DIR = path.join('.gsd', 'dispatch-isolation');

  function record(phase, plan) {
    const result = runGsdTools(['record-dispatch-isolation', '--isolation', 'none', '--phase', phase, '--plan', plan], project);
    assert.ok(result.success, `record-dispatch-isolation failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('#5682: symlinked keyed dir refused', () => {
    fs.mkdirSync(path.join(project, '.gsd'), { recursive: true });
    fs.symlinkSync(outside, path.join(project, KEYED_DIR), 'junction');

    const out = record('21', '21-13');
    assert.equal(out.recorded, true, 'the legacy result is unchanged');
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the symlink');
    const legacy = JSON.parse(fs.readFileSync(path.join(project, '.gsd', 'dispatch-isolation-sentinel.json'), 'utf-8'));
    assert.equal(legacy.phase, '21');
    assert.equal(legacy.plan, '21-13');
  });
});
