'use strict';

/**
 * Drift guard for blocking PreToolUse guard budgets (#5180, follow-up to
 * #3981 / #4175).
 *
 * Claude Code documents that a timed-out hook does NOT block the tool call, so
 * a blocking guard registered with a small host budget, or one whose own
 * probe budget is sized to the happy path, silently allows the call it exists
 * to deny. #4175 raised the installer's budget for the blocking guards; this
 * file pins that every other registration surface agrees with the installer
 * (read from the REAL installer output, not a second hand-kept number) and that
 * the OpenCode / Kilo adapters spawn the blocking guards with a bound that holds
 * the shared probe budget x probe count (hooks/lib/vcs-probe.js).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { copyRuntimeFixture } = require('./helpers/install-shared.cjs');
const { cleanup } = require('./helpers.cjs');
const {
  BLOCKING_GUARD_PROBE_TIMEOUT_MS,
  BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES,
} = require('../hooks/lib/vcs-probe.js');

// The blocking-guard name lists and host budget come from the installer's own
// module (the single source every registration surface shares), not from
// literals restated here.
const {
  BLOCKING_GUARD_TIMEOUT_S: HOST_BUDGET_SECONDS,
  BLOCKING_GUARD_NAMES,
  KIMI_BLOCKING_GUARD_NAMES,
  KIMI_UNREGISTERED_BLOCKING_GUARDS,
} = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

// Advisory hook: negative control (must NOT be raised to the blocking budget).
const ADVISORY_PRETOOL = ['gsd-read-guard'];


function hookName(command) {
  const m = /gsd-[a-z-]+(?=\.(?:js|sh))/.exec(command || '');
  return m ? m[0] : null;
}

function collect(hooksByEvent) {
  const out = new Map();
  for (const entries of Object.values(hooksByEvent)) {
    for (const entry of entries) {
      for (const h of entry.hooks) {
        const name = hookName(h.command);
        if (name) out.set(name, h.timeout);
      }
    }
  }
  return out;
}

function pluginTimeouts() {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  return collect(cfg.hooks);
}

function installerTimeouts(t) {
  const { configDir, root } = copyRuntimeFixture({ runtime: 'claude', scope: 'global' });
  t.after(() => cleanup(root));
  const settings = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  return collect(settings.hooks);
}

describe('blocking guard host budgets agree with the installer (#5180)', () => {
  test('installer registers the reference blocking guard at the host budget', (t) => {
    const installer = installerTimeouts(t);
    assert.strictEqual(HOST_BUDGET_SECONDS, 120);
    for (const name of BLOCKING_GUARD_NAMES) {
      assert.strictEqual(installer.get(name), HOST_BUDGET_SECONDS, `installer registers ${name} at ${installer.get(name)}s`);
    }
  });

  test('plugin hooks.json registers every blocking guard at exactly the installer budget', (t) => {
    const installer = installerTimeouts(t);
    const budget = installer.get('gsd-worktree-path-guard');
    const plugin = pluginTimeouts();
    // hooks/hooks.json registers a subset of the shared list (not the workflow
    // guard or commit validator, which the installer adds); every one it does
    // register must carry the host budget.
    const pluginBlocking = BLOCKING_GUARD_NAMES.filter((name) => plugin.has(name));
    assert.ok(pluginBlocking.includes('gsd-agent-isolation-guard') && pluginBlocking.length >= 5,
      `hooks/hooks.json must register the blocking guards; found ${pluginBlocking.join(', ')}`);
    for (const name of pluginBlocking) {
      assert.strictEqual(plugin.get(name), HOST_BUDGET_SECONDS,
        `hooks/hooks.json registers ${name} at ${plugin.get(name)}s; expected ${HOST_BUDGET_SECONDS}s ` +
        `(installer uses ${budget}s; a timed-out hook does not block, #3981)`);
      assert.ok(plugin.get(name) >= budget);
    }
  });

  test('negative control: an advisory hook is NOT held to the blocking budget', () => {
    const plugin = pluginTimeouts();
    for (const name of ADVISORY_PRETOOL) {
      assert.ok(plugin.get(name) < HOST_BUDGET_SECONDS,
        `${name} is advisory and must keep its small budget; the discriminator would be vacuous otherwise`);
    }
  });

  test('kimi config.toml registers every blocking guard at exactly the installer budget', (t) => {
    const { root } = copyRuntimeFixture({ runtime: 'kimi', scope: 'global' });
    t.after(() => cleanup(root));
    const toml = fs.readFileSync(path.join(root, '.kimi', 'config.toml'), 'utf8');
    const seen = new Map();
    for (const block of toml.split('[[hooks]]').slice(1)) {
      // `\r?` keeps the line anchors correct on a CRLF config.toml (Windows autocrlf).
      const name = hookName((/^command = "(.*)"\r?$/m.exec(block) || [])[1]);
      const timeout = /^timeout = (\d+)\r?$/m.exec(block);
      if (name) seen.set(name, timeout ? Number(timeout[1]) : undefined);
    }
    // Intentional divergence from the installer's set, stated by the module.
    assert.deepStrictEqual(
      BLOCKING_GUARD_NAMES.filter((name) => !KIMI_BLOCKING_GUARD_NAMES.includes(name)),
      [...KIMI_UNREGISTERED_BLOCKING_GUARDS],
    );
    for (const name of KIMI_UNREGISTERED_BLOCKING_GUARDS) {
      assert.ok(!seen.has(name), `kimi config.toml must not register ${name}`);
    }
    for (const name of KIMI_BLOCKING_GUARD_NAMES) {
      assert.strictEqual(seen.get(name), HOST_BUDGET_SECONDS,
        `kimi config.toml registers ${name} at ${seen.get(name)}s; expected ${HOST_BUDGET_SECONDS}s`);
    }
    assert.ok(seen.get('gsd-read-guard') < HOST_BUDGET_SECONDS, 'negative control: advisory read-guard stays small');
  });
});

// The runtime per-probe binding (#5180) that used to live here recorded the
// `timeout` each guard's git spawn received. After the Fossil port
// (ADR-XXXX) the write guards and the workflow guard start no process: the
// checkout and executor checks read the checkout database and the
// .gsd-checkout.json marker from disk, so there is no probe budget to bind.
// The adapters below still size their spawn bound from the shared constants.

// ---------------------------------------------------------------------------
// The OpenCode / Kilo plugin adapters spawn the same guards through their own
// runHook, and a hook they kill on timeout is reported as exit 0 — an ALLOW. So
// the bound they spawn the blocking guards with must hold the guards' worst
// case, or the gate is silently off. The plugin is driven in-process with
// child_process.spawnSync replaced by a recorder (no real hook runs), so what is
// asserted is the `timeout` the adapter actually hands to spawnSync.
// ---------------------------------------------------------------------------

describe('OpenCode / Kilo plugin bound for the blocking guards holds their worst case (#5180)', () => {
  const childProcess = require('node:child_process');
  const PLUGINS = [
    path.join(__dirname, '..', '.opencode', 'plugins', 'gsd-core.js'),
    path.join(__dirname, '..', '.kilo', 'plugins', 'gsd-core.js'),
  ];
  const PROBING_GUARDS = ['gsd-worktree-path-guard.js', 'gsd-workflow-guard.js'];

  const Module = require('node:module');

  // `probeLibMissing` makes hooks/lib/vcs-probe.js unresolvable for the plugin
  // (a partial install), so the adapter's own fallback bound is what is observed.
  async function recordedHookTimeouts(pluginPath, { probeLibMissing = false } = {}) {
    const original = childProcess.spawnSync;
    const originalLoad = Module._load;
    const seen = new Map();
    // How many times the plugin's require of vcs-probe.js was intercepted and made
    // to fail: > 0 proves the adapter's fallback branch (not the real lib) ran.
    seen.interceptedProbeLoads = 0;
    if (probeLibMissing) {
      Module._load = function load(request, ...rest) {
        if (typeof request === 'string' && /vcs-probe\.js$/.test(request)) {
          seen.interceptedProbeLoads += 1;
          throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' });
        }
        return originalLoad.call(this, request, ...rest);
      };
    }
    childProcess.spawnSync = (command, args, options) => {
      const hookFile = path.basename(String(args && args[0]));
      seen.set(hookFile, options && options.timeout);
      return { status: 0, signal: null, stdout: '', stderr: '' };
    };
    delete require.cache[require.resolve(pluginPath)];
    try {
      const plugin = require(pluginPath);
      const hooks = await plugin.server({ directory: os.tmpdir() });
      await hooks['tool.execute.before']({ tool: 'write' }, { args: { filePath: path.join(os.tmpdir(), 'x.txt') } });
      await hooks['tool.execute.before']({ tool: 'bash' }, { args: { command: 'fossil status' } });
    } finally {
      childProcess.spawnSync = original;
      Module._load = originalLoad;
      delete require.cache[require.resolve(pluginPath)];
    }
    return seen;
  }

  for (const pluginPath of PLUGINS) {
    test(`${path.relative(path.join(__dirname, '..'), pluginPath)}: the fallback bound (vcs-probe lib unresolvable) also holds the worst case plus overhead`, async () => {
      const seen = await recordedHookTimeouts(pluginPath, { probeLibMissing: true });
      assert.ok(seen.interceptedProbeLoads > 0,
        'the plugin must have tried to load hooks/lib/vcs-probe.js and hit the injected failure, else the fallback branch was not exercised');
      // node start + fs work + kill/reap observed on a starved Windows runner (~0.46 s).
      const overheadMs = 500;
      const required = BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES * BLOCKING_GUARD_PROBE_TIMEOUT_MS + overheadMs;
      for (const guard of PROBING_GUARDS) {
        assert.ok(seen.has(guard), `${guard} must be spawned by the adapter for this scenario`);
        assert.ok(seen.get(guard) >= required,
          `${guard} fallback bound ${seen.get(guard)} ms must hold ${required} ms (probes x budget + overhead)`);
      }
    });

    test(`${path.relative(path.join(__dirname, '..'), pluginPath)}: probing guards get at least probes x probe budget`, async () => {
      const seen = await recordedHookTimeouts(pluginPath);
      const worstCaseMs = BLOCKING_GUARD_MAX_SEQUENTIAL_PROBES * BLOCKING_GUARD_PROBE_TIMEOUT_MS;
      for (const guard of PROBING_GUARDS) {
        assert.ok(seen.has(guard), `${guard} must be spawned by the adapter for this scenario`);
        assert.ok(seen.get(guard) > worstCaseMs,
          `${guard} spawn bound ${seen.get(guard)} ms must exceed the guard's worst case ${worstCaseMs} ms, ` +
          'else a kill is reported as an allow');
      }
    });
  }
});
