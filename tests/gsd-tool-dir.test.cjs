'use strict';

/**
 * Tool-owned .gsd directory owner (#5757).
 *
 * Seam: gsd-core/bin/lib/gsd-tool-dir.cjs (built from src/gsd-tool-dir.cts)
 * Interface: ensureToolOwnedGsdDir(cwd, { deps?, ignoreLocal? }) -> .gsd dir path | throws
 *
 * The ignore glob goes into the checkout's local Fossil ignore-glob (vcs.ignoreLocal);
 * these rows stub that call. The link-refusal rows, the real-Fossil row and the
 * sentinel writer policy live in tests/gsd-tool-dir.platform.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');

const { ensureToolOwnedGsdDir, GSD_IGNORE_GLOB, IGNORE_SEEDED_STAMP } = require(
  path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'gsd-tool-dir.cjs'),
);

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A recording ignoreLocal stub answering `result`. */
function stub(result) {
  const calls = [];
  return { calls, ignoreLocal: (cwd, glob) => { calls.push({ cwd, glob }); return result; } };
}

const OK = { ok: true, value: undefined };
const NOT_A_CHECKOUT = { ok: false, reason: 'not inside a fossil checkout', indeterminate: false };
const TIMED_OUT = { ok: false, reason: 'fossil timed out', indeterminate: true };

describe('ensureToolOwnedGsdDir (#5757)', () => {
  test('creates .gsd, seeds the .gsd/* ignore glob once, and returns its path', (t) => {
    const root = tmp('gsd-5757-owner-');
    t.after(() => cleanup(root));
    const s = stub(OK);
    const dir = ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    assert.strictEqual(dir, path.join(root, '.gsd'));
    assert.deepStrictEqual(s.calls, [{ cwd: root, glob: '.gsd/*' }]);
    assert.strictEqual(GSD_IGNORE_GLOB, '.gsd/*');
    assert.ok(fs.existsSync(path.join(dir, IGNORE_SEEDED_STAMP)), 'the stamp records the seeding');
    assert.ok(!fs.existsSync(path.join(dir, '.gitignore')), 'Fossil never reads a .gitignore, so none is written');

    ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    assert.strictEqual(s.calls.length, 1, 'a stamped .gsd does not spawn fossil again');
  });

  test('outside a checkout nothing is stamped, so the next writer retries', (t) => {
    const root = tmp('gsd-5757-owner-');
    t.after(() => cleanup(root));
    const s = stub(NOT_A_CHECKOUT);
    ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    assert.strictEqual(s.calls.length, 2);
    assert.ok(!fs.existsSync(path.join(root, '.gsd', IGNORE_SEEDED_STAMP)));
  });

  test('an indeterminate fossil call is retried even when the project versions its ignore-glob', (t) => {
    const root = tmp('gsd-5757-owner-');
    t.after(() => cleanup(root));
    fs.mkdirSync(path.join(root, '.fossil-settings'));
    fs.writeFileSync(path.join(root, '.fossil-settings', 'ignore-glob'), 'build/*\n');
    ensureToolOwnedGsdDir(root, { ignoreLocal: stub(TIMED_OUT).ignoreLocal });
    assert.ok(!fs.existsSync(path.join(root, '.gsd', IGNORE_SEEDED_STAMP)));
  });

  test('a refusal because the project versions .fossil-settings/ignore-glob is final (stamped, file untouched)', (t) => {
    const root = tmp('gsd-5757-owner-');
    t.after(() => cleanup(root));
    fs.mkdirSync(path.join(root, '.fossil-settings'));
    const versioned = path.join(root, '.fossil-settings', 'ignore-glob');
    fs.writeFileSync(versioned, 'build/*\n');
    const s = stub({ ok: false, reason: 'versioned', indeterminate: false });
    ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    ensureToolOwnedGsdDir(root, { ignoreLocal: s.ignoreLocal });
    assert.strictEqual(s.calls.length, 1);
    assert.strictEqual(fs.readFileSync(versioned, 'utf8'), 'build/*\n');
  });

  test('a throwing ignore call never prevents the caller write', (t) => {
    const root = tmp('gsd-5757-owner-');
    t.after(() => cleanup(root));
    const dir = ensureToolOwnedGsdDir(root, { ignoreLocal: () => { throw new Error('boom'); } });
    assert.strictEqual(dir, path.join(root, '.gsd'));
  });
});
