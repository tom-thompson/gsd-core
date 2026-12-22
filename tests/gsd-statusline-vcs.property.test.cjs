'use strict';

/**
 * Property-based tests for the statusline VCS segment (#2163, Fossil port ADR-XXXX).
 *
 * Module: hooks/gsd-statusline.js — parseVcsStatus(raw), buildVcsSegment(info).
 *   (a) parseVcsStatus never throws; returns null or the typed shape with non-negative counts
 *   (b) round-trip: a generated checkout state parses back to exactly that state
 *   (c) order-independence: shuffling the file list never changes the result
 *   (d) no-branch: any input without a non-empty string branch parses to null
 *   (e) buildVcsSegment never throws; '' iff branch absent; ✓ iff clean
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');

const { parseVcsStatus, buildVcsSegment } = require('../hooks/gsd-statusline.js');

const INFO_KEYS = ['branch', 'scheduled', 'edited', 'unmanaged'];
const COUNT_KEYS = ['scheduled', 'edited', 'unmanaged'];
const SCHEDULED = ['ADDED', 'ADDED_BY_MERGE', 'ADDED_BY_INTEGRATE', 'DELETED', 'RENAMED'];
const EDITED = ['EDITED', 'MISSING', 'CONFLICT', 'UPDATED_BY_MERGE', 'UPDATED_BY_INTEGRATE', 'EXECUTABLE', 'SYMLINK'];

// Branch names from a path-safe alphabet.
const arbBranch = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,40}$/);

const arbState = fc.record({
  branch: arbBranch,
  scheduled: fc.array(fc.constantFrom(...SCHEDULED), { maxLength: 20 }),
  edited: fc.array(fc.constantFrom(...EDITED), { maxLength: 20 }),
  unmanaged: fc.nat({ max: 20 }),
});

/** The readVcsStatus() shape for a generated state. */
function render(s) {
  const files = [];
  s.scheduled.forEach((status, i) => files.push({ status, path: `s-${i}.txt` }));
  s.edited.forEach((status, i) => files.push({ status, path: `e-${i}.txt` }));
  for (let i = 0; i < s.unmanaged; i++) files.push({ status: 'EXTRA', path: `x-${i}.txt` });
  return { branch: s.branch, files };
}

describe('gsd-statusline VCS segment: parseVcsStatus properties', () => {
  test('property: never throws and returns null or a well-formed info object', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.constant(42),
          fc.constant({}),
          fc.string({ maxLength: 60 }),
          fc.record({ branch: fc.anything(), files: fc.anything() }),
          fc.record({ branch: arbBranch, files: fc.array(fc.anything(), { maxLength: 20 }) }),
        ),
        (input) => {
          let result;
          assert.doesNotThrow(() => { result = parseVcsStatus(input); });
          if (result !== null) {
            assert.deepEqual(Object.keys(result).sort(), [...INFO_KEYS].sort());
            for (const k of COUNT_KEYS) {
              assert.equal(typeof result[k], 'number');
              assert.ok(result[k] >= 0, `${k} must be >= 0`);
            }
            assert.equal(typeof result.branch, 'string');
            assert.ok(result.branch.length > 0);
          }
        },
      ),
    );
  });

  test('property: round-trip through a generated checkout state', () => {
    fc.assert(
      fc.property(arbState, (s) => {
        const parsed = parseVcsStatus(render(s));
        assert.deepEqual(parsed, {
          branch: s.branch, scheduled: s.scheduled.length, edited: s.edited.length, unmanaged: s.unmanaged,
        });
      }),
    );
  });

  test('property: the order of the file list never changes the result', () => {
    fc.assert(
      fc.property(arbState, fc.nat({ max: 1000 }), (s, seed) => {
        const raw = render(s);
        const shuffled = raw.files.map((f, i) => ({ f, k: (i * 7919 + seed) % 1009 }))
          .sort((a, b) => a.k - b.k).map((x) => x.f);
        assert.deepEqual(parseVcsStatus({ branch: raw.branch, files: shuffled }), parseVcsStatus(raw));
      }),
    );
  });

  test('property: no non-empty string branch parses to null', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(''), fc.constant(null), fc.integer(), fc.array(fc.string())),
        fc.array(fc.record({ status: fc.constantFrom(...SCHEDULED, ...EDITED, 'EXTRA'), path: fc.string() })),
        (branch, files) => {
          assert.equal(parseVcsStatus({ branch, files }), null);
        },
      ),
    );
  });
});

describe('gsd-statusline VCS segment: buildVcsSegment properties', () => {
  test('property: never throws and is empty exactly when branch is absent', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.constant({}),
          arbState.map((s) => parseVcsStatus(render(s))),
        ),
        (info) => {
          let seg;
          assert.doesNotThrow(() => { seg = buildVcsSegment(info); });
          assert.equal(typeof seg, 'string');
          if (!info || !info.branch) {
            assert.equal(seg, '');
          } else {
            assert.ok(seg.includes(info.branch));
            const dirty = info.scheduled || info.edited || info.unmanaged;
            assert.equal(seg.includes('✓'), !dirty);
          }
        },
      ),
    );
  });
});
