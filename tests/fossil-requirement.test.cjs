'use strict';

// ADR-XXXX Phase 7: the installer's fossil gate (src/fossil-requirement.cts). Pure:
// every case injects the `fossil version` spawn result; the installer is never run.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  MIN_FOSSIL_VERSION,
  FOSSIL_DOWNLOAD_URL,
  parseFossilVersion,
  compareFossilVersions,
  checkFossilRequirement,
  formatFossilRequirementError,
} = require('../gsd-core/bin/lib/fossil-requirement.cjs');

const BANNER = (v) => `This is fossil version ${v} [f3c2b9a29e] 2026-08-01 19:33:52 UTC\n`;
const spawnOut = (stdout, extra = {}) => () => ({ status: 0, stdout, stderr: '', error: null, signal: null, ...extra });
const NO_ENV = {};

describe('parseFossilVersion', () => {
  test('reads the release banner', () => {
    assert.deepEqual(parseFossilVersion(BANNER('2.29')), { major: 2, minor: 29, patch: 0, text: '2.29' });
  });
  test('reads a patch release and a bare version', () => {
    assert.deepEqual(parseFossilVersion(BANNER('2.23.1')), { major: 2, minor: 23, patch: 1, text: '2.23.1' });
    assert.equal(parseFossilVersion('2.30').text, '2.30');
  });
  test('null for output with no version', () => {
    assert.equal(parseFossilVersion('usage: fossil COMMAND'), null);
    assert.equal(parseFossilVersion(''), null);
    assert.equal(parseFossilVersion(undefined), null);
  });
});

describe('compareFossilVersions', () => {
  const v = (s) => parseFossilVersion(s);
  test('numeric per component, not lexical', () => {
    assert.ok(compareFossilVersions(v('2.9'), v('2.29')) < 0);
    assert.ok(compareFossilVersions(v('2.100'), v('2.29')) > 0);
    assert.ok(compareFossilVersions(v('3.0'), v('2.29')) > 0);
    assert.equal(compareFossilVersions(v('2.29'), v('2.29.0')), 0);
    assert.ok(compareFossilVersions(v('2.29.1'), v('2.29')) > 0);
  });
});

describe('checkFossilRequirement', () => {
  test('the minimum is 2.29 (ADR: fossil merge-base)', () => {
    assert.equal(MIN_FOSSIL_VERSION, '2.29');
  });
  test('passes at and above the minimum', () => {
    for (const ver of ['2.29', '2.29.1', '2.30', '3.0']) {
      const r = checkFossilRequirement({ spawn: spawnOut(BANNER(ver)), env: NO_ENV });
      assert.equal(r.ok, true, ver);
      assert.equal(r.version.text, ver);
    }
  });
  test('passes the command and args to the spawn', () => {
    let seen;
    checkFossilRequirement({ spawn: (cmd, args) => { seen = [cmd, ...args]; return spawnOut(BANNER('2.29'))(); }, env: NO_ENV });
    assert.deepEqual(seen, ['fossil', 'version']);
  });
  test('too old', () => {
    const r = checkFossilRequirement({ spawn: spawnOut(BANNER('2.24')), env: NO_ENV });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'too_old');
    assert.equal(r.version.text, '2.24');
  });
  test('missing: ENOENT from the spawn', () => {
    const error = Object.assign(new Error('spawnSync fossil ENOENT'), { code: 'ENOENT' });
    const r = checkFossilRequirement({ spawn: () => ({ status: null, stdout: null, stderr: null, error }), env: NO_ENV });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'missing');
  });
  test('failed: non-zero exit or timeout', () => {
    const exit = checkFossilRequirement({ spawn: () => ({ status: 1, stdout: '', stderr: 'boom', error: null }), env: NO_ENV });
    assert.equal(exit.reason, 'failed');
    assert.match(exit.detail, /boom/);
    const timeout = Object.assign(new Error('spawnSync fossil ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const t = checkFossilRequirement({ spawn: () => ({ status: null, error: timeout, signal: 'SIGTERM' }), env: NO_ENV });
    assert.equal(t.reason, 'failed');
  });
  test('a throwing spawn is a failure, not a throw', () => {
    const r = checkFossilRequirement({ spawn: () => { throw new Error('nope'); }, env: NO_ENV });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'failed');
  });
  test('unparseable output', () => {
    const r = checkFossilRequirement({ spawn: spawnOut('something else\n'), env: NO_ENV });
    assert.equal(r.reason, 'unparseable');
  });
  test('Buffer stdout is read', () => {
    const r = checkFossilRequirement({ spawn: spawnOut(Buffer.from(BANNER('2.31'))), env: NO_ENV });
    assert.equal(r.ok, true);
  });
  test('GSD_SKIP_FOSSIL_CHECK=1 skips without spawning', () => {
    const r = checkFossilRequirement({ spawn: () => { throw new Error('must not spawn'); }, env: { GSD_SKIP_FOSSIL_CHECK: '1' } });
    assert.deepEqual(r, { ok: true, version: null, skipped: true });
  });
  test('minVersion override', () => {
    assert.equal(checkFossilRequirement({ spawn: spawnOut(BANNER('2.29')), env: NO_ENV, minVersion: '2.30' }).reason, 'too_old');
  });
});

describe('formatFossilRequirementError', () => {
  test('names the minimum, the problem and the download page', () => {
    const r = checkFossilRequirement({ spawn: spawnOut(BANNER('2.20')), env: NO_ENV });
    const msg = formatFossilRequirementError(r);
    assert.match(msg, /Fossil 2\.29 or newer/);
    assert.match(msg, /2\.20 is older/);
    assert.ok(msg.includes(FOSSIL_DOWNLOAD_URL));
    assert.match(msg, /merge-base/);
  });
  test('empty for a passing result', () => {
    assert.equal(formatFossilRequirementError({ ok: true, version: null, skipped: true }), '');
  });
});
