'use strict';

/**
 * Platform-sensitive tests for the tool-owned .gsd owner (#5757), split out of
 * tests/gsd-tool-dir.test.cjs because they need a real OS.
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier.
 *
 * Tests and why each needs a real OS:
 * - "#5757: throws when .gsd is a symlink" - creates a real directory symlink; creation needs privilege on Windows (symlink-keyword)
 * - "#5757 case 13: the dispatch sentinel writer policy" - plants real links and runs real fossil (symlink-keyword, raw-child-process)
 * - "the .gsd/* glob keeps tool state out of fossil extras" - runs real fossil against a real checkout (raw-child-process)
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup, runGsdTools } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, fossilOrThrow, withFossilEnv } = require('./helpers/fossil-repo.cjs');

const { ensureToolOwnedGsdDir, IGNORE_SEEDED_STAMP } = require(
  path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'gsd-tool-dir.cjs'),
);

const skip = skipUnless('fossil');

function tmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A real Fossil checkout; `root` is its working directory. Cleaned up with the test. */
function freshRepo(t) {
  const fixture = createFossilRepo({ prefix: 'gsd-5757-owner-' });
  t.after(() => cleanupFossilRepo(fixture));
  return fixture;
}

describe('ensureToolOwnedGsdDir symlink refusal (#5757)', () => {
  test('#5757: throws when .gsd is a symlink and writes nothing through it (case 7)', (t) => {
    const root = tmp('gsd-5757-owner-');
    const outside = tmp('gsd-5757-outside-');
    t.after(() => cleanup(root));
    t.after(() => cleanup(outside));
    fs.symlinkSync(outside, path.join(root, '.gsd'), 'dir');
    assert.throws(() => ensureToolOwnedGsdDir(root), /symlink|outside the project/);
    assert.deepStrictEqual(fs.readdirSync(outside), []);
  });
});

describe('#5757 case 13: the dispatch sentinel writer policy', { skip }, () => {
  function sentinel(fixture, root = fixture.main) {
    const result = withFossilEnv(fixture, () => runGsdTools(['record-dispatch-isolation', '--isolation', 'none'], root));
    return JSON.parse(result.output);
  }

  test('sentinel temp write is exclusive: a link planted at the exact temp name is not written through, not unlinked, and recorded:false', (t) => {
    const fixture = freshRepo(t);
    const root = fixture.main;
    const outside = tmp('gsd-5757-outside-');
    t.after(() => cleanup(outside));
    // The writer runs in this process (#6333: runGsdTools is in-process), so
    // its temp name is made deterministic by pinning pid, Date.now and
    // randomBytes here, to values that spell the SAME name for the legacy
    // (pid-Date.now) and the current (pid-randomhex) schemes:
    // 123456789012 == hex of bytes 12 34 56 78 90 12.
    const crypto = require('node:crypto');
    const pidDescriptor = Object.getOwnPropertyDescriptor(process, 'pid');
    const unpin = () => { Object.defineProperty(process, 'pid', pidDescriptor); };
    t.after(unpin);
    const victim = path.join(outside, 'victim.txt');
    fs.writeFileSync(victim, 'original');
    const planted = path.join(root, '.gsd', 'dispatch-isolation-sentinel.json.tmp-4242-123456789012');
    fs.mkdirSync(path.join(root, '.gsd'));
    fs.symlinkSync(victim, planted);
    Object.defineProperty(process, 'pid', { value: 4242, configurable: true });
    t.mock.method(Date, 'now', () => 123456789012);
    t.mock.method(crypto, 'randomBytes', () => Buffer.from('123456789012', 'hex'));
    const result = withFossilEnv(fixture, () => runGsdTools(['record-dispatch-isolation', '--isolation', 'none'], root));
    t.mock.restoreAll();
    unpin();
    assert.strictEqual(JSON.parse(result.output).recorded, false);
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'original');
    assert.strictEqual(fs.lstatSync(planted).isSymbolicLink(), true, 'a link this process did not create is left alone');
    const leftovers = fs.readdirSync(path.join(root, '.gsd'))
      .filter((n) => n.startsWith('dispatch-isolation-sentinel.json.tmp-') && path.join(root, '.gsd', n) !== planted);
    assert.deepStrictEqual(leftovers, []);
  });

  test('a symlinked .gsd keeps the historical refusal text', (t) => {
    const fixture = freshRepo(t);
    const outside = tmp('gsd-5757-outside-');
    t.after(() => cleanup(outside));
    fs.symlinkSync(outside, path.join(fixture.main, '.gsd'), 'dir');
    assert.match(sentinel(fixture).error, /sentinel directory is a symlink/);
    assert.deepStrictEqual(fs.readdirSync(outside), []);
  });
});

describe('the .gsd/* glob keeps tool state out of fossil extras', { skip }, () => {
  const extras = (fixture) => fossilOrThrow(fixture, ['extras', '--dotfiles']).split(/\r?\n/).filter((l) => l.includes('.gsd'));

  test('after one sentinel write, nothing under .gsd shows as an extra and the glob is in the local setting', (t) => {
    const fixture = freshRepo(t);
    fs.mkdirSync(path.join(fixture.main, '.gsd'));
    fs.writeFileSync(path.join(fixture.main, '.gsd', 'probe.json'), '{}');
    assert.notDeepStrictEqual(extras(fixture), [], 'precondition: an unignored .gsd file is an extra');

    const result = withFossilEnv(fixture, () => runGsdTools(['record-dispatch-isolation', '--isolation', 'none'], fixture.main));
    assert.strictEqual(JSON.parse(result.output).recorded, true);
    assert.deepStrictEqual(extras(fixture), []);
    assert.match(fossilOrThrow(fixture, ['settings', 'ignore-glob']), /\.gsd\/\*/);
    assert.ok(fs.existsSync(path.join(fixture.main, '.gsd', IGNORE_SEEDED_STAMP)));
  });

  test('an existing local ignore-glob keeps its entries', (t) => {
    const fixture = freshRepo(t);
    fossilOrThrow(fixture, ['settings', 'ignore-glob', 'build/*']);
    withFossilEnv(fixture, () => ensureToolOwnedGsdDir(fixture.main));
    const setting = fossilOrThrow(fixture, ['settings', 'ignore-glob']);
    assert.match(setting, /build\/\*/);
    assert.match(setting, /\.gsd\/\*/);
  });
});
